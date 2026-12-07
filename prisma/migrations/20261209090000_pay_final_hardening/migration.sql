ALTER TYPE "AdminAuditAction" ADD VALUE IF NOT EXISTS 'ADMIN_FINANCE_ADDITIONAL_CAPTURE_RESUBMIT';

SET lock_timeout = '5s';

ALTER TABLE "PaymentCaptureRefund" ADD COLUMN IF NOT EXISTS "submissionGeneration" INTEGER NOT NULL DEFAULT 0;

ALTER TABLE "ReconciliationRun"
  ADD COLUMN IF NOT EXISTS "cutoffAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "progressJson" JSONB,
  ADD COLUMN IF NOT EXISTS "heartbeatAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "leaseToken" UUID;

ALTER TABLE "ReconciliationItem" ADD COLUMN IF NOT EXISTS "itemKey" VARCHAR(200);

CREATE UNIQUE INDEX IF NOT EXISTS "ReconciliationItem_runId_itemKey_key" ON "ReconciliationItem"("runId", "itemKey");

CREATE INDEX IF NOT EXISTS "ReconciliationRun_status_heartbeatAt_idx" ON "ReconciliationRun"("status", "heartbeatAt");
