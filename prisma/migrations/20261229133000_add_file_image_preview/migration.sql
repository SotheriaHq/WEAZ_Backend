CREATE TABLE "FileImagePreview" (
    "fileUploadId" UUID NOT NULL,
    "assetVersion" INTEGER NOT NULL,
    "blurHash" VARCHAR(40) NOT NULL,
    "dominantColor" VARCHAR(7) NOT NULL,
    CONSTRAINT "FileImagePreview_pkey" PRIMARY KEY ("fileUploadId"),
    CONSTRAINT "FileImagePreview_fileUploadId_fkey" FOREIGN KEY ("fileUploadId") REFERENCES "FileUpload"("_id") ON DELETE CASCADE ON UPDATE CASCADE
);
