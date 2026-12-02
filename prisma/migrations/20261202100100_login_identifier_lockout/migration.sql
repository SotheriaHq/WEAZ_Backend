-- Lockout state for sign-in identifiers that match no account with a password,
-- so failure, lock and suspension responses do not reveal whether an account
-- exists. Keyed by an HMAC of the normalised identifier; no email or username
-- is stored. Rows are pruned by the existing auth cleanup job.
BEGIN;
SET LOCAL lock_timeout = '3s';
CREATE TABLE "LoginIdentifierLockout" (
  "identifierHash" TEXT NOT NULL,
  "failedAttempts" INTEGER NOT NULL DEFAULT 0,
  "lastFailedAt" TIMESTAMP(3),
  "lockedUntil" TIMESTAMP(3),
  "suspendedAt" TIMESTAMP(3),
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "LoginIdentifierLockout_pkey" PRIMARY KEY ("identifierHash"),
  CONSTRAINT "LoginIdentifierLockout_failedAttempts_nonnegative" CHECK ("failedAttempts" >= 0)
);
CREATE INDEX "LoginIdentifierLockout_updatedAt_idx" ON "LoginIdentifierLockout"("updatedAt");
COMMIT;
