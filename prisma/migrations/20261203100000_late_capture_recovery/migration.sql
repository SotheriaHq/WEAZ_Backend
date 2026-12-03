ALTER TYPE "AdminAuditAction" ADD VALUE IF NOT EXISTS 'ADMIN_FINANCE_LATE_PAYMENT_REFUND';
ALTER TYPE "AdminAuditAction" ADD VALUE IF NOT EXISTS 'ADMIN_FINANCE_LATE_PAYMENT_RECONCILE';

CREATE TYPE "LateCaptureRecoveryStatus" AS ENUM (
  'DETECTED',
  'REFUND_PENDING',
  'REFUND_PROCESSING',
  'REFUNDED',
  'REFUND_FAILED',
  'REFUND_AMBIGUOUS',
  'RECONCILED_PAID'
);

CREATE TYPE "LateCaptureResolutionType" AS ENUM (
  'REFUNDED',
  'RECONCILED_TO_PAID'
);

ALTER TABLE "PaymentAttempt"
  ADD COLUMN IF NOT EXISTS "lateCaptureCheckCount" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "lateCaptureNextCheckAt" TIMESTAMP(3);

CREATE INDEX IF NOT EXISTS "PaymentAttempt_status_provider_providerMode_lateCaptureNextCheckAt_updatedAt_idx"
  ON "PaymentAttempt" ("status", "provider", "providerMode", "lateCaptureNextCheckAt", "updatedAt");

CREATE TABLE IF NOT EXISTS "LateCaptureRecovery" (
  "id" UUID NOT NULL,
  "paymentAttemptId" UUID NOT NULL,
  "paymentReference" TEXT NOT NULL,
  "buyerId" UUID,
  "provider" TEXT NOT NULL,
  "providerMode" TEXT NOT NULL,
  "providerTransactionId" TEXT,
  "providerEventKey" TEXT,
  "captureAmount" DECIMAL(12, 2) NOT NULL,
  "captureCurrency" TEXT NOT NULL,
  "disposition" TEXT NOT NULL,
  "discoverySource" TEXT NOT NULL,
  "status" "LateCaptureRecoveryStatus" NOT NULL DEFAULT 'DETECTED',
  "resolutionType" "LateCaptureResolutionType",
  "unappliedLedgerTxId" UUID,
  "settlementLedgerTxId" UUID,
  "providerRefundId" TEXT,
  "providerRefundStatus" TEXT,
  "refundAmount" DECIMAL(12, 2),
  "refundCurrency" TEXT,
  "refundLeaseToken" UUID,
  "refundLockedAt" TIMESTAMP(3),
  "refundAttempts" INTEGER NOT NULL DEFAULT 0,
  "lastError" TEXT,
  "resolvedById" UUID,
  "resolutionNote" TEXT,
  "detectedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "refundSubmittedAt" TIMESTAMP(3),
  "resolvedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "LateCaptureRecovery_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "LateCaptureRecovery_paymentAttemptId_fkey"
    FOREIGN KEY ("paymentAttemptId") REFERENCES "PaymentAttempt"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "LateCaptureRecovery_paymentAttemptId_key"
  ON "LateCaptureRecovery" ("paymentAttemptId");
CREATE UNIQUE INDEX IF NOT EXISTS "LateCaptureRecovery_paymentReference_key"
  ON "LateCaptureRecovery" ("paymentReference");
CREATE UNIQUE INDEX IF NOT EXISTS "LateCaptureRecovery_provider_providerRefundId_key"
  ON "LateCaptureRecovery" ("provider", "providerRefundId");
CREATE INDEX IF NOT EXISTS "LateCaptureRecovery_status_createdAt_idx"
  ON "LateCaptureRecovery" ("status", "createdAt");
CREATE INDEX IF NOT EXISTS "LateCaptureRecovery_buyerId_status_idx"
  ON "LateCaptureRecovery" ("buyerId", "status");
CREATE INDEX IF NOT EXISTS "LateCaptureRecovery_providerRefundId_idx"
  ON "LateCaptureRecovery" ("providerRefundId");

ALTER TABLE "ProviderRefundIdentity"
  ADD COLUMN IF NOT EXISTS "lateCaptureRecoveryId" UUID;

ALTER TABLE "ProviderRefundIdentity"
  DROP CONSTRAINT IF EXISTS "ProviderRefundIdentity_one_target",
  ADD CONSTRAINT "ProviderRefundIdentity_one_target"
    CHECK (num_nonnulls("standardRefundId", "customRefundId", "lateCaptureRecoveryId") = 1);

CREATE INDEX IF NOT EXISTS "ProviderRefundIdentity_lateCaptureRecoveryId_idx"
  ON "ProviderRefundIdentity" ("lateCaptureRecoveryId");

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'ProviderRefundIdentity_lateCaptureRecoveryId_fkey'
  ) THEN
    ALTER TABLE "ProviderRefundIdentity"
      ADD CONSTRAINT "ProviderRefundIdentity_lateCaptureRecoveryId_fkey"
      FOREIGN KEY ("lateCaptureRecoveryId") REFERENCES "LateCaptureRecovery"("id")
      ON DELETE RESTRICT ON UPDATE RESTRICT;
  END IF;
END $$;

CREATE OR REPLACE FUNCTION wiez_register_late_capture_refund_identity() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE gateway text;
BEGIN
  IF NEW."providerRefundId" IS NULL THEN RETURN NEW; END IF;
  SELECT upper(provider) INTO gateway FROM "PaymentAttempt" WHERE id = NEW."paymentAttemptId";
  IF upper(NEW.provider) <> gateway THEN
    RAISE EXCEPTION 'REFUND_CAPTURE_PROVIDER_MISMATCH' USING ERRCODE = '23514';
  END IF;
  INSERT INTO "ProviderRefundIdentity"(
    provider, "providerRefundId", "paymentAttemptId",
    "standardRefundId", "customRefundId", "lateCaptureRecoveryId"
  )
  VALUES(gateway, NEW."providerRefundId", NEW."paymentAttemptId", NULL::uuid, NULL::uuid, NEW.id)
  ON CONFLICT(provider, "providerRefundId") DO NOTHING;
  IF NOT EXISTS(
    SELECT 1 FROM "ProviderRefundIdentity" i
    WHERE i.provider = gateway
      AND i."providerRefundId" = NEW."providerRefundId"
      AND i."paymentAttemptId" = NEW."paymentAttemptId"
      AND i."standardRefundId" IS NULL
      AND i."customRefundId" IS NULL
      AND i."lateCaptureRecoveryId" IS NOT DISTINCT FROM NEW.id
  ) THEN
    RAISE EXCEPTION 'REFUND_PROVIDER_ID_ALREADY_LINKED' USING ERRCODE = '23505', CONSTRAINT = 'ProviderRefundIdentity_pkey';
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS "LateCaptureRecovery_provider_identity" ON "LateCaptureRecovery";
CREATE TRIGGER "LateCaptureRecovery_provider_identity"
  AFTER INSERT OR UPDATE OF "providerRefundId", "provider", "paymentAttemptId"
  ON "LateCaptureRecovery" FOR EACH ROW
  EXECUTE FUNCTION wiez_register_late_capture_refund_identity();
