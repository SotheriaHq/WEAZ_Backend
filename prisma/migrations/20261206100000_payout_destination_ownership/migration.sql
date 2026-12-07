
BEGIN;
SET LOCAL lock_timeout='5s';

ALTER TYPE "AdminAuditAction" ADD VALUE IF NOT EXISTS 'ADMIN_PAYOUT_DESTINATION_DECISION';
ALTER TYPE "AdminAuditAction" ADD VALUE IF NOT EXISTS 'ADMIN_PAYOUT_DESTINATION_ASSIGN';

CREATE TYPE "DestinationOwnershipStatus" AS ENUM ('UNVERIFIED', 'PENDING', 'VERIFIED', 'FAILED', 'REVIEW_REQUIRED', 'EXPIRED', 'SUPERSEDED');
CREATE TYPE "DestinationOwnershipSubject" AS ENUM ('PERSON', 'LEGAL_ENTITY', 'UNDETERMINED');

ALTER TABLE "StorePaymentAccount" ADD COLUMN "destinationRevision" INTEGER NOT NULL DEFAULT 1;
ALTER TABLE "StorePaymentAccount" ADD CONSTRAINT "StorePaymentAccount_destinationRevision_positive"
  CHECK ("destinationRevision" >= 1) NOT VALID;

ALTER TABLE "Payout" ADD COLUMN "destinationRevision" INTEGER;
ALTER TABLE "Payout" ADD COLUMN "destinationOwnershipId" UUID;

CREATE TABLE "PayoutDestinationOwnership" (
  "id" UUID NOT NULL,
  "brandId" UUID NOT NULL,
  "destinationRevision" INTEGER NOT NULL,
  "bankFingerprint" TEXT NOT NULL,
  "countryCode" TEXT NOT NULL DEFAULT 'NG',
  "currency" TEXT NOT NULL DEFAULT 'NGN',
  "paystackMerchantId" TEXT NOT NULL,
  "paystackEnvironment" TEXT NOT NULL,
  "subjectKind" "DestinationOwnershipSubject" NOT NULL DEFAULT 'UNDETERMINED',
  "subjectUserId" UUID,
  "reviewedLegalName" VARCHAR(200),
  "status" "DestinationOwnershipStatus" NOT NULL DEFAULT 'UNVERIFIED',
  "reasonCode" VARCHAR(64),
  "provenance" VARCHAR(40) NOT NULL DEFAULT 'NONE',
  "policyVersion" VARCHAR(40) NOT NULL,
  "evidenceRef" UUID,
  "evidenceVersion" INTEGER NOT NULL DEFAULT 1,
  "assignedReviewerId" UUID,
  "decidedById" UUID,
  "decisionReason" VARCHAR(500),
  "decidedAt" TIMESTAMP(3),
  "expiresAt" TIMESTAMP(3),
  "supersededAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "PayoutDestinationOwnership_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "PayoutDestinationOwnership_revision_positive" CHECK ("destinationRevision" >= 1),
  CONSTRAINT "PayoutDestinationOwnership_environment_test" CHECK ("paystackEnvironment" = 'test'),
  CONSTRAINT "PayoutDestinationOwnership_verified_provenance" CHECK (
    "status" <> 'VERIFIED' OR ("provenance" <> 'NONE' AND "subjectKind" <> 'UNDETERMINED')
  ),
  CONSTRAINT "PayoutDestinationOwnership_decision_attributed" CHECK (
    "decidedAt" IS NULL OR ("decidedById" IS NOT NULL AND "decisionReason" IS NOT NULL)
  )
);

CREATE UNIQUE INDEX "PayoutDestinationOwnership_brand_revision_key"
  ON "PayoutDestinationOwnership"("brandId", "destinationRevision");
CREATE INDEX "PayoutDestinationOwnership_review_idx"
  ON "PayoutDestinationOwnership"("status", "updatedAt");

ALTER TABLE "PayoutDestinationOwnership" ADD CONSTRAINT "PayoutDestinationOwnership_brandId_fkey"
  FOREIGN KEY ("brandId") REFERENCES "Brand"("_id") ON DELETE CASCADE ON UPDATE CASCADE;

COMMIT;
