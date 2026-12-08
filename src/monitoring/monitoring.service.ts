import { Injectable, Logger, OnModuleDestroy, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EmailPriority, NotificationType } from '@prisma/client';
import { createHash } from 'crypto';
import { EmailService } from 'src/email/email.service';
import {
  EMAIL_COLORS,
  renderEmailButton,
  renderEmailShell,
  resolveAppUrl,
} from 'src/email/email.branding';
import { redactSensitiveLogValue } from 'src/common/utils/sensitive-log';
import { NotificationsService } from 'src/notifications/notifications.service';
import { PrismaService } from 'src/prisma/prisma.service';
import { v4 as uuidv4 } from 'uuid';
import { TelegramEventsService } from 'src/telegram-monitoring/telegram-events.service';
import { operationalAlertEvent } from 'src/telegram-monitoring/business-events';
import {
  AlertCategory,
  OperationalAlert,
  SanitizedOperationalAlert,
} from './monitoring.types';

const MAX_BUFFERED_ALERTS = 200;
const ALERT_EMAIL_SCENARIO_KEY = 'operational.alert.critical';
const DEFAULT_COALESCE_WINDOW_MS = 60_000;
const MAX_COALESCE_WINDOW_MS = 60 * 60_000;
const MAX_COALESCE_KEYS = 500;
const COALESCED_SEVERITIES = new Set(['info', 'warning', 'error']);

const MAX_NEW_KEYS_PER_EVENT_WINDOW = 100;
const MAX_TRACKED_EVENTS = 200;

type CoalesceEntry = { windowStart: number; suppressed: number };
type EventBudget = { windowStart: number; admitted: number };
type OverflowEntry = {
  windowStart: number;
  suppressed: number;
  category: AlertCategory;
  severity: SanitizedOperationalAlert['severity'];
  event: string;
};

const ADMIN_NOTIFICATION_EVENTS = new Set([
  'PAYMENT_WEBHOOK_INVALID_SIGNATURE',
  'PAYMENT_WEBHOOK_AMOUNT_CURRENCY_MISMATCH',
  'PAYMENT_WEBHOOK_UNKNOWN_REFERENCE',
  'UNIFIED_FINALIZATION_COMPENSATION_REQUIRED',
  'upload_finalize_owner_mismatch',
  'upload_finalize_key_prefix_mismatch',
  'break_glass_failure',
  'break_glass_success',
  'market_signal_duplicate_preflight_failed',
  'market_signal_duplicate_batch_replay',
  'market_signal_batch_oversized',
  'market_ranking_aggregation_failed',
  'market_ranking_aggregate_read_failed',
  'content_report_high_severity',
  'auth_login_lockout_suspended',
  'finance_reconciliation_run_failed',
  'scheduled_job_failed',
  'admin_permission_denied',
]);

type PersistedAlertRow = {
  id: string;
  category: string;
  severity: string;
  event: string;
  title?: string | null;
  message: string;
  status: string;
  actorId?: string | null;
  userId?: string | null;
  entityType?: string | null;
  entityId?: string | null;
  correlationId?: string | null;
  metadata?: Record<string, unknown> | null;
  dedupeKey?: string | null;
  occurrenceCount: number;
  firstSeenAt: Date;
  lastSeenAt: Date;
  createdAt: Date;
};

@Injectable()
export class MonitoringService implements OnModuleDestroy {
  private readonly logger = new Logger(MonitoringService.name);
  private readonly bufferedAlerts: SanitizedOperationalAlert[] = [];
  private readonly pendingPersistence = new Set<Promise<void>>();
  private readonly coalesced = new Map<string, CoalesceEntry>();
  private readonly eventBudgets = new Map<string, EventBudget>();
  private readonly overflow = new Map<string, OverflowEntry>();
  private coalesceTimer: NodeJS.Timeout | null = null;

  constructor(
    @Optional() private readonly prisma?: PrismaService,
    @Optional() private readonly config?: ConfigService,
    @Optional() private readonly emailService?: EmailService,
    @Optional() private readonly notificationsService?: NotificationsService,
    @Optional() private readonly telegramEvents?: TelegramEventsService,
  ) {}

  emitAlert(alert: OperationalAlert): SanitizedOperationalAlert {
    const sanitized = this.sanitizeAlert(alert);
    this.bufferAlert(sanitized);
    this.forwardToTelegram(sanitized);
    const suppressedBefore = this.admitThroughCoalescer(sanitized);
    if (suppressedBefore === null) return sanitized;
    this.writeLocalLog(sanitized, suppressedBefore);
    this.persistAlertInBackground(sanitized, suppressedBefore);
    return sanitized;
  }

  onModuleDestroy(): void {
    this.stopCoalesceTimer();
    this.flushCoalesced(true);
  }

  flushCoalescedForTests(): void {
    this.flushCoalesced(true);
  }

  coalescedKeyCount(): number {
    return this.coalesced.size;
  }

  private coalesceWindowMs(): number {
    const raw = Number(
      this.config?.get<string>('MONITORING_ALERT_COALESCE_WINDOW_MS') ??
        process.env.MONITORING_ALERT_COALESCE_WINDOW_MS ??
        DEFAULT_COALESCE_WINDOW_MS,
    );
    if (!Number.isFinite(raw) || raw < 0) return DEFAULT_COALESCE_WINDOW_MS;
    return Math.min(Math.floor(raw), MAX_COALESCE_WINDOW_MS);
  }

  private admitThroughCoalescer(
    alert: SanitizedOperationalAlert,
  ): number | null {
    const windowMs = this.coalesceWindowMs();
    if (windowMs === 0 || !COALESCED_SEVERITIES.has(alert.severity)) return 0;
    const key = alert.dedupeKey ?? this.buildDedupeKey(alert);
    const now = Date.now();
    const entry = this.coalesced.get(key);
    if (entry && now - entry.windowStart < windowMs) {
      entry.suppressed += 1;
      this.ensureCoalesceTimer(windowMs);
      return null;
    }
    if (!entry && !this.consumeEventBudget(alert.event, now, windowMs)) {
      this.recordOverflow(alert, now);
      this.ensureCoalesceTimer(windowMs);
      return null;
    }
    const suppressedBefore = entry?.suppressed ?? 0;
    this.coalesced.delete(key);
    this.coalesced.set(key, { windowStart: now, suppressed: 0 });
    while (this.coalesced.size > MAX_COALESCE_KEYS) {
      const oldest = this.coalesced.keys().next().value as string;
      this.flushEntry(oldest, this.coalesced.get(oldest));
      this.coalesced.delete(oldest);
    }
    return suppressedBefore;
  }

  private consumeEventBudget(
    event: string,
    now: number,
    windowMs: number,
  ): boolean {
    const budget = this.eventBudgets.get(event);
    if (!budget || now - budget.windowStart >= windowMs) {
      this.eventBudgets.delete(event);
      this.eventBudgets.set(event, { windowStart: now, admitted: 1 });
      while (this.eventBudgets.size > MAX_TRACKED_EVENTS) {
        this.eventBudgets.delete(
          this.eventBudgets.keys().next().value as string,
        );
      }
      return true;
    }
    if (budget.admitted >= MAX_NEW_KEYS_PER_EVENT_WINDOW) return false;
    budget.admitted += 1;
    return true;
  }

  private recordOverflow(alert: SanitizedOperationalAlert, now: number): void {
    const key = `${alert.category}:${alert.event}`;
    const entry = this.overflow.get(key);
    if (entry) {
      entry.suppressed += 1;
      return;
    }
    if (this.overflow.size >= MAX_TRACKED_EVENTS) return;
    this.overflow.set(key, {
      windowStart: now,
      suppressed: 1,
      category: alert.category,
      severity: alert.severity,
      event: alert.event,
    });
  }

  private flushOverflow(all: boolean, windowMs: number, now: number): void {
    for (const [key, entry] of Array.from(this.overflow.entries())) {
      if (!all && now - entry.windowStart < windowMs) continue;
      this.overflow.delete(key);
      const summary: SanitizedOperationalAlert = {
        category: entry.category,
        severity: entry.severity,
        event: entry.event,
        title: `${this.humanizeEvent(entry.event)} (overflow)`,
        message: `${entry.suppressed} further distinct occurrences were aggregated to bound alert storage`,
        entityType: 'AlertOverflow',
        entityId: entry.event.slice(0, 120),
        dedupeKey: this.hashValue(`overflow:${key}`),
        metadata: { aggregatedOccurrences: entry.suppressed },
        emittedAt: new Date(now).toISOString(),
      };
      this.writeLocalLog(summary);
      this.persistAlertInBackground(summary, entry.suppressed - 1);
    }
  }

  private ensureCoalesceTimer(windowMs: number): void {
    if (this.coalesceTimer) return;
    this.coalesceTimer = setInterval(() => {
      this.flushCoalesced(false);
      if (this.coalesced.size === 0 && this.overflow.size === 0) {
        this.stopCoalesceTimer();
      }
    }, windowMs);
    this.coalesceTimer.unref?.();
  }

  private stopCoalesceTimer(): void {
    if (this.coalesceTimer) clearInterval(this.coalesceTimer);
    this.coalesceTimer = null;
  }

  private flushCoalesced(all: boolean): void {
    const windowMs = this.coalesceWindowMs();
    const now = Date.now();
    for (const [key, entry] of Array.from(this.coalesced.entries())) {
      if (!all && now - entry.windowStart < windowMs) continue;
      this.flushEntry(key, entry);
      this.coalesced.delete(key);
    }
    this.flushOverflow(all, windowMs, now);
  }

  private flushEntry(key: string, entry: CoalesceEntry | undefined): void {
    if (!entry || entry.suppressed <= 0) return;
    const count = entry.suppressed;
    entry.suppressed = 0;
    const operationalAlert = (this.prisma as any)?.operationalAlert;
    if (!operationalAlert?.updateMany) return;
    // The first write for this key runs in the background; wait for writes
    // already in flight so the increment never races ahead of the create.
    const inFlight = Array.from(this.pendingPersistence);
    const persistence: Promise<void> = Promise.allSettled(inFlight)
      .then(() =>
        operationalAlert.updateMany({
          where: { dedupeKey: key },
          data: {
            occurrenceCount: { increment: count },
            lastSeenAt: new Date(),
          },
        }),
      )
      .then((result: { count?: number } | undefined) => {
        if (result && result.count === 0) {
          this.logger.warn(
            `Coalesced alert count flush matched no stored alert; ${count} occurrences recorded in logs only`,
          );
        }
      })
      .catch((error: any) => {
        this.logger.warn(
          `Coalesced alert count flush failed: ${error?.message ?? error}`,
        );
      })
      .finally(() => {
        this.pendingPersistence.delete(persistence);
      });
    this.pendingPersistence.add(persistence);
  }

  private forwardToTelegram(alert: SanitizedOperationalAlert): void {
    if (!this.telegramEvents) return;
    try {
      const event = operationalAlertEvent(
        alert,
        alert.severity === 'critical' ||
          ADMIN_NOTIFICATION_EVENTS.has(alert.event),
      );
      if ('countOnly' in event) this.telegramEvents.count(event.countOnly);
      else this.telegramEvents.record(event);
    } catch (error) {
      this.logger.warn(
        `Telegram forward skipped for ${alert.event}: ${error instanceof Error ? error.message : error}`,
      );
    }
  }

  emitAuditAlert(
    alert: Omit<OperationalAlert, 'category'> & {
      category?: AlertCategory;
    },
  ): SanitizedOperationalAlert {
    return this.emitAlert({
      ...alert,
      category: alert.category ?? 'ADMIN',
    });
  }

  emitMetric(
    event: string,
    metadata: Record<string, unknown> = {},
    category: AlertCategory = 'SYSTEM',
  ): SanitizedOperationalAlert {
    return this.emitAlert({
      category,
      severity: 'info',
      event,
      message: event,
      metadata,
    });
  }

  getBufferedAlerts(): SanitizedOperationalAlert[] {
    return [...this.bufferedAlerts];
  }

  clearBufferedAlerts(): void {
    this.bufferedAlerts.splice(0, this.bufferedAlerts.length);
  }

  async flushPendingPersistenceForTests(): Promise<void> {
    await Promise.allSettled(Array.from(this.pendingPersistence));
  }

  private sanitizeAlert(alert: OperationalAlert): SanitizedOperationalAlert {
    const metadata = redactSensitiveLogValue(alert.metadata ?? {}) as Record<
      string,
      unknown
    >;
    return {
      category: alert.category,
      severity: alert.severity,
      event: alert.event,
      title: alert.title ?? this.humanizeEvent(alert.event),
      message: String(alert.message || alert.event),
      correlationId: alert.correlationId ?? undefined,
      userId: alert.userId ?? undefined,
      actorId: alert.actorId ?? undefined,
      entityType: alert.entityType ?? undefined,
      entityId: alert.entityId ?? undefined,
      dedupeKey: alert.dedupeKey ?? undefined,
      metadata,
      emittedAt: new Date().toISOString(),
    };
  }

  private persistAlertInBackground(
    alert: SanitizedOperationalAlert,
    suppressedBefore = 0,
  ): void {
    if (!this.prisma) return;

    const persistence = this.persistAlert(alert, suppressedBefore)
      .then(() => undefined)
      .catch((error) => {
        this.logger.warn(
          `Operational alert persistence failed event=${alert.event}: ${error?.message ?? error}`,
        );
      })
      .finally(() => {
        this.pendingPersistence.delete(persistence);
      });

    this.pendingPersistence.add(persistence);
  }

  private async persistAlert(
    alert: SanitizedOperationalAlert,
    suppressedBefore = 0,
  ): Promise<PersistedAlertRow | null> {
    const operationalAlert = (this.prisma as any).operationalAlert;
    if (!operationalAlert?.upsert || !operationalAlert?.create) {
      return null;
    }

    const now = new Date();
    const firstSeenAt = this.safeDate(alert.emittedAt, now);
    const dedupeKey = alert.dedupeKey ?? this.buildDedupeKey(alert);
    const payload = {
      id: uuidv4(),
      category: alert.category,
      severity: alert.severity.toUpperCase(),
      event: alert.event,
      title: alert.title ?? this.humanizeEvent(alert.event),
      message: alert.message,
      status: 'OPEN',
      actorId: alert.actorId ?? null,
      userId: alert.userId ?? null,
      entityType: alert.entityType ?? null,
      entityId: alert.entityId ?? null,
      correlationId: alert.correlationId ?? null,
      metadata: alert.metadata ?? {},
      dedupeKey,
      // Occurrences coalesced in memory before this write belong to the row
      // even when this write creates it.
      occurrenceCount: 1 + suppressedBefore,
      firstSeenAt,
      lastSeenAt: now,
    };

    const previous =
      dedupeKey && operationalAlert.findUnique
        ? await operationalAlert.findUnique({
            where: { dedupeKey },
            select: { status: true },
          })
        : null;
    const reopened =
      previous?.status === 'RESOLVED' || previous?.status === 'IGNORED';

    const persisted = dedupeKey
      ? await operationalAlert.upsert({
          where: { dedupeKey },
          create: payload,
          update: {
            category: payload.category,
            severity: payload.severity,
            message: payload.message,
            metadata: payload.metadata,
            status: 'OPEN',
            resolvedAt: null,
            resolvedBy: null,
            ignoredAt: null,
            ignoredBy: null,
            lastSeenAt: now,
            occurrenceCount: { increment: 1 + suppressedBefore },
          },
        })
      : await operationalAlert.create({ data: payload });

    // An update adds at least 1 + suppressedBefore to a count that is already
    // at least 1, so this exact value only comes from the create branch.
    if (persisted?.occurrenceCount === 1 + suppressedBefore) {
      await this.routeAlert(persisted);
    } else if (persisted && reopened) {
      await this.routeAlert(persisted, `reopen:${now.getTime()}`);
    }

    return persisted;
  }

  private async routeAlert(
    alert: PersistedAlertRow,
    routingGeneration = 'first',
  ): Promise<void> {
    if (!this.shouldNotifyAdmins(alert) && !this.shouldEmail(alert)) return;

    const recipients = await this.resolveAdminAlertRecipients();
    if (recipients.length === 0) return;

    if (this.shouldNotifyAdmins(alert) && this.notificationsService) {
      await Promise.allSettled(
        recipients
          .filter((recipient) => recipient.userId)
          .map((recipient) =>
            this.notificationsService!.create(
              recipient.userId!,
              NotificationType.ADMIN_ACTION,
              {
                payload: this.buildNotificationPayload(alert),
                target: {
                  type: 'SYSTEM',
                  id: alert.id,
                  preview: alert.title ?? alert.event,
                },
                dedupeMs: 10 * 60 * 1000,
                suppressEmail: true,
                suppressPush: true,
              },
            ),
          ),
      );

      await (this.prisma as any).operationalAlert.update({
        where: { id: alert.id },
        data: { notificationQueuedAt: new Date() },
      });
    }

    if (this.shouldEmail(alert) && this.emailService) {
      await Promise.allSettled(
        recipients
          .filter((recipient) => recipient.email)
          .map((recipient) =>
            this.emailService!.send(
              recipient.email!,
              `ARU ${alert.severity} ${alert.category} alert`,
              this.renderAlertEmailHtml(alert),
              this.renderAlertEmailText(alert),
              {
                recipientUserId: recipient.userId ?? null,
                scenarioKey: ALERT_EMAIL_SCENARIO_KEY,
                notificationType: NotificationType.ADMIN_ACTION,
                priority: EmailPriority.P0_SECURITY,
                idempotencyKey: `operational-alert:${alert.id}:${this.hashValue(
                  recipient.email!,
                )}${routingGeneration === 'first' ? '' : `:${routingGeneration}`}`,
              },
            ),
          ),
      );

      await (this.prisma as any).operationalAlert.update({
        where: { id: alert.id },
        data: { emailQueuedAt: new Date() },
      });
    }
  }

  private async resolveAdminAlertRecipients(): Promise<
    Array<{ userId?: string | null; email?: string | null }>
  > {
    const recipients = new Map<
      string,
      { userId?: string | null; email?: string | null }
    >();

    const configuredEmails = this.parseConfiguredAlertEmails();
    configuredEmails.forEach((email) => {
      recipients.set(`email:${email.toLowerCase()}`, { email });
    });

    const userModel = (this.prisma as any)?.user;
    if (!userModel?.findMany) return Array.from(recipients.values());

    const admins = await userModel.findMany({
      where: {
        OR: [
          { role: 'SuperAdmin' },
          {
            role: 'Admin',
            adminPermissionGrants: {
              some: { permissionCode: 'alerts.read' },
            },
          },
        ],
      },
      select: { id: true, email: true },
      take: 50,
    });

    for (const admin of admins ?? []) {
      if (!admin?.id) continue;
      recipients.set(`user:${admin.id}`, {
        userId: admin.id,
        email: typeof admin.email === 'string' ? admin.email : null,
      });
    }

    return Array.from(recipients.values());
  }

  private buildNotificationPayload(alert: PersistedAlertRow) {
    return {
      action: 'OPERATIONAL_ALERT',
      message: alert.title ?? alert.message,
      targetUrl: `/admin/monitoring?alertId=${encodeURIComponent(alert.id)}`,
      operationalAlertId: alert.id,
      alertSeverity: alert.severity,
      alertCategory: alert.category,
      alertEvent: alert.event,
      alertStatus: alert.status,
      correlationId: alert.correlationId ?? undefined,
      entityType: alert.entityType ?? undefined,
      entityId: alert.entityId ?? undefined,
    };
  }

  private renderAlertEmailHtml(alert: PersistedAlertRow): string {
    const adminPath = `/admin/monitoring?alertId=${alert.id}`;
    const adminUrl = resolveAppUrl(adminPath);
    const lines = [
      ['Severity', alert.severity],
      ['Category', alert.category],
      ['Event', alert.event],
      ['Message', alert.message],
      ['Timestamp', alert.firstSeenAt.toISOString()],
      ['Correlation ID', alert.correlationId ?? 'n/a'],
      ['Entity', this.formatEntity(alert)],
      ['Admin Path', adminPath],
    ];

    const rows = lines
      .map(
        ([label, value], index) =>
          `<tr style="background:${index % 2 === 0 ? '#ffffff' : '#f9fafb'}"><th align="left" style="padding:10px 12px;color:${EMAIL_COLORS.textMuted};font-size:12px;border-bottom:1px solid #e5e7eb">${this.escapeHtml(label)}</th><td style="padding:10px 12px;color:${EMAIL_COLORS.textPrimary};font-size:13px;font-weight:600;border-bottom:1px solid #e5e7eb">${this.escapeHtml(value)}</td></tr>`,
      )
      .join('');

    return renderEmailShell({
      appName: 'ARU',
      headerSubtitle: 'Operational alert',
      title: `ARU ${alert.severity} ${alert.category} alert`,
      bodyHtml: `<p style="margin:0 0 14px;color:${EMAIL_COLORS.textSecondary};font-size:15px;line-height:1.7">A critical operational alert needs admin review. Sensitive metadata has already been redacted before this email was queued.</p>
        <table cellpadding="0" cellspacing="0" style="width:100%;border:1px solid #e5e7eb;border-radius:12px;overflow:hidden;border-collapse:separate;border-spacing:0">${rows}</table>
        <p style="margin:22px 0 0">${renderEmailButton(adminUrl, 'Review Alert', { padding: '12px 22px' })}</p>`,
      footerContextText:
        'This email was sent because a critical ARU operational alert was recorded.',
    });
  }

  private renderAlertEmailText(alert: PersistedAlertRow): string {
    return [
      'ARU operational alert',
      `Severity: ${alert.severity}`,
      `Category: ${alert.category}`,
      `Event: ${alert.event}`,
      `Message: ${alert.message}`,
      `Timestamp: ${alert.firstSeenAt.toISOString()}`,
      `Correlation ID: ${alert.correlationId ?? 'n/a'}`,
      `Entity: ${this.formatEntity(alert)}`,
      `Admin Path: /admin/monitoring?alertId=${alert.id}`,
    ].join('\n');
  }

  private parseConfiguredAlertEmails(): string[] {
    const raw =
      this.config?.get<string>('ALERT_EMAIL_RECIPIENTS') ??
      this.config?.get<string>('OPERATIONAL_ALERT_EMAIL_RECIPIENTS') ??
      '';
    return raw
      .split(',')
      .map((email) => email.trim())
      .filter((email) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email));
  }

  private shouldNotifyAdmins(alert: PersistedAlertRow): boolean {
    return (
      alert.severity === 'CRITICAL' ||
      ADMIN_NOTIFICATION_EVENTS.has(alert.event)
    );
  }

  private shouldEmail(alert: PersistedAlertRow): boolean {
    return alert.severity === 'CRITICAL';
  }

  private buildDedupeKey(alert: SanitizedOperationalAlert): string {
    return this.hashValue(
      JSON.stringify([
        alert.category,
        alert.severity,
        alert.event,
        alert.correlationId ?? '',
        alert.entityType ?? '',
        alert.entityId ?? '',
      ]),
    );
  }

  private hashValue(value: string): string {
    return createHash('sha256').update(value).digest('hex');
  }

  private safeDate(value: string, fallback: Date): Date {
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? fallback : parsed;
  }

  private formatEntity(alert: PersistedAlertRow): string {
    if (!alert.entityType && !alert.entityId) return 'n/a';
    return `${alert.entityType ?? 'entity'}:${alert.entityId ?? 'unknown'}`;
  }

  private humanizeEvent(event: string): string {
    return event
      .replace(/[_-]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase()
      .replace(/^\w/, (char) => char.toUpperCase());
  }

  private escapeHtml(value: string): string {
    return value
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  private bufferAlert(alert: SanitizedOperationalAlert): void {
    this.bufferedAlerts.push(alert);
    if (this.bufferedAlerts.length > MAX_BUFFERED_ALERTS) {
      this.bufferedAlerts.shift();
    }
  }

  private writeLocalLog(
    alert: SanitizedOperationalAlert,
    suppressedBefore = 0,
  ): void {
    const payload = JSON.stringify({
      ...(suppressedBefore > 0
        ? { coalescedSincePrevious: suppressedBefore }
        : {}),
      category: alert.category,
      event: alert.event,
      correlationId: alert.correlationId,
      userId: alert.userId,
      actorId: alert.actorId,
      entityType: alert.entityType,
      entityId: alert.entityId,
      metadata: alert.metadata,
    });

    const line = `${alert.category}.${alert.event}: ${alert.message} ${payload}`;
    switch (alert.severity) {
      case 'critical':
      case 'error':
        this.logger.error(line);
        break;
      case 'warning':
        this.logger.warn(line);
        break;
      default:
        this.logger.log(line);
        break;
    }
  }
}
