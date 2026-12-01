-- Run separately so the initial exclusive locks are released before scanning.
ALTER TABLE "CheckoutSessionLine" VALIDATE CONSTRAINT "CheckoutSessionLine_quantity_positive";
ALTER TABLE "OrderItem" VALIDATE CONSTRAINT "OrderItem_quantity_positive";
