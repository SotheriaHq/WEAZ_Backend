-- An invalid historical line fails validation without rewriting financial history.
BEGIN;
SET LOCAL lock_timeout = '3s';
ALTER TABLE "CheckoutSessionLine" ADD CONSTRAINT "CheckoutSessionLine_quantity_positive" CHECK (quantity > 0) NOT VALID;
ALTER TABLE "OrderItem" ADD CONSTRAINT "OrderItem_quantity_positive" CHECK (quantity > 0) NOT VALID;
COMMIT;
