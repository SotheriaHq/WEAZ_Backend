ALTER TABLE "Product" ADD COLUMN     "allowBackorders" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "careInstructions" TEXT,
ADD COLUMN     "colorHexCodes" JSONB,
ADD COLUMN     "costPerItem" DECIMAL(10,2),
ADD COLUMN     "customsRegion" TEXT,
ADD COLUMN     "deletedAt" TIMESTAMP(3),
ADD COLUMN     "isPhysicalProduct" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "materials" TEXT,
ADD COLUMN     "metaDescription" TEXT,
ADD COLUMN     "metaTitle" TEXT,
ADD COLUMN     "publishAt" TIMESTAMP(3),
ADD COLUMN     "returnsEligible" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "sku" TEXT,
ADD COLUMN     "slug" TEXT,
ADD COLUMN     "trackInventory" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "weight" DECIMAL(10,3),
ADD COLUMN     "weightUnit" TEXT DEFAULT 'kg';

CREATE UNIQUE INDEX "Product_slug_key" ON "Product"("slug");

CREATE INDEX "Product_slug_idx" ON "Product"("slug");

CREATE INDEX "Product_brandId_createdAt_idx" ON "Product"("brandId", "createdAt");

CREATE INDEX "Product_brandId_price_idx" ON "Product"("brandId", "price");

CREATE INDEX "Product_brandId_viewsCount_idx" ON "Product"("brandId", "viewsCount");

CREATE INDEX "Product_isActive_brandId_idx" ON "Product"("isActive", "brandId");

CREATE INDEX "Product_deletedAt_idx" ON "Product"("deletedAt");
