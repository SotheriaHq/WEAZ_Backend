import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';
import { NotificationsService } from 'src/notifications/notifications.service';
import { lockPaymentAttempt } from './payment-attempt-query';
import { buyerPaymentStatusNotice } from './payment-status-notice';
import {
  duePaymentReviewStages,
  paymentReviewSlaCandidatesQuery,
  type PaymentReviewSlaCandidate,
} from './payment-review-sla-query';

type StageResult = { buyerNotices: number; adminEscalations: number; skipped: number };

@Injectable()
export class PaymentReviewSlaService {
  private readonly logger = new Logger(PaymentReviewSlaService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
  ) {}

  async sweep(now = new Date(), batchLimit = 60) {
    const limit = Number.isInteger(batchLimit) ? Math.min(Math.max(batchLimit, 1), 120) : 60;
    const candidates = await this.prisma.$queryRaw<PaymentReviewSlaCandidate[]>(
      paymentReviewSlaCandidatesQuery(now, limit),
    );
    const result = { scanned: candidates.length, buyerNotices: 0, adminEscalations: 0, skipped: 0, failed: 0, deferred: 0 };
    const started = Date.now();
    for (const [index, candidate] of candidates.entries()) {
      if (Date.now() - started >= 45_000) {
        result.deferred = candidates.length - index;
        break;
      }
      try {
        const staged = await this.prisma.$transaction(
          tx => this.stageDue(tx, candidate, now),
          { timeout: 10_000 },
        );
        result.buyerNotices += staged.buyerNotices;
        result.adminEscalations += staged.adminEscalations;
        result.skipped += staged.skipped;
      } catch (error) {
        result.failed++;
        this.logger.warn(`Payment review SLA staging failed: ${error instanceof Error ? error.name : 'UnknownError'}`);
      }
    }
    return result;
  }

  private async stageDue(
    tx: Prisma.TransactionClient,
    candidate: PaymentReviewSlaCandidate,
    now: Date,
  ): Promise<StageResult> {
    const empty = { buyerNotices: 0, adminEscalations: 0, skipped: 1 };
    const attempt = await lockPaymentAttempt(tx, candidate.reference);
    if (!attempt || attempt.id !== candidate.id || !attempt.buyerId) return empty;

    // Re-read under the same lock used by payment transitions. A completed
    // order/refunded capture must not receive an obsolete reassurance.
    const [current] = await tx.$queryRaw<PaymentReviewSlaCandidate[]>(
      paymentReviewSlaCandidatesQuery(now, 1, attempt.id),
    );
    if (!current || current.reference !== candidate.reference) return empty;
    const markers = await tx.paymentReviewSlaMarker.findMany({
      where: { paymentAttemptId: attempt.id },
      select: { stage: true },
    });
    const recorded = markers.map(marker => marker.stage);
    const due = duePaymentReviewStages(current.observedAt, now, recorded);
    if (!due.buyer && !due.admin) return empty;

    let buyerNotices = 0;
    let adminEscalations = 0;
    if (due.buyer) {
      const notice = buyerPaymentStatusNotice(attempt, 'REVIEW', true);
      if (notice) buyerNotices = await this.notifications.stagePaymentStatusEvents(tx, [notice]);
      // If the owner has disabled this notification channel, record that the
      // reminder was evaluated instead of repeatedly trying to override it.
      await tx.paymentReviewSlaMarker.create({
        data: { paymentAttemptId: attempt.id, stage: 'BUYER_2H', captureObservedAt: current.observedAt },
      });
    }
    if (due.admin) {
      const critical = due.admin === 'ADMIN_48H';
      const hours = critical ? 48 : 24;
      const title = critical ? 'Critical unresolved payment review (48 hours)' : 'Unresolved payment review (24 hours)';
      const message = `Payment ${attempt.reference} has recorded capture evidence and remains unresolved after ${hours} hours. Finance review is required; do not initiate an automatic refund or fulfilment.`;
      const dedupeKey = `payment-review-sla:${attempt.id}:${due.admin}`;
      const alert = await tx.operationalAlert.upsert({
        where: { dedupeKey },
        create: {
          category: 'PAYMENT',
          severity: critical ? 'CRITICAL' : 'HIGH',
          event: `PAYMENT_REVIEW_SLA_${hours}H`,
          title, message, entityType: 'PaymentAttempt', entityId: attempt.id,
          userId: attempt.buyerId, correlationId: attempt.correlationId,
          dedupeKey,
          metadata: { observedAt: current.observedAt.toISOString(), stage: due.admin },
        },
        update: {},
      });
      const notified = await this.notifications.stageFinancePaymentReviewEscalation(tx, {
        id: alert.id, title, message, severity: alert.severity, event: alert.event,
      });
      if (notified > 0) await tx.operationalAlert.update({
        where: { id: alert.id }, data: { notificationQueuedAt: now },
      });
      await tx.paymentReviewSlaMarker.createMany({
        data: [due.admin, ...(critical && !recorded.includes('ADMIN_24H') ? ['ADMIN_24H'] : [])]
          .map(stage => ({ paymentAttemptId: attempt.id, stage, captureObservedAt: current.observedAt })),
        skipDuplicates: true,
      });
      adminEscalations++;
    }
    return { buyerNotices, adminEscalations, skipped: 0 };
  }
}
