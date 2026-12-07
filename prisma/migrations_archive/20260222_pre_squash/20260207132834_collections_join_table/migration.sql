ALTER TABLE "Product" DROP CONSTRAINT "Product_collectionId_fkey";

ALTER TABLE "Collection" ADD COLUMN     "archivedFromStatus" "CollectionStatus";

ALTER TABLE "Product" ALTER COLUMN "collectionId" DROP NOT NULL;

CREATE TABLE "CollectionProduct" (
    "_id" UUID NOT NULL,
    "collectionId" UUID NOT NULL,
    "productId" UUID NOT NULL,
    "orderIndex" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CollectionProduct_pkey" PRIMARY KEY ("_id")
);

CREATE INDEX "CollectionProduct_productId_idx" ON "CollectionProduct"("productId");

CREATE INDEX "CollectionProduct_collectionId_orderIndex_idx" ON "CollectionProduct"("collectionId", "orderIndex");

CREATE UNIQUE INDEX "CollectionProduct_collectionId_productId_key" ON "CollectionProduct"("collectionId", "productId");

ALTER TABLE "CollectionProduct" ADD CONSTRAINT "CollectionProduct_collectionId_fkey" FOREIGN KEY ("collectionId") REFERENCES "Collection"("_id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "CollectionProduct" ADD CONSTRAINT "CollectionProduct_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Product"("_id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "Product" ADD CONSTRAINT "Product_collectionId_fkey" FOREIGN KEY ("collectionId") REFERENCES "Collection"("_id") ON DELETE SET NULL ON UPDATE CASCADE;
