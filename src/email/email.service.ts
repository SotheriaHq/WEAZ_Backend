import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Resend } from 'resend';
import {
  EmailOutboxStatus,
  EmailPriority,
  NotificationType,
  Prisma,
} from '@prisma/client';
import { createHash, randomUUID } from 'crypto';
import { PrismaService } from 'src/prisma/prisma.service';
import {
  resolveEmailConfig,
  type EmailMode,
  type ResolvedEmailConfig,
} from './email.config';
import { protectOutboxBody, readOutboxBody, validateOutboxBodySettings } from './email-outbox-body';
import { isSelectedSitSetupEmail, selectedSitSetupProofStillDeliverable } from './selected-sit-setup-outbox-policy';
import { maskEmailForLog } from 'src/common/utils/sensitive-log';
import {
  claimEmailOutbox,
  EMAIL_OUTBOX_MAX_ATTEMPTS,
  emailOutboxBackoffSeconds,
  finishEmailOutboxClaim,
  withEmailDeliveryTimeout,
} from 'src/notifications/email-outbox-claim-query';

export type EnqueueEmailOptions = {
  recipientUserId?: string | null;
  scenarioKey?: string;
  notificationType?: NotificationType;
  payloadJson?: Record<string, unknown> | null;
  priority?: EmailPriority;
  idempotencyKey?: string;
  dispatchImmediately?: boolean;
};

export type EmailDispatchStatus =
  | 'QUEUED'
  | 'SENT'
  | 'FAILED'
  | 'SUPPRESSED'
  | 'SKIPPED';

export type EnqueueEmailResult = {
  outboxId: string | null;
  dispatchStatus: EmailDispatchStatus;
  providerMessageId: string | null;
  errorMessage: string | null;
};

type SendNowOptions = {
  idempotencyKey?: string | null;
  selectedSitSetupProof?: boolean;
};

type SendNowResult = {
  providerMessageId: string | null;
  emailMode: EmailMode;
  transportRecipient: string | null;
  intendedRecipientLabel: string | null;
};

export function toSingleLineEmailSubject(subject: string): string {
  return String(subject ?? '')
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ')
    .replace(/ {2,}/g, ' ')
    .trim();
}

@Injectable()
export class EmailService {
  private readonly logger = new Logger(EmailService.name);
  private readonly emailConfig: ResolvedEmailConfig;
  private readonly appName: string;
  private resendClient: Resend | null = null;

  constructor(
    private readonly config: ConfigService,
    private readonly prisma: PrismaService,
  ) {
    this.emailConfig = resolveEmailConfig(config);
    this.appName = this.emailConfig.appName;
    validateOutboxBodySettings();

    this.emailConfig.warnings.forEach((warning) => this.logger.warn(warning));

    if (this.emailConfig.mode === 'log_only') {
      this.logger.warn(
        'Email transport is running in log_only mode; Resend will not be called and no real emails will be sent.',
      );
      return;
    }

    this.logger.log(
      `Email transport configured: provider=${this.emailConfig.deliveryProviderName} mode=${this.emailConfig.mode} endpoint=${this.emailConfig.transportHost ?? 'n/a'} from=${this.emailConfig.fromAddress ? maskEmailForLog(this.emailConfig.fromAddress) : 'not_configured'}`,
    );
  }

  async send(
    to: string,
    rawSubject: string,
    html: string,
    text?: string,
    options?: EnqueueEmailOptions,
    tx?: Prisma.TransactionClient,
  ): Promise<EnqueueEmailResult> {
    const subject = toSingleLineEmailSubject(rawSubject);
    let outboxRowId: string | null = null;
    const id = randomUUID();
    const scenarioKey = options?.scenarioKey ?? 'legacy.direct';
    if (isSelectedSitSetupEmail(scenarioKey) &&
        (!tx || options?.dispatchImmediately || !this.canDeliverSelectedSitSetupProof(to))) {
      return { outboxId: null, dispatchStatus: 'FAILED', providerMessageId: null, errorMessage: 'Selected setup delivery unavailable' };
    }
    const { html: storedHtml, text: storedText } = this.emailConfig.mode === 'log_only'
      ? { html: '<p>Email body omitted in log_only mode.</p>', text: 'Email body omitted in log_only mode.' }
      : protectOutboxBody({ id, scenarioKey, recipientEmailSnapshot: to, subject }, { html, text: text ?? null });

    if (tx) {
      if (options?.dispatchImmediately)
        throw new Error(
          'Immediate email transport cannot run in a database transaction',
        );
      const inserted = await tx.emailOutbox.createMany({
        data: [
          {
            id,
            recipientUserId: options?.recipientUserId ?? null,
            recipientEmailSnapshot: to,
            scenarioKey: options?.scenarioKey ?? 'legacy.direct',
            notificationType: options?.notificationType,
            subject,
            html: storedHtml,
            text: storedText,
            payloadJson: (options?.payloadJson ??
              null) as Prisma.InputJsonValue,
            priority: options?.priority ?? EmailPriority.P2_OPERATIONAL,
            idempotencyKey: options?.idempotencyKey,
          },
        ],
        skipDuplicates: true,
      });
      return {
        outboxId: inserted.count ? id : null,
        dispatchStatus: inserted.count ? 'QUEUED' : 'SKIPPED',
        providerMessageId: null,
        errorMessage: null,
      };
    }

    try {
      const outboxRow = await this.prisma.emailOutbox.create({
        data: {
          id,
          recipientUserId: options?.recipientUserId ?? null,
          recipientEmailSnapshot: to,
          scenarioKey: options?.scenarioKey ?? 'legacy.direct',
          notificationType: options?.notificationType,
          subject,
          html: storedHtml,
          text: storedText,
          payloadJson: (options?.payloadJson ?? null) as Prisma.InputJsonValue,
          priority: options?.priority ?? EmailPriority.P2_OPERATIONAL,
          idempotencyKey: options?.idempotencyKey,
        },
        select: { id: true },
      });
      outboxRowId = outboxRow.id;

      this.logger.debug(
        `Email enqueued to outboxId=${outboxRowId} scenario=${options?.scenarioKey ?? 'legacy.direct'} immediate=${options?.dispatchImmediately ? 'true' : 'false'} to=${maskEmailForLog(to)}`,
      );
    } catch (error: any) {
      if (error?.code === 'P2002' && options?.idempotencyKey) {
        this.logger.debug(
          `Skipped duplicate outbox enqueue for idempotencyKey=${options.idempotencyKey}`,
        );
        return {
          outboxId: null,
          dispatchStatus: 'SKIPPED',
          providerMessageId: null,
          errorMessage: null,
        };
      }

      const message = this.formatSafeEmailError(error);
      this.logger.error(
        `Failed to enqueue email for ${maskEmailForLog(to)}: ${message}`,
      );
      return {
        outboxId: null,
        dispatchStatus: 'FAILED',
        providerMessageId: null,
        errorMessage: message,
      };
    }

    if (options?.dispatchImmediately && outboxRowId) {
      return this.dispatchOutboxRowNow(outboxRowId);
    }

    return {
      outboxId: outboxRowId,
      dispatchStatus: 'QUEUED',
      providerMessageId: null,
      errorMessage: null,
    };
  }

  async sendNow(
    to: string,
    rawSubject: string,
    html: string,
    text?: string,
    options?: SendNowOptions,
  ): Promise<SendNowResult> {
    const subject = toSingleLineEmailSubject(rawSubject);
    const normalizedEmail = to.trim().toLowerCase();
    if (options?.selectedSitSetupProof && !this.canDeliverSelectedSitSetupProof(normalizedEmail)) {
      throw new Error('Selected setup delivery unavailable');
    }

    if (this.emailConfig.mode === 'log_only') {
      const actionLink = this.extractFirstActionLink(html);
      const loggedLink = actionLink
        ? this.emailConfig.logActionLinks
          ? actionLink
          : '<redacted>'
        : null;
      this.logger.log(
        `[EMAIL-LOG-ONLY] to=${maskEmailForLog(normalizedEmail)} subject="${this.truncateForLog(subject)}"${loggedLink ? ` action_link=${loggedLink}` : ''}`,
      );
      this.logger.debug('[EMAIL-LOG-ONLY] Body omitted from logs');
      return {
        providerMessageId: 'log-only',
        emailMode: this.emailConfig.mode,
        transportRecipient: null,
        intendedRecipientLabel: maskEmailForLog(normalizedEmail),
      };
    }

    this.assertResendTransportConfig();
    await this.assertDailyLimitAvailable();

    const outbound = this.resolveOutboundRecipient(normalizedEmail);
    const resend = this.getResendClient();

    try {
      const response = await resend.emails.send(
        {
          from: this.emailConfig.from as string,
          to: outbound.transportRecipient,
          subject,
          html,
          text: text || undefined,
          replyTo: this.emailConfig.replyTo ?? undefined,
        },
        {
          idempotencyKey:
            options?.idempotencyKey ??
            this.buildSendIdempotencyKey(subject, to),
        },
      );

      if (response.error) {
        throw response.error;
      }

      const providerMessageId = response.data?.id ?? null;
      this.logger.log(
        `Email sent via Resend mode=${this.emailConfig.mode} to=${maskEmailForLog(outbound.transportRecipient)} intended=${outbound.intendedRecipientLabel ?? 'n/a'} providerMessageId=${providerMessageId ?? 'n/a'}`,
      );

      return {
        providerMessageId,
        emailMode: this.emailConfig.mode,
        transportRecipient: maskEmailForLog(outbound.transportRecipient),
        intendedRecipientLabel: outbound.intendedRecipientLabel,
      };
    } catch (error) {
      const message = options?.selectedSitSetupProof ? 'SELECTED_SETUP_DELIVERY_FAILED' : this.formatSafeEmailError(error);
      this.logger.error(
        `Failed to send email via Resend mode=${this.emailConfig.mode} to=${maskEmailForLog(outbound.transportRecipient)} intended=${outbound.intendedRecipientLabel ?? 'n/a'} error=${message}`,
      );
      throw new Error(message);
    }
  }

  /** Selected setup mail may never be log-only or redirected to a different mailbox. */
  canDeliverSelectedSitSetupProof(address: string): boolean {
    const intended = address.trim().toLowerCase();
    if (!intended || process.env.APP_ENV !== 'sit' || process.env.EMAIL_OUTBOX_ENCRYPT_BODIES !== 'true' ||
        this.emailConfig.mode === 'log_only' ||
        (this.emailConfig.mode === 'redirect' &&
          (this.emailConfig.redirectTo?.trim().toLowerCase() !== intended || this.emailConfig.logIntendedRecipient === true)) ||
        !['live', 'redirect'].includes(this.emailConfig.mode)) return false;
    try { this.assertResendTransportConfig(); validateOutboxBodySettings(); return true; }
    catch { return false; }
  }

  getAppName(): string {
    return this.appName;
  }

  getDeliveryAttemptProvider(): string {
    return this.emailConfig.deliveryProviderName;
  }

  getTransportHost(): string | null {
    return this.emailConfig.transportHost;
  }

  private getResendClient(): Resend {
    if (!this.emailConfig.resendApiKey) {
      throw new Error('RESEND_CONFIG_MISSING: RESEND_API_KEY');
    }

    if (!this.resendClient) {
      this.resendClient = new Resend(this.emailConfig.resendApiKey);
    }

    return this.resendClient;
  }

  private assertResendTransportConfig(): void {
    const missing: string[] = [];
    if (!this.emailConfig.resendApiKey) {
      missing.push('RESEND_API_KEY');
    }
    if (!this.emailConfig.from) {
      missing.push('RESEND_FROM');
    }
    if (!this.emailConfig.fromAddress) {
      missing.push('RESEND_FROM_VALID_ADDRESS');
    }
    if (this.emailConfig.mode === 'redirect' && !this.emailConfig.redirectTo) {
      missing.push('SIT_EMAIL_REDIRECT_TO');
    }

    if (missing.length > 0) {
      throw new Error(`RESEND_CONFIG_MISSING: ${missing.join(',')}`);
    }
  }

  private async assertDailyLimitAvailable(): Promise<void> {
    const limit = this.emailConfig.dailyLimit;
    if (!limit || this.emailConfig.mode === 'log_only') {
      return;
    }

    const startOfDay = new Date();
    startOfDay.setUTCHours(0, 0, 0, 0);

    const sentToday = await this.prisma.emailDeliveryAttempt.count({
      where: {
        provider: 'RESEND',
        result: 'SENT',
        createdAt: { gte: startOfDay },
      },
    });

    if (sentToday >= limit) {
      throw new Error(
        `EMAIL_DAILY_LIMIT_REACHED: limit=${limit} sentToday=${sentToday}`,
      );
    }
  }

  private resolveOutboundRecipient(intendedRecipient: string): {
    transportRecipient: string;
    intendedRecipientLabel: string | null;
  } {
    if (this.emailConfig.mode !== 'redirect') {
      return {
        transportRecipient: intendedRecipient,
        intendedRecipientLabel: null,
      };
    }

    const intendedRecipientLabel = this.emailConfig.logIntendedRecipient
      ? intendedRecipient
      : maskEmailForLog(intendedRecipient);

    return {
      transportRecipient: this.emailConfig.redirectTo as string,
      intendedRecipientLabel,
    };
  }

  private buildSendIdempotencyKey(subject: string, to: string): string {
    const fingerprint = createHash('sha256')
      .update(`${to.trim().toLowerCase()}:${subject}`)
      .digest('hex')
      .slice(0, 32);
    return `email:${fingerprint}`;
  }

  private async dispatchOutboxRowNow(
    outboxRowId: string,
  ): Promise<EnqueueEmailResult> {
    const skipped: EnqueueEmailResult = {
      outboxId: outboxRowId,
      dispatchStatus: 'SKIPPED',
      providerMessageId: null,
      errorMessage: null,
    };
    const row = await claimEmailOutbox(this.prisma, outboxRowId);
    if (!row) return skipped;
    const attemptNo = row.attempts;

    const normalizedEmail = row.recipientEmailSnapshot.trim().toLowerCase();
    const emailHash = createHash('sha256')
      .update(normalizedEmail)
      .digest('hex');
    try {
      const suppression = await this.prisma.emailSuppression.findFirst({
        where: {
          recipientEmailHash: emailHash,
          OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
        },
        select: { id: true, reason: true },
      });

      if (suppression) {
        const acknowledged = await finishEmailOutboxClaim(
          this.prisma,
          row,
          {
            status: EmailOutboxStatus.COMPLETED,
            sentAt: new Date(),
            lastError: 'SUPPRESSED',
          },
          {
            emailOutboxId: outboxRowId,
            attemptNo,
            provider: 'SUPPRESSION',
            result: 'SUPPRESSED',
            errorCode: String(suppression.reason),
            errorMessage: 'Suppressed by deliverability policy',
          },
        );
        if (!acknowledged) return skipped;
        this.logger.warn(
          `Email suppressed by policy outboxId=${outboxRowId} reason=${suppression.reason} to=${maskEmailForLog(normalizedEmail)}`,
        );
        return {
          outboxId: outboxRowId,
          dispatchStatus: 'SUPPRESSED',
          providerMessageId: null,
          errorMessage: `SUPPRESSED:${suppression.reason}`,
        };
      }

      const selectedSetup = isSelectedSitSetupEmail(row.scenarioKey);
      if (selectedSetup && (!this.canDeliverSelectedSitSetupProof(normalizedEmail) ||
          !(await selectedSitSetupProofStillDeliverable(this.prisma, row)))) {
        await finishEmailOutboxClaim(this.prisma, row,
          { status: EmailOutboxStatus.COMPLETED, lastError: 'SELECTED_SETUP_PROOF_UNAVAILABLE' },
          { emailOutboxId: row.id, attemptNo, provider: 'OUTBOX_POLICY', result: 'SKIPPED',
            errorCode: 'SELECTED_SETUP_PROOF_UNAVAILABLE', errorMessage: 'Selected setup proof was not delivered' });
        return skipped;
      }
      const body = readOutboxBody(row);
      const providerResult = await withEmailDeliveryTimeout(
        this.sendNow(
          normalizedEmail,
          row.subject,
          body.html,
          body.text ?? undefined,
          {
            idempotencyKey: row.idempotencyKey ?? `outbox:${outboxRowId}`,
            ...(selectedSetup ? { selectedSitSetupProof: true } : {}),
          },
        ),
      );

      const acknowledged = await finishEmailOutboxClaim(
        this.prisma,
        row,
        {
          status: EmailOutboxStatus.COMPLETED,
          providerMessageId: providerResult.providerMessageId,
          sentAt: new Date(),
        },
        {
          emailOutboxId: outboxRowId,
          attemptNo,
          provider: this.getDeliveryAttemptProvider(),
          transportHost: this.getTransportHost(),
          result: 'SENT',
          providerResponseJson: {
            providerMessageId: providerResult.providerMessageId,
            emailMode: providerResult.emailMode,
            transportRecipient: providerResult.transportRecipient,
            intendedRecipient: providerResult.intendedRecipientLabel,
          } as Prisma.InputJsonValue,
        },
      );
      if (!acknowledged) return skipped;
      this.logger.log(
        `Email dispatched in real time outboxId=${outboxRowId} to=${maskEmailForLog(normalizedEmail)} providerMessageId=${providerResult.providerMessageId ?? 'n/a'}`,
      );
      return {
        outboxId: outboxRowId,
        dispatchStatus: 'SENT',
        providerMessageId: providerResult.providerMessageId,
        errorMessage: null,
      };
    } catch (error) {
      const message = isSelectedSitSetupEmail(row.scenarioKey) ? 'SELECTED_SETUP_DELIVERY_FAILED' : this.formatSafeEmailError(error);
      const exhausted = attemptNo >= EMAIL_OUTBOX_MAX_ATTEMPTS;
      const delay = exhausted
        ? 86400
        : emailOutboxBackoffSeconds(row.scenarioKey, attemptNo);
      const acknowledged = await finishEmailOutboxClaim(
        this.prisma,
        row,
        {
          status: EmailOutboxStatus.FAILED,
          lastError: exhausted ? `DLQ_EXHAUSTED:${message}` : message,
          availableAt: new Date(Date.now() + delay * 1000),
        },
        {
          emailOutboxId: outboxRowId,
          attemptNo,
          provider: this.getDeliveryAttemptProvider(),
          transportHost: this.getTransportHost(),
          result: 'FAILED',
          errorMessage: message,
        },
      );
      if (!acknowledged) return skipped;
      this.logger.error(
        `Real-time email dispatch failed outboxId=${outboxRowId} to=${maskEmailForLog(normalizedEmail)} error=${message}`,
      );
      return {
        outboxId: outboxRowId,
        dispatchStatus: 'FAILED',
        providerMessageId: null,
        errorMessage: message,
      };
    }
  }

  private formatSafeEmailError(error: unknown): string {
    const errorLike = error as {
      name?: unknown;
      message?: unknown;
      statusCode?: unknown;
      status?: unknown;
      code?: unknown;
    };
    const parts = [
      typeof errorLike?.name === 'string' ? errorLike.name : null,
      typeof errorLike?.code === 'string' ? errorLike.code : null,
      typeof errorLike?.statusCode === 'number'
        ? `status=${errorLike.statusCode}`
        : typeof errorLike?.status === 'number'
          ? `status=${errorLike.status}`
          : null,
      typeof errorLike?.message === 'string'
        ? errorLike.message
        : error instanceof Error
          ? error.message
          : typeof error === 'string'
            ? error
            : null,
    ].filter(Boolean);

    const raw = parts.length > 0 ? parts.join(': ') : 'Unknown email error';
    return this.truncateForLog(this.redactSensitiveText(raw), 240);
  }

  private redactSensitiveText(value: string): string {
    return value
      .replace(/https?:\/\/\S+/gi, '[url-redacted]')
      .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[email-redacted]')
      .replace(
        /\b(api[_-]?key|secret|token|otp|code|password)=?[^\s&]*/gi,
        '$1=[redacted]',
      )
      .replace(/\b[A-Za-z0-9_-]{32,}\b/g, '[token-redacted]');
  }

  private extractFirstActionLink(html: string): string | null {
    const match = String(html ?? '').match(/href=["']([^"']+)["']/i);
    const candidate = match?.[1]?.trim();
    return candidate && /^https?:\/\//i.test(candidate) ? candidate : null;
  }

  private truncateForLog(value: string, maxLength = 160): string {
    const trimmed = value.trim();
    if (trimmed.length <= maxLength) {
      return trimmed;
    }

    return `${trimmed.slice(0, maxLength - 3)}...`;
  }
}
