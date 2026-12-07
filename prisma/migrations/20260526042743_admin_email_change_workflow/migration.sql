CREATE TYPE "AdminEmailChangeStatus" AS ENUM ('PENDING_VERIFICATION', 'PENDING_APPROVAL', 'APPROVED', 'REJECTED', 'CANCELLED');



ALTER TYPE "NotificationType" ADD VALUE 'ADMIN_EMAIL_CHANGE_REQUESTED';
ALTER TYPE "NotificationType" ADD VALUE 'ADMIN_EMAIL_CHANGE_APPROVED';
ALTER TYPE "NotificationType" ADD VALUE 'ADMIN_EMAIL_CHANGE_REJECTED';

CREATE TABLE "admin_email_change_requests" (
    "_id" UUID NOT NULL,
    "adminId" UUID NOT NULL,
    "currentEmail" TEXT NOT NULL,
    "newEmail" TEXT NOT NULL,
    "otpHash" TEXT,
    "otpExpiresAt" TIMESTAMP(3),
    "otpVerifiedAt" TIMESTAMP(3),
    "status" "AdminEmailChangeStatus" NOT NULL DEFAULT 'PENDING_VERIFICATION',
    "rejectionReason" TEXT,
    "reviewedById" UUID,
    "reviewedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "admin_email_change_requests_pkey" PRIMARY KEY ("_id")
);

CREATE INDEX "admin_email_change_requests_adminId_status_idx" ON "admin_email_change_requests"("adminId", "status");

CREATE INDEX "admin_email_change_requests_status_createdAt_idx" ON "admin_email_change_requests"("status", "createdAt");

ALTER TABLE "admin_email_change_requests" ADD CONSTRAINT "admin_email_change_requests_adminId_fkey" FOREIGN KEY ("adminId") REFERENCES "User"("_id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "admin_email_change_requests" ADD CONSTRAINT "admin_email_change_requests_reviewedById_fkey" FOREIGN KEY ("reviewedById") REFERENCES "User"("_id") ON DELETE SET NULL ON UPDATE CASCADE;
