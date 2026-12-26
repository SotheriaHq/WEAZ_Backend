
ALTER TABLE "IsolatedCommerceRestrictedCredential" DROP CONSTRAINT "IsolatedCommerceRestrictedCredential_stage_check";
ALTER TABLE "IsolatedCommerceRestrictedCredential" ADD CONSTRAINT "IsolatedCommerceRestrictedCredential_stage_check"
CHECK ("stage" IN ('CHECKOUT','CHECKOUT_VERIFY','REFUND_SUBMIT','REFUND_POLL'));
CREATE OR REPLACE FUNCTION isolated_restricted_credential_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP<>'INSERT' THEN RAISE EXCEPTION 'isolated credential binding is immutable'; END IF;
 IF NOT EXISTS (SELECT 1 FROM "IsolatedCommercePilot" p JOIN "IsolatedCommerceIssuerAdmission" a ON a."pilotId"=p.id
   WHERE p.id=NEW."pilotId" AND p."merchantId"=NEW."merchantId" AND p."revokedAt" IS NULL
   AND p."approverId"=NEW."approvedById" AND p."approverAuthVersion"=NEW."approvedByAuthVersion"
   AND a."issuerSessionId"=NEW."approvedSessionId" AND p."expiresAt">=NEW."approvedUntil"
   AND ((NEW.stage='CHECKOUT' AND p.stage='QUOTED') OR(NEW.stage='CHECKOUT_VERIFY' AND p.stage='INITIALIZED') OR (NEW.stage IN ('REFUND_SUBMIT','REFUND_POLL') AND p.stage='HANDOFF')))
 THEN RAISE EXCEPTION 'scoped credential authority mismatch'; END IF;
 RETURN NEW;
END $$;
