CREATE TABLE "IsolatedCommercePilot" (
 "id" UUID PRIMARY KEY, "environment" TEXT NOT NULL CHECK ("environment"='sit'), "merchantId" TEXT NOT NULL CHECK(length("merchantId")>0),
 "buyerId" UUID NOT NULL, "buyerAuthVersion" INTEGER NOT NULL, "sellerOwnerId" UUID NOT NULL, "sellerOwnerAuthVersion" INTEGER NOT NULL, "extensionTargetType" TEXT NOT NULL CHECK ("extensionTargetType" IN ('PRODUCTION','DELIVERY')), "extensionDays" INTEGER NOT NULL CHECK ("extensionDays" BETWEEN 1 AND 3),
 "claimantId" UUID NOT NULL, "claimantAuthVersion" INTEGER NOT NULL, "approverId" UUID NOT NULL, "approverAuthVersion" INTEGER NOT NULL,
 "configurationId" UUID NOT NULL, "configurationVersionId" UUID NOT NULL, "expiresAt" TIMESTAMP(3) NOT NULL, "revokedAt" TIMESTAMP(3),
 "stage" TEXT NOT NULL CHECK("stage" IN ('EMPTY','PREVIEWED','BAGGED','QUOTED','INITIALIZING','INITIALIZED','CAPTURED','BRAND_ACCEPTED','EXTENSION_REQUESTED','DISPUTE_OPEN','CLAIMED','PERMIT_ISSUED','HANDOFF','CLOSED')),
 "version" INTEGER NOT NULL DEFAULT 0 CHECK("version">=0), "intentId" UUID UNIQUE, "customSessionId" UUID UNIQUE,
 "quoteDigest" TEXT, "quoteExpiresAt" TIMESTAMP(3), "idempotencyKey" TEXT UNIQUE, "netMinor" BIGINT, "grossMinor" BIGINT, "feeMinor" BIGINT, "callbackUrl" TEXT NOT NULL,
 "unifiedSessionId" UUID UNIQUE, "reference" TEXT UNIQUE, "orderId" UUID UNIQUE, "extensionRequestId" UUID UNIQUE, "disputeId" UUID UNIQUE, "permitId" UUID UNIQUE, "refundId" UUID UNIQUE,
 CHECK ("buyerId"<>"sellerOwnerId" AND "buyerId"<>"claimantId" AND "buyerId"<>"approverId" AND "sellerOwnerId"<>"claimantId" AND "sellerOwnerId"<>"approverId" AND "claimantId"<>"approverId"),
 CHECK ("netMinor" IS NULL OR "netMinor">0), CHECK (("grossMinor" IS NULL AND "feeMinor" IS NULL) OR ("netMinor">0 AND "feeMinor">0 AND "grossMinor"="netMinor"+"feeMinor"))
);
CREATE TABLE "IsolatedCommerceCheckoutApproval" (
 "pilotId" UUID PRIMARY KEY REFERENCES "IsolatedCommercePilot"("id") ON DELETE RESTRICT,
 "approverId" UUID NOT NULL, "authVersion" INTEGER NOT NULL, "sessionId" UUID NOT NULL,
 "quoteDigest" TEXT NOT NULL, "idempotencyKey" TEXT NOT NULL, "netMinor" BIGINT NOT NULL CHECK("netMinor">0),
 "callbackUrl" TEXT NOT NULL, "expiresAt" TIMESTAMP(3) NOT NULL, "consumedAt" TIMESTAMP(3), "consumedRequestId" TEXT,
 CHECK (("consumedAt" IS NULL) = ("consumedRequestId" IS NULL))
);
CREATE FUNCTION "isolatedCommercePilotGuard"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE allowed text[]; keys text[] := ARRAY['stage','version','revokedAt','intentId','customSessionId','quoteDigest','quoteExpiresAt','idempotencyKey','netMinor','grossMinor','feeMinor','unifiedSessionId','reference','orderId','extensionRequestId','disputeId','permitId','refundId']; k text;
BEGIN
 IF TG_OP='DELETE' THEN RAISE EXCEPTION 'isolated pilot cannot be deleted'; END IF;
 IF TG_OP='INSERT' THEN
  IF NEW."stage"<>'EMPTY' OR NEW."version"<>0 OR NEW."revokedAt" IS NOT NULL OR NEW."expiresAt"<=(clock_timestamp() AT TIME ZONE 'UTC') OR NEW."expiresAt">(clock_timestamp() AT TIME ZONE 'UTC')+INTERVAL '1 day' OR NEW."intentId" IS NOT NULL OR NEW."customSessionId" IS NOT NULL OR NEW."quoteDigest" IS NOT NULL OR NEW."quoteExpiresAt" IS NOT NULL OR NEW."idempotencyKey" IS NOT NULL OR NEW."netMinor" IS NOT NULL OR NEW."grossMinor" IS NOT NULL OR NEW."feeMinor" IS NOT NULL OR NEW."unifiedSessionId" IS NOT NULL OR NEW."reference" IS NOT NULL OR NEW."orderId" IS NOT NULL OR NEW."extensionRequestId" IS NOT NULL OR NEW."disputeId" IS NOT NULL OR NEW."permitId" IS NOT NULL OR NEW."refundId" IS NOT NULL THEN RAISE EXCEPTION 'new pilot must be empty and short-lived'; END IF;
  RETURN NEW;
 END IF;
 IF (to_jsonb(OLD)-keys) IS DISTINCT FROM (to_jsonb(NEW)-keys) THEN RAISE EXCEPTION 'immutable isolated pilot identity'; END IF;
 IF OLD."revokedAt" IS NOT NULL OR (OLD."expiresAt" <= (clock_timestamp() AT TIME ZONE 'UTC') AND NEW."revokedAt" IS NULL) THEN RAISE EXCEPTION 'isolated pilot inactive'; END IF;
 FOREACH k IN ARRAY keys LOOP
 IF k NOT IN ('stage','version','revokedAt') AND to_jsonb(OLD)->k <> 'null'::jsonb AND (to_jsonb(OLD)->k) IS DISTINCT FROM (to_jsonb(NEW)->k) THEN RAISE EXCEPTION 'isolated pilot binding immutable'; END IF;
 END LOOP;
 IF NEW."revokedAt" IS NOT NULL THEN
  IF (to_jsonb(OLD)-'revokedAt') IS DISTINCT FROM (to_jsonb(NEW)-'revokedAt') THEN RAISE EXCEPTION 'revoke only'; END IF;
  RETURN NEW;
 END IF;
 IF NEW."version"<>OLD."version"+1 OR array_position(ARRAY['EMPTY','PREVIEWED','BAGGED','QUOTED','INITIALIZING','INITIALIZED','CAPTURED','BRAND_ACCEPTED','EXTENSION_REQUESTED','DISPUTE_OPEN','CLAIMED','PERMIT_ISSUED','HANDOFF','CLOSED'],NEW."stage") <> array_position(ARRAY['EMPTY','PREVIEWED','BAGGED','QUOTED','INITIALIZING','INITIALIZED','CAPTURED','BRAND_ACCEPTED','EXTENSION_REQUESTED','DISPUTE_OPEN','CLAIMED','PERMIT_ISSUED','HANDOFF','CLOSED'],OLD."stage")+1 THEN RAISE EXCEPTION 'isolated pilot stage mismatch'; END IF;
 allowed := CASE NEW."stage" WHEN 'PREVIEWED' THEN ARRAY['intentId'] WHEN 'BAGGED' THEN ARRAY['customSessionId'] WHEN 'QUOTED' THEN ARRAY['quoteDigest','quoteExpiresAt','idempotencyKey','netMinor'] WHEN 'INITIALIZED' THEN ARRAY['unifiedSessionId','reference'] WHEN 'CAPTURED' THEN ARRAY['orderId','grossMinor','feeMinor'] WHEN 'EXTENSION_REQUESTED' THEN ARRAY['extensionRequestId'] WHEN 'DISPUTE_OPEN' THEN ARRAY['disputeId'] WHEN 'PERMIT_ISSUED' THEN ARRAY['permitId'] WHEN 'HANDOFF' THEN ARRAY['refundId'] ELSE ARRAY[]::text[] END;
 IF (to_jsonb(OLD)-allowed-ARRAY['version','stage']) IS DISTINCT FROM (to_jsonb(NEW)-allowed-ARRAY['version','stage']) THEN RAISE EXCEPTION 'isolated binding wrong stage'; END IF;
 IF NEW."stage"='INITIALIZING' AND NOT EXISTS (SELECT 1 FROM "IsolatedCommerceCheckoutApproval" WHERE "pilotId"=NEW."id" AND "consumedAt" IS NOT NULL) THEN RAISE EXCEPTION 'checkout approval required'; END IF;
 IF NEW."stage"='PREVIEWED' AND NEW."intentId" IS NULL OR NEW."stage"='BAGGED' AND NEW."customSessionId" IS NULL OR NEW."stage"='QUOTED' AND (NEW."quoteDigest" IS NULL OR NEW."quoteExpiresAt" IS NULL OR NEW."quoteExpiresAt"<=(clock_timestamp() AT TIME ZONE 'UTC') OR NEW."quoteExpiresAt">NEW."expiresAt" OR NEW."idempotencyKey" IS NULL OR NEW."netMinor" IS NULL) OR NEW."stage"='INITIALIZED' AND (NEW."unifiedSessionId" IS NULL OR NEW."reference" IS NULL) OR NEW."stage"='CAPTURED' AND (NEW."orderId" IS NULL OR NEW."grossMinor" IS NULL OR NEW."feeMinor" IS NULL) OR NEW."stage"='EXTENSION_REQUESTED' AND NEW."extensionRequestId" IS NULL OR NEW."stage"='DISPUTE_OPEN' AND NEW."disputeId" IS NULL OR NEW."stage"='PERMIT_ISSUED' AND NEW."permitId" IS NULL OR NEW."stage"='HANDOFF' AND NEW."refundId" IS NULL THEN RAISE EXCEPTION 'isolated pilot binding missing'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER "isolatedCommercePilotGuard" BEFORE INSERT OR UPDATE OR DELETE ON "IsolatedCommercePilot" FOR EACH ROW EXECUTE FUNCTION "isolatedCommercePilotGuard"();
CREATE FUNCTION "isolatedCommerceApprovalGuard"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='INSERT' THEN
  IF NEW."consumedAt" IS NOT NULL OR NEW."expiresAt"<=(clock_timestamp() AT TIME ZONE 'UTC') OR NOT EXISTS (SELECT 1 FROM "IsolatedCommercePilot" p WHERE p.id=NEW."pilotId" AND p.stage='QUOTED' AND p."revokedAt" IS NULL AND p."expiresAt">=NEW."expiresAt" AND p."quoteExpiresAt">=NEW."expiresAt" AND p."approverId"=NEW."approverId" AND p."approverAuthVersion"=NEW."authVersion" AND p."quoteDigest"=NEW."quoteDigest" AND p."idempotencyKey"=NEW."idempotencyKey" AND p."netMinor"=NEW."netMinor" AND p."callbackUrl"=NEW."callbackUrl") THEN RAISE EXCEPTION 'approval mismatch'; END IF;
  RETURN NEW;
 END IF;
 IF TG_OP='DELETE' THEN RAISE EXCEPTION 'approval append-only'; END IF;
 IF OLD."consumedAt" IS NOT NULL OR NEW."consumedAt" IS NULL OR (to_jsonb(OLD)-ARRAY['consumedAt','consumedRequestId']) IS DISTINCT FROM (to_jsonb(NEW)-ARRAY['consumedAt','consumedRequestId']) THEN RAISE EXCEPTION 'approval immutable or consumed'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER "isolatedCommerceApprovalGuard" BEFORE INSERT OR UPDATE OR DELETE ON "IsolatedCommerceCheckoutApproval" FOR EACH ROW EXECUTE FUNCTION "isolatedCommerceApprovalGuard"();
