SET lock_timeout = '5s';

ALTER TABLE "PaymentAttempt"
  ADD COLUMN IF NOT EXISTS "holdDeadlineAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "nextProbeAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "probeLeaseExpiresAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "probeCount" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "holdReleasedAt" TIMESTAMP(3);

CREATE INDEX IF NOT EXISTS "PaymentAttempt_status_nextProbeAt_idx"
  ON "PaymentAttempt"("status", "nextProbeAt");

CREATE INDEX IF NOT EXISTS "PaymentAttempt_status_holdDeadlineAt_idx"
  ON "PaymentAttempt"("status", "holdDeadlineAt");
