BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '15s';
ALTER TABLE "RefreshToken"
  ADD COLUMN "issuedAuthVersion" INTEGER NOT NULL DEFAULT -1;
ALTER TABLE "RefreshToken"
  ADD CONSTRAINT "RefreshToken_issuedAuthVersion_check" CHECK ("issuedAuthVersion" >= -1);
COMMIT;
