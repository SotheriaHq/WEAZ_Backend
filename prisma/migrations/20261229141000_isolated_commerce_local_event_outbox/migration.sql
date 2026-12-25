
CREATE TABLE "IsolatedCommerceLocalEvent" (
 "id" UUID PRIMARY KEY,"pilotId" UUID NOT NULL REFERENCES "IsolatedCommercePilot"("id") ON DELETE RESTRICT,
 "recipientId" UUID NOT NULL, "kind" TEXT NOT NULL CHECK("kind" IN ('PAYMENT_RESERVED','CAPTURED','BRAND_ACCEPTED','EXTENSION_REQUESTED','DISPUTE_OPEN','CLAIMED','PERMIT_ISSUED','HANDOFF','CLOSED')),
 "targetId" TEXT NOT NULL CHECK(length("targetId") BETWEEN 1 AND 160),
 "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 UNIQUE("pilotId","recipientId","kind","targetId")
);
CREATE INDEX "IsolatedCommerceLocalEvent_pilotId_recipientId_createdAt_idx" ON "IsolatedCommerceLocalEvent"("pilotId","recipientId","createdAt");
CREATE FUNCTION isolated_local_event_scope() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP<>'INSERT' THEN RAISE EXCEPTION 'isolated local event is immutable'; END IF;
 IF NOT EXISTS(SELECT 1 FROM "IsolatedCommercePilot" p WHERE p.id=NEW."pilotId" AND p."revokedAt" IS NULL
   AND NEW."recipientId" IN (p."buyerId",p."sellerOwnerId",p."claimantId",p."approverId")
   AND (NEW.kind=p.stage OR (NEW.kind='PAYMENT_RESERVED' AND p.stage='INITIALIZED')))
 THEN RAISE EXCEPTION 'isolated local event scope mismatch'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER isolated_local_event_immutable BEFORE INSERT OR UPDATE OR DELETE ON "IsolatedCommerceLocalEvent"
FOR EACH ROW EXECUTE FUNCTION isolated_local_event_scope();
