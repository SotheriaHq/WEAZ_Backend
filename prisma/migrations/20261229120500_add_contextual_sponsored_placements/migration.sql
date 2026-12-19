ALTER TYPE "AdminAuditAction" ADD VALUE IF NOT EXISTS 'ADMIN_SPONSORSHIP_CREATE';
ALTER TYPE "AdminAuditAction" ADD VALUE IF NOT EXISTS 'ADMIN_SPONSORSHIP_APPROVE';
ALTER TYPE "AdminAuditAction" ADD VALUE IF NOT EXISTS 'ADMIN_SPONSORSHIP_REVOKE';

CREATE TYPE "SponsoredPlacementStatus" AS ENUM ('DRAFT', 'APPROVED', 'REVOKED');

CREATE TABLE "SponsoredPlacement" (
  "id" UUID NOT NULL,
  "productId" UUID,
  "mediaId" UUID,
  "categoryId" UUID NOT NULL,
  "headline" VARCHAR(100) NOT NULL,
  "productRevision" TIMESTAMP(3) NOT NULL,
  "assetVersion" INTEGER NOT NULL,
  "assetUrl" TEXT NOT NULL,
  "status" "SponsoredPlacementStatus" NOT NULL DEFAULT 'DRAFT',
  "startsAt" TIMESTAMP(3) NOT NULL,
  "endsAt" TIMESTAMP(3) NOT NULL,
  "approvalReference" VARCHAR(100),
  "approvalExpiresAt" TIMESTAMP(3),
  "creatorActorId" UUID NOT NULL,
  "approvedAt" TIMESTAMP(3),
  "revokedAt" TIMESTAMP(3),
  "revokeReason" VARCHAR(240),
  "impressions" INTEGER NOT NULL DEFAULT 0,
  "clicks" INTEGER NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "SponsoredPlacement_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "SponsoredPlacement_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Product"("_id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "SponsoredPlacement_mediaId_fkey" FOREIGN KEY ("mediaId") REFERENCES "ProductMedia"("_id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "SponsoredPlacement_window_check" CHECK ("endsAt" > "startsAt"),
  CONSTRAINT "SponsoredPlacement_counts_check" CHECK ("impressions" >= 0 AND "clicks" >= 0)
);

CREATE INDEX "SponsoredPlacement_categoryId_status_startsAt_endsAt_idx" ON "SponsoredPlacement"("categoryId", "status", "startsAt", "endsAt");
CREATE INDEX "SponsoredPlacement_productId_idx" ON "SponsoredPlacement"("productId");
CREATE INDEX "SponsoredPlacement_mediaId_idx" ON "SponsoredPlacement"("mediaId");
CREATE INDEX "SponsoredPlacement_createdAt_id_idx" ON "SponsoredPlacement"("createdAt", "id");
