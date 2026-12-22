CREATE TABLE "PaymentReviewSlaMarker" (
    "paymentAttemptId" UUID NOT NULL,
    "stage" VARCHAR(24) NOT NULL,
    "captureObservedAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "PaymentReviewSlaMarker_pkey" PRIMARY KEY ("paymentAttemptId", "stage"),
    CONSTRAINT "PaymentReviewSlaMarker_stage_check" CHECK ("stage" IN ('BUYER_2H', 'ADMIN_24H', 'ADMIN_48H'))
);

ALTER TABLE "PaymentReviewSlaMarker" ADD CONSTRAINT "PaymentReviewSlaMarker_paymentAttemptId_fkey"
FOREIGN KEY ("paymentAttemptId") REFERENCES "PaymentAttempt"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE INDEX "PaymentAttempt_review_sla_paid_confirmed_idx" ON "PaymentAttempt"("confirmedAt", "id")
WHERE "status" = 'PAID' AND "buyerId" IS NOT NULL AND "confirmedAt" IS NOT NULL;

CREATE INDEX "PaymentEvent_review_sla_discrepancy_idx" ON "PaymentEvent"("createdAt", "paymentAttemptId")
WHERE "type" = 'PROVIDER_EVIDENCE_DISCREPANCY';
