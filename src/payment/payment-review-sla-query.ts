import { Prisma } from '@prisma/client';

export const PAYMENT_REVIEW_SLA_STAGES = ['BUYER_2H', 'ADMIN_24H', 'ADMIN_48H'] as const;
export type PaymentReviewSlaStage = typeof PAYMENT_REVIEW_SLA_STAGES[number];
const HOUR_MS = 60 * 60 * 1000;

export function duePaymentReviewStages(observedAt: Date, now: Date, recorded: readonly string[]) {
  const age = now.getTime() - observedAt.getTime();
  const buyer = age >= 2 * HOUR_MS && !recorded.includes('BUYER_2H');
  // A backlog first noticed after 48h should create one critical escalation,
  // not two simultaneous administrative notifications.
  const admin = age >= 48 * HOUR_MS && !recorded.includes('ADMIN_48H')
    ? 'ADMIN_48H' : age >= 24 * HOUR_MS && !recorded.includes('ADMIN_24H') && !recorded.includes('ADMIN_48H')
      ? 'ADMIN_24H' : null;
  return { buyer, admin } as const;
}

export type PaymentReviewSlaCandidate = { id: string; reference: string; observedAt: Date };

export function paymentReviewSlaCandidatesQuery(now: Date, limit: number, attemptId?: string) {
  const cutoff2h = new Date(now.getTime() - 2 * HOUR_MS);
  const cutoff24h = new Date(now.getTime() - 24 * HOUR_MS);
  const cutoff48h = new Date(now.getTime() - 48 * HOUR_MS);
  const attemptFence = attemptId ? Prisma.sql`AND pa."id" = ${attemptId}::uuid` : Prisma.empty;
  const ongoingReview = Prisma.sql`(pa."responseSnapshot"->>'recoveryAction' = 'PAYMENT_UNDER_REVIEW'
    OR jsonb_typeof(pa."responseSnapshot"->'providerEvidenceReview'->'outcome') = 'string')`;
  const notResolvedRecovery = Prisma.sql`NOT EXISTS (
    SELECT 1 FROM "LateCaptureRecovery" r WHERE r."paymentAttemptId" = pa."id"
      AND r."status" IN ('REFUNDED','RECONCILED_PAID')
  )`;
  return Prisma.sql`
    WITH candidate_evidence AS (
      -- Authoritative applied capture, but no completed linked order.
      SELECT pa."id", pa."reference", pa."confirmedAt" AS observed_at
      FROM "PaymentAttempt" pa
      LEFT JOIN "CheckoutSession" cs ON cs."id" = pa."checkoutSessionId"
      WHERE pa."status" = 'PAID' AND pa."confirmedAt" <= ${cutoff2h}
        AND pa."buyerId" IS NOT NULL AND pa."providerMode" <> 'mock' ${attemptFence}
        AND ${notResolvedRecovery}
        AND (
          (pa."subjectType" = 'UNIFIED_CHECKOUT' AND (
            cs."status" IS DISTINCT FROM 'COMPLETED'
            OR NOT EXISTS (
              SELECT 1 FROM "CheckoutSessionLine" line WHERE line."checkoutSessionId" = cs."id"
                AND line."status" = 'COMMITTED'
                AND (line."orderId" IS NOT NULL OR line."customOrderId" IS NOT NULL)
            )
          ))
          OR (pa."subjectType" <> 'UNIFIED_CHECKOUT' AND pa."customOrderId" IS NULL AND cardinality(pa."orderIds") = 0
            AND NOT EXISTS (SELECT 1 FROM "Order" o WHERE o."paymentReference" = pa."reference" AND o."buyerId" = pa."buyerId" AND o."paymentStatus" = 'PAID')
            AND NOT EXISTS (SELECT 1 FROM "CustomOrder" o WHERE o."buyerId" = pa."buyerId" AND o."paymentStatus" = 'PAID'
              AND (o."paymentReference" = pa."reference" OR (pa."checkoutIntentId" IS NOT NULL AND o."checkoutIntentId" = pa."checkoutIntentId"))))
        )
      UNION ALL
      -- Provider-confirmed late capture remains unresolved, even if an original order expired.
      SELECT pa."id", pa."reference", r."detectedAt"
      FROM "LateCaptureRecovery" r JOIN "PaymentAttempt" pa ON pa."id" = r."paymentAttemptId"
      WHERE r."detectedAt" <= ${cutoff2h} AND r."captureAmount" > 0
        AND r."status" NOT IN ('REFUNDED','RECONCILED_PAID')
        AND pa."buyerId" IS NOT NULL AND pa."providerMode" <> 'mock' ${attemptFence}
      UNION ALL
      -- Persisted excess/unresolved captures which have not been refunded.
      SELECT pa."id", pa."reference", e."createdAt"
      FROM "PaymentCaptureEvidence" e JOIN "PaymentAttempt" pa ON pa."id" = e."paymentAttemptId"
      WHERE e."createdAt" <= ${cutoff2h} AND e."amountMinor" > 0
        AND (e."disposition" = 'EXCESS_REVIEW' OR (e."disposition" = 'UNRESOLVED_REVIEW' AND ${ongoingReview}))
        AND NOT EXISTS (SELECT 1 FROM "PaymentCaptureRefund" refund WHERE refund."captureEvidenceId" = e."id" AND refund."status" = 'SETTLED')
        AND pa."buyerId" IS NOT NULL AND pa."providerMode" <> 'mock' ${attemptFence}
      UNION ALL
      -- Stored provider success with amount/fee evidence discrepancy; never
      -- infer capture from an incomplete identity, unrelated transaction, or pending status.
      SELECT pa."id", pa."reference", event."createdAt"
      FROM "PaymentEvent" event JOIN "PaymentAttempt" pa ON pa."id" = event."paymentAttemptId"
      WHERE event."type" = 'PROVIDER_EVIDENCE_DISCREPANCY' AND event."createdAt" <= ${cutoff2h}
        AND pa."provider" = 'PAYSTACK' AND pa."providerMode" <> 'mock' AND pa."buyerId" IS NOT NULL ${attemptFence}
        AND ${ongoingReview}
        AND event."payload"->>'rawStatus' = 'success'
        AND event."payload"->>'transactionId' = pa."responseSnapshot"->'providerEvidenceReview'->>'transactionId'
        AND event."payload"->>'transactionId' <> ''
        AND event."payload"->>'currency' = pa."currency"
        AND event."payload"->>'amountMinor' ~ '^[1-9][0-9]*$'
        AND event."payload"->>'expectedMinor' ~ '^[1-9][0-9]*$'
        AND jsonb_typeof(event."payload"->'reasons') = 'array'
        AND EXISTS (SELECT 1 FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(event."payload"->'reasons') = 'array' THEN event."payload"->'reasons' ELSE '[]'::jsonb END) reason(value)
          WHERE reason.value IN ('UNDERPAID','OVERPAID','CUSTOMER_FEE_UNVERIFIED','ADDITIONAL_CAPTURE','BUYER_FEE_LATE_CAPTURE_REVIEW'))
        AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(event."payload"->'reasons') = 'array' THEN event."payload"->'reasons' ELSE '[]'::jsonb END) reason(value)
          WHERE reason.value NOT IN ('UNDERPAID','OVERPAID','CUSTOMER_FEE_UNVERIFIED','ADDITIONAL_CAPTURE','BUYER_FEE_LATE_CAPTURE_REVIEW'))
        AND NOT EXISTS (
          SELECT 1 FROM "PaymentCaptureEvidence" e JOIN "PaymentCaptureRefund" refund ON refund."captureEvidenceId" = e."id"
          WHERE e."paymentAttemptId" = pa."id" AND e."providerTransactionId" = event."payload"->>'transactionId' AND refund."status" = 'SETTLED'
        )
        AND ${notResolvedRecovery}
    ), candidates AS (
      SELECT "id", "reference", MIN(observed_at) AS "observedAt"
      FROM candidate_evidence GROUP BY "id", "reference"
    )
    SELECT c."id"::text, c."reference", c."observedAt"
    FROM candidates c
    WHERE
      NOT EXISTS (SELECT 1 FROM "PaymentReviewSlaMarker" m WHERE m."paymentAttemptId" = c."id" AND m."stage" = 'BUYER_2H')
      OR (c."observedAt" <= ${cutoff24h} AND NOT EXISTS (SELECT 1 FROM "PaymentReviewSlaMarker" m WHERE m."paymentAttemptId" = c."id" AND m."stage" IN ('ADMIN_24H','ADMIN_48H')))
      OR (c."observedAt" <= ${cutoff48h} AND NOT EXISTS (SELECT 1 FROM "PaymentReviewSlaMarker" m WHERE m."paymentAttemptId" = c."id" AND m."stage" = 'ADMIN_48H'))
    ORDER BY c."observedAt", c."id"
    LIMIT ${Math.min(Math.max(Math.trunc(limit), 1), 120)}
  `;
}
