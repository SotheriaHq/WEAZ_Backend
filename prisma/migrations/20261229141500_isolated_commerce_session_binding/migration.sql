
CREATE TABLE "IsolatedCommerceSessionBinding"(
 "pilotId" UUID NOT NULL REFERENCES "IsolatedCommercePilot"("id") ON DELETE RESTRICT,
 "actorId" UUID NOT NULL,"actorAuthVersion" INTEGER NOT NULL,"sessionId" UUID NOT NULL UNIQUE,
 "issuedAt" TIMESTAMP(3) NOT NULL,"expiresAt" TIMESTAMP(3) NOT NULL,
 PRIMARY KEY("pilotId","actorId"),CHECK("expiresAt">"issuedAt")
);
CREATE FUNCTION isolated_commerce_session_binding_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP<>'INSERT' THEN RAISE EXCEPTION 'isolated commerce session binding immutable';END IF;
 IF NOT EXISTS(SELECT 1 FROM "IsolatedCommercePilot" p WHERE p.id=NEW."pilotId" AND p.stage='EMPTY' AND p."revokedAt" IS NULL
   AND p."expiresAt"=NEW."expiresAt" AND ((p."buyerId"=NEW."actorId" AND p."buyerAuthVersion"=NEW."actorAuthVersion")
   OR(p."sellerOwnerId"=NEW."actorId" AND p."sellerOwnerAuthVersion"=NEW."actorAuthVersion")
   OR(p."claimantId"=NEW."actorId" AND p."claimantAuthVersion"=NEW."actorAuthVersion")
   OR(p."approverId"=NEW."actorId" AND p."approverAuthVersion"=NEW."actorAuthVersion"))
   AND NOT EXISTS(SELECT 1 FROM "IsolatedCommerceIssuerAdmission" a WHERE a."pilotId"=p.id))
 THEN RAISE EXCEPTION 'isolated commerce session scope mismatch';END IF;
 IF NOT EXISTS(SELECT 1 FROM "RefreshToken" s WHERE s."_id"=NEW."sessionId" AND s."userId"=NEW."actorId"
  AND s."issuedAuthVersion"=NEW."actorAuthVersion" AND s."sessionVersion"=1 AND s."parentSessionId" IS NULL
  AND s."riskState"='NORMAL' AND s."expiresAt">=NEW."expiresAt")
 THEN RAISE EXCEPTION 'isolated commerce session authority missing';END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER isolated_commerce_session_binding_immutable BEFORE INSERT OR UPDATE OR DELETE ON "IsolatedCommerceSessionBinding"
FOR EACH ROW EXECUTE FUNCTION isolated_commerce_session_binding_guard();
