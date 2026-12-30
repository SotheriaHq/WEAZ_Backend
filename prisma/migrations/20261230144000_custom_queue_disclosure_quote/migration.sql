ALTER TABLE "CustomOrderCheckoutIntent" ADD COLUMN "queueDisclosureVersion" TEXT;
ALTER TABLE "CustomOrderCheckoutSession" ADD COLUMN "queueDisclosureVersion" TEXT;

CREATE TABLE "CustomQueueDisclosureQuote" (
  "id" UUID NOT NULL,
  "buyerId" UUID NOT NULL,
  "version" TEXT NOT NULL,
  "materialDigest" TEXT NOT NULL,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  "acceptedAt" TIMESTAMP(3),
  "checkoutSessionId" UUID,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "CustomQueueDisclosureQuote_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "CustomQueueDisclosureQuote_checkoutSessionId_key" ON "CustomQueueDisclosureQuote"("checkoutSessionId");
CREATE INDEX "CustomQueueDisclosureQuote_buyerId_expiresAt_idx" ON "CustomQueueDisclosureQuote"("buyerId", "expiresAt");
CREATE INDEX "CustomQueueDisclosureQuote_expiresAt_idx" ON "CustomQueueDisclosureQuote"("expiresAt");
ALTER TABLE "CustomQueueDisclosureQuote" ADD CONSTRAINT "CustomQueueDisclosureQuote_buyerId_fkey" FOREIGN KEY ("buyerId") REFERENCES "User"("_id") ON DELETE CASCADE ON UPDATE CASCADE;
