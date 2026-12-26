CREATE TABLE "StandardDeliveryRecoveryDecision" (
 "id" UUID PRIMARY KEY,
 "paymentAttemptId" UUID NOT NULL UNIQUE,
 "checkoutSessionId" UUID NOT NULL UNIQUE,
 "buyerId" UUID NOT NULL,
 "reference" TEXT NOT NULL UNIQUE,
 "providerTransactionId" TEXT NOT NULL,
 "originalQuoteId" UUID NOT NULL,
 "proposalDigest" TEXT NOT NULL CHECK ("proposalDigest" ~ '^[a-f0-9]{64}$'),
 "choice" TEXT NOT NULL CHECK ("choice" IN ('ACCEPT_UPDATED_TERMS','REFUND_REVIEW')),
 "acceptedAt" TIMESTAMP(3) NOT NULL,
 "expiresAt" TIMESTAMP(3) NOT NULL,
 "originalOffer" JSONB NOT NULL,
 "originalWindows" JSONB NOT NULL,
 "currentOffer" JSONB NOT NULL,
 "currentWindows" JSONB NOT NULL,
 "currency" TEXT NOT NULL CHECK ("currency" = 'NGN'),
 "netMinor" BIGINT NOT NULL CHECK ("netMinor" > 0),
 "feeMinor" BIGINT NOT NULL CHECK ("feeMinor" >= 0),
 "grossMinor" BIGINT NOT NULL CHECK ("grossMinor" = "netMinor" + "feeMinor"),
 CONSTRAINT "StandardDeliveryRecoveryDecision_expiry" CHECK ("expiresAt" > "acceptedAt")
);
CREATE INDEX "StandardDeliveryRecoveryDecision_buyerId_acceptedAt_idx" ON "StandardDeliveryRecoveryDecision" ("buyerId","acceptedAt");
