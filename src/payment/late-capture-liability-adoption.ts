import { ConflictException } from '@nestjs/common';
import { Prisma, LateCaptureRecoveryStatus, LateCaptureResolutionType } from '@prisma/client';
import type { LedgerService } from 'src/finance/ledger.service';
import { toExactMinorUnits } from 'src/common/utils/money.util';

type OriginalCapture = {
  attemptId: string; buyerId: string; reference: string; merchant: string; transactionId: string;
  currency: string; grossMinor: number; netMinor: number; feeMinor: number;
};

const reject = () => new ConflictException('Recorded late payment evidence requires Finance review; do not pay again.');

export async function validateRecordedLateCaptureLiability(
  tx: Prisma.TransactionClient,
  proof: OriginalCapture,
) {
  if (proof.currency !== 'NGN' || !Number.isSafeInteger(proof.netMinor) || proof.netMinor <= 0 ||
      !Number.isSafeInteger(proof.grossMinor) || !Number.isSafeInteger(proof.feeMinor) ||
      proof.feeMinor < 0 || proof.netMinor + proof.feeMinor !== proof.grossMinor ||
      !proof.buyerId || !proof.reference || !proof.merchant || !proof.transactionId) throw reject();
  await tx.$queryRaw`SELECT id FROM "PaymentAttempt" WHERE id=${proof.attemptId}::uuid FOR UPDATE`;
  const attempt = await tx.paymentAttempt.findUnique({ where: { id: proof.attemptId } });
  if (!attempt || attempt.reference !== proof.reference || attempt.buyerId !== proof.buyerId ||
      attempt.provider !== 'PAYSTACK' || attempt.paystackMerchantId !== proof.merchant ||
      attempt.paystackEnvironment !== 'test' || attempt.providerTransactionId !== proof.transactionId ||
      attempt.currency !== proof.currency || toExactMinorUnits(attempt.amount, proof.currency) !== BigInt(proof.netMinor) ||
      attempt.orderIds.length || attempt.customOrderId || !attempt.holdReleasedAt ||
      !['EXPIRED', 'PROCESSING'].includes(attempt.status)) throw reject();

  await tx.$queryRaw`SELECT id FROM "LateCaptureRecovery" WHERE "paymentAttemptId"=${attempt.id}::uuid FOR UPDATE`;
  const liability = await tx.lateCaptureRecovery.findUnique({ where: { paymentAttemptId: attempt.id } });
  if (!liability || liability.status !== LateCaptureRecoveryStatus.DETECTED ||
      liability.paymentReference !== attempt.reference || liability.buyerId !== attempt.buyerId ||
      liability.provider !== 'PAYSTACK' || liability.providerMode !== attempt.providerMode ||
      liability.providerTransactionId !== proof.transactionId || liability.captureCurrency !== proof.currency ||
      toExactMinorUnits(liability.captureAmount, proof.currency) !== BigInt(proof.grossMinor) ||
      !liability.unappliedLedgerTxId || liability.settlementLedgerTxId || liability.providerRefundId ||
      liability.providerRefundStatus || liability.refundLeaseToken || liability.refundAttempts !== 0 ||
      liability.resolvedAt || liability.refundSubmittedAt) throw reject();

  const capture = await tx.paymentCaptureEvidence.findMany({ where: { paymentAttemptId: attempt.id } });
  if (capture.length !== 1 || capture[0].provider !== 'PAYSTACK' || capture[0].environment !== 'test' ||
      capture[0].paystackMerchantId !== proof.merchant || capture[0].reference !== proof.reference ||
      capture[0].providerTransactionId !== proof.transactionId || capture[0].currency !== proof.currency ||
      capture[0].amountMinor !== BigInt(proof.grossMinor) || capture[0].disposition !== 'LATE_LIABILITY') throw reject();
  const [unapplied, priorReversal, standardRefunds, customRefunds, captureRefunds] = await Promise.all([
    tx.ledgerTransaction.findUnique({ where: { id: liability.unappliedLedgerTxId },
      include: { entries: { include: { account: true } } } }),
    tx.ledgerTransaction.findUnique({ where: { idempotencyKey: `ledger:late-capture:${attempt.id}:reconcile_reversal` } }),
    tx.standardOrderRefund.count({ where: { paymentAttemptId: attempt.id } }),
    tx.customOrderQueueRefund.count({ where: { paymentAttemptId: attempt.id } }),
    tx.paymentCaptureRefund.count({ where: { paymentAttemptId: attempt.id } }),
  ]);
  const ledgerMatches = unapplied?.type === 'PAYMENT_RECEIVED' &&
    unapplied.referenceType === 'LateCaptureRecovery' && unapplied.referenceId === liability.id &&
    unapplied.idempotencyKey === `ledger:late-capture:${attempt.id}:unapplied_received` &&
    unapplied.currency === proof.currency &&
    toExactMinorUnits(unapplied.totalAmount, proof.currency) === BigInt(proof.grossMinor) &&
    unapplied.entries.length === 2 &&
    [['SYSTEM:GATEWAY_RECEIVABLES','DEBIT','ASSET'], ['SYSTEM:UNAPPLIED_CUSTOMER_FUNDS','CREDIT','LIABILITY']]
      .every(([code,direction,type]) => unapplied.entries.some(entry => entry.account.code === code &&
        entry.account.type === type && entry.account.isSystemAccount && entry.account.currency === proof.currency &&
        entry.direction === direction && toExactMinorUnits(entry.amount,proof.currency) === BigInt(proof.grossMinor)));
  if (!ledgerMatches || priorReversal || standardRefunds || customRefunds || captureRefunds) throw reject();

  return { attempt, liability, capture };
}

export async function adoptRecordedLateCaptureLiability<T extends { orderId: string }>(
  tx: Prisma.TransactionClient,
  ledger: Pick<LedgerService, 'postLateCaptureReconciliationReversal'>,
  proof: OriginalCapture,
  placeOrder: () => Promise<T>,
) {
  const { attempt, liability, capture } = await validateRecordedLateCaptureLiability(tx, proof);
  const reversal = await ledger.postLateCaptureReconciliationReversal(tx, {
    recoveryId: liability.id, paymentAttemptId: attempt.id, paymentReference: proof.reference,
    totalAmount: liability.captureAmount, currency: proof.currency,
    metadata: { originalCaptureEvidenceId: capture[0].id, verifiedTransactionId: proof.transactionId },
  });
  if (!reversal?.id) throw reject();
  const claimed = await tx.paymentCaptureEvidence.updateMany({ where: { id: capture[0].id, disposition: 'LATE_LIABILITY' },
    data: { disposition: 'APPLIED' } });
  if (claimed.count !== 1) throw reject();
  const placed = await placeOrder();
  const order = await tx.order.findUnique({ where: { id: placed.orderId } });
  const committed = await tx.paymentAttempt.findUnique({ where: { id: attempt.id } });
  if (!order || order.buyerId !== proof.buyerId || order.paymentReference !== proof.reference ||
      order.unifiedCheckoutSessionId !== attempt.checkoutSessionId || order.currency !== proof.currency ||
      toExactMinorUnits(order.totalAmount, proof.currency) !== BigInt(proof.netMinor) ||
      order.paymentStatus !== 'PAID' || !committed || committed.status !== 'PAID' ||
      committed.orderIds.length !== 1 || committed.orderIds[0] !== order.id ||
      committed.providerTransactionId !== proof.transactionId) throw reject();
  const transitioned = await tx.lateCaptureRecovery.updateMany({
    where: { id: liability.id, status: LateCaptureRecoveryStatus.DETECTED, settlementLedgerTxId: null,
      refundLeaseToken: null, providerRefundId: null },
    data: { status: LateCaptureRecoveryStatus.RECONCILED_PAID, resolutionType: LateCaptureResolutionType.RECONCILED_TO_PAID,
      settlementLedgerTxId: reversal.id, resolvedAt: new Date(), resolutionNote:'Original capture adopted with exact verified order terms' },
  });
  if (transitioned.count !== 1) throw reject();
  return placed;
}
