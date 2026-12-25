
CREATE TABLE "IsolatedCommerceIssuerAdmission" (
 "pilotId" UUID PRIMARY KEY REFERENCES "IsolatedCommercePilot"("id") ON DELETE RESTRICT,
 "issuerId" UUID NOT NULL, "issuerAuthVersion" INTEGER NOT NULL,
 "issuerSessionId" UUID NOT NULL, "issuerFactorDigest" TEXT NOT NULL CHECK ("issuerFactorDigest" ~ '^[0-9a-f]{64}$'),
 "claimantId" UUID NOT NULL, "claimantAuthVersion" INTEGER NOT NULL,
 "claimantSessionId" UUID NOT NULL, "claimantFactorDigest" TEXT NOT NULL CHECK ("claimantFactorDigest" ~ '^[0-9a-f]{64}$'),
 "challengeId" UUID NOT NULL UNIQUE, "createdAt" TIMESTAMP(3) NOT NULL, "expiresAt" TIMESTAMP(3) NOT NULL,
 CHECK ("issuerId"<>"claimantId" AND "issuerSessionId"<>"claimantSessionId" AND "expiresAt">"createdAt")
);
CREATE FUNCTION isolated_commerce_issuer_admission_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP <> 'INSERT' THEN RAISE EXCEPTION 'isolated issuer admission is immutable'; END IF;
 IF NOT EXISTS(SELECT 1 FROM "IsolatedCommercePilot" p WHERE p.id=NEW."pilotId" AND p.stage='EMPTY' AND p."revokedAt" IS NULL
  AND p."approverId"=NEW."issuerId" AND p."approverAuthVersion"=NEW."issuerAuthVersion"
  AND p."claimantId"=NEW."claimantId" AND p."claimantAuthVersion"=NEW."claimantAuthVersion"
  AND p."expiresAt"=NEW."expiresAt" AND p."expiresAt">clock_timestamp() AT TIME ZONE 'UTC')
 THEN RAISE EXCEPTION 'isolated issuer admission scope mismatch'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER isolated_commerce_issuer_admission_guard BEFORE INSERT OR UPDATE OR DELETE ON "IsolatedCommerceIssuerAdmission"
FOR EACH ROW EXECUTE FUNCTION isolated_commerce_issuer_admission_immutable();
