ALTER TABLE "ProductReview" ADD COLUMN     "activeReviewKey" TEXT DEFAULT 'ACTIVE';

CREATE UNIQUE INDEX "ProductReview_userId_productId_activeReviewKey_key" ON "ProductReview"("userId", "productId", "activeReviewKey");
