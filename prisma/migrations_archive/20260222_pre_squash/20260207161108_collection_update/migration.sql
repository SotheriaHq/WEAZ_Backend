ALTER TABLE "CollectionProduct" ADD COLUMN     "isPrimary" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "PresignedUpload" ADD COLUMN     "collectionId" UUID,
ADD COLUMN     "orderIndex" INTEGER;
