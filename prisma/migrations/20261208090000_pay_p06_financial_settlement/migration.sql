ALTER TYPE "AdminAuditAction" ADD VALUE IF NOT EXISTS 'ADMIN_FINANCE_ADDITIONAL_CAPTURE_REFUND';
ALTER TYPE "AdminAuditAction" ADD VALUE IF NOT EXISTS 'ADMIN_FINANCE_ADDITIONAL_CAPTURE_RECONCILE';
ALTER TYPE "AdminAuditAction" ADD VALUE IF NOT EXISTS 'ADMIN_ORDER_REFUND_RESUBMIT';
ALTER TYPE "LedgerTransactionType" ADD VALUE IF NOT EXISTS 'PROVIDER_FEE';

SET lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS "PaymentCaptureRefund" (
  "id" UUID NOT NULL,
  "captureEvidenceId" UUID NOT NULL,
  "paymentAttemptId" UUID NOT NULL,
  "provider" VARCHAR(20) NOT NULL,
  "amount" DECIMAL(12,2) NOT NULL,
  "currency" VARCHAR(3) NOT NULL,
  "status" VARCHAR(20) NOT NULL DEFAULT 'PENDING',
  "providerRefundId" VARCHAR(64),
  "providerRefundStatus" VARCHAR(32),
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "leaseToken" UUID,
  "lockedAt" TIMESTAMP(3),
  "submittedAt" TIMESTAMP(3),
  "lastError" VARCHAR(120),
  "reason" VARCHAR(500) NOT NULL,
  "requestedById" UUID,
  "settlementLedgerTxId" UUID,
  "settledAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "PaymentCaptureRefund_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "PaymentCaptureRefund_status_check"
    CHECK ("status" IN ('PENDING', 'PROCESSING', 'SETTLED', 'FAILED', 'NEEDS_ATTENTION')),
  CONSTRAINT "PaymentCaptureRefund_amount_check" CHECK ("amount" > 0),
  CONSTRAINT "PaymentCaptureRefund_settled_check"
    CHECK ("status" <> 'SETTLED' OR ("providerRefundId" IS NOT NULL AND "settlementLedgerTxId" IS NOT NULL AND "settledAt" IS NOT NULL)),
  CONSTRAINT "PaymentCaptureRefund_captureEvidenceId_fkey"
    FOREIGN KEY ("captureEvidenceId") REFERENCES "PaymentCaptureEvidence"("id")
    ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "PaymentCaptureRefund_paymentAttemptId_fkey"
    FOREIGN KEY ("paymentAttemptId") REFERENCES "PaymentAttempt"("id")
    ON DELETE RESTRICT ON UPDATE RESTRICT
);

CREATE UNIQUE INDEX IF NOT EXISTS "PaymentCaptureRefund_captureEvidenceId_key"
  ON "PaymentCaptureRefund" ("captureEvidenceId");
CREATE INDEX IF NOT EXISTS "PaymentCaptureRefund_status_updatedAt_idx"
  ON "PaymentCaptureRefund" ("status", "updatedAt");
CREATE INDEX IF NOT EXISTS "PaymentCaptureRefund_paymentAttemptId_idx"
  ON "PaymentCaptureRefund" ("paymentAttemptId");
CREATE INDEX IF NOT EXISTS "PaymentCaptureRefund_provider_providerRefundId_idx"
  ON "PaymentCaptureRefund" ("provider", "providerRefundId");

ALTER TABLE "ProviderRefundIdentity"
  ADD COLUMN IF NOT EXISTS "captureRefundId" UUID;

ALTER TABLE "ProviderRefundIdentity"
  DROP CONSTRAINT IF EXISTS "ProviderRefundIdentity_one_target",
  ADD CONSTRAINT "ProviderRefundIdentity_one_target"
    CHECK (num_nonnulls("standardRefundId", "customRefundId", "lateCaptureRecoveryId", "captureRefundId") = 1);

CREATE INDEX IF NOT EXISTS "ProviderRefundIdentity_captureRefundId_idx"
  ON "ProviderRefundIdentity" ("captureRefundId");

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'ProviderRefundIdentity_captureRefundId_fkey'
  ) THEN
    ALTER TABLE "ProviderRefundIdentity"
      ADD CONSTRAINT "ProviderRefundIdentity_captureRefundId_fkey"
      FOREIGN KEY ("captureRefundId") REFERENCES "PaymentCaptureRefund"("id")
      ON DELETE RESTRICT ON UPDATE RESTRICT;
  END IF;
END $$;

CREATE OR REPLACE FUNCTION aru_register_capture_refund_identity() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE gateway text; scope text;
BEGIN
  IF NEW."providerRefundId" IS NULL THEN RETURN NEW; END IF;
  SELECT upper(p.provider), aru_refund_origin(p) INTO gateway, scope FROM "PaymentAttempt" p WHERE id = NEW."paymentAttemptId";
  IF upper(NEW.provider) <> gateway THEN
    RAISE EXCEPTION 'REFUND_CAPTURE_PROVIDER_MISMATCH' USING ERRCODE = '23514';
  END IF;
  INSERT INTO "ProviderRefundIdentity"(
    origin, provider, "providerRefundId", "paymentAttemptId",
    "standardRefundId", "customRefundId", "lateCaptureRecoveryId", "captureRefundId"
  )
  VALUES(scope, gateway, NEW."providerRefundId", NEW."paymentAttemptId", NULL::uuid, NULL::uuid, NULL::uuid, NEW.id)
  ON CONFLICT(provider, origin, "providerRefundId") DO NOTHING;
  IF NOT EXISTS(
    SELECT 1 FROM "ProviderRefundIdentity" i
    WHERE i.origin = scope AND i.provider = gateway
      AND i."providerRefundId" = NEW."providerRefundId"
      AND i."paymentAttemptId" = NEW."paymentAttemptId"
      AND i."standardRefundId" IS NULL
      AND i."customRefundId" IS NULL
      AND i."lateCaptureRecoveryId" IS NULL
      AND i."captureRefundId" IS NOT DISTINCT FROM NEW.id
  ) THEN
    RAISE EXCEPTION 'REFUND_PROVIDER_ID_ALREADY_LINKED' USING ERRCODE = '23505', CONSTRAINT = 'ProviderRefundIdentity_pkey';
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS "PaymentCaptureRefund_provider_identity" ON "PaymentCaptureRefund";
CREATE TRIGGER "PaymentCaptureRefund_provider_identity"
  AFTER INSERT OR UPDATE OF "providerRefundId", "provider", "paymentAttemptId"
  ON "PaymentCaptureRefund" FOR EACH ROW
  EXECUTE FUNCTION aru_register_capture_refund_identity();

ALTER TABLE "StandardOrderRefund"
  ADD COLUMN IF NOT EXISTS "submissionGeneration" INTEGER NOT NULL DEFAULT 0;
