import { Injectable, Logger, Optional } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { LateCaptureRecoveryService } from 'src/finance/late-capture-recovery.service';
import { ExcessCaptureRefundsService } from 'src/finance/excess-capture-refunds.service';
import { ReconciliationService } from 'src/finance/reconciliation.service';
import { PaymentReviewSlaService } from './payment-review-sla.service';
import { PaymentService } from './payment.service';
import { PaymentRuntimeHealthService } from './payment-runtime-health.service';
import { MonitoringService } from 'src/monitoring/monitoring.service';

@Injectable()
export class PaymentOpsCronService {
  private readonly logger = new Logger(PaymentOpsCronService.name);

  constructor(
    private readonly paymentService: PaymentService,
    private readonly paymentRuntimeHealthService: PaymentRuntimeHealthService,
    @Optional()
    private readonly lateCaptureRecovery?: LateCaptureRecoveryService,
    @Optional()
    private readonly excessCaptureRefunds?: ExcessCaptureRefundsService,
    @Optional()
    private readonly reconciliation?: ReconciliationService,
    @Optional()
    private readonly monitoring?: MonitoringService,
    @Optional()
    private readonly paymentReviewSla?: PaymentReviewSlaService,
  ) {}

  @Cron(CronExpression.EVERY_10_MINUTES)
  async reconcileStalePaymentAttempts(): Promise<void> {
    await this.runStage('stale-payment-reconcile', async () => {
      const result = await this.paymentService.reconcileStalePaymentAttempts(
        {
          olderThanMinutes: 30,
          limit: 120,
        },
        'system-cron',
      );
      if (result.scanned > 0 || result.failed.length > 0) {
        this.logger.log(
          `Stale payment reconcile scanned=${result.scanned} updated=${result.updated} failed=${result.failed.length}`,
        );
      }
      return {
        scanned: result.scanned,
        updated: result.updated,
        failed: result.failed.length,
      };
    });
  }

  @Cron(CronExpression.EVERY_10_MINUTES)
  async pollLateCaptureRefunds(): Promise<void> {
    if (!this.lateCaptureRecovery) return;
    const service = this.lateCaptureRecovery;
    await this.runStage('late-capture-refund-poll', async () => {
      const result = await service.processPendingRefunds();
      if (result.scanned > 0) {
        this.logger.log(
          `Late capture refund poll scanned=${result.scanned} settled=${result.settled} failed=${result.failed} ambiguous=${result.ambiguous}`,
        );
      }
      return { ...result };
    });
  }

  @Cron(CronExpression.EVERY_10_MINUTES)
  async pollAdditionalCaptureRefunds(): Promise<void> {
    if (!this.excessCaptureRefunds) return;
    const service = this.excessCaptureRefunds;
    await this.runStage('additional-capture-refund-poll', async () => {
      const result = await service.processPending();
      const backlog = await service.backlog();
      if (result.scanned > 0 || backlog.due > 0) {
        this.logger.log(
          `Additional capture refund poll scanned=${result.scanned} settled=${result.settled} attention=${result.attention} due=${backlog.due} oldestDueSeconds=${backlog.oldestDueSeconds ?? 0} parked=${backlog.parked}`,
        );
      }
      return { ...result, ...backlog };
    });
  }

  @Cron(CronExpression.EVERY_MINUTE)
  async resumeReconciliationRuns(): Promise<void> {
    if (!this.reconciliation) return;
    const service = this.reconciliation;
    await this.runStage('reconciliation-run-resume', async () => {
      const result = await service.processDueRuns();
      return { ...result };
    });
  }

  @Cron(CronExpression.EVERY_10_MINUTES)
  async stagePaymentReviewSlaNotices(): Promise<void> {
    if (!this.paymentReviewSla) return;
    const service = this.paymentReviewSla;
    await this.runStage('payment-review-sla', async () => {
      const result = await service.sweep();
      if (result.failed > 0) this.logger.warn(`Payment review SLA staging failures=${result.failed}`);
      return { ...result };
    });
  }

  private async runStage(
    name: string,
    work: () => Promise<Record<string, unknown>>,
  ): Promise<void> {
    const startedAt = Date.now();
    try {
      const details = await work();
      await this.paymentRuntimeHealthService.recordCronHeartbeat(name, 'ok', {
        ...details,
        durationMs: Date.now() - startedAt,
      });
    } catch (error) {
      this.logger.warn(
        `${name} cron failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      await this.paymentRuntimeHealthService.recordCronHeartbeat(name, 'error', {
        error: error instanceof Error ? error.message : String(error),
        durationMs: Date.now() - startedAt,
      });
      this.monitoring?.emitAlert({
        category: 'QUEUE',
        severity: 'error',
        event: 'scheduled_job_failed',
        title: `Scheduled job failed: ${name}`,
        message: `The ${name} scheduled job failed and will retry on its next run.`,
        entityType: 'ScheduledJob',
        entityId: name,
        metadata: {
          errorName: error instanceof Error ? error.name : 'UnknownError',
        },
      });
    }
  }

  @Cron(CronExpression.EVERY_MINUTE)
  async reprocessPendingWebhookReceipts(): Promise<void> {
    try {
      const result =
        await this.paymentService.reprocessPendingWebhookReceipts(80);
      if (result.scanned > 0 || result.failed > 0) {
        this.logger.log(
          `Webhook receipt reprocess scanned=${result.scanned} processed=${result.processed} skipped=${result.skipped} failed=${result.failed}`,
        );
      }

      await this.paymentRuntimeHealthService.recordCronHeartbeat(
        'webhook-reprocess',
        'ok',
        {
          scanned: result.scanned,
          processed: result.processed,
          skipped: result.skipped,
          failed: result.failed,
        },
      );
    } catch (error) {
      this.logger.warn(
        `Webhook receipt reprocess cron failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );

      await this.paymentRuntimeHealthService.recordCronHeartbeat(
        'webhook-reprocess',
        'error',
        {
          error: error instanceof Error ? error.message : String(error),
        },
      );
    }
  }

  @Cron(CronExpression.EVERY_5_MINUTES)
  async reconcilePaidUnifiedCheckoutFinalization(): Promise<void> {
    try {
      const result =
        await this.paymentService.reconcilePaidUnifiedCheckoutFinalization(120);

      if (result.scanned > 0 || result.failed.length > 0) {
        this.logger.log(
          `Paid unified finalize reconcile scanned=${result.scanned} finalized=${result.finalized} failed=${result.failed.length}`,
        );
      }

      let stranded = { scanned: 0, released: 0, expired: 0, failed: 0 };
      try {
        const recovered =
          await this.paymentService.recoverStrandedCheckoutReservations();
        stranded = { ...recovered, failed: recovered.failed.length };
        if (recovered.scanned > 0) {
          this.logger.log(
            `Stranded checkout reservations scanned=${recovered.scanned} released=${recovered.released} expired=${recovered.expired} failed=${recovered.failed.length}`,
          );
        }
      } catch (error) {
        this.logger.warn(
          `Stranded checkout reservation recovery failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }

      await this.paymentRuntimeHealthService.recordCronHeartbeat(
        'paid-unified-finalize-reconcile',
        'ok',
        {
          scanned: result.scanned,
          finalized: result.finalized,
          failed: result.failed.length,
          strandedScanned: stranded.scanned,
          strandedReleased: stranded.released,
          strandedExpired: stranded.expired,
          strandedFailed: stranded.failed,
        },
      );
    } catch (error) {
      this.logger.warn(
        `Paid unified finalize reconcile cron failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );

      await this.paymentRuntimeHealthService.recordCronHeartbeat(
        'paid-unified-finalize-reconcile',
        'error',
        {
          error: error instanceof Error ? error.message : String(error),
        },
      );
    }
  }

  @Cron(CronExpression.EVERY_DAY_AT_2AM)
  async purgeOldPaymentTelemetry(): Promise<void> {
    try {
      const result = await this.paymentService.purgeOldPaymentTelemetry();

      if (
        result.paymentEventsDeleted > 0 ||
        result.retryHistoryDeleted > 0 ||
        result.webhookIngressAuditsDeleted > 0
      ) {
        this.logger.log(
          `Payment telemetry retention deleted events=${result.paymentEventsDeleted} retries=${result.retryHistoryDeleted} audits=${result.webhookIngressAuditsDeleted}`,
        );
      }

      await this.paymentRuntimeHealthService.recordCronHeartbeat(
        'payment-telemetry-retention',
        'ok',
        {
          paymentEventsDeleted: result.paymentEventsDeleted,
          retryHistoryDeleted: result.retryHistoryDeleted,
          webhookIngressAuditsDeleted: result.webhookIngressAuditsDeleted,
          retainedDays: result.retainedDays,
        },
      );
    } catch (error) {
      this.logger.warn(
        `Payment telemetry retention cron failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );

      await this.paymentRuntimeHealthService.recordCronHeartbeat(
        'payment-telemetry-retention',
        'error',
        {
          error: error instanceof Error ? error.message : String(error),
        },
      );
    }
  }
}
