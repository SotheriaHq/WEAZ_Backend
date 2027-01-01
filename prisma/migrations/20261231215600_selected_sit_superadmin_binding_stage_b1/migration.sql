-- Private Stage B1: no activation or setup session. All bound identities remain quarantined.
CREATE TABLE "SelectedSitSuperAdminBinding" (
  "id" UUID PRIMARY KEY,
  "reservationId" UUID NOT NULL UNIQUE REFERENCES "SelectedSitSuperAdminReservation"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "userId" UUID NOT NULL UNIQUE REFERENCES "User"("_id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "boundAt" TIMESTAMPTZ(6) NOT NULL,
  "expiresAt" TIMESTAMPTZ(6) NOT NULL,
  "state" TEXT NOT NULL DEFAULT 'PENDING_QUARANTINE' CHECK ("state" = 'PENDING_QUARANTINE'),
  CHECK ("expiresAt" > "boundAt")
);
-- Application row guard only; privileged database owners/DDL/TRUNCATE are outside this guarantee.
CREATE FUNCTION "denySelectedSitSuperAdminBindingMutation"() RETURNS trigger
LANGUAGE plpgsql AS $binding$
BEGIN
  RAISE EXCEPTION 'Selected SIT SuperAdmin binding is immutable in Stage B1';
END;
$binding$;
CREATE TRIGGER "selected_sit_superadmin_binding_immutable"
BEFORE UPDATE OR DELETE ON "SelectedSitSuperAdminBinding"
FOR EACH ROW EXECUTE FUNCTION "denySelectedSitSuperAdminBindingMutation"();
