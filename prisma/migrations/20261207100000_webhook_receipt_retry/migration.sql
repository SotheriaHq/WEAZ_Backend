SET lock_timeout = '5s';

ALTER TABLE "PaymentEvent"
  ADD COLUMN IF NOT EXISTS "processingAttempts" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "nextAttemptAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "leaseExpiresAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "reviewRequiredAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "lastProcessingError" VARCHAR(500);

CREATE INDEX IF NOT EXISTS "PaymentEvent_type_processedAt_reviewRequiredAt_nextAttemptAt_idx"
  ON "PaymentEvent"("type", "processedAt", "reviewRequiredAt", "nextAttemptAt");
