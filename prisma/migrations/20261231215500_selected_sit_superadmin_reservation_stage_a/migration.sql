-- Stage A: private reservation only, not a role or account provisioner.
CREATE TABLE "SelectedSitSuperAdminReservation" (
  "id" UUID PRIMARY KEY,
  "slot" INTEGER NOT NULL UNIQUE CHECK ("slot" BETWEEN 1 AND 2),
  "configuredCap" INTEGER NOT NULL CHECK ("configuredCap" IN (1, 2)),
  "normalizedEmail" TEXT NOT NULL UNIQUE CHECK ("normalizedEmail" = lower(btrim("normalizedEmail")) AND length("normalizedEmail") BETWEEN 3 AND 254),
  "requestDigest" TEXT NOT NULL UNIQUE CHECK ("requestDigest" ~ '^[a-f0-9]{64}$'),
  "nonceDigest" TEXT NOT NULL UNIQUE CHECK ("nonceDigest" ~ '^[a-f0-9]{64}$'),
  "deploymentActorDigest" TEXT NOT NULL CHECK ("deploymentActorDigest" ~ '^[a-f0-9]{64}$'),
  "ownerAuthorityDigest" TEXT NOT NULL CHECK ("ownerAuthorityDigest" ~ '^[a-f0-9]{64}$'),
  "issuedAt" TIMESTAMPTZ(6) NOT NULL,
  "expiresAt" TIMESTAMPTZ(6) NOT NULL,
  "state" TEXT NOT NULL DEFAULT 'UNBOUND_QUARANTINE' CHECK ("state" = 'UNBOUND_QUARANTINE'),
  CHECK ("slot" <= "configuredCap"),
  CHECK ("expiresAt" > "issuedAt" AND "expiresAt" <= "issuedAt" + interval '2 hours')
);
-- Immutable row ledger for application-level UPDATE/DELETE. This trigger does not protect
-- against the database owner, TRUNCATE, DDL, or an operator with privileged SQL access.
-- Stage B must independently establish deployment authority and database privilege boundaries.
CREATE FUNCTION "denySelectedSitSuperAdminReservationMutation"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Selected SIT SuperAdmin reservation is immutable';
END;
$$;
CREATE TRIGGER "selected_sit_superadmin_reservation_immutable"
BEFORE UPDATE OR DELETE ON "SelectedSitSuperAdminReservation"
FOR EACH ROW EXECUTE FUNCTION "denySelectedSitSuperAdminReservationMutation"();
