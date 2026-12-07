CREATE TABLE "StoreSizeChartAsset" (
  "brandId" UUID NOT NULL,
  "fileUploadId" UUID NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "StoreSizeChartAsset_pkey" PRIMARY KEY ("brandId", "fileUploadId"),
  CONSTRAINT "StoreSizeChartAsset_brandId_fkey" FOREIGN KEY ("brandId") REFERENCES "Brand"("_id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "StoreSizeChartAsset_fileUploadId_fkey" FOREIGN KEY ("fileUploadId") REFERENCES "FileUpload"("_id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX "StoreSizeChartAsset_fileUploadId_idx" ON "StoreSizeChartAsset"("fileUploadId");
