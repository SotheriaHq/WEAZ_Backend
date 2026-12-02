BEGIN;
ALTER TABLE "PaymentAttempt" ADD COLUMN "paystackMerchantId" TEXT, ADD COLUMN "paystackEnvironment" TEXT,
  ADD CONSTRAINT "PaymentAttempt_paystack_origin" CHECK (("paystackMerchantId" IS NULL AND "paystackEnvironment" IS NULL) OR ("paystackMerchantId" IS NOT NULL AND length("paystackMerchantId") > 0 AND "paystackEnvironment" IS NOT NULL AND "paystackEnvironment" IN ('test', 'live')));
ALTER TABLE "SavedPaymentMethod" ADD COLUMN "paystackMerchantId" TEXT, ADD COLUMN "paystackEnvironment" TEXT,
  ADD CONSTRAINT "SavedPaymentMethod_paystack_origin" CHECK (("paystackMerchantId" IS NULL AND "paystackEnvironment" IS NULL) OR ("paystackMerchantId" IS NOT NULL AND length("paystackMerchantId") > 0 AND "paystackEnvironment" IS NOT NULL AND "paystackEnvironment" IN ('test', 'live')));
ALTER TABLE "StorePaymentAccount" ADD COLUMN "paystackMerchantId" TEXT, ADD COLUMN "paystackEnvironment" TEXT,
  ADD CONSTRAINT "StorePaymentAccount_paystack_origin" CHECK (("paystackMerchantId" IS NULL AND "paystackEnvironment" IS NULL) OR ("paystackMerchantId" IS NOT NULL AND length("paystackMerchantId") > 0 AND "paystackEnvironment" IS NOT NULL AND "paystackEnvironment" IN ('test', 'live')));
ALTER TABLE "StorePaymentAccountSync" ADD COLUMN "paystackMerchantId" TEXT, ADD COLUMN "paystackEnvironment" TEXT,
  ADD CONSTRAINT "StorePaymentAccountSync_paystack_origin" CHECK (("paystackMerchantId" IS NULL AND "paystackEnvironment" IS NULL) OR ("paystackMerchantId" IS NOT NULL AND length("paystackMerchantId") > 0 AND "paystackEnvironment" IS NOT NULL AND "paystackEnvironment" IN ('test', 'live')));
ALTER TABLE "StorePayoutRecipientRetirement" ADD COLUMN "paystackMerchantId" TEXT, ADD COLUMN "paystackEnvironment" TEXT,
  ADD CONSTRAINT "StorePayoutRecipientRetirement_paystack_origin" CHECK (("paystackMerchantId" IS NULL AND "paystackEnvironment" IS NULL) OR ("paystackMerchantId" IS NOT NULL AND length("paystackMerchantId") > 0 AND "paystackEnvironment" IS NOT NULL AND "paystackEnvironment" IN ('test', 'live')));
ALTER TABLE "Payout" ADD COLUMN "paystackMerchantId" TEXT, ADD COLUMN "paystackEnvironment" TEXT,
  ADD CONSTRAINT "Payout_paystack_origin" CHECK (("paystackMerchantId" IS NULL AND "paystackEnvironment" IS NULL) OR ("paystackMerchantId" IS NOT NULL AND length("paystackMerchantId") > 0 AND "paystackEnvironment" IS NOT NULL AND "paystackEnvironment" IN ('test', 'live')));
ALTER TABLE "BrandSubscriptionInvoice" ADD COLUMN "paystackMerchantId" TEXT, ADD COLUMN "paystackEnvironment" TEXT,
  ADD CONSTRAINT "BrandSubscriptionInvoice_paystack_origin" CHECK (("paystackMerchantId" IS NULL AND "paystackEnvironment" IS NULL) OR ("paystackMerchantId" IS NOT NULL AND length("paystackMerchantId") > 0 AND "paystackEnvironment" IS NOT NULL AND "paystackEnvironment" IN ('test', 'live')));
ALTER TABLE "BrandSubscriptionPaymentCapture" ADD COLUMN "paystackMerchantId" TEXT, ADD COLUMN "paystackEnvironment" TEXT,
  ADD CONSTRAINT "BrandSubscriptionPaymentCapture_paystack_origin" CHECK (("paystackMerchantId" IS NULL AND "paystackEnvironment" IS NULL) OR ("paystackMerchantId" IS NOT NULL AND length("paystackMerchantId") > 0 AND "paystackEnvironment" IS NOT NULL AND "paystackEnvironment" IN ('test', 'live')));
COMMIT;
