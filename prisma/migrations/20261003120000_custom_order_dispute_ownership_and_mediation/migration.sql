
ALTER TYPE "CustomOrderDisputeStatus" ADD VALUE IF NOT EXISTS 'AWAITING_PARTY_CONSENT';

ALTER TYPE "CustomOrderDisputeResolution" ADD VALUE IF NOT EXISTS 'MEDIATED_EXTENSION';
ALTER TYPE "CustomOrderDisputeResolution" ADD VALUE IF NOT EXISTS 'CANCEL_AND_REFUND';
ALTER TYPE "CustomOrderDisputeResolution" ADD VALUE IF NOT EXISTS 'UPHOLD_BRAND';

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'DisputeConsentParty') THEN
    CREATE TYPE "DisputeConsentParty" AS ENUM ('BUYER', 'BRAND', 'BOTH');
  END IF;
END
$$;

ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'CUSTOM_ORDER_DISPUTE_UNCLAIMED';
ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'CUSTOM_ORDER_DISPUTE_CLAIMED';
ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'CUSTOM_ORDER_DISPUTE_PROPOSAL';
ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'CUSTOM_ORDER_DISPUTE_RESOLVED';
ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'CUSTOM_ORDER_DISPUTE_HANDOVER_REQUESTED';
ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'CUSTOM_ORDER_DISPUTE_STALE_CLAIM';

ALTER TABLE "CustomOrderDispute"
  ADD COLUMN IF NOT EXISTS "claimedByAdminId" UUID,
  ADD COLUMN IF NOT EXISTS "claimedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "claimDueAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "escalatedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "escalationCount" INTEGER NOT NULL DEFAULT 0;

ALTER TABLE "CustomOrderDispute"
  ADD COLUMN IF NOT EXISTS "handoverToAdminId" UUID,
  ADD COLUMN IF NOT EXISTS "handoverRequestedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "handoverReason" TEXT,
  ADD COLUMN IF NOT EXISTS "handoverApprovedById" UUID,
  ADD COLUMN IF NOT EXISTS "handoverApprovedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "handoverRejectedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "handoverRejectReason" TEXT;

ALTER TABLE "CustomOrderDispute"
  ADD COLUMN IF NOT EXISTS "proposedResolution" "CustomOrderDisputeResolution",
  ADD COLUMN IF NOT EXISTS "proposedByAdminId" UUID,
  ADD COLUMN IF NOT EXISTS "proposedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "proposalNote" TEXT,
  ADD COLUMN IF NOT EXISTS "proposalExtraDays" INTEGER,
  ADD COLUMN IF NOT EXISTS "proposalRefundAmount" DECIMAL(10,2),
  ADD COLUMN IF NOT EXISTS "proposalConsentBy" "DisputeConsentParty",
  ADD COLUMN IF NOT EXISTS "proposalRespondByAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "buyerConsentAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "buyerDeclinedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "brandConsentAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "brandDeclinedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "resolvedByAdminId" UUID;

CREATE INDEX IF NOT EXISTS "CustomOrderDispute_claimedByAdminId_claimDueAt_idx"
  ON "CustomOrderDispute" ("claimedByAdminId", "claimDueAt");
CREATE INDEX IF NOT EXISTS "CustomOrderDispute_claimedByAdminId_status_idx"
  ON "CustomOrderDispute" ("claimedByAdminId", "status");

UPDATE "CustomOrderDispute"
SET "claimDueAt" = "openedAt" + INTERVAL '5 hours'
WHERE "claimDueAt" IS NULL
  AND "status" IN ('OPEN', 'BRAND_RESPONDED', 'ADMIN_REVIEW');

UPDATE "CustomOrderDispute"
SET "claimedByAdminId" = "assignedAdminId",
    "claimedAt" = COALESCE("claimedAt", "openedAt")
WHERE "assignedAdminId" IS NOT NULL
  AND "claimedByAdminId" IS NULL;
