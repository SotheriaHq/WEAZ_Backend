
DO $$ BEGIN
  CREATE TYPE "BrandBalanceAdjustmentType" AS ENUM (
    'REFUND_CLAWBACK',
    'CHARGEBACK',
    'MANUAL_DEBIT',
    'MANUAL_CREDIT'
  );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE "BrandBalanceAdjustmentStatus" AS ENUM (
    'OUTSTANDING',
    'PARTIALLY_RECOVERED',
    'RECOVERED',
    'WAIVED'
  );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE TABLE IF NOT EXISTS "BrandBalanceAdjustment" (
  "id"              UUID NOT NULL DEFAULT gen_random_uuid(),
  "brandId"         UUID NOT NULL,
  "type"            "BrandBalanceAdjustmentType" NOT NULL,
  "status"          "BrandBalanceAdjustmentStatus" NOT NULL DEFAULT 'OUTSTANDING',
  "amount"          DECIMAL(18,2) NOT NULL,
  "recoveredAmount" DECIMAL(18,2) NOT NULL DEFAULT 0,
  "currency"        TEXT NOT NULL DEFAULT 'NGN',
  "reason"          TEXT NOT NULL,
  "customOrderId"   UUID,
  "orderId"         UUID,
  "createdById"     UUID,
  "settledAt"       TIMESTAMP(3),
  "createdAt"       TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"       TIMESTAMP(3) NOT NULL,
  CONSTRAINT "BrandBalanceAdjustment_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "BrandBalanceRecovery" (
  "id"            UUID NOT NULL DEFAULT gen_random_uuid(),
  "adjustmentId"  UUID NOT NULL,
  "amount"        DECIMAL(18,2) NOT NULL,
  "currency"      TEXT NOT NULL DEFAULT 'NGN',
  "customOrderId" UUID,
  "orderId"       UUID,
  "note"          TEXT,
  "createdAt"     TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "BrandBalanceRecovery_pkey" PRIMARY KEY ("id")
);

DO $$ BEGIN
  ALTER TABLE "BrandBalanceAdjustment"
    ADD CONSTRAINT "BrandBalanceAdjustment_brandId_fkey"
    FOREIGN KEY ("brandId") REFERENCES "Brand"("_id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE "BrandBalanceRecovery"
    ADD CONSTRAINT "BrandBalanceRecovery_adjustmentId_fkey"
    FOREIGN KEY ("adjustmentId") REFERENCES "BrandBalanceAdjustment"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE INDEX IF NOT EXISTS "BrandBalanceAdjustment_brandId_status_idx"
  ON "BrandBalanceAdjustment" ("brandId", "status");
CREATE INDEX IF NOT EXISTS "BrandBalanceAdjustment_brandId_createdAt_idx"
  ON "BrandBalanceAdjustment" ("brandId", "createdAt");
CREATE INDEX IF NOT EXISTS "BrandBalanceRecovery_adjustmentId_createdAt_idx"
  ON "BrandBalanceRecovery" ("adjustmentId", "createdAt");

ALTER TABLE "CustomOrder"
  ADD COLUMN IF NOT EXISTS "brandDebtAckAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "brandDebtAckAmount" DECIMAL(18,2);

ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'BRAND_BALANCE_ADJUSTED';
