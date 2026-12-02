BEGIN;
SET LOCAL lock_timeout='5s';
ALTER TABLE "BrandSubscription" ADD COLUMN "paystackMerchantId" TEXT, ADD COLUMN "paystackEnvironment" TEXT,
  ADD CONSTRAINT "BrandSubscription_paystack_origin" CHECK (("paystackMerchantId" IS NULL AND "paystackEnvironment" IS NULL) OR ("paystackMerchantId" IS NOT NULL AND length("paystackMerchantId") > 0 AND "paystackEnvironment" IS NOT NULL AND "paystackEnvironment" IN ('test', 'live')));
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

ALTER TABLE "StorePayoutBankClaim" ADD COLUMN "paystackMerchantId" TEXT, ADD COLUMN "paystackEnvironment" TEXT;
DROP INDEX "BrandSubscriptionPaymentCapture_providerTransactionId_key";
CREATE UNIQUE INDEX "SubCapture_providerTransactionId_scope" ON "BrandSubscriptionPaymentCapture" ("paystackMerchantId","paystackEnvironment","providerTransactionId");
CREATE UNIQUE INDEX "SubCapture_providerTransactionId_scope_legacy" ON "BrandSubscriptionPaymentCapture" ("providerTransactionId") WHERE "paystackMerchantId" IS NULL;
DROP INDEX "StorePaymentAccount_subaccountCode_key";
CREATE UNIQUE INDEX "StoreAccount_subaccountCode_scope" ON "StorePaymentAccount" ("paystackMerchantId","paystackEnvironment","subaccountCode");
CREATE UNIQUE INDEX "StoreAccount_subaccountCode_scope_legacy" ON "StorePaymentAccount" ("subaccountCode") WHERE "paystackMerchantId" IS NULL;
DROP INDEX "StorePaymentAccount_transferRecipientCode_key";
CREATE UNIQUE INDEX "StoreAccount_transferRecipientCode_scope" ON "StorePaymentAccount" ("paystackMerchantId","paystackEnvironment","transferRecipientCode");
CREATE UNIQUE INDEX "StoreAccount_transferRecipientCode_scope_legacy" ON "StorePaymentAccount" ("transferRecipientCode") WHERE "paystackMerchantId" IS NULL;
DROP INDEX "StorePayoutBankClaim_recipientCode_key";
CREATE UNIQUE INDEX "StorePayoutBankClaim_recipientCode_scope" ON "StorePayoutBankClaim" ("paystackMerchantId","paystackEnvironment","recipientCode");
CREATE UNIQUE INDEX "StorePayoutBankClaim_recipientCode_scope_legacy" ON "StorePayoutBankClaim" ("recipientCode") WHERE "paystackMerchantId" IS NULL;
DROP INDEX "Payout_providerTransferCode_key";
CREATE UNIQUE INDEX "Payout_providerTransferCode_scope" ON "Payout" ("paystackMerchantId","paystackEnvironment","providerTransferCode");
CREATE UNIQUE INDEX "Payout_providerTransferCode_scope_legacy" ON "Payout" ("providerTransferCode") WHERE "paystackMerchantId" IS NULL;
DROP INDEX "Payout_providerTransferReference_key";
CREATE UNIQUE INDEX "Payout_providerTransferReference_scope" ON "Payout" ("paystackMerchantId","paystackEnvironment","providerTransferReference");
CREATE UNIQUE INDEX "Payout_providerTransferReference_scope_legacy" ON "Payout" ("providerTransferReference") WHERE "paystackMerchantId" IS NULL;
ALTER TABLE "StorePayoutRecipientRetirement" ADD COLUMN id UUID NOT NULL DEFAULT gen_random_uuid(),
  DROP CONSTRAINT "StorePayoutRecipientRetirement_pkey", ADD PRIMARY KEY (id);
CREATE UNIQUE INDEX "RecipientRetirement_scope" ON "StorePayoutRecipientRetirement" ("paystackMerchantId","paystackEnvironment","recipientCode");
CREATE UNIQUE INDEX "RecipientRetirement_legacy" ON "StorePayoutRecipientRetirement" ("recipientCode") WHERE "paystackMerchantId" IS NULL;
ALTER TABLE "ProviderRefundIdentity" ADD COLUMN origin TEXT NOT NULL DEFAULT 'legacy',
  DROP CONSTRAINT "ProviderRefundIdentity_pkey", ADD PRIMARY KEY (provider, origin, "providerRefundId");
DROP INDEX "StandardOrderRefund_provider_providerRefundId_key";
CREATE INDEX "StandardOrderRefund_provider_providerRefundId_idx" ON "StandardOrderRefund"(provider,"providerRefundId");

CREATE FUNCTION aru_refund_origin(p "PaymentAttempt") RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN upper(p.provider)='PAYSTACK' AND p."paystackMerchantId" IS NOT NULL
    THEN p."paystackEnvironment" || ':' || p."paystackMerchantId" ELSE 'legacy' END
$$;
CREATE OR REPLACE FUNCTION wiez_register_provider_refund_identity() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE scope text; gateway text; standard_id uuid; custom_id uuid;
BEGIN
  IF NEW."providerRefundId" IS NULL THEN RETURN NEW; END IF;
  SELECT upper(p.provider), aru_refund_origin(p) INTO gateway, scope FROM "PaymentAttempt" p WHERE id=NEW."paymentAttemptId";
  IF TG_TABLE_NAME='StandardOrderRefund' THEN
    standard_id:=NEW.id;
    IF upper(NEW.provider)<>gateway THEN RAISE EXCEPTION 'REFUND_CAPTURE_PROVIDER_MISMATCH' USING ERRCODE='23514'; END IF;
  ELSE custom_id:=NEW.id; END IF;
  INSERT INTO "ProviderRefundIdentity"(origin,provider,"providerRefundId","paymentAttemptId","standardRefundId","customRefundId")
  VALUES(scope,gateway,NEW."providerRefundId",NEW."paymentAttemptId",standard_id,custom_id)
  ON CONFLICT(provider,origin,"providerRefundId") DO NOTHING;
  IF NOT EXISTS(SELECT 1 FROM "ProviderRefundIdentity" i WHERE i.origin=scope AND i.provider=gateway AND i."providerRefundId"=NEW."providerRefundId"
    AND i."paymentAttemptId"=NEW."paymentAttemptId" AND i."standardRefundId" IS NOT DISTINCT FROM standard_id
    AND i."customRefundId" IS NOT DISTINCT FROM custom_id) THEN
    RAISE EXCEPTION 'REFUND_PROVIDER_ID_ALREADY_LINKED' USING ERRCODE='23505',CONSTRAINT='ProviderRefundIdentity_pkey';
  END IF;
  RETURN NEW;
END $$;
CREATE FUNCTION aru_preserve_paystack_origin() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD."paystackMerchantId" IS NOT NULL AND
     (OLD."paystackMerchantId", OLD."paystackEnvironment") IS DISTINCT FROM
     (NEW."paystackMerchantId", NEW."paystackEnvironment") THEN
    RAISE EXCEPTION 'PAYSTACK_ORIGIN_IMMUTABLE';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER preserve_origin BEFORE UPDATE OF "paystackMerchantId","paystackEnvironment" ON "PaymentAttempt" FOR EACH ROW EXECUTE FUNCTION aru_preserve_paystack_origin();
CREATE TRIGGER preserve_origin BEFORE UPDATE OF "paystackMerchantId","paystackEnvironment" ON "SavedPaymentMethod" FOR EACH ROW EXECUTE FUNCTION aru_preserve_paystack_origin();
CREATE TRIGGER preserve_origin BEFORE UPDATE OF "paystackMerchantId","paystackEnvironment" ON "StorePaymentAccountSync" FOR EACH ROW EXECUTE FUNCTION aru_preserve_paystack_origin();
CREATE TRIGGER preserve_origin BEFORE UPDATE OF "paystackMerchantId","paystackEnvironment" ON "StorePayoutRecipientRetirement" FOR EACH ROW EXECUTE FUNCTION aru_preserve_paystack_origin();
CREATE TRIGGER preserve_origin BEFORE UPDATE OF "paystackMerchantId","paystackEnvironment" ON "Payout" FOR EACH ROW EXECUTE FUNCTION aru_preserve_paystack_origin();
CREATE TRIGGER preserve_origin BEFORE UPDATE OF "paystackMerchantId","paystackEnvironment" ON "BrandSubscriptionInvoice" FOR EACH ROW EXECUTE FUNCTION aru_preserve_paystack_origin();
CREATE TRIGGER preserve_origin BEFORE UPDATE OF "paystackMerchantId","paystackEnvironment" ON "BrandSubscriptionPaymentCapture" FOR EACH ROW EXECUTE FUNCTION aru_preserve_paystack_origin();
-- Verified legacy assignments must preserve the refund registry in the same transaction.
CREATE OR REPLACE FUNCTION wiez_refund_identity_is_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='UPDATE' THEN
    IF OLD.origin='legacy' AND NEW.origin<>'legacy'
       AND (to_jsonb(OLD)-'origin')=(to_jsonb(NEW)-'origin')
       AND EXISTS (SELECT 1 FROM "PaymentAttempt" p WHERE p.id=OLD."paymentAttemptId" AND aru_refund_origin(p)=NEW.origin)
    THEN RETURN NEW; END IF;
  END IF;
  RAISE EXCEPTION 'REFUND_PROVIDER_IDENTITY_IMMUTABLE' USING ERRCODE='23514';
END $$;

CREATE FUNCTION aru_scope_existing_refunds() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD."paystackMerchantId" IS NULL AND NEW."paystackMerchantId" IS NOT NULL THEN
    UPDATE "ProviderRefundIdentity" SET origin=aru_refund_origin(NEW)
      WHERE "paymentAttemptId"=NEW.id AND origin='legacy';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER scope_existing_refunds AFTER UPDATE OF "paystackMerchantId","paystackEnvironment" ON "PaymentAttempt"
  FOR EACH ROW EXECUTE FUNCTION aru_scope_existing_refunds();
CREATE TABLE "PaystackDestinationHistory" (
  "brandId" UUID NOT NULL, "merchantId" TEXT NOT NULL, "providerEnvironment" TEXT NOT NULL,
  "accountUpdatedAt" TIMESTAMP(3) NOT NULL, "subaccountCode" TEXT, "subaccountId" TEXT,
  "recipientCode" TEXT, "recipientId" TEXT, "archivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY ("brandId","merchantId","providerEnvironment","accountUpdatedAt")
);
DROP INDEX "LateCaptureRecovery_provider_providerRefundId_key";
CREATE INDEX "LateCaptureRecovery_provider_providerRefundId_idx" ON "LateCaptureRecovery"(provider,"providerRefundId");
CREATE OR REPLACE FUNCTION wiez_register_late_capture_refund_identity() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE gateway text; scope text;
BEGIN
  IF NEW."providerRefundId" IS NULL THEN RETURN NEW; END IF;
  SELECT upper(p.provider), aru_refund_origin(p) INTO gateway, scope FROM "PaymentAttempt" p WHERE id = NEW."paymentAttemptId";
  IF upper(NEW.provider) <> gateway THEN
    RAISE EXCEPTION 'REFUND_CAPTURE_PROVIDER_MISMATCH' USING ERRCODE = '23514';
  END IF;
  INSERT INTO "ProviderRefundIdentity"(
    origin, provider, "providerRefundId", "paymentAttemptId",
    "standardRefundId", "customRefundId", "lateCaptureRecoveryId"
  )
  VALUES(scope, gateway, NEW."providerRefundId", NEW."paymentAttemptId", NULL::uuid, NULL::uuid, NEW.id)
  ON CONFLICT(provider, origin, "providerRefundId") DO NOTHING;
  IF NOT EXISTS(
    SELECT 1 FROM "ProviderRefundIdentity" i
    WHERE i.origin = scope AND i.provider = gateway
      AND i."providerRefundId" = NEW."providerRefundId"
      AND i."paymentAttemptId" = NEW."paymentAttemptId"
      AND i."standardRefundId" IS NULL
      AND i."customRefundId" IS NULL
      AND i."lateCaptureRecoveryId" IS NOT DISTINCT FROM NEW.id
  ) THEN
    RAISE EXCEPTION 'REFUND_PROVIDER_ID_ALREADY_LINKED' USING ERRCODE = '23505', CONSTRAINT = 'ProviderRefundIdentity_pkey';
  END IF;
  RETURN NEW;
END $$;

COMMIT;
