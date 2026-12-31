-- Private Stage B2b: setup-only opaque capability and purpose-bound mailbox proofs.
CREATE TABLE "SelectedSitSuperAdminSetupCapability" (
  "id" UUID PRIMARY KEY,
  "bindingId" UUID NOT NULL REFERENCES "SelectedSitSuperAdminBinding"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "tokenHash" TEXT NOT NULL UNIQUE CHECK ("tokenHash" ~ '^[a-f0-9]{64}$'),
  "authVersion" INTEGER NOT NULL CHECK ("authVersion" >= 0),
  "emailDigest" TEXT NOT NULL CHECK ("emailDigest" ~ '^[a-f0-9]{64}$'),
  "issuedAt" TIMESTAMPTZ(6) NOT NULL,
  "expiresAt" TIMESTAMPTZ(6) NOT NULL,
  "consumedAt" TIMESTAMPTZ(6),
  "revokedAt" TIMESTAMPTZ(6),
  CHECK ("expiresAt" > "issuedAt" AND "expiresAt" <= "issuedAt" + interval '15 minutes'),
  CHECK ("consumedAt" IS NULL OR ("consumedAt" >= "issuedAt" AND "consumedAt" <= "expiresAt")),
  CHECK ("revokedAt" IS NULL OR "revokedAt" >= "issuedAt")
);
CREATE INDEX "SelectedSitSuperAdminSetupCapability_bindingId_expiresAt_idx"
ON "SelectedSitSuperAdminSetupCapability"("bindingId","expiresAt");
CREATE UNIQUE INDEX "selected_sit_one_live_setup_capability"
ON "SelectedSitSuperAdminSetupCapability"("bindingId") WHERE "consumedAt" IS NULL AND "revokedAt" IS NULL;
CREATE TABLE "SelectedSitSuperAdminSetupProof" (
  "id" UUID PRIMARY KEY,
  "bindingId" UUID NOT NULL REFERENCES "SelectedSitSuperAdminBinding"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "capabilityId" UUID REFERENCES "SelectedSitSuperAdminSetupCapability"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "purpose" TEXT NOT NULL CHECK ("purpose" IN ('PASSWORD_SETUP','MAILBOX_VERIFY')),
  "tokenHash" TEXT NOT NULL UNIQUE CHECK ("tokenHash" ~ '^[a-f0-9]{64}$'),
  "authVersion" INTEGER NOT NULL CHECK ("authVersion" >= 0),
  "emailDigest" TEXT NOT NULL CHECK ("emailDigest" ~ '^[a-f0-9]{64}$'),
  "issuedAt" TIMESTAMPTZ(6) NOT NULL,
  "expiresAt" TIMESTAMPTZ(6) NOT NULL,
  "consumedAt" TIMESTAMPTZ(6),
  "revokedAt" TIMESTAMPTZ(6),
  CHECK (("purpose"='PASSWORD_SETUP' AND "capabilityId" IS NULL) OR ("purpose"='MAILBOX_VERIFY' AND "capabilityId" IS NOT NULL)),
  CHECK ("expiresAt" > "issuedAt" AND "expiresAt" <= "issuedAt" + interval '10 minutes'),
  CHECK ("consumedAt" IS NULL OR ("consumedAt" >= "issuedAt" AND "consumedAt" <= "expiresAt")),
  CHECK ("revokedAt" IS NULL OR "revokedAt" >= "issuedAt")
);
CREATE INDEX "SelectedSitSuperAdminSetupProof_bindingId_purpose_issuedAt_idx"
ON "SelectedSitSuperAdminSetupProof"("bindingId","purpose","issuedAt");

-- Immutable proof binding and monotonic one-time lifecycle; no DB-owner protection claim.
CREATE FUNCTION "guardSelectedSitSuperAdminSetupSecret"() RETURNS trigger LANGUAGE plpgsql AS $setup$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'Setup secret audit rows are retained'; END IF;
  IF (to_jsonb(NEW) - ARRAY['consumedAt','revokedAt']) IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['consumedAt','revokedAt'])
     OR (OLD."consumedAt" IS NOT NULL AND NEW."consumedAt" IS DISTINCT FROM OLD."consumedAt")
     OR (OLD."revokedAt" IS NOT NULL AND NEW."revokedAt" IS DISTINCT FROM OLD."revokedAt")
  THEN RAISE EXCEPTION 'Setup secret binding is immutable'; END IF;
  RETURN NEW;
END;
$setup$;
CREATE TRIGGER "selected_setup_capability_immutable" BEFORE UPDATE OR DELETE ON "SelectedSitSuperAdminSetupCapability"
FOR EACH ROW EXECUTE FUNCTION "guardSelectedSitSuperAdminSetupSecret"();
CREATE TRIGGER "selected_setup_proof_immutable" BEFORE UPDATE OR DELETE ON "SelectedSitSuperAdminSetupProof"
FOR EACH ROW EXECUTE FUNCTION "guardSelectedSitSuperAdminSetupSecret"();
