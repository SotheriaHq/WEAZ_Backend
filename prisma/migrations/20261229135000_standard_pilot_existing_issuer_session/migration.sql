ALTER TABLE "StandardDeliveryPilotPermit" ADD COLUMN "issuedBySessionId" UUID, ADD COLUMN "issuedByFactorDigest" TEXT;
ALTER TABLE "StandardDeliveryPilotPermit" ADD CONSTRAINT "StandardDeliveryPilotPermit_issuer_session_pair"
CHECK (("issuedBySessionId" IS NULL AND "issuedByFactorDigest" IS NULL) OR
("issuedBySessionId" IS NOT NULL AND "issuedByFactorDigest" IS NOT NULL AND "issuedByFactorDigest" ~ '^[0-9a-f]{64}$'));
CREATE FUNCTION reject_standard_pilot_issuer_session_rebind() RETURNS trigger AS $$
BEGIN
  IF NEW."issuedBySessionId" IS DISTINCT FROM OLD."issuedBySessionId" OR
     NEW."issuedByFactorDigest" IS DISTINCT FROM OLD."issuedByFactorDigest" THEN
    RAISE EXCEPTION 'Pilot issuer session binding is immutable';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER standard_pilot_issuer_session_immutable BEFORE UPDATE ON "StandardDeliveryPilotPermit"
FOR EACH ROW EXECUTE FUNCTION reject_standard_pilot_issuer_session_rebind();
