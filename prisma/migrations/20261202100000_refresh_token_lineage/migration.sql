-- Refresh-token reuse detection. Existing sessions keep working: their current
-- secret still verifies by hash, and their first rotation moves them onto the
-- generation-carrying format. Both columns have constant defaults, so adding
-- them rewrites no rows and fires no row triggers.
BEGIN;
SET LOCAL lock_timeout = '3s';
ALTER TABLE "RefreshToken"
  ADD COLUMN "refreshGeneration" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "refreshRotatedAt" TIMESTAMP(3);
ALTER TABLE "RefreshToken"
  ADD CONSTRAINT "RefreshToken_refreshGeneration_nonnegative" CHECK ("refreshGeneration" >= 0);
COMMIT;
