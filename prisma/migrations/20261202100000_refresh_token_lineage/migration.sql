BEGIN;
SET LOCAL lock_timeout = '3s';
ALTER TABLE "RefreshToken"
  ADD COLUMN "refreshGeneration" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "refreshRotatedAt" TIMESTAMP(3);
ALTER TABLE "RefreshToken"
  ADD CONSTRAINT "RefreshToken_refreshGeneration_nonnegative" CHECK ("refreshGeneration" >= 0);
COMMIT;
