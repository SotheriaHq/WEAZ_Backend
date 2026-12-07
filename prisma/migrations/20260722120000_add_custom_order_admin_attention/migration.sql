ALTER TABLE "CustomOrder"
  ADD COLUMN "adminAttentionRequiredAt" TIMESTAMP(3),
  ADD COLUMN "adminAttentionReason" TEXT,
  ADD COLUMN "adminAttentionClearedAt" TIMESTAMP(3),
  ADD COLUMN "adminAttentionClearedById" UUID;

CREATE INDEX "CustomOrder_adminAttentionRequiredAt_idx"
  ON "CustomOrder"("adminAttentionRequiredAt");
