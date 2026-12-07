

ALTER TABLE "Payout" ALTER COLUMN "status" DROP DEFAULT;

ALTER TYPE "PayoutStatus" RENAME TO "PayoutStatus_old";

CREATE TYPE "PayoutStatus" AS ENUM (
  'PENDING_APPROVAL',
  'APPROVED',
  'PROCESSING',
  'PAID',
  'FAILED',
  'REJECTED',
  'ON_HOLD',
  'RECONCILIATION_REVIEW'
);

ALTER TABLE "Payout"
  ALTER COLUMN "status" TYPE "PayoutStatus"
  USING (
    CASE
      WHEN "status"::text = 'PENDING' THEN 'PENDING_APPROVAL'
      ELSE "status"::text
    END
  )::"PayoutStatus";

ALTER TABLE "Payout" ALTER COLUMN "status" SET DEFAULT 'PENDING_APPROVAL';

DROP TYPE "PayoutStatus_old";
