-- Private Stage B2c: factor confirmation and revocation are independent immutable audit records.
CREATE TABLE "SelectedSitSuperAdminSetupFactorAttempt" (
  "id" UUID PRIMARY KEY,
  "capabilityId" UUID NOT NULL UNIQUE REFERENCES "SelectedSitSuperAdminSetupCapability"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "factorId" UUID NOT NULL UNIQUE,
  "attempts" INTEGER NOT NULL DEFAULT 0 CHECK ("attempts" >= 0 AND "attempts" <= 5),
  "issuedAt" TIMESTAMPTZ(6) NOT NULL,
  "expiresAt" TIMESTAMPTZ(6) NOT NULL,
  "confirmedAt" TIMESTAMPTZ(6),
  CHECK ("expiresAt" > "issuedAt" AND "expiresAt" <= "issuedAt" + interval '10 minutes'),
  CHECK ("confirmedAt" IS NULL OR ("confirmedAt" >= "issuedAt" AND "confirmedAt" <= "expiresAt"))
);
CREATE TABLE "SelectedSitSuperAdminActivation" (
  "id" UUID PRIMARY KEY,
  "bindingId" UUID NOT NULL UNIQUE REFERENCES "SelectedSitSuperAdminBinding"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "capabilityId" UUID NOT NULL UNIQUE REFERENCES "SelectedSitSuperAdminSetupCapability"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "factorId" UUID NOT NULL UNIQUE,
  "authVersion" INTEGER NOT NULL CHECK ("authVersion" >= 0),
  "activatedAt" TIMESTAMPTZ(6) NOT NULL
);
CREATE TABLE "SelectedSitSuperAdminRevocation" (
  "id" UUID PRIMARY KEY,
  "bindingId" UUID NOT NULL UNIQUE REFERENCES "SelectedSitSuperAdminBinding"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "revokedAt" TIMESTAMPTZ(6) NOT NULL,
  "ownerAuthorizationDigest" TEXT NOT NULL CHECK ("ownerAuthorizationDigest" ~ '^[a-f0-9]{64}$')
);
-- Application row-level audit guard, not a database-owner or DDL boundary.
CREATE TRIGGER "selected_activation_immutable" BEFORE UPDATE OR DELETE ON "SelectedSitSuperAdminActivation"
FOR EACH ROW EXECUTE FUNCTION "denySelectedSitSuperAdminBindingMutation"();
CREATE TRIGGER "selected_revocation_immutable" BEFORE UPDATE OR DELETE ON "SelectedSitSuperAdminRevocation"
FOR EACH ROW EXECUTE FUNCTION "denySelectedSitSuperAdminBindingMutation"();
CREATE FUNCTION "guardSelectedSetupFactorAttempt"() RETURNS trigger LANGUAGE plpgsql AS $attempt$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'Selected setup factor attempt is retained'; END IF;
  IF (to_jsonb(NEW) - ARRAY['attempts','confirmedAt']) IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['attempts','confirmedAt'])
     OR NEW."attempts" < OLD."attempts" OR NEW."attempts" > OLD."attempts" + 1
     OR (OLD."confirmedAt" IS NOT NULL AND NEW."confirmedAt" IS DISTINCT FROM OLD."confirmedAt")
  THEN RAISE EXCEPTION 'Selected setup factor attempt binding is immutable'; END IF;
  RETURN NEW;
END;
$attempt$;
CREATE TRIGGER "selected_factor_attempt_immutable" BEFORE UPDATE OR DELETE ON "SelectedSitSuperAdminSetupFactorAttempt"
FOR EACH ROW EXECUTE FUNCTION "guardSelectedSetupFactorAttempt"();
