CREATE TYPE "PatchStatus" AS ENUM ('PENDING', 'ACCEPTED', 'REJECTED');



ALTER TYPE "NotificationType" ADD VALUE 'BRAND_PATCH_REQUEST';
ALTER TYPE "NotificationType" ADD VALUE 'BRAND_PATCH_ACCEPTED';
ALTER TYPE "NotificationType" ADD VALUE 'BRAND_PATCH_REJECTED';
ALTER TYPE "NotificationType" ADD VALUE 'CONTRIBUTION_REQUEST';
ALTER TYPE "NotificationType" ADD VALUE 'CONTRIBUTION_ACCEPTED';
ALTER TYPE "NotificationType" ADD VALUE 'CONTRIBUTION_REJECTED';

CREATE TABLE "BrandPatch" (
    "_id" UUID NOT NULL,
    "requesterId" UUID NOT NULL,
    "receiverId" UUID NOT NULL,
    "status" "PatchStatus" NOT NULL DEFAULT 'PENDING',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BrandPatch_pkey" PRIMARY KEY ("_id")
);

CREATE TABLE "ContributionRequest" (
    "_id" UUID NOT NULL,
    "requesterId" UUID NOT NULL,
    "collectionId" UUID NOT NULL,
    "status" "PatchStatus" NOT NULL DEFAULT 'PENDING',
    "message" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ContributionRequest_pkey" PRIMARY KEY ("_id")
);

CREATE INDEX "BrandPatch_requesterId_status_idx" ON "BrandPatch"("requesterId", "status");

CREATE INDEX "BrandPatch_receiverId_status_idx" ON "BrandPatch"("receiverId", "status");

CREATE UNIQUE INDEX "BrandPatch_requesterId_receiverId_key" ON "BrandPatch"("requesterId", "receiverId");

CREATE INDEX "ContributionRequest_collectionId_status_idx" ON "ContributionRequest"("collectionId", "status");

CREATE UNIQUE INDEX "ContributionRequest_requesterId_collectionId_key" ON "ContributionRequest"("requesterId", "collectionId");

ALTER TABLE "BrandPatch" ADD CONSTRAINT "BrandPatch_requesterId_fkey" FOREIGN KEY ("requesterId") REFERENCES "User"("_id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "BrandPatch" ADD CONSTRAINT "BrandPatch_receiverId_fkey" FOREIGN KEY ("receiverId") REFERENCES "User"("_id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "ContributionRequest" ADD CONSTRAINT "ContributionRequest_requesterId_fkey" FOREIGN KEY ("requesterId") REFERENCES "User"("_id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "ContributionRequest" ADD CONSTRAINT "ContributionRequest_collectionId_fkey" FOREIGN KEY ("collectionId") REFERENCES "Collection"("_id") ON DELETE CASCADE ON UPDATE CASCADE;
