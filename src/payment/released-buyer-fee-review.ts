import { randomUUID } from 'node:crypto';
import { ConflictException } from '@nestjs/common';
import { AdminAuditAction, Prisma } from '@prisma/client';
import type { PrismaService } from 'src/prisma/prisma.service';
import { withSecurityTransaction } from 'src/auth/access/transactional-enforcement';
import { toExactMinorUnits } from 'src/common/utils/money.util';
import { lockPaymentAttempt } from './payment-attempt-query';
import { lockCheckoutSession } from './checkout-session-query';
import { previewSandboxProviderFeeEvidence, sandboxProviderFeePreviewAvailable } from './paystack-readonly-evidence-preview';

export const RELEASED_BUYER_FEE_REVIEW_TYPE = 'ReleasedBuyerFeeRecoveryReview';

type Approval = {
  expectedReference: string;
  expectedTransactionId: string;
  expectedGrossMinor: number;
  expectedFeeMinor: number;
  reason: string;
};
type Verified = Awaited<ReturnType<typeof previewSandboxProviderFeeEvidence>>;
type Audit = { actorId: string; ipAddress?: string | null; userAgent?: string | null };

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export async function fileReleasedBuyerFeeReview(
  db: PrismaService,
  reference: string,
  approval: Approval,
  audit: Audit,
) {
  if (approval.expectedReference !== reference || !audit.actorId || !approval.reason.trim()) {
    throw new ConflictException('An authorized reference-bound recovery review is required');
  }
  const verified = await previewSandboxProviderFeeEvidence(db, reference);
  return withSecurityTransaction(db, (tx) => fileVerifiedReleasedBuyerFeeReviewInTx(tx, verified, approval, audit));
}

export async function fileVerifiedReleasedBuyerFeeReviewInTx(
  tx: Prisma.TransactionClient,
  verified: Verified,
  approval: Approval,
  audit: Audit,
  env: NodeJS.ProcessEnv = process.env,
  now = new Date(),
) {
  const reference = verified.reference;
  const { transactionId, amountMinor, feesMinor } = verified.provider;
  if (!audit.actorId || !approval.reason.trim() || approval.expectedReference !== reference ||
      !verified.providerFeeProven || !transactionId || verified.provider.status !== 'success' ||
      transactionId !== approval.expectedTransactionId || amountMinor === null || amountMinor !== approval.expectedGrossMinor ||
      feesMinor === null || feesMinor !== approval.expectedFeeMinor ||
      amountMinor - feesMinor !== verified.expectedMinor) {
    throw new ConflictException('Authenticated original payment proof has changed or is incomplete');
  }

  const attempt = await lockPaymentAttempt(tx, reference);
  if (!attempt || !sandboxProviderFeePreviewAvailable(attempt, env) || !attempt.checkoutSessionId ||
      !['PROCESSING', 'EXPIRED', 'FAILED'].includes(attempt.status) ||
      attempt.orderIds?.length || attempt.customOrderId ||
      toExactMinorUnits(attempt.amount, attempt.currency) !== BigInt(verified.expectedMinor)) {
    throw new ConflictException('The original sandbox payment no longer qualifies for this recovery review');
  }

  const response = asRecord(attempt.responseSnapshot);
  const request = asRecord(attempt.requestSnapshot);
  const review = asRecord(response.providerEvidenceReview);
  const recordedTransactionId = review.transactionId ?? response.providerVerificationTransactionId;
  if (request.customerFeePolicy || !Array.isArray(review.reasons) ||
      review.reasons.length !== 1 || review.reasons[0] !== 'OVERPAID' ||
      review.requiresManualResolution === true ||
      (recordedTransactionId !== undefined && recordedTransactionId !== null && String(recordedTransactionId) !== transactionId) ||
      (attempt.providerTransactionId && attempt.providerTransactionId !== transactionId) ||
      response.hasActivePaystackDispute === true || response.hasLostPaystackChargeback === true ||
      (!attempt.holdReleasedAt && !response.holdDeadlineReachedAt)) {
    throw new ConflictException('This is not an isolated, released legacy buyer-fee capture');
  }

  const session = await lockCheckoutSession(tx, attempt.checkoutSessionId);
  if (!session || session.buyerId !== attempt.buyerId || session.currency !== attempt.currency ||
      session.status === 'COMPLETED' || session.expiresAt > now || !session.lines.length ||
      toExactMinorUnits(session.grandTotal, session.currency) !== BigInt(verified.expectedMinor) ||
      session.lines.some(line => line.lineType !== 'STANDARD_ITEM' || line.orderId || line.customOrderId || line.status === 'COMMITTED')) {
    throw new ConflictException('The original standard checkout is not an expired and unfulfilled commitment');
  }

  const [reserved, standardOrders, customOrders, standardRefunds, customRefunds, captureRefunds, lateRecovery, conflictingEvidence] = await Promise.all([
    tx.inventoryReservation.count({ where: { checkoutSessionId: session.id, status: { in: ['RESERVED', 'COMMITTED'] } } }),
    tx.order.count({ where: { OR: [{ unifiedCheckoutSessionId: session.id }, { paymentReference: reference }] } }),
    tx.customOrder.count({ where: { OR: [{ unifiedCheckoutSessionId: session.id }, { paymentReference: reference }] } }),
    tx.standardOrderRefund.count({ where: { paymentAttemptId: attempt.id } }),
    tx.customOrderQueueRefund.count({ where: { paymentAttemptId: attempt.id } }),
    tx.paymentCaptureRefund.count({ where: { paymentAttemptId: attempt.id } }),
    tx.lateCaptureRecovery.findUnique({ where: { paymentAttemptId: attempt.id } }),
    tx.paymentCaptureEvidence.findMany({
      where: { OR: [{ paymentAttemptId: attempt.id }, { provider: 'PAYSTACK', environment: 'test', providerTransactionId: transactionId }] },
      select: { paymentAttemptId: true, providerTransactionId: true, reference: true, currency: true, amountMinor: true, paystackMerchantId: true, disposition: true },
    }),
  ]);
  if (reserved || standardOrders || customOrders || standardRefunds || customRefunds || captureRefunds || lateRecovery ||
      conflictingEvidence.some(evidence => evidence.paymentAttemptId !== attempt.id ||
        evidence.reference !== reference || evidence.providerTransactionId !== transactionId ||
        evidence.currency !== attempt.currency || evidence.amountMinor !== BigInt(amountMinor) ||
        evidence.paystackMerchantId !== attempt.paystackMerchantId || evidence.disposition !== 'UNRESOLVED_REVIEW')) {
    throw new ConflictException('An order, reservation, competing capture or refund already exists; review that record first');
  }

  const existing = await tx.reconciliationItem.findFirst({
    where: { referenceType: RELEASED_BUYER_FEE_REVIEW_TYPE, referenceId: attempt.id },
    select: { id: true, status: true },
  });
  if (existing) return { reviewId: existing.id, reference, status: existing.status, alreadyFiled: true, paymentActionPerformed: false as const };

  const proof = { reference, providerTransactionId: transactionId, currency: attempt.currency,
    netMinor: verified.expectedMinor, grossMinor: amountMinor, feeMinor: feesMinor,
    originalCheckoutId: session.id, originalCheckoutExpiresAt: session.expiresAt.toISOString(),
    decision: 'REVIEW_FEE_FUNDING_AND_REFUND_TERMS' } as const;
  const run = await tx.reconciliationRun.create({ data: {
    scope: 'PAYMENTS', status: 'COMPLETED', startedById: audit.actorId, completedAt: now,
    filtersJson: { manual: true, scope: RELEASED_BUYER_FEE_REVIEW_TYPE },
    summaryJson: { discrepancyCount: 1, externallyExecuted: false },
  }, select: { id: true } });
  const item = await tx.reconciliationItem.create({ data: {
    runId: run.id, status: 'DISCREPANCY', referenceType: RELEASED_BUYER_FEE_REVIEW_TYPE,
    referenceId: attempt.id, itemKey: RELEASED_BUYER_FEE_REVIEW_TYPE + ':' + attempt.id,
    expectedAmount: attempt.amount, actualAmount: new Prisma.Decimal(amountMinor).div(100),
    currency: attempt.currency,
    summary: 'Released buyer-fee capture: review authorized refund terms before moving money',
    detailsJson: { ...proof, reason: approval.reason.trim().slice(0, 500), paymentActionPerformed: false },
  }, select: { id: true, status: true } });
  await tx.paymentEvent.create({ data: {
    paymentAttemptId: attempt.id, type: 'RELEASED_BUYER_FEE_REVIEW_FILED', source: 'admin-finance', processedAt: now,
    payload: { ...proof, reviewId: item.id, actorId: audit.actorId, paymentActionPerformed: false },
  } });
  await tx.adminAuditLog.create({ data: {
    id: randomUUID(), actorUserId: audit.actorId, action: AdminAuditAction.ADMIN_FINANCE_RECONCILIATION_RUN,
    targetType: 'ReconciliationItem', targetId: item.id,
    previousState: { paymentAttemptStatus: attempt.status },
    newState: { ...proof, reviewStatus: item.status, reason: approval.reason.trim().slice(0, 500), paymentActionPerformed: false },
    ipAddress: audit.ipAddress ?? null, userAgent: audit.userAgent ?? null,
  } });
  return { reviewId: item.id, reference, status: item.status, alreadyFiled: false, paymentActionPerformed: false as const };
}
