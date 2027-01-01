import { EMAIL_LINK_TTL_MS } from 'src/auth/email-link-policy';
import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { EmailOutbox, EmailOutboxStatus, Prisma } from '@prisma/client';
import { createHash } from 'crypto';
import { PrismaService } from 'src/prisma/prisma.service';
import { EmailService } from 'src/email/email.service';
import { isSelectedSitSetupEmail, selectedSitSetupProofStillDeliverable } from 'src/email/selected-sit-setup-outbox-policy';
import { readOutboxBody } from 'src/email/email-outbox-body';
import {
  claimEmailOutbox,
  EMAIL_OUTBOX_MAX_ATTEMPTS,
  emailOutboxBackoffSeconds,
  finishEmailOutboxClaim,
  reapExhaustedEmailOutbox,
  withEmailDeliveryTimeout,
} from './email-outbox-claim-query';

const EMAIL_OUTBOX_CONCURRENCY = 10;
const EMAIL_OUTBOX_COMPLETED_RETENTION_DAYS = 30;
const EMAIL_OUTBOX_EXHAUSTED_RETENTION_DAYS = 90;
const EMAIL_OUTBOX_DISPATCH_CRON = '*/10 * * * * *';
const PASSWORD_RESET_EMAIL_SCENARIOS = [
  'auth.password_reset',
  'auth.admin_password_reset',
] as const;
const PASSWORD_RESET_EMAIL_DELAY_WARNING_MS = 5 * 60 * 1000;
const PASSWORD_RESET_EMAIL_DELAY_ERROR_MS = 15 * 60 * 1000;
const PASSWORD_RESET_EMAIL_SUMMARY_LIMIT = 5;

@Injectable()
export class EmailOutboxDispatcherService {
  private readonly logger = new Logger(EmailOutboxDispatcherService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly emailService: EmailService,
  ) {}

  @Cron(EMAIL_OUTBOX_DISPATCH_CRON)
  async dispatchPendingEmails(batchSize = 150): Promise<void> {
    const take = Number.isFinite(batchSize)
      ? Math.min(150, Math.max(0, Math.trunc(batchSize)))
      : 150;
    if (!take) return;
    await reapExhaustedEmailOutbox(this.prisma);
    const now = new Date();
    const rows = await this.prisma.emailOutbox.findMany({
      where: {
        attempts: { lt: EMAIL_OUTBOX_MAX_ATTEMPTS },
        OR: [
          {
            status: {
              in: [EmailOutboxStatus.PENDING, EmailOutboxStatus.FAILED],
            },
            availableAt: { lte: now },
          },
          {
            status: EmailOutboxStatus.PROCESSING,
            lockExpiresAt: { lte: now },
          },
          {
            status: EmailOutboxStatus.FAILED,
            scenarioKey: { in: [...PASSWORD_RESET_EMAIL_SCENARIOS] },
            lastError: {
              contains: 'timeout',
              mode: 'insensitive',
            },
          },
        ],
      },
      orderBy: [{ priority: 'asc' }, { createdAt: 'asc' }],
      take,
    });

    if (rows.length === 0) {
      return;
    }

    this.logger.log(
      `Email outbox sweep picked ${rows.length} row(s) for dispatch`,
    );

    let sent = 0;
    let failed = 0;
    let suppressed = 0;

    for (let i = 0; i < rows.length; i += EMAIL_OUTBOX_CONCURRENCY) {
      const chunk = rows.slice(i, i + EMAIL_OUTBOX_CONCURRENCY);
      const results = await Promise.all(
        chunk.map((row) => this.dispatchRow(row)),
      );
      results.forEach((result) => {
        if (result === 'SENT') {
          sent += 1;
          return;
        }

        if (result === 'FAILED') {
          failed += 1;
          return;
        }

        if (result === 'SUPPRESSED') {
          suppressed += 1;
        }
      });
    }

    this.logger.log(
      `Email outbox sweep completed sent=${sent} failed=${failed} suppressed=${suppressed} total=${rows.length}`,
    );
  }

  @Cron(CronExpression.EVERY_5_MINUTES)
  async reportPasswordResetEmailDelays(): Promise<void> {
    const warningCutoff = new Date(
      Date.now() - PASSWORD_RESET_EMAIL_DELAY_WARNING_MS,
    );

    const rows = await this.prisma.emailOutbox.findMany({
      where: {
        scenarioKey: { in: [...PASSWORD_RESET_EMAIL_SCENARIOS] },
        status: {
          in: [
            EmailOutboxStatus.PENDING,
            EmailOutboxStatus.PROCESSING,
            EmailOutboxStatus.FAILED,
          ],
        },
        sentAt: null,
        createdAt: { lt: warningCutoff },
      },
      select: {
        id: true,
        recipientUserId: true,
        scenarioKey: true,
        status: true,
        attempts: true,
        availableAt: true,
        lastError: true,
        createdAt: true,
        updatedAt: true,
        lockOwner: true,
        lockExpiresAt: true,
      },
      orderBy: [{ createdAt: 'asc' }],
      take: 25,
    });

    if (rows.length === 0) {
      return;
    }

    const now = Date.now();
    const oldestAgeMs = now - rows[0].createdAt.getTime();
    const summary = rows
      .slice(0, PASSWORD_RESET_EMAIL_SUMMARY_LIMIT)
      .map((row) => this.formatPasswordResetDelayRow(row, now))
      .join(' | ');
    const message =
      `Password reset email delay detected count=${rows.length} ` +
      `oldestAgeMs=${oldestAgeMs} warningThresholdMs=${PASSWORD_RESET_EMAIL_DELAY_WARNING_MS} ` +
      `rows=${summary}`;

    if (oldestAgeMs >= PASSWORD_RESET_EMAIL_DELAY_ERROR_MS) {
      this.logger.error(message);
      return;
    }

    this.logger.warn(message);
  }

  private async dispatchRow(candidate: {
    id: string;
  }): Promise<'SENT' | 'FAILED' | 'SUPPRESSED' | 'SKIPPED'> {
    const row = await claimEmailOutbox(this.prisma, candidate.id);
    if (!row) return 'SKIPPED';
    const attemptNo = row.attempts;
    const queueAgeMs = Math.max(0, Date.now() - row.createdAt.getTime());
    const normalizedEmail = row.recipientEmailSnapshot.trim().toLowerCase();
    const emailHash = createHash('sha256')
      .update(normalizedEmail)
      .digest('hex');
    let providerResult: { providerMessageId: string | null } | null = null;

    try {
      const suppression = await this.prisma.emailSuppression.findFirst({
        where: {
          recipientEmailHash: emailHash,
          OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
        },
        select: { id: true, reason: true },
      });

      if (suppression) {
        const acknowledged = await this.finishClaim(
          row,
          {
            status: EmailOutboxStatus.COMPLETED,
            sentAt: new Date(),
            lastError: 'SUPPRESSED',
          },
          {
            emailOutboxId: row.id,
            attemptNo,
            provider: 'SUPPRESSION',
            result: 'SUPPRESSED',
            errorCode: String(suppression.reason),
            errorMessage: 'Suppressed by deliverability policy',
            providerResponseJson: {
              queuedAtIso: row.createdAt.toISOString(),
              queueAgeMs,
              scenarioKey: row.scenarioKey,
            } as Prisma.InputJsonValue,
          },
        );
        if (!acknowledged) return 'SKIPPED';
        const suppressionMessage = `Outbox row suppressed outboxId=${row.id} reason=${suppression.reason}`;
        if (this.isPasswordResetScenario(row.scenarioKey)) {
          this.logger.warn(
            `${suppressionMessage} recipientUserId=${row.recipientUserId ?? 'n/a'} scenario=${row.scenarioKey} delayMs=${queueAgeMs}`,
          );
        } else {
          this.logger.warn(suppressionMessage);
        }
        return 'SUPPRESSED';
      }

      const meta = row.payloadJson && typeof row.payloadJson === 'object' && !Array.isArray(row.payloadJson)
        ? row.payloadJson : undefined;
      let terminalReason: string | undefined;
      if (row.scenarioKey === 'auth.email_verification') {
        const explicitDeadline = meta?.verificationExpiresAtMs;
        const latestPossibleDeadline = row.createdAt.getTime() + EMAIL_LINK_TTL_MS;
        const deadline = typeof explicitDeadline === 'number' && Number.isSafeInteger(explicitDeadline)
          ? Math.min(explicitDeadline, latestPossibleDeadline) : latestPossibleDeadline;
        if (deadline <= Date.now()) terminalReason = 'VERIFICATION_LINK_EXPIRED';
      } else if (this.isPasswordResetScenario(row.scenarioKey)) {
        const deadline = meta?.passwordResetExpiresAtMs;
        if (typeof deadline !== 'number' || !Number.isSafeInteger(deadline)) {
          // Rows from before purpose-bound reset cannot produce a usable link.
          terminalReason = 'PASSWORD_RESET_REPLACEMENT_REQUIRED';
        } else if (deadline <= Date.now()) {
          terminalReason = 'PASSWORD_RESET_LINK_EXPIRED';
        }
      }
      const selectedSetup = isSelectedSitSetupEmail(row.scenarioKey);
      if (selectedSetup && (!this.emailService.canDeliverSelectedSitSetupProof(normalizedEmail) ||
          !(await selectedSitSetupProofStillDeliverable(this.prisma, row)))) terminalReason = 'SELECTED_SETUP_PROOF_UNAVAILABLE';
      if (terminalReason) {
        const acknowledged = await this.finishClaim(
          row,
          { status: EmailOutboxStatus.COMPLETED, lastError: terminalReason },
          {
            emailOutboxId: row.id, attemptNo, provider: 'OUTBOX_POLICY', result: 'SKIPPED',
            errorCode: terminalReason, errorMessage: 'Authentication email skipped before dispatch',
          },
        );
        if (acknowledged) this.logger.warn(`Authentication email skipped before provider dispatch reason=${terminalReason}`);
        return 'SKIPPED';
      }

      const body = readOutboxBody(row);
      providerResult = await this.withDeliveryTimeout(
        this.emailService.sendNow(
          normalizedEmail,
          row.subject,
          body.html,
          body.text ?? undefined,
          {
            idempotencyKey: row.idempotencyKey ?? `outbox:${row.id}`,
            ...(selectedSetup ? { selectedSitSetupProof: true } : {}),
          },
        ),
      );

      const acknowledged = await this.finishClaim(
        row,
        {
          status: EmailOutboxStatus.COMPLETED,
          providerMessageId: providerResult.providerMessageId,
          sentAt: new Date(),
        },
        {
          emailOutboxId: row.id,
          attemptNo,
          provider: this.emailService.getDeliveryAttemptProvider(),
          transportHost: this.emailService.getTransportHost(),
          result: 'SENT',
          providerResponseJson: {
            providerMessageId: providerResult.providerMessageId,
            emailMode: (providerResult as any).emailMode,
            transportRecipient: (providerResult as any).transportRecipient,
            intendedRecipient: (providerResult as any).intendedRecipientLabel,
            queuedAtIso: row.createdAt.toISOString(),
            queueAgeMs,
            scenarioKey: row.scenarioKey,
          } as Prisma.InputJsonValue,
        },
      );
      if (!acknowledged) return 'SKIPPED';
    } catch (error) {
      const message = isSelectedSitSetupEmail(row.scenarioKey) ? 'SELECTED_SETUP_DELIVERY_FAILED' : this.formatError(error);
      const exhausted = attemptNo >= EMAIL_OUTBOX_MAX_ATTEMPTS;
      const backoffSeconds = emailOutboxBackoffSeconds(
        row.scenarioKey,
        attemptNo,
      );

      const acknowledged = await this.finishClaim(
        row,
        {
          status: EmailOutboxStatus.FAILED,
          lastError: exhausted ? `DLQ_EXHAUSTED:${message}` : message,
          availableAt: exhausted
            ? new Date(Date.now() + 24 * 60 * 60 * 1000)
            : new Date(Date.now() + backoffSeconds * 1000),
        },
        {
          emailOutboxId: row.id,
          attemptNo,
          provider: this.emailService.getDeliveryAttemptProvider(),
          transportHost: this.emailService.getTransportHost(),
          result: 'FAILED',
          errorMessage: message,
        },
      );
      if (!acknowledged) return 'SKIPPED';

      if (exhausted) {
        this.logger.error(`Email outbox exhausted retries outboxId=${row.id}`);
      } else {
        this.logger.warn(
          `Email outbox dispatch failed outboxId=${row.id} attempt=${attemptNo} error=${message}`,
        );
      }

      return 'FAILED';
    }

    if (this.isPasswordResetScenario(row.scenarioKey)) {
      const passwordResetMessage =
        `Password reset email delivered outboxId=${row.id} recipientUserId=${row.recipientUserId ?? 'n/a'} ` +
        `scenario=${row.scenarioKey} delayMs=${queueAgeMs} attempts=${attemptNo} ` +
        `providerMessageId=${providerResult?.providerMessageId ?? 'n/a'}`;
      if (queueAgeMs >= PASSWORD_RESET_EMAIL_DELAY_WARNING_MS) {
        this.logger.warn(passwordResetMessage);
      } else {
        this.logger.log(passwordResetMessage);
      }
    }

    return 'SENT';
  }

  private async finishClaim(
    row: EmailOutbox,
    data: Prisma.EmailOutboxUpdateManyMutationInput,
    attempt: Prisma.EmailDeliveryAttemptUncheckedCreateInput,
  ): Promise<boolean> {
    return finishEmailOutboxClaim(this.prisma, row, data, attempt);
  }

  private async withDeliveryTimeout<T>(operation: Promise<T>): Promise<T> {
    return withEmailDeliveryTimeout(operation);
  }

  private isPasswordResetScenario(scenarioKey: string): boolean {
    return PASSWORD_RESET_EMAIL_SCENARIOS.includes(
      scenarioKey as (typeof PASSWORD_RESET_EMAIL_SCENARIOS)[number],
    );
  }

  private formatPasswordResetDelayRow(
    row: {
      id: string;
      recipientUserId: string | null;
      scenarioKey: string;
      status: EmailOutboxStatus;
      attempts: number;
      availableAt: Date;
      lastError: string | null;
      createdAt: Date;
      updatedAt: Date;
      lockOwner: string | null;
      lockExpiresAt: Date | null;
    },
    now: number,
  ): string {
    const ageMs = now - row.createdAt.getTime();
    const nextRetryInMs = Math.max(0, row.availableAt.getTime() - now);
    const lockExpiresInMs = row.lockExpiresAt
      ? Math.max(0, row.lockExpiresAt.getTime() - now)
      : 0;

    return (
      `outboxId=${row.id} recipientUserId=${row.recipientUserId ?? 'n/a'} ` +
      `scenario=${row.scenarioKey} status=${row.status} attempts=${row.attempts} ` +
      `ageMs=${ageMs} nextRetryInMs=${nextRetryInMs} ` +
      `lockOwner=${row.lockOwner ?? 'n/a'} lockExpiresInMs=${lockExpiresInMs} ` +
      `lastError=${this.truncateEmailError(row.lastError)}`
    );
  }

  private truncateEmailError(
    errorMessage: string | null,
    maxLength = 120,
  ): string {
    if (!errorMessage) {
      return 'n/a';
    }

    const trimmed = errorMessage.trim();
    if (trimmed.length <= maxLength) {
      return trimmed;
    }

    return `${trimmed.slice(0, maxLength - 3)}...`;
  }

  @Cron(CronExpression.EVERY_DAY_AT_2AM)
  async cleanupEmailOutboxRows(): Promise<void> {
    const now = Date.now();
    const completedBefore = new Date(
      now - EMAIL_OUTBOX_COMPLETED_RETENTION_DAYS * 24 * 60 * 60 * 1000,
    );
    const exhaustedBefore = new Date(
      now - EMAIL_OUTBOX_EXHAUSTED_RETENTION_DAYS * 24 * 60 * 60 * 1000,
    );

    await this.prisma.emailOutbox.deleteMany({
      where: {
        status: EmailOutboxStatus.COMPLETED,
        sentAt: { lt: completedBefore },
      },
    });

    await this.prisma.emailOutbox.deleteMany({
      where: {
        status: EmailOutboxStatus.FAILED,
        lastError: { startsWith: 'DLQ_EXHAUSTED:' },
        updatedAt: { lt: exhaustedBefore },
      },
    });
  }

  private formatError(error: unknown): string {
    const raw = error instanceof Error ? error.message : String(error);
    return this.truncateEmailError(
      raw
        .replace(/https?:\/\/\S+/gi, '[url-redacted]')
        .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[email-redacted]')
        .replace(
          /\b(api[_-]?key|secret|token|otp|code|password)=?[^\s&]*/gi,
          '$1=[redacted]',
        )
        .replace(/\b[A-Za-z0-9_-]{32,}\b/g, '[token-redacted]'),
      240,
    );
  }
}
