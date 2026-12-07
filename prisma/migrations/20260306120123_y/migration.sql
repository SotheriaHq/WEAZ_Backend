CREATE TYPE "BrandVerificationStatus" AS ENUM ('NOT_SUBMITTED', 'PENDING', 'APPROVED', 'REJECTED');

CREATE TYPE "ReactivationRequestStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED');



ALTER TYPE "AdminAuditAction" ADD VALUE 'ADMIN_USER_DATA_EXPORT';
ALTER TYPE "AdminAuditAction" ADD VALUE 'ADMIN_USER_DATA_WIPE';

ALTER TYPE "FileType" ADD VALUE 'BRAND_VERIFICATION';

ALTER TABLE "Brand" ADD COLUMN     "verificationAddress" TEXT,
ADD COLUMN     "verificationCacKey" TEXT,
ADD COLUMN     "verificationClientEstimate" TEXT,
ADD COLUMN     "verificationNinKey" TEXT,
ADD COLUMN     "verificationPhoto1Key" TEXT,
ADD COLUMN     "verificationPhoto2Key" TEXT,
ADD COLUMN     "verificationRejectionReason" TEXT,
ADD COLUMN     "verificationReviewedAt" TIMESTAMP(3),
ADD COLUMN     "verificationReviewedById" UUID,
ADD COLUMN     "verificationStatus" "BrandVerificationStatus" NOT NULL DEFAULT 'NOT_SUBMITTED',
ADD COLUMN     "verificationSubmittedAt" TIMESTAMP(3);

ALTER TABLE "User" ADD COLUMN     "authVersion" INTEGER NOT NULL DEFAULT 0;

CREATE TABLE "BreakGlassRecoveryToken" (
    "_id" UUID NOT NULL,
    "jtiHash" TEXT NOT NULL,
    "ipAddress" TEXT,
    "userAgentHash" TEXT,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "usedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BreakGlassRecoveryToken_pkey" PRIMARY KEY ("_id")
);

CREATE TABLE "AccountReactivationRequest" (
    "_id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "emailSnapshot" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "status" "ReactivationRequestStatus" NOT NULL DEFAULT 'PENDING',
    "adminNote" TEXT,
    "reviewedById" UUID,
    "reviewedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AccountReactivationRequest_pkey" PRIMARY KEY ("_id")
);

CREATE UNIQUE INDEX "BreakGlassRecoveryToken_jtiHash_key" ON "BreakGlassRecoveryToken"("jtiHash");

CREATE INDEX "BreakGlassRecoveryToken_expiresAt_idx" ON "BreakGlassRecoveryToken"("expiresAt");

CREATE INDEX "BreakGlassRecoveryToken_usedAt_idx" ON "BreakGlassRecoveryToken"("usedAt");

CREATE INDEX "AccountReactivationRequest_status_createdAt_idx" ON "AccountReactivationRequest"("status", "createdAt");

CREATE INDEX "AccountReactivationRequest_userId_createdAt_idx" ON "AccountReactivationRequest"("userId", "createdAt");

CREATE INDEX "AccountReactivationRequest_userId_status_createdAt_idx" ON "AccountReactivationRequest"("userId", "status", "createdAt");

CREATE INDEX "AdminAuditLog_action_ipAddress_userAgent_createdAt_idx" ON "AdminAuditLog"("action", "ipAddress", "userAgent", "createdAt");

CREATE INDEX "PasswordResetToken_tokenHash_idx" ON "PasswordResetToken"("tokenHash");

ALTER TABLE "AccountReactivationRequest" ADD CONSTRAINT "AccountReactivationRequest_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("_id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "AccountReactivationRequest" ADD CONSTRAINT "AccountReactivationRequest_reviewedById_fkey" FOREIGN KEY ("reviewedById") REFERENCES "User"("_id") ON DELETE SET NULL ON UPDATE CASCADE;
