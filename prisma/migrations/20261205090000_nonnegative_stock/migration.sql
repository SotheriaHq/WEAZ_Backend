BEGIN;
SET LOCAL lock_timeout = '3s';
ALTER TABLE "ProductVariant" ADD CONSTRAINT "ProductVariant_stock_nonnegative" CHECK (stock >= 0) NOT VALID;
ALTER TABLE "Product" ADD CONSTRAINT "Product_totalStock_nonnegative" CHECK ("totalStock" >= 0) NOT VALID;
COMMIT;

ALTER TABLE "ProductVariant" VALIDATE CONSTRAINT "ProductVariant_stock_nonnegative";
ALTER TABLE "Product" VALIDATE CONSTRAINT "Product_totalStock_nonnegative";
