-- New exact scoped 24h SIT pilot only. Historical and ordinary orders remain NULL.
ALTER TABLE "Order" ADD COLUMN "acceptedStandardSellerTerms" JSONB;
ALTER TABLE "Order" ADD CONSTRAINT "Order_accepted_standard_seller_terms_shape" CHECK (
  "acceptedStandardSellerTerms" IS NULL OR (
    jsonb_typeof("acceptedStandardSellerTerms") = 'object'
    AND "acceptedStandardSellerTerms" ?& ARRAY['version','pilotPermitId','quoteId','checkoutSessionId','paymentAttemptId','sellerId','cancellationWindow','cancellationPolicyVersion','returnsPolicyVersion']
    AND "acceptedStandardSellerTerms" - ARRAY['version','pilotPermitId','quoteId','checkoutSessionId','paymentAttemptId','sellerId','cancellationWindow','cancellationPolicyVersion','returnsPolicyVersion'] = '{}'::jsonb
    AND "acceptedStandardSellerTerms"->'version' = '1'::jsonb
    AND jsonb_typeof("acceptedStandardSellerTerms"->'pilotPermitId') = 'string'
    AND "acceptedStandardSellerTerms"->>'pilotPermitId' ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    AND jsonb_typeof("acceptedStandardSellerTerms"->'quoteId') = 'string'
    AND "acceptedStandardSellerTerms"->>'quoteId' ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    AND jsonb_typeof("acceptedStandardSellerTerms"->'checkoutSessionId') = 'string'
    AND "acceptedStandardSellerTerms"->>'checkoutSessionId' ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    AND jsonb_typeof("acceptedStandardSellerTerms"->'paymentAttemptId') = 'string'
    AND "acceptedStandardSellerTerms"->>'paymentAttemptId' ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    AND jsonb_typeof("acceptedStandardSellerTerms"->'sellerId') = 'string'
    AND "acceptedStandardSellerTerms"->>'sellerId' = "brandId"::text
    AND "acceptedStandardSellerTerms"->'cancellationWindow' = '"24h"'::jsonb
    AND "cancellationWindow" = '24h'
    AND "currency" = 'NGN'
    AND jsonb_typeof("acceptedStandardSellerTerms"->'cancellationPolicyVersion') = 'string'
    AND "acceptedStandardSellerTerms"->>'cancellationPolicyVersion' = '{"cancellation":"24h"}'
    AND jsonb_typeof("acceptedStandardSellerTerms"->'returnsPolicyVersion') = 'string'
    AND length("acceptedStandardSellerTerms"->>'returnsPolicyVersion') BETWEEN 1 AND 8192
    AND jsonb_typeof(("acceptedStandardSellerTerms"->>'returnsPolicyVersion')::jsonb) = 'object'
    AND (("acceptedStandardSellerTerms"->>'returnsPolicyVersion')::jsonb) ?& ARRAY['accepted','conditions','method','window']
    AND (("acceptedStandardSellerTerms"->>'returnsPolicyVersion')::jsonb) - ARRAY['accepted','conditions','method','window'] = '{}'::jsonb
    AND jsonb_typeof((("acceptedStandardSellerTerms"->>'returnsPolicyVersion')::jsonb)->'accepted') = 'boolean'
    AND jsonb_typeof((("acceptedStandardSellerTerms"->>'returnsPolicyVersion')::jsonb)->'conditions') = 'array'
    AND NOT jsonb_path_exists((("acceptedStandardSellerTerms"->>'returnsPolicyVersion')::jsonb), '$.conditions[*] ? (@.type() != "string")')
    AND jsonb_typeof((("acceptedStandardSellerTerms"->>'returnsPolicyVersion')::jsonb)->'method') IN ('string','null')
    AND jsonb_typeof((("acceptedStandardSellerTerms"->>'returnsPolicyVersion')::jsonb)->'window') IN ('string','null')
    AND (((("acceptedStandardSellerTerms"->>'returnsPolicyVersion')::jsonb)->>'accepted' = 'false')
      OR (jsonb_typeof((("acceptedStandardSellerTerms"->>'returnsPolicyVersion')::jsonb)->'method') = 'string'
        AND length((("acceptedStandardSellerTerms"->>'returnsPolicyVersion')::jsonb)->>'method') > 0
        AND jsonb_typeof((("acceptedStandardSellerTerms"->>'returnsPolicyVersion')::jsonb)->'window') = 'string'
        AND length((("acceptedStandardSellerTerms"->>'returnsPolicyVersion')::jsonb)->>'window') > 0))
  ) IS TRUE
);

-- Preserve the accepted seller terms even after temporary quote retirement.
-- No backfill or later write is permitted, including NULL -> populated.
CREATE FUNCTION "prevent_standard_pilot_seller_terms_rewrite"()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."acceptedStandardSellerTerms" IS DISTINCT FROM OLD."acceptedStandardSellerTerms" THEN
    RAISE EXCEPTION 'Immutable accepted standard pilot seller terms' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "Order_accepted_standard_seller_terms_immutable"
BEFORE UPDATE OF "acceptedStandardSellerTerms" ON "Order"
FOR EACH ROW EXECUTE FUNCTION "prevent_standard_pilot_seller_terms_rewrite"();
