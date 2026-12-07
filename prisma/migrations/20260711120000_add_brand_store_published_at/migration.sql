ALTER TABLE "Brand" ADD COLUMN "storePublishedAt" TIMESTAMP(3);

UPDATE "Brand" SET "storePublishedAt" = CURRENT_TIMESTAMP WHERE "isStoreOpen" = true;
