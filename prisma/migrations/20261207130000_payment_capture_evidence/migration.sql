SET lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS "PaymentCaptureEvidence" (
  "id" UUID NOT NULL,
  "paymentAttemptId" UUID NOT NULL,
  "provider" VARCHAR(20) NOT NULL,
  "environment" VARCHAR(10) NOT NULL,
  "paystackMerchantId" VARCHAR(64),
  "providerTransactionId" VARCHAR(64) NOT NULL,
  "reference" VARCHAR(120) NOT NULL,
  "currency" VARCHAR(3) NOT NULL,
  "amountMinor" BIGINT NOT NULL,
  "disposition" VARCHAR(32) NOT NULL,
  "discoverySource" VARCHAR(40) NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "PaymentCaptureEvidence_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "PaymentCaptureEvidence_paymentAttemptId_fkey"
    FOREIGN KEY ("paymentAttemptId") REFERENCES "PaymentAttempt"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "PaymentCaptureEvidence_provider_environment_providerTransactionId_key"
  ON "PaymentCaptureEvidence" ("provider", "environment", "providerTransactionId");
CREATE INDEX IF NOT EXISTS "PaymentCaptureEvidence_paymentAttemptId_createdAt_idx"
  ON "PaymentCaptureEvidence" ("paymentAttemptId", "createdAt");
CREATE INDEX IF NOT EXISTS "PaymentCaptureEvidence_disposition_createdAt_idx"
  ON "PaymentCaptureEvidence" ("disposition", "createdAt");
