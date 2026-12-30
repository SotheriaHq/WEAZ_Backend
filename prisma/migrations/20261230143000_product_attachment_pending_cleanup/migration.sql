-- Explicit pending marker; no pre-existing uploads are marked or deleted.
ALTER TABLE "FileUpload" ADD COLUMN "productAttachmentPendingAt" TIMESTAMP(3);
CREATE INDEX "FileUpload_pending_product_attachment_idx" ON "FileUpload"("fileType", "productAttachmentPendingAt", "_id");
