ALTER TYPE "PaymentSubjectType" ADD VALUE 'UNIFIED_CHECKOUT';

ALTER TABLE "PaymentAttempt" ADD COLUMN     "unifiedCheckoutManifestJson" JSONB;
