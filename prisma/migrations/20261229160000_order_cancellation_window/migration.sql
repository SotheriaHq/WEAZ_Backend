-- The brand's own cancellation window ("none", "1h", "6h" or "24h") as it stood
-- when a ready-made order was placed. Orders placed earlier keep NULL, which
-- reads as "none".
ALTER TABLE "Order" ADD COLUMN IF NOT EXISTS "cancellationWindow" TEXT;

-- A shopper's own cancellation is a refund trigger of its own.
ALTER TABLE "StandardOrderRefund" DROP CONSTRAINT IF EXISTS "StandardOrderRefund_trigger_check";
ALTER TABLE "StandardOrderRefund" ADD CONSTRAINT "StandardOrderRefund_trigger_check" CHECK ("trigger" IN
  ('RETURN', 'SLA_TIMEOUT', 'ADMIN_SLA_CANCEL', 'PRODUCT_REMOVAL', 'ADMIN', 'SHOPPER_CANCEL'));
