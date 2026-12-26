ALTER TYPE "AdminAuditAction" ADD VALUE IF NOT EXISTS 'ADMIN_DISPUTE_FUNDS_RELEASE';

CREATE TABLE "CustomOrderDisputeFundsRelease" (
  "id" UUID NOT NULL,
  "customOrderId" UUID NOT NULL,
  "disputeId" UUID NOT NULL,
  "releasedById" UUID NOT NULL,
  "reason" TEXT NOT NULL,
  "amount" DECIMAL(10,2) NOT NULL,
  "currency" TEXT NOT NULL DEFAULT 'NGN',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "revokedAt" TIMESTAMP(3),
  "revokedById" UUID,
  CONSTRAINT "CustomOrderDisputeFundsRelease_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "CustomOrderDisputeFundsRelease_reason_check" CHECK (char_length(btrim("reason")) >= 10),
  CONSTRAINT "CustomOrderDisputeFundsRelease_amount_check" CHECK ("amount" >= 0),
  CONSTRAINT "CustomOrderDisputeFundsRelease_revoked_check" CHECK (("revokedAt" IS NULL) = ("revokedById" IS NULL))
);

CREATE INDEX "CustomOrderDisputeFundsRelease_customOrderId_createdAt_idx" ON "CustomOrderDisputeFundsRelease"("customOrderId", "createdAt");
CREATE INDEX "CustomOrderDisputeFundsRelease_disputeId_idx" ON "CustomOrderDisputeFundsRelease"("disputeId");
CREATE UNIQUE INDEX "CustomOrderDisputeFundsRelease_active_dispute_key" ON "CustomOrderDisputeFundsRelease"("disputeId") WHERE "revokedAt" IS NULL;

ALTER TABLE "CustomOrderDisputeFundsRelease" ADD CONSTRAINT "CustomOrderDisputeFundsRelease_customOrderId_fkey" FOREIGN KEY ("customOrderId") REFERENCES "CustomOrder"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "CustomOrderDisputeFundsRelease" ADD CONSTRAINT "CustomOrderDisputeFundsRelease_disputeId_fkey" FOREIGN KEY ("disputeId") REFERENCES "CustomOrderDispute"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
