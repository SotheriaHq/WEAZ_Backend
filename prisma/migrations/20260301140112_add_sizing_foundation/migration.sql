CREATE TYPE "SizingMode" AS ENUM ('NONE', 'RTW', 'CUSTOM', 'RTW_PLUS_CUSTOM');

CREATE TYPE "RtwSizeType" AS ENUM ('PREDEFINED', 'FREEFORM', 'MIXED');

CREATE TYPE "FitPreference" AS ENUM ('SLIM', 'REGULAR', 'LOOSE', 'OVERSIZED');

CREATE TYPE "AgeGroup" AS ENUM ('ADULT', 'CHILD');

CREATE TYPE "Gender" AS ENUM ('MEN', 'WOMEN', 'UNISEX');

CREATE TYPE "MeasurementPointCategory" AS ENUM ('UPPER_BODY', 'ARMS', 'LOWER_BODY', 'LENGTH', 'GENERAL', 'ACCESSORIES');

CREATE TYPE "MeasurementPointSource" AS ENUM ('SYSTEM', 'BRAND_FREEFORM');

CREATE TYPE "FreeformPointStatus" AS ENUM ('BRAND_ONLY', 'APPROVED_GLOBAL', 'REJECTED');

CREATE TYPE "BrandSizeChartStatus" AS ENUM ('DRAFT', 'PENDING', 'PUBLISHED', 'SENT_BACK');

CREATE TYPE "DisputeStatus" AS ENUM ('OPEN', 'IN_PROGRESS', 'RESOLVED', 'CLOSED');

CREATE TYPE "DisputeResolution" AS ENUM ('ACCEPT_REFUND', 'PARTIAL_REFUND', 'REJECT_CLAIM', 'ESCALATED');

ALTER TABLE "CartItem" ADD COLUMN     "requiredMeasurementKeys" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN     "sizeFitData" JSONB,
ADD COLUMN     "sizingMode" "SizingMode" NOT NULL DEFAULT 'NONE';

ALTER TABLE "Collection" ADD COLUMN     "customFreeformPointIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN     "customGender" "Gender",
ADD COLUMN     "customMeasurementKeys" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN     "fitPreference" "FitPreference",
ADD COLUMN     "rtwSizeSystem" TEXT,
ADD COLUMN     "rtwSizeType" "RtwSizeType",
ADD COLUMN     "rtwSizes" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN     "sizingMode" "SizingMode" NOT NULL DEFAULT 'NONE',
ADD COLUMN     "targetAgeGroup" "AgeGroup" NOT NULL DEFAULT 'ADULT';

ALTER TABLE "Product" ADD COLUMN     "customFreeformPointIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN     "customGender" "Gender",
ADD COLUMN     "customMeasurementKeys" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN     "fitPreference" "FitPreference",
ADD COLUMN     "rtwLinkedToInventory" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "rtwSizeSystem" TEXT,
ADD COLUMN     "rtwSizeType" "RtwSizeType",
ADD COLUMN     "sizingMode" "SizingMode" NOT NULL DEFAULT 'NONE',
ADD COLUMN     "targetAgeGroup" "AgeGroup" NOT NULL DEFAULT 'ADULT';

ALTER TABLE "StoreCollection" ADD COLUMN     "derivedSizeRange" TEXT;

ALTER TABLE "UserSizeFitProfile" ADD COLUMN     "fitPreference" "FitPreference" DEFAULT 'REGULAR',
ADD COLUMN     "label" TEXT NOT NULL DEFAULT 'My Measurements',
ADD COLUMN     "preferredLengthUnit" TEXT NOT NULL DEFAULT 'CM',
ADD COLUMN     "preferredWeightUnit" TEXT NOT NULL DEFAULT 'KG',
ADD COLUMN     "version" INTEGER NOT NULL DEFAULT 0;

CREATE TABLE "MeasurementPoint" (
    "id" UUID NOT NULL,
    "key" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "description" TEXT,
    "category" "MeasurementPointCategory" NOT NULL,
    "gender" "Gender",
    "source" "MeasurementPointSource" NOT NULL DEFAULT 'SYSTEM',
    "status" "FreeformPointStatus" NOT NULL DEFAULT 'APPROVED_GLOBAL',
    "brandId" UUID,
    "minValueCm" DECIMAL(7,2),
    "maxValueCm" DECIMAL(7,2),
    "minValueChildCm" DECIMAL(7,2),
    "maxValueChildCm" DECIMAL(7,2),
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "submittedAt" TIMESTAMP(3),
    "reviewedAt" TIMESTAMP(3),
    "reviewedById" UUID,
    "rejectionReason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "MeasurementPoint_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "BrandSizeChart" (
    "id" UUID NOT NULL,
    "brandId" UUID NOT NULL,
    "version" INTEGER NOT NULL,
    "status" "BrandSizeChartStatus" NOT NULL DEFAULT 'DRAFT',
    "data" JSONB NOT NULL,
    "notes" TEXT,
    "publishedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BrandSizeChart_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "SizingTemplate" (
    "id" UUID NOT NULL,
    "brandId" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "config" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SizingTemplate_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "OrderItem" (
    "id" UUID NOT NULL,
    "orderId" UUID NOT NULL,
    "productId" UUID NOT NULL,
    "brandId" UUID NOT NULL,
    "buyerId" UUID,
    "quantity" INTEGER NOT NULL DEFAULT 1,
    "currency" TEXT NOT NULL DEFAULT 'NGN',
    "unitPrice" DECIMAL(10,2) NOT NULL,
    "totalPrice" DECIMAL(10,2) NOT NULL,
    "selectedSize" TEXT,
    "selectedColor" TEXT,
    "sizingMode" "SizingMode" NOT NULL DEFAULT 'NONE',
    "requiredMeasurementKeys" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "sizeFitSnapshot" JSONB,
    "correctionDeadline" TIMESTAMP(3),
    "thumbnailAtPurchase" TEXT,
    "nameAtPurchase" TEXT,
    "skuAtPurchase" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "OrderItem_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "SizingDispute" (
    "id" UUID NOT NULL,
    "orderItemId" UUID NOT NULL,
    "buyerId" UUID NOT NULL,
    "brandId" UUID NOT NULL,
    "status" "DisputeStatus" NOT NULL DEFAULT 'OPEN',
    "resolution" "DisputeResolution",
    "buyerReason" TEXT,
    "brandResponse" TEXT,
    "adminNotes" TEXT,
    "openedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "respondByAt" TIMESTAMP(3),
    "resolvedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SizingDispute_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "MeasurementPoint_key_key" ON "MeasurementPoint"("key");

CREATE INDEX "MeasurementPoint_category_gender_isActive_idx" ON "MeasurementPoint"("category", "gender", "isActive");

CREATE INDEX "MeasurementPoint_source_brandId_status_idx" ON "MeasurementPoint"("source", "brandId", "status");

CREATE INDEX "MeasurementPoint_status_idx" ON "MeasurementPoint"("status");

CREATE INDEX "BrandSizeChart_brandId_createdAt_idx" ON "BrandSizeChart"("brandId", "createdAt");

CREATE INDEX "BrandSizeChart_status_idx" ON "BrandSizeChart"("status");

CREATE UNIQUE INDEX "BrandSizeChart_brandId_version_key" ON "BrandSizeChart"("brandId", "version");

CREATE INDEX "SizingTemplate_brandId_idx" ON "SizingTemplate"("brandId");

CREATE INDEX "OrderItem_orderId_idx" ON "OrderItem"("orderId");

CREATE INDEX "OrderItem_productId_idx" ON "OrderItem"("productId");

CREATE INDEX "OrderItem_brandId_idx" ON "OrderItem"("brandId");

CREATE INDEX "OrderItem_buyerId_idx" ON "OrderItem"("buyerId");

CREATE INDEX "OrderItem_createdAt_idx" ON "OrderItem"("createdAt");

CREATE INDEX "SizingDispute_status_idx" ON "SizingDispute"("status");

CREATE INDEX "SizingDispute_buyerId_createdAt_idx" ON "SizingDispute"("buyerId", "createdAt");

CREATE INDEX "SizingDispute_brandId_createdAt_idx" ON "SizingDispute"("brandId", "createdAt");

ALTER TABLE "MeasurementPoint" ADD CONSTRAINT "MeasurementPoint_brandId_fkey" FOREIGN KEY ("brandId") REFERENCES "Brand"("_id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "BrandSizeChart" ADD CONSTRAINT "BrandSizeChart_brandId_fkey" FOREIGN KEY ("brandId") REFERENCES "Brand"("_id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "SizingTemplate" ADD CONSTRAINT "SizingTemplate_brandId_fkey" FOREIGN KEY ("brandId") REFERENCES "Brand"("_id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "OrderItem" ADD CONSTRAINT "OrderItem_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order"("_id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "OrderItem" ADD CONSTRAINT "OrderItem_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Product"("_id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "OrderItem" ADD CONSTRAINT "OrderItem_brandId_fkey" FOREIGN KEY ("brandId") REFERENCES "Brand"("_id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "SizingDispute" ADD CONSTRAINT "SizingDispute_orderItemId_fkey" FOREIGN KEY ("orderItemId") REFERENCES "OrderItem"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE INDEX IF NOT EXISTS "MeasurementPoint_label_trgm_idx"
ON "MeasurementPoint"
USING gin ("label" gin_trgm_ops);
