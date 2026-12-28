import { lockSecurityAccount } from 'src/auth/access/lock-security-account';
import { ADMIN_PERMISSIONS } from 'src/admin/constants/permissions';
import { canDeliverFollowedBrandLaunch } from './followed-brand-launch';
import { canDeliverMessageNotification } from 'src/messaging/message-delivery-access';
import {
  Injectable,
  ForbiddenException,
  NotFoundException,
  Inject,
  Logger,
  BadRequestException,
  Optional,
} from '@nestjs/common';
import { PrismaService } from 'src/prisma/prisma.service';
import { EventsGateway } from 'src/realtime/events.gateway';
import {
  EmailSuppressionReason,
  NotificationType,
  Notification,
  PatchStatus,
  PasswordCredentialStatus,
  Role,
  UserStatus,
  Prisma,
} from '@prisma/client';
import {
  CreateNotificationOptions,
  NotificationSettings,
  NotificationSettingsPatch,
  DEFAULT_NOTIFICATION_SETTINGS,
  NotificationTarget,
} from './notifications.types';
import { v4 as uuidv4 } from 'uuid';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import { Cache } from 'cache-manager';
import { NotificationRegistry } from './notifications.registry';
import { EmailService } from 'src/email/email.service';
import {
  parseBasicAuthHeader,
  resolveEmailWebhookAuth,
} from 'src/email/email.config';
import {
  getCriticalEmailScenarios,
  getEmailPriorityForScenario,
  getEmailScenarioKey,
  isEmailScenarioEnabledByDefault,
  isEmailScenarioCritical,
  renderNotificationEmail,
} from './email.policy';
import * as argon2 from 'argon2';
import { createHash } from 'crypto';
import { ConfigService } from '@nestjs/config';
import { Cron, CronExpression } from '@nestjs/schedule';
import { resolveWebAppBaseUrl as resolveConfiguredWebAppBaseUrl } from 'src/common/utils/web-app-url';
import {
  canonicalUserProfileSelect,
  resolveProfileImage,
  resolveRequiredProfileField,
} from 'src/common/user-profile-source.helper';
import { publicBrandProfileSelect } from 'src/common/brand-profile-source.helper';
import { publicMessagingName } from 'src/messaging/public-messaging-identity';
import {
  PushNotificationsService,
  PushOutboxPayload,
} from './push-notifications.service';
import { normalizeCatalogTarget } from 'src/common/domain/catalog-target';
import { NotificationRealtimeBusService } from 'src/realtime/notification-realtime-bus.service';
import {
  loadNotificationBatchPolicy,
  loadNotificationEventPolicies,
  NotificationBatchPolicy,
  NotificationEvent,
} from './notification-batch-query';
import {
  claimNotificationChannels,
  ClaimedNotificationChannels,
  cleanupNotificationChannels,
  reapExhaustedNotificationChannels,
} from './notification-channel-query';
import { loadCurrentNotificationDuplicates } from './notification-dedupe-query';
import {
  presentableNotificationActor,
  withPresentableActor,
} from './notification-actor-visibility';
import { tidyNoticeEnding } from './notice-wording';

type NotificationEmailPolicy = Pick<
  NotificationBatchPolicy,
  | 'email'
  | 'globalEnabled'
  | 'securityCriticalEnabled'
  | 'scenarios'
  | 'suppressed'
>;

type EmailSettingsResponse = {
  globalEnabled: boolean;
  securityCriticalEnabled: boolean;
  scenarios: Record<string, boolean>;
  securityCriticalScenarios: string[];
};

const NOTIFICATION_ACTOR_SELECT = {
  id: true,
  username: true,
  role: true,
  userProfile: { select: canonicalUserProfileSelect },
  brand: { select: publicBrandProfileSelect },
} as const;

type UpdateEmailSettingsPayload = {
  globalEnabled?: boolean;
  securityCriticalEnabled?: boolean;
  scenarios?: Record<string, boolean>;
  stepUpPassword?: string;
  complianceAcknowledged?: boolean;
};

const DEFAULT_SEMANTIC_DEDUPE_MS = 45_000;
const MAX_SEMANTIC_DEDUPE_CANDIDATES = 25;
const EXTRA_EMAIL_SCENARIO_KEYS = [
  'auth.password.changed',
  'auth.email.changed',
  'auth.two_factor.disabled',
] as const;

@Injectable()
export class NotificationsService {
  private readonly logger = new Logger(NotificationsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly events: EventsGateway,
    @Inject(CACHE_MANAGER) private cacheManager: Cache,
    private readonly registry: NotificationRegistry,
    private readonly emailService: EmailService,
    private readonly config: ConfigService,
    private readonly pushNotifications: PushNotificationsService,
    @Optional()
    private readonly notificationRealtimeBus?: NotificationRealtimeBusService,
  ) {}

  async emitOrderUpdated(
    recipientIds: Array<string | null | undefined>,
    payload: {
      kind: 'STANDARD' | 'CUSTOM';
      orderId: string;
      status?: string | null;
      progressStage?: string | null;
    },
  ): Promise<void> {
    const event =
      payload.kind === 'CUSTOM' ? 'custom-order.updated' : 'order.updated';
    const uniqueIds = Array.from(
      new Set(
        recipientIds
          .map((id) => (typeof id === 'string' ? id.trim() : ''))
          .filter((id) => id.length > 0),
      ),
    );
    if (uniqueIds.length === 0) {
      return;
    }
    const realtimePayload = {
      type: event,
      kind: payload.kind,
      orderId: payload.orderId,
      status: payload.status ?? null,
      progressStage: payload.progressStage ?? null,
      ts: Date.now(),
    };
    for (const recipientId of uniqueIds) {
      try {
        const emitted = await this.notificationRealtimeBus?.publishOrEmit({
          event,
          room: `USER:${recipientId}`,
          payload: realtimePayload,
        });
        if (!emitted) {
          await this.events.emitAuthorized(`USER:${recipientId}`, event, realtimePayload);
        }
      } catch (error) {
        this.logger.warn(
          `Failed to emit ${event} for ${recipientId}: ${error}`,
        );
      }
    }
  }

  private mapActorDisplay(rawActor: any) {
    const actor = presentableNotificationActor(rawActor);
    if (!actor) return null;
    return {
      id: actor.id,
      username: actor.username,
      firstName: actor.brand
        ? publicMessagingName(actor, 'Brand')
        : resolveRequiredProfileField(actor, 'firstName'),
      lastName: actor.brand
        ? ''
        : resolveRequiredProfileField(actor, 'lastName'),
      profileImage: resolveProfileImage(actor).url,
    };
  }

  private validateAndSanitizePayload(
    type: NotificationType,
    payload: any,
  ): any {
    const config = this.registry.getConfig(type);
    if (!config) return payload; // No validation for unknown types

    const { error, value } = config.schema.validate(payload, {
      stripUnknown: true,
    });
    if (error) {
      this.logger.warn(
        `Invalid payload for notification type ${type}:`,
        error.details,
      );
      throw new Error(`Invalid payload for notification type ${type}`);
    }
    return value;
  }

  private sanitizeTargetUrl(url: unknown): string | undefined {
    if (!url || typeof url !== 'string') return undefined;
    try {
      const hasScheme = /^(https?:)?\/\//i.test(url);
      if (hasScheme) return undefined;
    } catch {}
    const cleaned = url.startsWith('/') ? url : `/${url}`;
    const allowed = [
      '/',
      '/collections/',
      '/profile/',
      '/brands/',
      '/posts/',
      '/products/',
      '/orders',
      '/custom-orders',
      '/admin/custom-orders',
      '/admin/finance',
      '/admin/messaging',
      '/admin/monitoring',
      '/admin/alerts',
      '/patches',
      '/settings',
      '/settings/collections',
      '/studio/',
    ];
    if (allowed.some((p) => cleaned === p || cleaned.startsWith(p))) {
      return cleaned;
    }
    return undefined;
  }

  private resolveWebAppBaseUrl(): string {
    return resolveConfiguredWebAppBaseUrl();
  }

  private toAbsoluteWebAppUrl(path?: string): string | undefined {
    if (!path) return undefined;
    return `${this.resolveWebAppBaseUrl()}${path}`;
  }

  private formatMessage(n: any) {
    try {
      const config = this.registry.getConfig(n.type);
      if (config) {
        const text = config.formatter(withPresentableActor(n));
        return typeof text === 'string' ? tidyNoticeEnding(text) : text;
      }
      return 'You have a new notification';
    } catch (error) {
      this.logger.warn(`Error formatting notification message: ${error}`);
      return 'You have a new notification';
    }
  }

  async list(
    recipientId: string,
    q: { cursor?: string; limit?: number; type?: string },
  ) {
    const take = Math.min(Math.max(q.limit ?? 20, 1), 50);
    const cursorDate = q.cursor ? new Date(q.cursor) : undefined;
    const where: any = {
      recipientId,
      ...(q.type ? { type: q.type as NotificationType } : {}),
    };
    if (cursorDate) {
      where.createdAt = { lt: cursorDate };
    }
    const items = await this.prisma.notification.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: take + 1,
      include: {
        actor: {
          select: NOTIFICATION_ACTOR_SELECT,
        },
      },
    });
    const hasNextPage = items.length > take;
    const sliced = hasNextPage ? items.slice(0, -1) : items;

    const data = sliced.map((notification) => this.toNotificationItem(notification));

    return {
      items: data,
      hasNextPage,
      endCursor: data.length
        ? data[data.length - 1].createdAt.toISOString()
        : null,
    };
  }

  async getMine(recipientId: string, id: string) {
    const notification = await this.prisma.notification.findFirst({
      where: { id, recipientId },
      include: { actor: { select: NOTIFICATION_ACTOR_SELECT } },
    });
    if (!notification) throw new NotFoundException('Notification not found');
    return this.toNotificationItem(notification);
  }

  private withoutPrivateBuyerContact(
    type: NotificationType,
    payload: Record<string, any> | null,
  ): Record<string, any> | null {
    if (
      type !== NotificationType.CUSTOM_ORDER_REVIEW_REQUIRED ||
      !payload ||
      !('buyerEmail' in payload)
    ) {
      return payload;
    }
    return { ...payload, buyerEmail: null };
  }

  private toNotificationItem(n: Prisma.NotificationGetPayload<{
    include: { actor: { select: typeof NOTIFICATION_ACTOR_SELECT } };
  }>) {
    const payload = this.withoutPrivateBuyerContact(
      n.type,
      n.payload as Record<string, any> | null,
    );

    const target = this.extractTarget(n.type, payload);
    const subTargetId = payload?.subTargetId || payload?.commentId || null;
    const targetUrl = this.sanitizeTargetUrl(payload?.targetUrl);

    return {
      id: n.id,
      type: n.type,
      version: 2 as const, // All responses now use v2 structured format
      createdAt: n.createdAt,
      isRead: n.isRead,
      actor: this.mapActorDisplay(n.actor),
      message: this.formatMessage(n),
      target,
      subTargetId,
      targetUrl,
      payload, // Include raw payload for backward compatibility
    };
  }

  private extractTarget(
    type: NotificationType,
    payload: Record<string, any> | null,
  ): NotificationTarget | null {
    if (!payload) return null;

    if (payload.target?.type && payload.target?.id) {
      const catalogTarget = normalizeCatalogTarget({
        targetType: payload.target.type,
        targetId: payload.target.id,
        legacyCollectionId: payload.target.legacyCollectionId,
        collectionId: payload.target.collectionId,
      });
      if (catalogTarget) {
        return {
          type: catalogTarget.targetType,
          id: catalogTarget.targetId,
          preview: payload.target.preview,
        };
      }
      return {
        type: payload.target.type,
        id: payload.target.id,
        preview: payload.target.preview,
      };
    }

    const explicitCatalogTarget = normalizeCatalogTarget({
      targetType: payload.targetType ?? payload.entityType,
      targetId: payload.targetId,
      designId: payload.designId,
      productId: payload.productId,
      collectionId: payload.collectionId,
      legacyCollectionId: payload.legacyCollectionId,
    });
    if (explicitCatalogTarget) {
      return {
        type: explicitCatalogTarget.targetType,
        id: explicitCatalogTarget.targetId,
        preview:
          payload.designTitle ||
          payload.collectionName ||
          payload.collectionTitle ||
          payload.productName,
      };
    }

    if (payload.collectionId) {
      return {
        type: 'COLLECTION',
        id: payload.collectionId,
        preview: payload.collectionName || payload.collectionTitle,
      };
    }

    if (payload.postId) {
      return { type: 'POST', id: payload.postId };
    }

    if (payload.productId) {
      return {
        type: 'PRODUCT',
        id: payload.productId,
        preview: payload.productName,
      };
    }

    const url = payload.targetUrl as string | undefined;
    if (url) {
      const designMatch = url.match(/\/designs\/([a-f0-9-]+)/);
      if (designMatch) {
        return { type: 'DESIGN', id: designMatch[1] };
      }
      const collectionMatch = url.match(/\/collections\/([a-f0-9-]+)/);
      if (collectionMatch) {
        return { type: 'COLLECTION', id: collectionMatch[1] };
      }
      const productMatch = url.match(/\/products\/([a-f0-9-]+)/);
      if (productMatch) {
        return { type: 'PRODUCT', id: productMatch[1] };
      }
      const brandsMatch = url.match(/\/brands\/([a-f0-9-]+)/);
      if (brandsMatch) {
        return { type: 'USER', id: brandsMatch[1] };
      }
      const profileMatch = url.match(/\/profile\/([a-f0-9-]+)/);
      if (profileMatch) {
        return { type: 'USER', id: profileMatch[1] };
      }
    }

    return null;
  }

  async unreadCount(recipientId: string) {
    const cacheKey = `unread_count:${recipientId}`;
    let count = await this.cacheManager.get<number>(cacheKey);

    if (count === undefined) {
      count = await this.prisma.notification.count({
        where: { recipientId, isRead: false },
      });
      await this.cacheManager.set(cacheKey, count, 300000); // Cache for 5 minutes
    }

    return { count };
  }

  async markRead(recipientId: string, id: string) {
    const notification = await this.prisma.notification.findFirst({
      where: { id, recipientId },
      select: { id: true, isRead: true },
    });

    if (!notification) {
      const exists = await this.prisma.notification.findUnique({
        where: { id },
        select: { id: true },
      });
      if (!exists) throw new NotFoundException('Notification not found');
      throw new ForbiddenException('Cannot modify this notification');
    }

    if (notification.isRead) {
      return { success: true, alreadyRead: true };
    }

    await this.prisma.notification.update({
      where: { id },
      data: { isRead: true },
    });

    await this.cacheManager.del(`unread_count:${recipientId}`);
    return { success: true, alreadyRead: false };
  }

  async markAllRead(recipientId: string) {
    const res = await this.prisma.notification.updateMany({
      where: { recipientId, isRead: false },
      data: { isRead: true },
    });
    await this.cacheManager.del(`unread_count:${recipientId}`);
    return { success: true, count: res.count };
  }

  async remove(recipientId: string, id: string) {
    const notification = await this.prisma.notification.findFirst({
      where: { id, recipientId },
      select: { id: true, isRead: true },
    });

    if (!notification) {
      const exists = await this.prisma.notification.findUnique({
        where: { id },
        select: { id: true },
      });
      if (!exists) throw new NotFoundException('Notification not found');
      throw new ForbiddenException('Cannot modify this notification');
    }

    await this.prisma.notification.delete({ where: { id } });
    await this.cacheManager.del(`unread_count:${recipientId}`);

    const payload = {
      id,
      unreadDelta: notification.isRead ? 0 : -1,
      ts: Date.now(),
    };

    try {
      const emitted = await this.notificationRealtimeBus?.publishOrEmit({
        event: 'notification.deleted',
        room: `USER:${recipientId}`,
        payload,
      });
      if (!emitted) {
        await this.events.emitAuthorized(`USER:${recipientId}`, 'notification.deleted', payload);
      }
    } catch {
      // Ignore realtime emit errors for deletion path.
    }

    return { success: true, id };
  }

  async getSettings(userId: string): Promise<NotificationSettings> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { notificationSettings: true },
    });

    return this.normalizeSettings(user?.notificationSettings);
  }

  private normalizeSettings(value: unknown): NotificationSettings {
    if (!value) {
      return DEFAULT_NOTIFICATION_SETTINGS;
    }

    const raw = (value as any) ?? {};
    const legacyEngagement = raw.engagement ?? {};

    return {
      ...DEFAULT_NOTIFICATION_SETTINGS,
      ...raw,
      security: {
        ...DEFAULT_NOTIFICATION_SETTINGS.security,
        ...(raw.security ?? {}),
        logout:
          raw.security?.logout ??
          raw.security?.login ??
          DEFAULT_NOTIFICATION_SETTINGS.security.logout,
      },
      push: this.mergePushSettings(raw.push),
      social: {
        ...DEFAULT_NOTIFICATION_SETTINGS.social,
        ...(raw.social ?? {}),
        threads:
          raw.social?.threads ??
          legacyEngagement.threads ??
          DEFAULT_NOTIFICATION_SETTINGS.social.threads,
        patches:
          raw.social?.patches ??
          legacyEngagement.patches ??
          DEFAULT_NOTIFICATION_SETTINGS.social.patches,
      },
      comments: {
        ...DEFAULT_NOTIFICATION_SETTINGS.comments,
        ...(raw.comments ?? {}),
        enabled:
          raw.comments?.enabled ??
          raw.social?.comments ??
          legacyEngagement.comments ??
          DEFAULT_NOTIFICATION_SETTINGS.comments.enabled,
      },
      tags: {
        ...DEFAULT_NOTIFICATION_SETTINGS.tags,
        ...(raw.tags ?? {}),
        mentions:
          raw.tags?.mentions ??
          legacyEngagement.tags ??
          DEFAULT_NOTIFICATION_SETTINGS.tags.mentions,
      },
      collections: {
        ...DEFAULT_NOTIFICATION_SETTINGS.collections,
        ...(raw.collections ?? {}),
      },
      brand: {
        ...DEFAULT_NOTIFICATION_SETTINGS.brand,
        ...(raw.brand ?? {}),
      },
      orders: {
        ...DEFAULT_NOTIFICATION_SETTINGS.orders,
        ...(raw.orders ?? {}),
        placed:
          raw.orders?.placed ??
          raw.orders?.updates ??
          DEFAULT_NOTIFICATION_SETTINGS.orders.placed,
        statusChanges:
          raw.orders?.statusChanges ??
          raw.orders?.updates ??
          DEFAULT_NOTIFICATION_SETTINGS.orders.statusChanges,
      },
      reviews: {
        ...DEFAULT_NOTIFICATION_SETTINGS.reviews,
        ...(raw.reviews ?? {}),
      },
      fit: {
        ...DEFAULT_NOTIFICATION_SETTINGS.fit,
        ...(raw.fit ?? {}),
      },
      messaging: {
        ...DEFAULT_NOTIFICATION_SETTINGS.messaging,
        ...(raw.messaging ?? {}),
      },
    };
  }

  async updateSettings(userId: string, settings: NotificationSettingsPatch) {
    const patch = this.sanitizeSettingsPatch(settings);
    if (Object.keys(patch).length === 0) return this.getSettings(userId);
    return this.prisma.$transaction(async tx => {
      const rows = await tx.$queryRaw<Array<{ notificationSettings: Prisma.JsonValue }>>(Prisma.sql`
        SELECT "notificationSettings" FROM "User" WHERE "_id" = ${userId}::uuid FOR UPDATE
      `);
      if (!rows[0]) throw new NotFoundException('Account not found');
      const current = this.normalizeSettings(rows[0].notificationSettings);
      const updated = { ...current };
      for (const section of Object.keys(patch) as Array<keyof NotificationSettingsPatch>) {
        Object.assign(updated, { [section]: { ...current[section], ...patch[section] } });
      }
      await tx.user.update({ where: { id: userId }, data: { notificationSettings: updated as unknown as Prisma.InputJsonValue } });
      return updated;
    });
  }

  private sanitizeSettingsPatch(
    settings: NotificationSettingsPatch,
  ): NotificationSettingsPatch {
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
      return {};
    }

    const sanitized: NotificationSettingsPatch = {};
    const defaults = DEFAULT_NOTIFICATION_SETTINGS as unknown as Record<
      string,
      Record<string, boolean | string | null>
    >;
    const incoming = settings as Record<string, unknown>;

    for (const [sectionKey, sectionDefaults] of Object.entries(defaults)) {
      const sectionPatch = incoming[sectionKey];
      if (
        !sectionPatch ||
        typeof sectionPatch !== 'object' ||
        Array.isArray(sectionPatch)
      ) {
        continue;
      }

      const sanitizedSection: Record<string, boolean | string | null> = {};
      for (const settingKey of Object.keys(sectionDefaults)) {
        const nextValue = (sectionPatch as Record<string, unknown>)[settingKey];

        if (
          sectionKey === 'push' &&
          (settingKey === 'quietHoursStart' || settingKey === 'quietHoursEnd')
        ) {
          const quietHour = this.sanitizeQuietHourPatchValue(nextValue);
          if (quietHour !== undefined) {
            sanitizedSection[settingKey] = quietHour;
          }
          continue;
        }

        if (
          typeof sectionDefaults[settingKey] === 'boolean' &&
          typeof nextValue === 'boolean'
        ) {
          sanitizedSection[settingKey] = nextValue;
        }
      }

      if (Object.keys(sanitizedSection).length > 0) {
        (sanitized as Record<string, unknown>)[sectionKey] = sanitizedSection;
      }
    }

    return sanitized;
  }

  private mergePushSettings(rawPush: unknown): NotificationSettings['push'] {
    const defaults = DEFAULT_NOTIFICATION_SETTINGS.push;

    if (!rawPush || typeof rawPush !== 'object' || Array.isArray(rawPush)) {
      return { ...defaults };
    }

    const incoming = rawPush as Record<string, unknown>;

    return {
      enabled:
        typeof incoming.enabled === 'boolean'
          ? incoming.enabled
          : defaults.enabled,
      sound:
        typeof incoming.sound === 'boolean' ? incoming.sound : defaults.sound,
      vibration:
        typeof incoming.vibration === 'boolean'
          ? incoming.vibration
          : defaults.vibration,
      showPreview:
        typeof incoming.showPreview === 'boolean'
          ? incoming.showPreview
          : defaults.showPreview,
      quietHoursEnabled:
        typeof incoming.quietHoursEnabled === 'boolean'
          ? incoming.quietHoursEnabled
          : defaults.quietHoursEnabled,
      quietHoursStart: this.normalizeQuietHourForStoredSettings(
        incoming.quietHoursStart,
      ),
      quietHoursEnd: this.normalizeQuietHourForStoredSettings(
        incoming.quietHoursEnd,
      ),
    };
  }

  private sanitizeQuietHourPatchValue(
    value: unknown,
  ): string | null | undefined {
    if (value === null) {
      return null;
    }

    if (typeof value !== 'string') {
      return undefined;
    }

    const trimmed = value.trim();
    return this.isValidQuietHour(trimmed) ? trimmed : undefined;
  }

  private normalizeQuietHourForStoredSettings(value: unknown): string | null {
    if (value === null) {
      return null;
    }

    if (typeof value !== 'string') {
      return null;
    }

    const trimmed = value.trim();
    return this.isValidQuietHour(trimmed) ? trimmed : null;
  }

  private isValidQuietHour(value: string): boolean {
    return /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
  }

  private parseQuietHourToMinutes(value: string | null): number | null {
    if (!value || !this.isValidQuietHour(value)) {
      return null;
    }

    const [hours, minutes] = value.split(':').map(Number);
    return hours * 60 + minutes;
  }

  isPushGloballyEnabled(settings: NotificationSettings): boolean {
    return settings.push.enabled;
  }

  isWithinQuietHours(
    settings: NotificationSettings,
    date: Date = new Date(),
  ): boolean {
    const push = settings.push;
    if (
      !push.quietHoursEnabled ||
      !push.quietHoursStart ||
      !push.quietHoursEnd
    ) {
      return false;
    }

    const start = this.parseQuietHourToMinutes(push.quietHoursStart);
    const end = this.parseQuietHourToMinutes(push.quietHoursEnd);

    if (start === null || end === null) {
      return false;
    }

    if (start === end) {
      return true;
    }

    const current = date.getUTCHours() * 60 + date.getUTCMinutes();
    if (start < end) {
      return current >= start && current < end;
    }

    return current >= start || current < end;
  }

  isPushAllowedForType(
    type: NotificationType,
    settings: NotificationSettings,
    date: Date = new Date(),
  ): boolean {
    return (
      this.isPushGloballyEnabled(settings) &&
      !this.isWithinQuietHours(settings, date) &&
      this.isNotificationEnabled(type, settings)
    );
  }

  private getAllEmailScenarioKeys(): string[] {
    const fromRegistry = this.registry
      .getAllTypes()
      .map((type) => getEmailScenarioKey(type, null));
    return Array.from(
      new Set([
        ...fromRegistry,
        ...getCriticalEmailScenarios(),
        ...EXTRA_EMAIL_SCENARIO_KEYS,
      ]),
    );
  }

  async canSendScenarioEmail(
    userId: string,
    scenarioKey: string,
  ): Promise<boolean> {
    return this.isEmailAllowedForScenario(userId, scenarioKey);
  }

  private normalizeEmail(email: string): string {
    return email.trim().toLowerCase();
  }

  private hashValue(value: string): string {
    return createHash('sha256').update(value).digest('hex');
  }

  private maskEmailForLogs(email: string): string {
    const normalized = this.normalizeEmail(email);
    const [localPart, domainPart] = normalized.split('@');
    if (!domainPart) {
      return normalized;
    }

    if (localPart.length <= 2) {
      return `${localPart.slice(0, 1)}*@${domainPart}`;
    }

    return `${localPart.slice(0, 2)}***@${domainPart}`;
  }

  private toRecord(
    value: Prisma.JsonValue | null | undefined,
  ): Record<string, unknown> | null {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return null;
    }
    return value as Record<string, unknown>;
  }

  private stableJson(value: unknown): unknown {
    if (Array.isArray(value)) {
      return value.map((entry) => this.stableJson(entry));
    }
    if (value && typeof value === 'object') {
      const sortedEntries = Object.entries(value as Record<string, unknown>)
        .filter(([, entry]) => entry !== undefined)
        .sort(([a], [b]) => a.localeCompare(b));
      return sortedEntries.reduce<Record<string, unknown>>(
        (acc, [key, entry]) => {
          acc[key] = this.stableJson(entry);
          return acc;
        },
        {},
      );
    }
    return value;
  }

  private buildSemanticFingerprint(
    type: NotificationType,
    payload: Record<string, unknown> | null | undefined,
    target: NotificationTarget | null,
  ): string {
    const source = payload ?? {};
    const summary: Record<string, unknown> = {};
    const keys = [
      'collectionId',
      'collectionTitle',
      'postId',
      'productId',
      'orderId',
      'commentId',
      'parentId',
      'threadId',
      'sourceId',
      'targetUrl',
      'status',
      'message',
    ];

    for (const key of keys) {
      const value = source[key];
      if (value === undefined || value === null || value === '') {
        continue;
      }
      summary[key] = value;
    }

    const nestedTarget = source.target;
    if (
      nestedTarget &&
      typeof nestedTarget === 'object' &&
      !Array.isArray(nestedTarget)
    ) {
      const targetRecord = nestedTarget as Record<string, unknown>;
      if (
        typeof targetRecord.type === 'string' &&
        typeof targetRecord.id === 'string'
      ) {
        summary.target = {
          type: targetRecord.type,
          id: targetRecord.id,
        };
      }
    }

    const canonical = this.stableJson({
      type,
      target: target ? { type: target.type, id: target.id } : null,
      payload: summary,
    });

    return JSON.stringify(canonical);
  }

  private async isEmailAllowedForScenario(
    userId: string,
    scenarioKey: string,
    tx?: Prisma.TransactionClient,
  ): Promise<boolean> {
    const client = tx ?? this.prisma;
    const [profile, override] = await Promise.all([
      client.userEmailPreference.findUnique({
        where: { userId },
        select: { globalEnabled: true, securityCriticalEnabled: true },
      }),
      client.userEmailScenarioPreference.findUnique({
        where: { userId_scenarioKey: { userId, scenarioKey } },
        select: { enabled: true },
      }),
    ]);

    const scenarioEnabled =
      override?.enabled ?? isEmailScenarioEnabledByDefault(scenarioKey);
    if (!scenarioEnabled) {
      return false;
    }

    if (isEmailScenarioCritical(scenarioKey)) {
      return profile?.securityCriticalEnabled ?? true;
    }

    return profile?.globalEnabled ?? true;
  }

  async getEmailSettings(userId: string, tx?: Prisma.TransactionClient): Promise<EmailSettingsResponse> {
    const client = tx ?? this.prisma;
    const [profile, overrides] = await Promise.all([
      client.userEmailPreference.findUnique({
        where: { userId },
        select: {
          globalEnabled: true,
          securityCriticalEnabled: true,
        },
      }),
      client.userEmailScenarioPreference.findMany({
        where: { userId },
        select: { scenarioKey: true, enabled: true },
      }),
    ]);

    const scenarios: Record<string, boolean> = {};
    for (const key of this.getAllEmailScenarioKeys()) {
      scenarios[key] = isEmailScenarioEnabledByDefault(key);
    }
    for (const override of overrides) {
      scenarios[override.scenarioKey] = override.enabled;
    }

    return {
      globalEnabled: profile?.globalEnabled ?? true,
      securityCriticalEnabled: profile?.securityCriticalEnabled ?? true,
      scenarios,
      securityCriticalScenarios: getCriticalEmailScenarios(),
    };
  }

  async resetEmailSettings(userId: string): Promise<EmailSettingsResponse> {
    await this.prisma.$transaction(async tx => {
      await lockSecurityAccount(tx, userId);
      await tx.userEmailScenarioPreference.deleteMany({ where: { userId } });
      await tx.userEmailPreference.deleteMany({ where: { userId } });
    });

    return this.getEmailSettings(userId);
  }

  async updateEmailSettings(
    userId: string,
    payload: UpdateEmailSettingsPayload,
    principal?: { sid: string; authVersion: number },
  ): Promise<EmailSettingsResponse> {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload) ||
        (payload.globalEnabled !== undefined && typeof payload.globalEnabled !== 'boolean') ||
        (payload.securityCriticalEnabled !== undefined && typeof payload.securityCriticalEnabled !== 'boolean') ||
        (payload.scenarios !== undefined && (!payload.scenarios || typeof payload.scenarios !== 'object' || Array.isArray(payload.scenarios)))) {
      throw new BadRequestException('Invalid email settings payload');
    }
    const allowed = new Set(this.getAllEmailScenarioKeys());
    const scenarioPatch = payload.scenarios ?? {};
    for (const [key, value] of Object.entries(scenarioPatch)) {
      if (!allowed.has(key) || typeof value !== 'boolean') throw new BadRequestException('Invalid email scenario preference');
    }
    const critical = new Set(getCriticalEmailScenarios());
    // Explicitly requesting a disabled security alert always needs fresh proof;
    // a stale snapshot cannot turn an idempotent patch into a downgrade.
    const requiresStepUp = payload.securityCriticalEnabled === false ||
      Object.entries(scenarioPatch).some(([key, value]) => critical.has(key) && value === false);
    let verifiedHash: string | null = null;
    if (requiresStepUp) {
      if (payload.complianceAcknowledged !== true || typeof payload.stepUpPassword !== 'string' ||
          payload.stepUpPassword.length < 8 || !principal ||
          typeof principal.sid !== 'string' || !Number.isSafeInteger(principal.authVersion)) {
        throw new ForbiddenException('Password and acknowledgement are required for security email changes');
      }
      const user = await this.prisma.user.findUnique({where:{id:userId},select:{
        password:true,passwordCredentialStatus:true,authVersion:true,status:true,
      }});
      if (!user?.password || user.passwordCredentialStatus !== PasswordCredentialStatus.ENABLED ||
          user.authVersion !== principal.authVersion || user.status !== UserStatus.ACTIVE ||
          !(await argon2.verify(user.password, payload.stepUpPassword).catch(() => false))) {
        throw new ForbiddenException('Step-up authentication failed');
      }
      verifiedHash = user.password;
    }
    await this.prisma.$transaction(async tx => {
      await lockSecurityAccount(tx, userId);
      if (requiresStepUp) {
        const at = new Date();
        const currentAuthority = await tx.user.findFirst({where:{
          id:userId, password:verifiedHash, passwordCredentialStatus:PasswordCredentialStatus.ENABLED,
          authVersion:principal!.authVersion,status:UserStatus.ACTIVE,
          refreshTokens:{some:{
            id:principal!.sid,sessionVersion:1,issuedAuthVersion:principal!.authVersion,
            riskState:{not:'REVOKED'},expiresAt:{gt:at},
            OR:[{parentSessionId:null},{parentSession:{
              userId,sessionVersion:1,issuedAuthVersion:principal!.authVersion,
              riskState:{not:'REVOKED'},expiresAt:{gt:at},
            }}],
          }},
        },select:{id:true}});
        if (!currentAuthority) throw new ForbiddenException('Account changed. Confirm again before updating security alerts');
      }
      const current = await this.getEmailSettings(userId, tx);
      const flags: Prisma.UserEmailPreferenceUncheckedUpdateInput = {};
      if (typeof payload.globalEnabled === 'boolean') flags.globalEnabled = payload.globalEnabled;
      if (typeof payload.securityCriticalEnabled === 'boolean') flags.securityCriticalEnabled = payload.securityCriticalEnabled;
      if (Object.keys(flags).length) await tx.userEmailPreference.upsert({
        where:{userId},
        create:{userId,globalEnabled:payload.globalEnabled ?? true,securityCriticalEnabled:payload.securityCriticalEnabled ?? true},
        update:flags,
      });
      const auditEntries: Prisma.UserEmailPreferenceAuditCreateManyInput[] = [];
      if (typeof payload.securityCriticalEnabled === 'boolean' && current.securityCriticalEnabled !== payload.securityCriticalEnabled) {
        auditEntries.push({userId,changedById:userId,scenarioKey:'securityCriticalEnabled',previousValue:current.securityCriticalEnabled,
          newValue:payload.securityCriticalEnabled,complianceAcknowledged:payload.complianceAcknowledged === true,stepUpMethod:requiresStepUp?'PASSWORD':null});
      }
      for (const [scenarioKey, enabled] of Object.entries(scenarioPatch)) {
        await tx.userEmailScenarioPreference.upsert({
          where:{userId_scenarioKey:{userId,scenarioKey}},create:{userId,scenarioKey,enabled},update:{enabled},
        });
        if (current.scenarios[scenarioKey] !== enabled) auditEntries.push({
          userId,changedById:userId,scenarioKey,previousValue:current.scenarios[scenarioKey],
          newValue:enabled,complianceAcknowledged:payload.complianceAcknowledged === true,stepUpMethod:requiresStepUp?'PASSWORD':null,
        });
      }
      if (auditEntries.length) await tx.userEmailPreferenceAudit.createMany({data:auditEntries});
    });
    return this.getEmailSettings(userId);
  }

  async handleEmailWebhook(
    provider: string,
    signature: string | undefined,
    payload: Record<string, unknown> | null,
    authorizationHeader?: string,
  ): Promise<{ accepted: boolean; duplicate?: boolean }> {
    const expectedAuth = resolveEmailWebhookAuth(this.config, provider);
    const signatureValid =
      !!expectedAuth.sharedSecret && signature === expectedAuth.sharedSecret;
    const parsedBasicAuth = parseBasicAuthHeader(authorizationHeader);
    const basicAuthValid =
      !!expectedAuth.basicUser &&
      !!expectedAuth.basicPass &&
      parsedBasicAuth?.username === expectedAuth.basicUser &&
      parsedBasicAuth?.password === expectedAuth.basicPass;
    const authValid = signatureValid || basicAuthValid;
    const payloadData =
      payload?.data && typeof payload.data === 'object'
        ? (payload.data as Record<string, unknown>)
        : null;
    const eventType = String(
      payload?.eventType ?? payload?.event ?? payload?.type ?? 'unknown',
    );
    const providerEventIdRaw = String(
      payload?.eventId ??
        payload?.id ??
        payload?.messageId ??
        payloadData?.id ??
        payloadData?.email_id ??
        this.hashValue(JSON.stringify(payload ?? {})),
    );

    this.logger.log(
      `Email webhook received provider=${provider} event=${eventType} eventId=${providerEventIdRaw} signatureAuth=${signatureValid ? 'pass' : 'fail'} basicAuth=${basicAuthValid ? 'pass' : 'fail'}`,
    );

    if (!authValid) {
      this.logger.warn(
        `Email webhook rejected due to invalid authentication provider=${provider} event=${eventType} eventId=${providerEventIdRaw}`,
      );
      throw new ForbiddenException('Invalid email webhook authentication');
    }

    try {
      await this.prisma.emailWebhookEvent.create({
        data: {
          provider,
          eventType,
          providerEventId: providerEventIdRaw,
          signatureValid: authValid,
          payloadJson: (payload ?? null) as Prisma.InputJsonValue,
        },
      });
    } catch (error: any) {
      if (error?.code === 'P2002') {
        this.logger.debug(
          `Duplicate email webhook ignored provider=${provider} eventId=${providerEventIdRaw}`,
        );
        return { accepted: true, duplicate: true };
      }
      throw error;
    }

    const recipientEmail =
      typeof payload?.recipientEmail === 'string'
        ? payload.recipientEmail
        : typeof payload?.recipient === 'string'
          ? payload.recipient
          : typeof payload?.email === 'string'
            ? payload.email
            : typeof payloadData?.recipientEmail === 'string'
              ? payloadData.recipientEmail
              : typeof payloadData?.recipient === 'string'
                ? payloadData.recipient
                : typeof payloadData?.email === 'string'
                  ? payloadData.email
                  : typeof payloadData?.to === 'string'
                    ? payloadData.to
                    : Array.isArray(payloadData?.to) &&
                        typeof payloadData.to[0] === 'string'
                      ? payloadData.to[0]
                      : null;

    const normalizedEventType = eventType.toLowerCase();
    if (
      recipientEmail &&
      (normalizedEventType.includes('bounce') ||
        normalizedEventType.includes('complaint') ||
        normalizedEventType.includes('spam'))
    ) {
      const reason =
        normalizedEventType.includes('complaint') ||
        normalizedEventType.includes('spam')
          ? EmailSuppressionReason.COMPLAINT
          : EmailSuppressionReason.BOUNCE;
      const recipientEmailHash = this.hashValue(
        this.normalizeEmail(recipientEmail),
      );

      await this.prisma.emailSuppression.upsert({
        where: { recipientEmailHash },
        create: {
          recipientEmailHash,
          reason,
          source: provider,
        },
        update: {
          reason,
          source: provider,
        },
      });

      this.logger.warn(
        `Recipient suppressed from email delivery provider=${provider} event=${eventType} recipient=${this.maskEmailForLogs(recipientEmail)} reason=${reason}`,
      );
    }

    await this.prisma.emailWebhookEvent.update({
      where: {
        provider_providerEventId: {
          provider,
          providerEventId: providerEventIdRaw,
        },
      },
      data: {
        processedAt: new Date(),
      },
    });

    this.logger.debug(
      `Email webhook processed provider=${provider} event=${eventType} eventId=${providerEventIdRaw}`,
    );

    return { accepted: true };
  }

  private isNotificationEnabled(
    type: NotificationType,
    settings: NotificationSettings,
  ): boolean {
    switch (type) {
      case NotificationType.LOGIN:
        return settings.security.login;
      case NotificationType.LOGOUT:
      case NotificationType.LOGOUT_ALL:
        return settings.security.logout;
      case NotificationType.THREAD:
        return settings.social.threads;
      case NotificationType.COMMENT:
        return settings.comments.enabled;
      case NotificationType.FOLLOW:
        return settings.social.follows;
      case NotificationType.FOLLOWED_BRAND_LAUNCH:
        return settings.collections.followedBrandLaunches;
      case NotificationType.PATCH:
        return settings.social.patches;
      case 'TAG_MENTION' as NotificationType:
        return settings.tags.mentions;
      case NotificationType.COLLECTION_UPLOAD:
      case NotificationType.PRODUCT_UPLOAD:
      case NotificationType.COLLECTION_DELETED:
      case NotificationType.CONTENT_SUBMITTED_FOR_REVIEW:
      case NotificationType.CONTENT_REVIEW_APPROVED:
      case NotificationType.CONTENT_REVIEW_REJECTED:
      case NotificationType.CONTENT_CHANGES_REQUESTED:
      case NotificationType.CONTENT_RESUBMITTED:
      case NotificationType.CONTENT_PUBLISHED:
      case NotificationType.CONTENT_REVIEW_FAILED:
      case NotificationType.CONTENT_PUBLISH_FAILED:
      case NotificationType.ITEM_FEATURED:
      case NotificationType.FEATURED_AUTO_REMOVED:
      case NotificationType.WISHLIST_PRODUCT_UNAVAILABLE:
      case NotificationType.WISHLIST_PRODUCT_AVAILABLE:
        return settings.collections.lifecycle;
      case NotificationType.PRIVATE_ACCESS_REQUESTED:
      case NotificationType.PRIVATE_ACCESS_APPROVED:
      case NotificationType.PRIVATE_ACCESS_REJECTED:
      case NotificationType.PRIVATE_ACCESS_REVOKED:
        return settings.collections.access;
      case NotificationType.BRAND_PATCH_REQUEST:
      case NotificationType.BRAND_PATCH_ACCEPTED:
      case NotificationType.BRAND_PATCH_REJECTED:
        return settings.brand.patchRequests;
      case NotificationType.CONTRIBUTION_REQUEST:
      case NotificationType.CONTRIBUTION_ACCEPTED:
      case NotificationType.CONTRIBUTION_REJECTED:
        return settings.brand.contributions;
      case NotificationType.VERIFICATION_SUBMITTED:
      case NotificationType.VERIFICATION_IN_REVIEW:
      case NotificationType.VERIFICATION_INFO_REQUESTED:
      case NotificationType.VERIFICATION_INFO_RESUBMITTED:
      case NotificationType.VERIFICATION_APPROVED:
      case NotificationType.VERIFICATION_REJECTED:
      case NotificationType.VERIFICATION_CANCELLED:
      case NotificationType.VERIFICATION_CANCELLED_ADMIN:
      case NotificationType.VERIFICATION_COOLDOWN_EXPIRED:
      case NotificationType.VERIFICATION_NUDGE:
      case NotificationType.VERIFICATION_SLA_WARNING:
      case NotificationType.VERIFICATION_SLA_BREACH:
      case NotificationType.VERIFICATION_REVIEW_DELAYED:
        return settings.brand.verificationPrompts;
      case NotificationType.ORDER_PLACED:
        return settings.orders.placed;
      case NotificationType.PAYMENT_STATUS_UPDATED:
      case NotificationType.ORDER_STATUS_UPDATED:
        return settings.orders.statusChanges;
      case 'BAG_ITEM_ADDED' as NotificationType:
        return settings.orders.placed;
      case 'BAG_CHECKOUT_REMINDER' as NotificationType:
        return settings.orders.statusChanges;
      case NotificationType.REVIEW_REMINDER:
        return settings.reviews.reminders;
      case NotificationType.REVIEW_REPLY_RECEIVED:
        return settings.reviews.replies;
      case NotificationType.REVIEW_HIDDEN_BY_ADMIN:
        return settings.reviews.moderation;
      case 'SIZE_FIT_UPDATE_REMINDER' as NotificationType:
        return settings.fit.reminders;
      case 'SIZE_FIT_SHARED' as NotificationType:
      case 'SIZE_FIT_SHARE_REQUEST' as NotificationType:
      case 'SIZE_FIT_RESHARED' as NotificationType:
        return settings.fit.shares;
      case 'SIZE_FIT_SHARE_APPROVED' as NotificationType:
      case 'SIZE_FIT_SHARE_REJECTED' as NotificationType:
        return settings.fit.approvals;
      case NotificationType.MESSAGE_RECEIVED:
        return settings.messaging.newMessages;
      case NotificationType.MESSAGE_UNREAD_REMINDER:
        return settings.messaging.reminders;
      case NotificationType.MESSAGE_MODERATED:
      case NotificationType.MESSAGE_THREAD_REOPENED:
        return true;
      case NotificationType.CUSTOM_ORDER_PAYMENT_RECEIVED:
      case NotificationType.CUSTOM_ORDER_REVIEW_REQUIRED:
        return settings.orders.placed;
      case NotificationType.CUSTOM_ORDER_BRAND_ACCEPTED:
      case NotificationType.CUSTOM_ORDER_BRAND_REJECTED:
      case NotificationType.CUSTOM_ORDER_PROGRESS_UPDATED:
      case NotificationType.CUSTOM_ORDER_EXTENSION_REQUESTED:
      case NotificationType.CUSTOM_ORDER_EXTENSION_RESOLVED:
      case NotificationType.CUSTOM_ORDER_BUYER_COUNTERED:
      case NotificationType.CUSTOM_ORDER_BUYER_REJECTED_EXTENSION:
      case NotificationType.CUSTOM_ORDER_DELIVERED:
      case NotificationType.CUSTOM_ORDER_ACCEPTANCE_WINDOW_REMINDER:
      case NotificationType.CUSTOM_ORDER_ISSUE_REPORTED:
      case NotificationType.CUSTOM_ORDER_DISPUTE_CREATED:
      case NotificationType.CUSTOM_ORDER_STALE_STAGE_WARNING:
      case NotificationType.CUSTOM_ORDER_ACCEPTANCE_SLA_RISK:
        return settings.orders.statusChanges;
      case NotificationType.SIGNUP:
      case NotificationType.ADMIN_ACTION:
      case NotificationType.CUSTOM_ORDER_ADMIN_REVIEW_TRIGGERED:
        return true;
      default:
        return true; // Default to true for critical/other types
    }
  }

  private async areUsersPatched(
    userAId: string,
    userBId: string,
  ): Promise<boolean> {
    const connection = await this.prisma.patchConnection.findFirst({
      where: {
        status: PatchStatus.ACCEPTED,
        OR: [
          { requesterId: userAId, targetId: userBId },
          { requesterId: userBId, targetId: userAId },
        ],
      },
      select: { id: true },
    });
    return !!connection;
  }

  private async canReceiveTagMentionFromActor(
    recipientId: string,
    actorId: string | null,
    settings: NotificationSettings,
    patched?: boolean,
  ): Promise<boolean> {
    if (!settings.tags.mentions) return false;
    if (settings.tags.fromUnpatchedUsers) return true;
    if (!actorId) return true;
    return patched ?? this.areUsersPatched(actorId, recipientId);
  }

  private async canReceiveCommentFromActor(
    recipientId: string,
    actorId: string | null,
    payload: Record<string, any> | null | undefined,
    settings: NotificationSettings,
    patched?: boolean,
  ): Promise<boolean> {
    if (!settings.comments.enabled) return false;

    const isReplyComment = !!payload?.parentId;
    if (isReplyComment && !settings.comments.replies) return false;

    if (!settings.comments.fromUnpatchedUsers && actorId) {
      return patched ?? this.areUsersPatched(actorId, recipientId);
    }

    return true;
  }

  private async enqueueEmailForNotification(args: {
    recipientId: string;
    notificationId: string;
    type: NotificationType;
    message: string;
    payload: Record<string, unknown> | null;
    targetUrl?: string;
    policy?: NotificationEmailPolicy;
    tx?: Prisma.TransactionClient;
  }): Promise<void> {
    const client = args.tx ?? this.prisma;
    const scenarioKey = getEmailScenarioKey(args.type, args.payload);
    const allowed = args.policy
      ? (args.policy.scenarios[scenarioKey] ??
          isEmailScenarioEnabledByDefault(scenarioKey)) &&
        (isEmailScenarioCritical(scenarioKey)
          ? (args.policy.securityCriticalEnabled ?? true)
          : (args.policy.globalEnabled ?? true))
      : await this.isEmailAllowedForScenario(
          args.recipientId,
          scenarioKey,
          args.tx,
        );
    if (!allowed) {
      return;
    }

    const recipient = args.policy
      ? { email: args.policy.email }
      : await client.user.findUnique({
          where: { id: args.recipientId },
          select: { email: true },
        });
    if (!recipient?.email) {
      return;
    }

    const recipientEmail = this.normalizeEmail(recipient.email);
    const recipientHash = this.hashValue(recipientEmail);

    const suppression = args.policy
      ? args.policy.suppressed
      : await client.emailSuppression.findFirst({
          where: {
            recipientEmailHash: recipientHash,
            OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
          },
          select: { id: true },
        });
    if (suppression) {
      return;
    }

    const heading = String(args.type).replace(/_/g, ' ').toLowerCase();
    const absoluteTargetUrl = this.toAbsoluteWebAppUrl(args.targetUrl);
    const rendered = renderNotificationEmail({
      appName: this.emailService.getAppName(),
      heading: heading.charAt(0).toUpperCase() + heading.slice(1),
      message: args.message,
      targetUrl: absoluteTargetUrl,
      notificationType: args.type,
      payload: args.payload,
    });

    const queued = await this.emailService.send(
      recipientEmail,
      rendered.subject,
      rendered.html,
      rendered.text,
      {
        recipientUserId: args.recipientId,
        scenarioKey,
        notificationType: args.type,
        payloadJson: args.payload,
        priority: getEmailPriorityForScenario(args.type, scenarioKey),
        idempotencyKey: `notif:${args.notificationId}`,
      },
      args.tx,
    );
    if (queued?.dispatchStatus === 'FAILED')
      throw new Error('Notification email enqueue failed');
  }

  private prepareNotificationChannels(
    created: Notification & { actor?: unknown },
    settings: NotificationSettings,
    opts?: CreateNotificationOptions,
    policy?: NotificationBatchPolicy,
  ): Prisma.NotificationChannelOutboxUncheckedCreateInput {
    const payload = this.toRecord(created.payload);
    const preview = opts?.target?.preview;
    const targetUrl =
      this.sanitizeTargetUrl(payload?.targetUrl) ??
      (typeof preview === 'string' && preview.startsWith('/')
        ? this.sanitizeTargetUrl(preview)
        : undefined);
    const emailPolicy: NotificationEmailPolicy | undefined = policy
      ? {
          email: policy.email,
          globalEnabled: policy.globalEnabled,
          securityCriticalEnabled: policy.securityCriticalEnabled,
          scenarios: policy.scenarios,
          suppressed: policy.suppressed,
        }
      : undefined;
    return {
      id: created.id,
      emailEnabled: !opts?.suppressEmail,
      pushEnabled: !opts?.suppressPush,
      messageSnapshot: this.formatMessage(created),
      targetUrl: targetUrl ?? null,
      settingsJson: settings as unknown as Prisma.InputJsonValue,
      emailPolicyJson: emailPolicy
        ? (emailPolicy as unknown as Prisma.InputJsonValue)
        : Prisma.DbNull,
      pushPayloadJson: opts?.suppressPush
        ? Prisma.DbNull
        : (this.pushNotifications.buildPushPayload({
            notification: withPresentableActor(created),
            settings,
          }) as unknown as Prisma.InputJsonValue),
    };
  }

  private readNotificationEmailPolicy(
    value: Prisma.JsonValue | null,
  ): NotificationEmailPolicy | undefined {
    if (value === null) return undefined;
    const policy = this.toRecord(value),
      scenarios = this.toRecord(policy?.scenarios as Prisma.JsonValue);
    if (
      !policy ||
      !scenarios ||
      !Object.values(scenarios).every((item) => typeof item === 'boolean') ||
      (policy.email !== null && typeof policy.email !== 'string') ||
      (policy.globalEnabled !== null &&
        typeof policy.globalEnabled !== 'boolean') ||
      (policy.securityCriticalEnabled !== null &&
        typeof policy.securityCriticalEnabled !== 'boolean') ||
      typeof policy.suppressed !== 'boolean'
    )
      throw new Error('Invalid notification email policy snapshot');
    return policy as unknown as NotificationEmailPolicy;
  }

  private readNotificationPushPayload(
    value: Prisma.JsonValue | null,
  ): PushOutboxPayload {
    const payload = this.toRecord(value);
    if (
      !payload ||
      typeof payload.title !== 'string' ||
      typeof payload.body !== 'string' ||
      typeof payload.sound !== 'boolean' ||
      !this.toRecord(payload.data as Prisma.JsonValue)
    )
      throw new Error('Invalid notification push snapshot');
    return payload as unknown as PushOutboxPayload;
  }

  private async dispatchNotificationChannelsForId(id: string): Promise<void> {
    await this.dispatchNotificationChannelsForIds([id]);
  }

  private async dispatchNotificationChannelsForIds(
    ids: string[],
  ): Promise<void> {
    const remaining = new Set(ids);
    if (!remaining.size) return;
    try {
      while (remaining.size) {
        const take = Math.min(10, remaining.size);
        const rows = await claimNotificationChannels(this.prisma, take, [
          ...remaining,
        ]);
        if (!rows.length) break;
        rows.forEach((row) => remaining.delete(row.id));
        await this.dispatchNotificationChannelBatch(rows);
        if (rows.length < take) break;
      }
    } catch {
      this.logger.warn(
        'Notification channel handoff remains durable after a dispatch failure',
      );
    }
  }

  @Cron('*/10 * * * * *')
  async dispatchPendingNotificationChannels(batchSize = 100): Promise<number> {
    const take = Number.isFinite(batchSize)
      ? Math.min(100, Math.max(0, Math.trunc(batchSize)))
      : 100;
    if (!take) return 0;
    await reapExhaustedNotificationChannels(this.prisma);
    let claimed = 0,
      completed = 0;
    while (claimed < take) {
      const rows = await claimNotificationChannels(
        this.prisma,
        Math.min(10, take - claimed),
      );
      if (!rows.length) break;
      claimed += rows.length;
      const outcomes = await this.dispatchNotificationChannelBatch(rows);
      completed += outcomes.filter(Boolean).length;
    }
    return completed;
  }

  private async dispatchNotificationChannelBatch(
    rows: ClaimedNotificationChannels[],
  ): Promise<boolean[]> {
    const recipientIds = [
      ...new Set(
        rows
          .filter((row) => row.emailEnabled && row.emailPolicyJson === null)
          .map((row) => row.recipientId),
      ),
    ];
    const policies = await loadNotificationBatchPolicy(
      this.prisma,
      recipientIds,
      NotificationType.THREAD,
      { dedupeMs: 0 },
    );
    return Promise.all(
      rows.map((row) =>
        this.dispatchClaimedNotificationChannels(
          row,
          policies.get(row.recipientId),
        ),
      ),
    );
  }

  private async dispatchClaimedNotificationChannels(
    row: ClaimedNotificationChannels,
    fallbackPolicy?: NotificationEmailPolicy,
  ): Promise<boolean> {
    const ownership = {
      id: row.id,
      status: 'PROCESSING' as const,
      lockOwner: row.lockOwner,
    };
    try {
      return await this.prisma.$transaction(async (tx) => {
        const owned = await tx.notificationChannelOutbox.updateMany({
          where: ownership,
          data: { lockExpiresAt: new Date(Date.now() + 60000) },
        });
        if (!owned.count) return false;
        if (row.emailEnabled) {
          const policy =
            this.readNotificationEmailPolicy(row.emailPolicyJson) ??
            fallbackPolicy ??
            (
              await loadNotificationBatchPolicy(
                tx,
                [row.recipientId],
                NotificationType.THREAD,
                { dedupeMs: 0 },
              )
            ).get(row.recipientId);
          await this.enqueueEmailForNotification({
            recipientId: row.recipientId,
            notificationId: row.id,
            type: row.notificationType,
            message: row.messageSnapshot,
            payload: this.toRecord(row.payload),
            targetUrl: row.targetUrl ?? undefined,
            policy,
            tx,
          });
        }
        if (row.pushEnabled) {
          const settings = this.normalizeSettings(row.settingsJson);
          await this.pushNotifications.enqueue(
            {
              recipientId: row.recipientId,
              notification: {
                id: row.id,
                type: row.notificationType,
                payload: row.payload,
                actor: row.actorId ? { id: row.actorId } : null,
              },
              settings,
              notificationTypeEnabled: this.isNotificationEnabled(
                row.notificationType,
                settings,
              ),
              preparedPayload: this.readNotificationPushPayload(
                row.pushPayloadJson,
              ),
            },
            tx,
          );
        }
        await tx.notificationChannelOutbox.updateMany({
          where: ownership,
          data: {
            status: 'COMPLETED',
            lockedAt: null,
            lockOwner: null,
            lockExpiresAt: null,
            lastError: null,
          },
        });
        return true;
      });
    } catch (error) {
      const exhausted = row.attempts >= 8;
      const updated = await this.prisma.notificationChannelOutbox.updateMany({
        where: ownership,
        data: {
          status: 'FAILED',
          lockedAt: null,
          lockOwner: null,
          lockExpiresAt: null,
          availableAt: new Date(
            Date.now() +
              (exhausted ? 86400 : Math.min(3600, 15 * 2 ** row.attempts)) *
                1000,
          ),
          lastError: exhausted
            ? 'DLQ_EXHAUSTED:notification channel enqueue failed'
            : 'Notification channel enqueue failed',
        },
      });
      if (updated.count && exhausted)
        this.logger.error(
          `Notification channel handoff exhausted notificationId=${row.id}`,
        );
      else if (updated.count) {
        const code = (error as { code?: unknown })?.code;
        const safeCode =
          typeof code === 'string' && /^[A-Z0-9_]{1,40}$/.test(code)
            ? code
            : 'Error';
        this.logger.warn(
          `Notification channel handoff failed notificationId=${row.id} attempt=${row.attempts} code=${safeCode}`,
        );
      }
      return false;
    }
  }

  @Cron(CronExpression.EVERY_HOUR)
  async cleanupNotificationChannelOutbox(): Promise<void> {
    await cleanupNotificationChannels(this.prisma);
  }

  private async findNotificationReplay(
    notificationId: string,
    recipientId: string,
    type: NotificationType,
    actorId: string | null,
  ) {
    const existing = await this.prisma.notification.findUnique({
      where: { id: notificationId },
      include: { actor: { select: NOTIFICATION_ACTOR_SELECT } },
    });
    if (
      existing &&
      (existing.recipientId !== recipientId ||
        existing.type !== type ||
        existing.actorId !== actorId)
    ) {
      throw new BadRequestException(
        'Notification identity does not match its original delivery',
      );
    }
    return existing;
  }

  async create(
    recipientId: string,
    type: NotificationType,
    opts?: CreateNotificationOptions,
  ) {
    return this.createWithPolicy(recipientId, type, opts);
  }

  async createForRecipients(
    recipientIds: string[],
    type: NotificationType,
    opts?: CreateNotificationOptions,
  ) {
    const allIds = [...new Set(recipientIds.filter(Boolean))];
    if (opts?.notificationId && allIds.length !== 1)
      throw new BadRequestException(
        'notificationId requires exactly one recipient',
      );
    const uniqueIds = allIds.filter((id) => id !== opts?.actorId);
    const results: PromiseSettledResult<
      Awaited<ReturnType<NotificationsService['create']>>
    >[] = [];
    for (let offset = 0; offset < uniqueIds.length; offset += 25) {
      const ids = uniqueIds.slice(offset, offset + 25);
      let policies: Awaited<ReturnType<typeof loadNotificationBatchPolicy>>;
      let actor: Prisma.UserGetPayload<{
        select: typeof NOTIFICATION_ACTOR_SELECT;
      }> | null;
      try {
        [policies, actor] = await Promise.all([
          loadNotificationBatchPolicy(this.prisma, ids, type, opts),
          opts?.actorId
            ? this.prisma.user.findUnique({
                where: { id: opts.actorId },
                select: NOTIFICATION_ACTOR_SELECT,
              })
            : Promise.resolve(null),
        ]);
      } catch (reason) {
        this.logger.warn(`Notification policy batch failed: ${String(reason)}`);
        results.push(
          ...ids.map(() => ({ status: 'rejected' as const, reason })),
        );
        continue;
      }
      const channelIds = new Set<string>();
      const batch = await Promise.allSettled(
        ids.map((id) => {
          const policy = policies.get(id);
          if (!policy)
            return Promise.reject(
              new NotFoundException('Notification recipient not found'),
            );
          return this.createWithPolicy(id, type, opts, {
            policy,
            actor,
            channelIds,
          });
        }),
      );
      for (const result of batch)
        if (result.status === 'rejected')
          this.logger.warn(
            `Notification recipient write failed: ${String(result.reason)}`,
          );
      results.push(...batch);
      await this.dispatchNotificationChannelsForIds([...channelIds]);
    }
    return results;
  }

  async stageVerificationVisitEvents(tx: Prisma.TransactionClient, events: NotificationEvent[]): Promise<number> {
    return this.stageSystemDecisionEvents(tx, events, [
      NotificationType.VERIFICATION_VISIT_REMINDER,
      NotificationType.VERIFICATION_VISIT_RESPONSE_DUE,
      NotificationType.VERIFICATION_VISIT_OVERDUE,
    ]);
  }

  async stageCategoryDecisionEvents(
    tx: Prisma.TransactionClient,
    events: NotificationEvent[],
  ): Promise<number> {
    return this.stageSystemDecisionEvents(tx, events, [
      NotificationType.COLLECTION_UPLOAD,
    ]);
  }

  async stageContentReviewEvents(
    tx: Prisma.TransactionClient,
    events: NotificationEvent[],
  ): Promise<number> {
    return this.stageSystemDecisionEvents(tx, events, [
      NotificationType.CONTENT_SUBMITTED_FOR_REVIEW,
      NotificationType.CONTENT_REVIEW_APPROVED,
      NotificationType.CONTENT_REVIEW_REJECTED,
      NotificationType.CONTENT_CHANGES_REQUESTED,
    ]);
  }

  async stagePaymentStatusEvents(tx: Prisma.TransactionClient, events: NotificationEvent[]): Promise<number> {
    if (!events.length) return 0;
    const owners = await tx.user.findMany({ where: { id: { in: events.map(event => event.recipientId) } }, select: { id: true } });
    const ownerIds = new Set(owners.map(owner => owner.id));
    return this.stageSystemDecisionEvents(tx, events.filter(event => ownerIds.has(event.recipientId)), [NotificationType.PAYMENT_STATUS_UPDATED]);
  }

  async stageFinancePaymentReviewEscalation(tx: Prisma.TransactionClient, alert: {
    id: string; title: string; message: string; severity: string; event: string;
  }): Promise<number> {
    const recipients = await tx.user.findMany({
      where: {
        status: UserStatus.ACTIVE,
        role: { in: [Role.SuperAdmin, Role.Admin] },
        OR: [{ role: Role.SuperAdmin }, { adminPermissionGrants: { some: { permissionCode: ADMIN_PERMISSIONS.PAYOUTS_READ } } }],
      },
      orderBy: [{ role: 'desc' }, { id: 'asc' }],
      take: 25,
      select: { id: true },
    });
    return this.stageSystemDecisionEvents(tx, recipients.map<NotificationEvent>(recipient => ({
      recipientId: recipient.id, type: NotificationType.ADMIN_ACTION,
      opts: {
        actorId: null, suppressEmail: true, suppressPush: true,
        target: { type: 'SYSTEM', id: alert.id },
        payload: {
          action: 'PAYMENT_REVIEW_SLA_ESCALATION', operationalAlertId: alert.id,
          alertSeverity: alert.severity, alertCategory: 'PAYMENT', alertEvent: alert.event,
          message: alert.message, targetUrl: '/admin/finance',
        },
      },
    })), [NotificationType.ADMIN_ACTION]);
  }

  async stageDraftExpiryEvents(tx: Prisma.TransactionClient, events: NotificationEvent[]): Promise<number> {
    return this.stageSystemDecisionEvents(tx, events, [NotificationType.COLLECTION_DELETED]);
  }

  private async stageSystemDecisionEvents(
    tx: Prisma.TransactionClient,
    events: NotificationEvent[],
    allowed: NotificationType[],
  ): Promise<number> {
    if (
      events.length > 25 ||
      events.some(
        (event) => !allowed.includes(event.type) || event.opts?.actorId,
      )
    ) {
      throw new BadRequestException(
        'Invalid system decision notification batch',
      );
    }
    if (!events.length) return 0;
    const policies = await loadNotificationEventPolicies(
      tx,
      events.map((event) => ({
        ...event,
        opts: { ...event.opts, dedupeMs: 0 },
      })),
    );
    const notifications: Prisma.NotificationCreateManyInput[] = [];
    const channels: Prisma.NotificationChannelOutboxCreateManyInput[] = [];
    events.forEach((event, index) => {
      const policy = policies.get(index);
      if (!policy)
        throw new NotFoundException(
          'Decision notification recipient not found',
        );
      const settings = this.normalizeSettings(policy.notificationSettings);
      if (!this.isNotificationEnabled(event.type, settings)) return;
      const created: Notification = {
        id: event.opts?.notificationId ?? uuidv4(),
        recipientId: event.recipientId,
        actorId: null,
        type: event.type,
        html: null,
        isRead: false,
        createdAt: new Date(),
        payload: {
          ...this.validateAndSanitizePayload(
            event.type,
            event.opts?.payload ?? {},
          ),
          ...(event.opts?.target ? { target: event.opts.target } : {}),
        },
      };
      notifications.push(created);
      channels.push(
        this.prepareNotificationChannels(created, settings, event.opts, policy),
      );
    });
    if (notifications.length)
      await tx.notification.createMany({ data: notifications });
    if (channels.length)
      await tx.notificationChannelOutbox.createMany({ data: channels });
    return notifications.length;
  }
  async createEvents(events: NotificationEvent[]) {
    const results: PromiseSettledResult<
      Awaited<ReturnType<NotificationsService['create']>>
    >[] = [];
    for (let offset = 0; offset < events.length; offset += 25) {
      const batch = events.slice(offset, offset + 25);
      let replays: Notification[];
      let policies: Awaited<ReturnType<typeof loadNotificationEventPolicies>>;
      let actors: Prisma.UserGetPayload<{
        select: typeof NOTIFICATION_ACTOR_SELECT;
      }>[];
      try {
        const actorIds = [
          ...new Set(
            batch
              .map((event) => event.opts?.actorId)
              .filter((id): id is string => Boolean(id)),
          ),
        ];
        const durableIds = [
          ...new Set(
            batch
              .map((event) => event.opts?.notificationId)
              .filter((id): id is string => Boolean(id)),
          ),
        ];
        [policies, actors, replays] = await Promise.all([
          loadNotificationEventPolicies(this.prisma, batch),
          actorIds.length
            ? this.prisma.user.findMany({
                where: { id: { in: actorIds } },
                select: NOTIFICATION_ACTOR_SELECT,
              })
            : Promise.resolve([]),
          durableIds.length
            ? this.prisma.notification.findMany({
                where: { id: { in: durableIds } },
              })
            : Promise.resolve([]),
        ]);
      } catch (reason) {
        results.push(
          ...batch.map(() => ({ status: 'rejected' as const, reason })),
        );
        continue;
      }
      const actorMap = new Map(actors.map((actor) => [actor.id, actor]));
      const replayMap = new Map(replays.map((replay) => [replay.id, replay]));
      const channelIds = new Set<string>();
      for (let index = 0; index < batch.length; index += 1) {
        const event = batch[index];
        try {
          const policy = policies.get(index);
          if (!policy)
            throw new NotFoundException('Notification recipient not found');
          const value = await this.createWithPolicy(
            event.recipientId,
            event.type,
            event.opts,
            {
              policy,
              channelIds,
              actor: actorMap.get(event.opts?.actorId ?? '') ?? null,
              ...(event.opts?.notificationId
                ? { replay: replayMap.get(event.opts.notificationId) ?? null }
                : {}),
            },
          );
          results.push({ status: 'fulfilled', value });
          if (!value) continue;
          if (event.opts?.notificationId)
            replayMap.set(event.opts.notificationId, value);
          for (let next = index + 1; next < batch.length; next += 1) {
            const future = batch[next],
              futurePolicy = policies.get(next);
            const ms = Math.max(
              future.opts?.dedupeMs ?? DEFAULT_SEMANTIC_DEDUPE_MS,
              0,
            );
            if (
              !futurePolicy ||
              future.opts?.notificationId ||
              ms <= 0 ||
              future.recipientId !== value.recipientId ||
              future.type !== value.type ||
              (future.opts?.actorId && future.opts.actorId !== value.actorId) ||
              value.createdAt.getTime() < Date.now() - ms
            )
              continue;
            futurePolicy.candidates.unshift(value);
            futurePolicy.candidates = [
              ...new Map(
                futurePolicy.candidates.map((candidate) => [
                  candidate.id,
                  candidate,
                ]),
              ).values(),
            ]
              .sort(
                (left, right) =>
                  right.createdAt.getTime() - left.createdAt.getTime(),
              )
              .slice(0, MAX_SEMANTIC_DEDUPE_CANDIDATES);
            const targetId = (value.payload as Record<string, any> | null)
              ?.target?.id;
            if (future.opts?.dedupeMs && future.opts.target?.id === targetId)
              futurePolicy.targetDuplicate = value;
          }
        } catch (reason) {
          results.push({ status: 'rejected', reason });
        }
      }
      await this.dispatchNotificationChannelsForIds([...channelIds]);
    }
    return results;
  }

  private async createWithPolicy(
    recipientId: string,
    type: NotificationType,
    opts?: CreateNotificationOptions,
    batch?: {
      policy: NotificationBatchPolicy;
      channelIds: Set<string>;
      replay?: Notification | null;
      actor: Prisma.UserGetPayload<{
        select: typeof NOTIFICATION_ACTOR_SELECT;
      }> | null;
    },
  ) {
    if (!(await canDeliverMessageNotification(this.prisma, recipientId, type, opts?.payload))) return null;
    if (type === NotificationType.FOLLOWED_BRAND_LAUNCH &&
      !(await canDeliverFollowedBrandLaunch(this.prisma, recipientId, opts?.payload))) return null;
    this.logger.debug(
      `Creating notification: type=${type}, recipient=${recipientId}, actor=${opts?.actorId}`,
    );

    const actorId = opts?.actorId ?? null;
    if (actorId && actorId === recipientId) {
      this.logger.debug('Skipping self-notification');
      return null;
    }

    const notificationId = opts?.notificationId;
    if (notificationId) {
      if (
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
          notificationId,
        )
      ) {
        throw new BadRequestException('Invalid notificationId');
      }
      const replay =
        batch && batch.replay !== undefined
          ? batch.replay
          : await this.findNotificationReplay(
              notificationId,
              recipientId,
              type,
              actorId,
            );
      if (replay) {
        if (
          replay.recipientId !== recipientId ||
          replay.type !== type ||
          replay.actorId !== actorId
        )
          throw new BadRequestException(
            'Notification identity does not match its original delivery',
          );
        if (!batch) await this.dispatchNotificationChannelsForId(replay.id);
        else batch.channelIds.add(replay.id);
        return batch ? { ...replay, actor: batch.actor } : replay;
      }
    }

    const settings = batch
      ? this.normalizeSettings(batch.policy.notificationSettings)
      : await this.getSettings(recipientId);
    if (type === ('TAG_MENTION' as NotificationType)) {
      const canReceive = await this.canReceiveTagMentionFromActor(
        recipientId,
        actorId,
        settings,
        batch?.policy.patched,
      );
      if (!canReceive) {
        this.logger.debug(
          `Tag mention blocked by settings. recipient=${recipientId}, actor=${actorId}`,
        );
        return null;
      }
    } else if (type === NotificationType.COMMENT) {
      const canReceive = await this.canReceiveCommentFromActor(
        recipientId,
        actorId,
        opts?.payload,
        settings,
        batch?.policy.patched,
      );
      if (!canReceive) {
        this.logger.debug(
          `Comment notification blocked by settings. recipient=${recipientId}, actor=${actorId}`,
        );
        return null;
      }
    } else if (!this.isNotificationEnabled(type, settings)) {
      if (type === NotificationType.LOGIN && !opts?.suppressEmail) {
        const sanitizedPayload = this.validateAndSanitizePayload(
          type,
          opts?.payload ?? {},
        );
        const syntheticNotificationId = notificationId ?? uuidv4();
        const message = this.formatMessage({
          id: syntheticNotificationId,
          type,
          payload: sanitizedPayload,
        });

        await this.enqueueEmailForNotification({
          recipientId,
          notificationId: syntheticNotificationId,
          type,
          message,
          payload: this.toRecord(sanitizedPayload as Prisma.JsonValue),
          targetUrl: undefined,
          policy: batch?.policy,
        }).catch(() => {
          this.logger.warn(
            `Failed to persist login email-only notification for user=${recipientId}`,
          );
        });
      }

      this.logger.debug(
        `Notification type ${type} disabled by user settings. Skipping.`,
      );
      return null;
    }

    try {
      const sanitizedPayload = this.validateAndSanitizePayload(
        type,
        opts?.payload ?? {},
      );
      if (sanitizedPayload && typeof sanitizedPayload === 'object') {
        const tu = this.sanitizeTargetUrl((sanitizedPayload as any).targetUrl);
        if (tu) (sanitizedPayload as any).targetUrl = tu;
        else delete (sanitizedPayload as any).targetUrl;
      }
      this.logger.debug('Payload validated and sanitized');

      const dedupeWindowMs = Math.max(
        opts?.dedupeMs ?? DEFAULT_SEMANTIC_DEDUPE_MS,
        0,
      );
      const fingerprintPayload = {
        ...sanitizedPayload,
        ...(opts?.target ? { target: opts.target } : {}),
      };
      const incomingFingerprint = this.buildSemanticFingerprint(
        type,
        fingerprintPayload,
        opts?.target ?? this.extractTarget(type, fingerprintPayload),
      );
      if (dedupeWindowMs > 0 && !notificationId) {
        const since = new Date(Date.now() - dedupeWindowMs);

        if (opts?.dedupeMs && opts.target) {
          const existing = batch
            ? batch.policy.targetDuplicate
            : await this.prisma.notification.findFirst({
                where: {
                  recipientId,
                  type,
                  actorId: actorId ?? undefined,
                  createdAt: { gte: since },
                  payload: {
                    path: ['target', 'id'],
                    equals: opts.target.id,
                  },
                },
              });
          if (existing && existing.createdAt.getTime() >= since.getTime()) {
            this.logger.debug(
              'Duplicate notification found via target path, skipping creation',
            );
            return existing;
          }
        }

        const candidates = batch
          ? batch.policy.candidates
          : await this.prisma.notification.findMany({
              where: {
                recipientId,
                type,
                actorId: actorId ?? undefined,
                createdAt: { gte: since },
              },
              orderBy: { createdAt: 'desc' },
              take: MAX_SEMANTIC_DEDUPE_CANDIDATES,
            });

        for (const candidate of candidates) {
          if (candidate.createdAt.getTime() < since.getTime()) continue;
          const candidatePayload = this.toRecord(
            candidate.payload as Prisma.JsonValue | null,
          );
          const candidateTarget = this.extractTarget(
            type,
            candidatePayload as Record<string, any> | null,
          );
          const candidateFingerprint = this.buildSemanticFingerprint(
            type,
            candidatePayload,
            candidateTarget,
          );
          if (candidateFingerprint === incomingFingerprint) {
            this.logger.debug(
              'Duplicate notification found via semantic fingerprint, skipping creation',
            );
            return candidate;
          }
        }
      }

      let replayedDelivery = false;
      const data: Prisma.NotificationCreateInput = {
        id: notificationId ?? uuidv4(),
        type,
        payload: {
          ...sanitizedPayload,
          ...(opts?.target ? { target: opts.target } : {}),
        },
        isRead: false,
        recipient: { connect: { id: recipientId } },
        ...(actorId ? { actor: { connect: { id: actorId } } } : {}),
      };
      const creation = this.prisma.$transaction(
        async (tx) => {
          if (dedupeWindowMs > 0 && !notificationId) {
            const current = await loadCurrentNotificationDuplicates(tx, {
              recipientId,
              type,
              actorId,
              windowMs: dedupeWindowMs,
              explicitTargetId: opts?.dedupeMs ? opts.target?.id : undefined,
            });
            const duplicate =
              current.targetDuplicate ??
              current.candidates.find((candidate) => {
                const payload = this.toRecord(candidate.payload);
                return (
                  this.buildSemanticFingerprint(
                    type,
                    payload,
                    this.extractTarget(type, payload),
                  ) === incomingFingerprint
                );
              });
            if (duplicate) {
              replayedDelivery = true;
              return { ...duplicate, actor: batch?.actor ?? null };
            }
            data.createdAt = current.observedAt;
          }
          const created = batch
            ? {
                ...(await tx.notification.create({
                  data: {
                    id: data.id,
                    type,
                    payload: data.payload,
                    isRead: false,
                    createdAt: data.createdAt,
                    recipientId,
                    actorId,
                  },
                })),
                actor: batch.actor,
              }
            : await tx.notification.create({
                data,
                include: { actor: { select: NOTIFICATION_ACTOR_SELECT } },
              });
          if (!opts?.suppressEmail || !opts?.suppressPush)
            await tx.notificationChannelOutbox.create({
              data: this.prepareNotificationChannels(
                created,
                settings,
                opts,
                batch?.policy,
              ),
            });
          return created;
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
      );
      const created = await creation.catch(async (error) => {
        if (notificationId && (error as { code?: string }).code === 'P2002') {
          const replay = await this.findNotificationReplay(
            notificationId,
            recipientId,
            type,
            actorId,
          );
          if (replay) {
            replayedDelivery = true;
            return replay;
          }
        }
        throw error;
      });

      if (replayedDelivery) {
        if (!batch) await this.dispatchNotificationChannelsForId(created.id);
        else batch.channelIds.add(created.id);
        return created;
      }

      this.logger.debug(`Notification created successfully: id=${created.id}`);

      await this.cacheManager.del(`unread_count:${recipientId}`);

      try {
        const emittedPayload =
          created.payload &&
          typeof created.payload === 'object' &&
          !Array.isArray(created.payload)
            ? { ...created.payload }
            : {};
        if ((emittedPayload as any).ip) delete (emittedPayload as any).ip; // Remove IP addresses
        if ((emittedPayload as any).userAgent)
          delete (emittedPayload as any).userAgent; // Remove user agents

        const target = opts?.target ?? this.extractTarget(type, emittedPayload);
        const targetUrl = this.sanitizeTargetUrl(
          (emittedPayload as any).targetUrl,
        );

        const realtimePayload = {
          id: created.id,
          type: created.type,
          payload: emittedPayload,
          actor: this.mapActorDisplay(created.actor),
          createdAt: created.createdAt,
          isRead: created.isRead,
          message: this.formatMessage(created),
          version: 2,
          target,
          targetUrl,
          ts: Date.now(),
        };

        const emitted = await this.notificationRealtimeBus?.publishOrEmit({
          event: 'notification.created',
          room: `USER:${recipientId}`,
          payload: realtimePayload,
        });
        if (!emitted) {
          await this.events.emitAuthorized(`USER:${recipientId}`, 'notification.created', realtimePayload);
        }
        this.logger.debug('Notification event emitted successfully');
      } catch (error) {
        this.logger.warn(`Failed to emit notification event: ${error}`);
        // Log for monitoring, but don't fail the notification creation
      }

      if (!batch) await this.dispatchNotificationChannelsForId(created.id);
      else if (!opts?.suppressEmail || !opts?.suppressPush)
        batch.channelIds.add(created.id);

      return created;
    } catch (error) {
      this.logger.error(`Failed to create notification: ${error}`);
      throw error; // Re-throw to let caller handle
    }
  }
}
