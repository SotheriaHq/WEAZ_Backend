-- Additive SIT selected-authority leasing records; no existing identity or policy update.
CREATE TABLE "SelectedSitSuperAdminReauthorizationLease" (
  "id" UUID PRIMARY KEY,
  "bindingId" UUID NOT NULL REFERENCES "SelectedSitSuperAdminBinding"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "originalActivationId" UUID NOT NULL REFERENCES "SelectedSitSuperAdminActivation"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "baseAuthVersion" INTEGER NOT NULL CHECK ("baseAuthVersion" >= 0),
  "requestDigest" TEXT NOT NULL CONSTRAINT "selected_reauth_lease_request_key" UNIQUE CHECK ("requestDigest" ~ '^[a-f0-9]{64}$'),
  "nonceDigest" TEXT NOT NULL CONSTRAINT "selected_reauth_lease_nonce_key" UNIQUE CHECK ("nonceDigest" ~ '^[a-f0-9]{64}$'),
  "ownerAuthorityDigest" TEXT NOT NULL CONSTRAINT "selected_reauth_lease_owner_key" UNIQUE CHECK ("ownerAuthorityDigest" ~ '^[a-f0-9]{64}$'),
  "deploymentActorDigest" TEXT NOT NULL CHECK ("deploymentActorDigest" ~ '^[a-f0-9]{64}$'),
  "issuedAt" TIMESTAMPTZ(6) NOT NULL,
  "expiresAt" TIMESTAMPTZ(6) NOT NULL,
  "activationDeadline" TIMESTAMPTZ(6) NOT NULL,
  "actionExpiresAt" TIMESTAMPTZ(6) NOT NULL,
  CONSTRAINT "selected_reauth_bounded_owner_proof" CHECK ("actionExpiresAt" > "issuedAt" AND "actionExpiresAt" <= "issuedAt" + INTERVAL '15 minutes'),
  CONSTRAINT "selected_reauth_bounded_expiry" CHECK ("expiresAt" > "issuedAt" AND "expiresAt" <= "issuedAt" + INTERVAL '2 hours'),
  CONSTRAINT "selected_reauth_bounded_activation" CHECK ("activationDeadline" > "issuedAt" AND "activationDeadline" <= "expiresAt" AND "activationDeadline" <= "actionExpiresAt" AND "activationDeadline" <= "issuedAt" + INTERVAL '15 minutes')
);
CREATE INDEX "selected_reauth_binding_expiry_idx" ON "SelectedSitSuperAdminReauthorizationLease"("bindingId","expiresAt");
CREATE TABLE "SelectedSitSuperAdminReauthorizationChallenge" (
  "leaseId" UUID PRIMARY KEY REFERENCES "SelectedSitSuperAdminReauthorizationLease"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "attempts" INTEGER NOT NULL DEFAULT 0 CHECK ("attempts" BETWEEN 0 AND 5)
);
CREATE TABLE "SelectedSitSuperAdminReauthorizationActivation" (
  "leaseId" UUID PRIMARY KEY REFERENCES "SelectedSitSuperAdminReauthorizationLease"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "authVersion" INTEGER NOT NULL CHECK ("authVersion" >= 0),
  "activatedAt" TIMESTAMPTZ(6) NOT NULL
);
CREATE TABLE "SelectedSitSuperAdminReauthorizationRevocation" (
  "leaseId" UUID PRIMARY KEY REFERENCES "SelectedSitSuperAdminReauthorizationLease"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "revokedAt" TIMESTAMPTZ(6) NOT NULL,
  "ownerAuthorityDigest" TEXT NOT NULL CONSTRAINT "selected_reauth_revocation_owner_key" UNIQUE CHECK ("ownerAuthorityDigest" ~ '^[a-f0-9]{64}

-- Existing application-level audit guard; not advertised as a database-owner DDL boundary.
CREATE TRIGGER "selected_reauth_lease_immutable" BEFORE UPDATE OR DELETE ON "SelectedSitSuperAdminReauthorizationLease"
FOR EACH ROW EXECUTE FUNCTION "denySelectedSitSuperAdminBindingMutation"();
CREATE TRIGGER "selected_reauth_activation_immutable" BEFORE UPDATE OR DELETE ON "SelectedSitSuperAdminReauthorizationActivation"
FOR EACH ROW EXECUTE FUNCTION "denySelectedSitSuperAdminBindingMutation"();
CREATE TRIGGER "selected_reauth_revocation_immutable" BEFORE UPDATE OR DELETE ON "SelectedSitSuperAdminReauthorizationRevocation"
FOR EACH ROW EXECUTE FUNCTION "denySelectedSitSuperAdminBindingMutation"();
CREATE FUNCTION "guardSelectedSitReauthorizationChallenge"() RETURNS trigger LANGUAGE plpgsql AS $reauth$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'Selected reauthorization challenge is retained'; END IF;
  IF NEW."leaseId" IS DISTINCT FROM OLD."leaseId" OR NEW."attempts" <> OLD."attempts" + 1
  THEN RAISE EXCEPTION 'Selected reauthorization challenge binding is immutable'; END IF;
  RETURN NEW;
END;
$reauth$;
CREATE TRIGGER "selected_reauth_challenge_guard" BEFORE UPDATE OR DELETE ON "SelectedSitSuperAdminReauthorizationChallenge"
FOR EACH ROW EXECUTE FUNCTION "guardSelectedSitReauthorizationChallenge"();
),
  "nonceDigest" TEXT NOT NULL CONSTRAINT "selected_reauth_revocation_nonce_key" UNIQUE CHECK ("nonceDigest" ~ '^[a-f0-9]{64}

-- Existing application-level audit guard; not advertised as a database-owner DDL boundary.
CREATE TRIGGER "selected_reauth_lease_immutable" BEFORE UPDATE OR DELETE ON "SelectedSitSuperAdminReauthorizationLease"
FOR EACH ROW EXECUTE FUNCTION "denySelectedSitSuperAdminBindingMutation"();
CREATE TRIGGER "selected_reauth_activation_immutable" BEFORE UPDATE OR DELETE ON "SelectedSitSuperAdminReauthorizationActivation"
FOR EACH ROW EXECUTE FUNCTION "denySelectedSitSuperAdminBindingMutation"();
CREATE TRIGGER "selected_reauth_revocation_immutable" BEFORE UPDATE OR DELETE ON "SelectedSitSuperAdminReauthorizationRevocation"
FOR EACH ROW EXECUTE FUNCTION "denySelectedSitSuperAdminBindingMutation"();
CREATE FUNCTION "guardSelectedSitReauthorizationChallenge"() RETURNS trigger LANGUAGE plpgsql AS $reauth$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'Selected reauthorization challenge is retained'; END IF;
  IF NEW."leaseId" IS DISTINCT FROM OLD."leaseId" OR NEW."attempts" <> OLD."attempts" + 1
  THEN RAISE EXCEPTION 'Selected reauthorization challenge binding is immutable'; END IF;
  RETURN NEW;
END;
$reauth$;
CREATE TRIGGER "selected_reauth_challenge_guard" BEFORE UPDATE OR DELETE ON "SelectedSitSuperAdminReauthorizationChallenge"
FOR EACH ROW EXECUTE FUNCTION "guardSelectedSitReauthorizationChallenge"();
)
);

-- Existing application-level audit guard; not advertised as a database-owner DDL boundary.
CREATE TRIGGER "selected_reauth_lease_immutable" BEFORE UPDATE OR DELETE ON "SelectedSitSuperAdminReauthorizationLease"
FOR EACH ROW EXECUTE FUNCTION "denySelectedSitSuperAdminBindingMutation"();
CREATE TRIGGER "selected_reauth_activation_immutable" BEFORE UPDATE OR DELETE ON "SelectedSitSuperAdminReauthorizationActivation"
FOR EACH ROW EXECUTE FUNCTION "denySelectedSitSuperAdminBindingMutation"();
CREATE TRIGGER "selected_reauth_revocation_immutable" BEFORE UPDATE OR DELETE ON "SelectedSitSuperAdminReauthorizationRevocation"
FOR EACH ROW EXECUTE FUNCTION "denySelectedSitSuperAdminBindingMutation"();
CREATE FUNCTION "guardSelectedSitReauthorizationChallenge"() RETURNS trigger LANGUAGE plpgsql AS $reauth$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'Selected reauthorization challenge is retained'; END IF;
  IF NEW."leaseId" IS DISTINCT FROM OLD."leaseId" OR NEW."attempts" <> OLD."attempts" + 1
  THEN RAISE EXCEPTION 'Selected reauthorization challenge binding is immutable'; END IF;
  RETURN NEW;
END;
$reauth$;
CREATE TRIGGER "selected_reauth_challenge_guard" BEFORE UPDATE OR DELETE ON "SelectedSitSuperAdminReauthorizationChallenge"
FOR EACH ROW EXECUTE FUNCTION "guardSelectedSitReauthorizationChallenge"();
