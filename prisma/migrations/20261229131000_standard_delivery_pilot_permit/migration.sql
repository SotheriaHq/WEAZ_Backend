CREATE TABLE "StandardDeliveryPilotPermit" (
 "id" UUID PRIMARY KEY,
 "shopperId" UUID NOT NULL,
 "sellerId" UUID NOT NULL,
 "sellerOwnerId" UUID NOT NULL,
 "variantId" UUID NOT NULL,
 "issuedById" UUID NOT NULL,
 "issuedByAuthVersion" INTEGER NOT NULL CHECK ("issuedByAuthVersion" >= 0),
 "merchant" TEXT NOT NULL CHECK (length("merchant") BETWEEN 1 AND 80),
 "destinationCatalog" JSONB NOT NULL CHECK (jsonb_typeof("destinationCatalog") = 'array'),
 "issuedAt" TIMESTAMP(3) NOT NULL,
 "expiresAt" TIMESTAMP(3) NOT NULL,
 "revokedAt" TIMESTAMP(3),
 "quoteId" UUID,
 "checkoutSessionId" UUID,
 "reference" TEXT,
 CONSTRAINT "StandardDeliveryPilotPermit_actor_separation" CHECK ("issuedById" <> "shopperId" AND "issuedById" <> "sellerOwnerId" AND "shopperId" <> "sellerOwnerId"),
 CONSTRAINT "StandardDeliveryPilotPermit_bounded" CHECK ("expiresAt" > "issuedAt" AND "expiresAt" <= "issuedAt" + interval '2 hours'),
 CONSTRAINT "StandardDeliveryPilotPermit_ref_binding" CHECK (("quoteId" IS NULL AND "checkoutSessionId" IS NULL AND "reference" IS NULL) OR ("quoteId" IS NOT NULL AND "checkoutSessionId" IS NOT NULL AND "reference" ~ '^TH-UC-[A-Za-z0-9-]{1,110}$'))
);
CREATE UNIQUE INDEX "StandardDeliveryPilotPermit_quoteId_key" ON "StandardDeliveryPilotPermit" ("quoteId");
CREATE UNIQUE INDEX "StandardDeliveryPilotPermit_checkoutSessionId_key" ON "StandardDeliveryPilotPermit" ("checkoutSessionId");
CREATE UNIQUE INDEX "StandardDeliveryPilotPermit_reference_key" ON "StandardDeliveryPilotPermit" ("reference");
CREATE UNIQUE INDEX "StandardDeliveryPilotPermit_single_open" ON "StandardDeliveryPilotPermit" ((1)) WHERE "revokedAt" IS NULL;
CREATE INDEX "StandardDeliveryPilotPermit_shopperId_expiresAt_idx" ON "StandardDeliveryPilotPermit" ("shopperId", "expiresAt");
CREATE INDEX "StandardDeliveryPilotPermit_sellerId_expiresAt_idx" ON "StandardDeliveryPilotPermit" ("sellerId", "expiresAt");
