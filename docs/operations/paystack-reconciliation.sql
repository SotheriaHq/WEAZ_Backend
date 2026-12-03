-- Run using psql -X -v ON_ERROR_STOP=1 --file on the authorized database.
-- Read-only before and after the origin migration. Only grouped counts and sums leave the database.
BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL statement_timeout = '5s';
SET LOCAL lock_timeout = '250ms';
SELECT 'attempt' AS resource, coalesce(to_jsonb(p)->>'paystackMerchantId','unknown') AS merchant,
  coalesce(to_jsonb(p)->>'paystackEnvironment','unknown') AS provider_env, "providerMode" AS execution_mode,
  status, currency, count(*) AS rows, sum(amount) AS gross
  FROM "PaymentAttempt" p WHERE upper(provider)='PAYSTACK' GROUP BY 1,2,3,4,5,6 ORDER BY 2,3,4,5,6;
SELECT 'bank destinations' AS resource, count(*) AS accounts, count("subaccountCode") AS subaccounts,
  count("transferRecipientCode") AS recipients, count(*) FILTER (WHERE "bankCode"='001') AS synthetic,
  count(*) FILTER (WHERE to_jsonb(a)->>'paystackMerchantId' IS NULL) AS unknown_origin FROM "StorePaymentAccount" a;
SELECT 'payout' AS resource,status,"providerTransferStatus",currency,count(*),sum(amount)
  FROM "Payout" GROUP BY 2,3,4 ORDER BY 2,3,4;
SELECT 'saved authorization' AS resource,status,count(*),count("providerAuthorizationCodeEncrypted") AS reusable_codes
  FROM "SavedPaymentMethod" WHERE upper(provider)='PAYSTACK' GROUP BY 2 ORDER BY 2;
SELECT 'contract' AS resource,status,count(*) FROM "BrandSubscription" GROUP BY 2 ORDER BY 2;
SELECT 'invoice' AS resource,status,currency,count(*),sum(amount) FROM "BrandSubscriptionInvoice" GROUP BY 2,3 ORDER BY 2,3;
SELECT 'billing capture' AS resource,status,currency,count(*),sum(amount),count("providerRefundId") AS refund_ids
  FROM "BrandSubscriptionPaymentCapture" GROUP BY 2,3 ORDER BY 2,3;
SELECT 'standard refund' AS resource,status,count(*),count("providerRefundId") FROM "StandardOrderRefund"
  WHERE upper(provider)='PAYSTACK' GROUP BY 2 ORDER BY 2;
SELECT 'custom refund' AS resource,r.status,count(*),count(r."providerRefundId") FROM "CustomOrderQueueRefund" r
  JOIN "PaymentAttempt" p ON p.id=r."paymentAttemptId" WHERE upper(p.provider)='PAYSTACK' GROUP BY 2 ORDER BY 2;
SELECT 'refund identities' AS resource,count(*) FROM "ProviderRefundIdentity" WHERE upper(provider)='PAYSTACK';
SELECT 'destination sync' AS resource,stage,count(*) FROM "StorePaymentAccountSync" WHERE "finishedAt" IS NULL GROUP BY 2 ORDER BY 2;
SELECT 'recipient retirements' AS resource,count(*) FROM "StorePayoutRecipientRetirement" WHERE "retiredAt" IS NULL;
-- Exception counts are deliberately independent of unresolved merchant assignment.
SELECT resource, classification, count(*) AS rows FROM (
  SELECT 'payment' AS resource, CASE WHEN lower(p."providerMode")='mock' THEN 'simulation'
    WHEN to_jsonb(p)->>'paystackMerchantId' IS NULL THEN 'unknown'
    ELSE coalesce(to_jsonb(p)->>'paystackEnvironment','unknown') || ':' || (to_jsonb(p)->>'paystackMerchantId') END AS classification
  FROM "PaymentAttempt" p WHERE upper(provider)='PAYSTACK'
  UNION ALL SELECT 'destination', CASE WHEN "bankCode"='001' THEN 'synthetic' ELSE coalesce(to_jsonb(a)->>'paystackMerchantId','unknown') END FROM "StorePaymentAccount" a
  UNION ALL SELECT 'authorization',coalesce(to_jsonb(a)->>'paystackMerchantId','unknown') FROM "SavedPaymentMethod" a WHERE upper(provider)='PAYSTACK'
  UNION ALL SELECT 'billing capture',coalesce(to_jsonb(a)->>'paystackMerchantId','unknown') FROM "BrandSubscriptionPaymentCapture" a
  UNION ALL SELECT 'invoice',coalesce(to_jsonb(a)->>'paystackMerchantId','unknown') FROM "BrandSubscriptionInvoice" a
  UNION ALL SELECT 'payout',coalesce(to_jsonb(a)->>'paystackMerchantId','unknown') FROM "Payout" a
) evidence GROUP BY 1,2 ORDER BY 1,2;
COMMIT;
