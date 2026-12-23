import { PaymentAttempt, Prisma } from '@prisma/client';
import type { PrismaService } from 'src/prisma/prisma.service';
import { toExactMinorUnits } from 'src/common/utils/money.util';
import { captureEvidenceIdentity } from './payment-capture-evidence';
import type {
  AcceptedStandardRecoveryV2, StandardRecoveryDatabase, StandardRecoveryTransaction, VerifiedStandardCapture,
} from './standard-capture-recovery-v2';

type DB = Pick<PrismaService, '$transaction'>;
type Hooks = {
  readCurrentAndLock: (
    tx: Prisma.TransactionClient, attempt: PaymentAttempt, original: AcceptedStandardRecoveryV2,
  ) => ReturnType<StandardRecoveryTransaction['lockAndReadCurrentTerms']>;
  placeFromLockedOriginal: (
    tx: Prisma.TransactionClient, attempt: PaymentAttempt,
    input: Parameters<StandardRecoveryTransaction['placeExactlyOneOrderAndPreserveEvidence']>[0],
  ) => ReturnType<StandardRecoveryTransaction['placeExactlyOneOrderAndPreserveEvidence']>;
};
const asObject = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const providerKey = (attempt: PaymentAttempt) => {
  const id = captureEvidenceIdentity(attempt, 'identity');
  return id && attempt.paystackMerchantId
    ? [id.provider, id.environment, attempt.paystackMerchantId].join(':')
    : null;
};
const isRetryable = (error: unknown) => {
  const prismaError = error as {
    code?: string;
    meta?: { code?: string; driverAdapterError?: { cause?: { originalCode?: string; code?: string } } };
  } | null;
  const driverCause = prismaError?.meta?.driverAdapterError?.cause;
  return prismaError?.code === 'P2034' ||
    (prismaError?.code === 'P2010' && (
      prismaError.meta?.code === '40001' ||
      driverCause?.originalCode === '40001' ||
      driverCause?.code === '40001'
    ));
};

export function prismaStandardRecoveryDatabase(db: DB, hooks: Hooks): StandardRecoveryDatabase {
  return {
    async serializable<T>(apply: (tx: StandardRecoveryTransaction) => Promise<T>): Promise<T> {
      for (let count = 0; ; count++) {
        try {
          return await db.$transaction(async (tx) => {
            let locked: PaymentAttempt | undefined;
            let claimed: VerifiedStandardCapture | null = null;
            return apply({
              async lockAttempt(attemptId) {
                if (locked) throw new Error('Only one original attempt can be recovered in a transaction');
                const rows = await tx.$queryRaw<PaymentAttempt[]>`
                  SELECT * FROM "PaymentAttempt" WHERE id = ${attemptId}::uuid FOR UPDATE
                `;
                locked = rows[0];
                const attempt = locked;
                if (!attempt?.buyerId) return null;
                const submitted = asObject(attempt.requestSnapshot);
                const result = asObject(attempt.responseSnapshot);
                const providerNamespace = providerKey(attempt);
                const orderId = attempt.orderIds.length === 1 ? attempt.orderIds[0] : null;
                const applied = asObject(result.standardRecoveryV2Applied);
                const appliedCapture = attempt.status === 'PAID' && orderId && applied.orderId === orderId &&
                  providerNamespace && attempt.providerTransactionId && applied.transactionId === attempt.providerTransactionId
                  ? { orderId, providerNamespace, transactionId: attempt.providerTransactionId } : undefined;
                return {
                  attemptId: attempt.id, buyerId: attempt.buyerId,
                  eligibleReleasedAttempt: attempt.subjectType === 'UNIFIED_CHECKOUT' && attempt.provider === 'PAYSTACK' &&
                    attempt.paystackEnvironment === 'test' && !!providerNamespace && !!attempt.checkoutSessionId &&
                    ['EXPIRED','PROCESSING'].includes(attempt.status) && !!attempt.holdReleasedAt &&
                    !attempt.customOrderId && attempt.orderIds.length === 0 && !result.supersededAt,
                  terminalReviewOrRefund: result.releasedBuyerDecision === 'REFUND_REVIEW_REQUESTED' ||
                    !!result.hasActivePaystackDispute || !!result.hasLostPaystackChargeback || !!result.lateCaptureRecoveryId,
                  original: (submitted.standardRecoveryV2 ?? null) as AcceptedStandardRecoveryV2 | null,
                  appliedCapture,
                };
              },
              async lockAndReadCurrentTerms(original) {
                if (!locked) throw new Error('Recovery attempt must be locked first');
                const [session] = await tx.$queryRaw<{ id: string }[]>`
                  SELECT id FROM "CheckoutSession" WHERE id = ${locked.checkoutSessionId}::uuid
                    AND "buyerId" = ${locked.buyerId}::uuid AND status::text = 'EXPIRED' AND "failureReason" = 'ATTEMPT_EXPIRED'
                  FOR UPDATE
                `;
                if (!session) return { terms: null, sellerEligible: false, shopperEligible: false, exactStockAvailable: false };
                return hooks.readCurrentAndLock(tx, locked, original);
              },
              async claimUniqueOriginalCapture(proof) {
                const attempt = locked;
                if (!attempt || claimed || attempt.id !== proof.attemptId || attempt.buyerId !== proof.buyerId ||
                    providerKey(attempt) !== proof.providerNamespace || attempt.currency !== proof.currency ||
                    !Number.isSafeInteger(proof.grossMinor) || proof.grossMinor <= 0) return false;
                const id = captureEvidenceIdentity(attempt, proof.transactionId);
                if (!id || id.providerTransactionId !== proof.transactionId) return false;
                const result = await tx.paymentCaptureEvidence.createMany({
                  data: [{
                    paymentAttemptId: attempt.id, provider: id.provider, environment: id.environment,
                    paystackMerchantId: attempt.paystackMerchantId, providerTransactionId: id.providerTransactionId,
                    reference: attempt.reference, currency: proof.currency, amountMinor: BigInt(proof.grossMinor),
                    disposition: 'APPLIED', discoverySource: 'standard-recovery-v2',
                  }],
                  skipDuplicates: true,
                });
                if (result.count !== 1) return false;
                claimed = proof;
                return true;
              },
              async placeExactlyOneOrderAndPreserveEvidence(input) {
                const attempt = locked;
                if (!attempt || !claimed || claimed !== input.verified) throw new Error('Original capture not claimed');
                const result = await hooks.placeFromLockedOriginal(tx, attempt, input);
                const [order] = await tx.$queryRaw<{ id: string; buyerId: string | null; paymentReference: string | null; currency: string; paymentStatus: string; totalAmount: Prisma.Decimal }[]>`
                  SELECT "_id" AS id, "buyerId", "paymentReference", currency, "paymentStatus", "totalAmount" FROM "Order"
                  WHERE "unifiedCheckoutSessionId" = ${attempt.checkoutSessionId}::uuid
                  LIMIT 2
                `.then(rows => rows.length === 1 ? rows : []);
                const [finalAttempt] = await tx.$queryRaw<{ status: string; orderIds: string[]; providerTransactionId: string | null }[]>`
                  SELECT status, "orderIds", "providerTransactionId" FROM "PaymentAttempt" WHERE id = ${attempt.id}::uuid
                `;
                if (!order || order.id !== result.orderId || order.buyerId !== attempt.buyerId ||
                    order.paymentReference !== attempt.reference || order.currency !== input.verified.currency || order.paymentStatus !== 'PAID' ||
                    toExactMinorUnits(order.totalAmount, order.currency) !== BigInt(input.verified.netMinor) || finalAttempt?.status !== 'PAID' ||
                    finalAttempt.orderIds.length !== 1 || finalAttempt.orderIds[0] !== order.id ||
                    finalAttempt.providerTransactionId !== claimed.transactionId)
                  throw new Error('Recovery placement did not preserve authoritative order and capture linkage');
                await tx.$executeRaw`
                  UPDATE "PaymentAttempt" SET "responseSnapshot" = COALESCE("responseSnapshot", '{}'::jsonb) ||
                    ${JSON.stringify({ standardRecoveryV2Applied: { orderId: order.id, transactionId: claimed.transactionId } })}::jsonb
                  WHERE id = ${attempt.id}::uuid
                `;
                return result;
              },
            });
          }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
        } catch (error) {
          if (!isRetryable(error) || count >= 3) throw error;
        }
      }
    },
  };
}
