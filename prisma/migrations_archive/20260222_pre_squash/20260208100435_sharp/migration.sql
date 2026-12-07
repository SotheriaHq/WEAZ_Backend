CREATE TYPE "BulkUploadStatus" AS ENUM ('PENDING', 'PROCESSING', 'COMPLETED', 'FAILED', 'PARTIAL');

CREATE TYPE "BulkUploadRowStatus" AS ENUM ('PENDING', 'PROCESSING', 'SUCCESS', 'FAILED', 'SKIPPED');

ALTER TABLE "Collection" ADD COLUMN     "deleteExpiresAt" TIMESTAMP(3),
ADD COLUMN     "deletedAt" TIMESTAMP(3),
ADD COLUMN     "draftVersion" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "lastActivityAt" TIMESTAMP(3);

CREATE TABLE "CollectionDraftSession" (
    "_id" UUID NOT NULL,
    "collectionId" UUID NOT NULL,
    "ownerId" UUID NOT NULL,
    "sessionToken" TEXT NOT NULL,
    "deviceName" TEXT,
    "deviceType" TEXT,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastHeartbeatAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "isActive" BOOLEAN NOT NULL DEFAULT true,

    CONSTRAINT "CollectionDraftSession_pkey" PRIMARY KEY ("_id")
);

CREATE TABLE "CollectionBulkUploadJob" (
    "_id" UUID NOT NULL,
    "collectionId" UUID NOT NULL,
    "ownerId" UUID NOT NULL,
    "status" "BulkUploadStatus" NOT NULL DEFAULT 'PENDING',
    "mode" TEXT,
    "totalRows" INTEGER NOT NULL DEFAULT 0,
    "processedRows" INTEGER NOT NULL DEFAULT 0,
    "successRows" INTEGER NOT NULL DEFAULT 0,
    "failedRows" INTEGER NOT NULL DEFAULT 0,
    "errorSummary" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "completedAt" TIMESTAMP(3),

    CONSTRAINT "CollectionBulkUploadJob_pkey" PRIMARY KEY ("_id")
);

CREATE TABLE "CollectionBulkUploadRow" (
    "_id" UUID NOT NULL,
    "jobId" UUID NOT NULL,
    "rowIndex" INTEGER NOT NULL,
    "rowId" TEXT,
    "status" "BulkUploadRowStatus" NOT NULL DEFAULT 'PENDING',
    "errorMessage" TEXT,
    "payload" JSONB,
    "createdProductId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CollectionBulkUploadRow_pkey" PRIMARY KEY ("_id")
);

CREATE UNIQUE INDEX "CollectionDraftSession_sessionToken_key" ON "CollectionDraftSession"("sessionToken");

CREATE INDEX "CollectionDraftSession_collectionId_isActive_idx" ON "CollectionDraftSession"("collectionId", "isActive");

CREATE INDEX "CollectionDraftSession_ownerId_idx" ON "CollectionDraftSession"("ownerId");

CREATE INDEX "CollectionDraftSession_expiresAt_idx" ON "CollectionDraftSession"("expiresAt");

CREATE INDEX "CollectionBulkUploadJob_collectionId_createdAt_idx" ON "CollectionBulkUploadJob"("collectionId", "createdAt");

CREATE INDEX "CollectionBulkUploadJob_ownerId_createdAt_idx" ON "CollectionBulkUploadJob"("ownerId", "createdAt");

CREATE INDEX "CollectionBulkUploadJob_status_createdAt_idx" ON "CollectionBulkUploadJob"("status", "createdAt");

CREATE INDEX "CollectionBulkUploadRow_jobId_status_idx" ON "CollectionBulkUploadRow"("jobId", "status");

CREATE INDEX "CollectionBulkUploadRow_rowId_idx" ON "CollectionBulkUploadRow"("rowId");

CREATE UNIQUE INDEX "CollectionBulkUploadRow_jobId_rowIndex_key" ON "CollectionBulkUploadRow"("jobId", "rowIndex");

CREATE UNIQUE INDEX "CollectionBulkUploadRow_jobId_rowId_key" ON "CollectionBulkUploadRow"("jobId", "rowId");

CREATE INDEX "Collection_deletedAt_idx" ON "Collection"("deletedAt");

CREATE INDEX "Collection_deleteExpiresAt_idx" ON "Collection"("deleteExpiresAt");

CREATE INDEX "Collection_lastActivityAt_idx" ON "Collection"("lastActivityAt");

ALTER TABLE "CollectionDraftSession" ADD CONSTRAINT "CollectionDraftSession_collectionId_fkey" FOREIGN KEY ("collectionId") REFERENCES "Collection"("_id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "CollectionDraftSession" ADD CONSTRAINT "CollectionDraftSession_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "User"("_id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "CollectionBulkUploadJob" ADD CONSTRAINT "CollectionBulkUploadJob_collectionId_fkey" FOREIGN KEY ("collectionId") REFERENCES "Collection"("_id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "CollectionBulkUploadJob" ADD CONSTRAINT "CollectionBulkUploadJob_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "User"("_id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "CollectionBulkUploadRow" ADD CONSTRAINT "CollectionBulkUploadRow_jobId_fkey" FOREIGN KEY ("jobId") REFERENCES "CollectionBulkUploadJob"("_id") ON DELETE CASCADE ON UPDATE CASCADE;
