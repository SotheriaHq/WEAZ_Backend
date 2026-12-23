CREATE TABLE "StandardDeliveryCheckoutQuote" (
  "id" UUID NOT NULL,
  "buyerId" UUID NOT NULL,
  "addressId" TEXT NOT NULL,
  "offer" JSONB NOT NULL,
  "windows" JSONB NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  "acceptedAt" TIMESTAMP(3),
  "checkoutSessionId" UUID,
  CONSTRAINT "StandardDeliveryCheckoutQuote_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "StandardDeliveryCheckoutQuote_checkoutSessionId_key" ON "StandardDeliveryCheckoutQuote"("checkoutSessionId");
CREATE INDEX "StandardDeliveryCheckoutQuote_buyerId_expiresAt_idx" ON "StandardDeliveryCheckoutQuote"("buyerId", "expiresAt");
CREATE INDEX "StandardDeliveryCheckoutQuote_expiresAt_idx" ON "StandardDeliveryCheckoutQuote"("expiresAt");
