ALTER TYPE "NotificationType" ADD VALUE 'TAG_MENTION';

ALTER TABLE "Collection" ADD COLUMN     "metadataEditedAt" TIMESTAMP(3);
