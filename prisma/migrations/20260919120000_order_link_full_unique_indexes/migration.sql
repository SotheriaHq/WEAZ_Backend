
DROP INDEX IF EXISTS "MessageThreadOrderLink_orderId_key";
CREATE UNIQUE INDEX "MessageThreadOrderLink_orderId_key"
  ON "MessageThreadOrderLink"("orderId");

DROP INDEX IF EXISTS "MessageThreadOrderLink_customOrderId_key";
CREATE UNIQUE INDEX "MessageThreadOrderLink_customOrderId_key"
  ON "MessageThreadOrderLink"("customOrderId");
