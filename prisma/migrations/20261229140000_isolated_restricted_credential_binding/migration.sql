
CREATE TABLE "IsolatedCommerceRestrictedCredential" (
 "pilotId" UUID NOT NULL REFERENCES "IsolatedCommercePilot"("id") ON DELETE RESTRICT,
 "stage" TEXT NOT NULL CHECK ("stage" IN ('CHECKOUT','REFUND_SUBMIT','REFUND_POLL')),
 "merchantId" TEXT NOT NULL, "integrationId" TEXT NOT NULL CHECK ("integrationId" ~ '^[1-9][0-9]{0,19}$'),
 "credentialSha256" TEXT NOT NULL CHECK ("credentialSha256" ~ '^[0-9a-f]{64}$'),
 "scopes" JSONB NOT NULL, "expiresAt" TIMESTAMP(3) NOT NULL, "approvedUntil" TIMESTAMP(3) NOT NULL,
 "approvedById" UUID NOT NULL,"approvedByAuthVersion" INTEGER NOT NULL,"approvedSessionId" UUID NOT NULL,
 "proofChallengeId" UUID NOT NULL UNIQUE,"scopeDigest" TEXT NOT NULL CHECK ("scopeDigest" ~ '^[0-9a-f]{64}$'),
 "createdAt" TIMESTAMP(3) NOT NULL,
 PRIMARY KEY ("pilotId","stage"),
 CHECK ("approvedUntil"<="expiresAt" AND "approvedUntil">"createdAt")
);
CREATE FUNCTION isolated_restricted_credential_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP<>'INSERT' THEN RAISE EXCEPTION 'isolated credential binding is immutable'; END IF;
 IF NOT EXISTS (SELECT 1 FROM "IsolatedCommercePilot" p JOIN "IsolatedCommerceIssuerAdmission" a ON a."pilotId"=p.id
   WHERE p.id=NEW."pilotId" AND p."merchantId"=NEW."merchantId" AND p."revokedAt" IS NULL
   AND p."approverId"=NEW."approvedById" AND p."approverAuthVersion"=NEW."approvedByAuthVersion"
   AND a."issuerSessionId"=NEW."approvedSessionId" AND p."expiresAt">=NEW."approvedUntil"
   AND ((NEW.stage='CHECKOUT' AND p.stage='QUOTED') OR (NEW.stage IN ('REFUND_SUBMIT','REFUND_POLL') AND p.stage='HANDOFF')))
 THEN RAISE EXCEPTION 'scoped credential authority mismatch'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER isolated_restricted_credential_guard BEFORE INSERT OR UPDATE OR DELETE ON "IsolatedCommerceRestrictedCredential"
FOR EACH ROW EXECUTE FUNCTION isolated_restricted_credential_immutable();
