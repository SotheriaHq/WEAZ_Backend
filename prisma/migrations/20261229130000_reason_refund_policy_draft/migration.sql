-- Draft storage only. No backfill or execution path.
CREATE TYPE "ReasonRefundCause" AS ENUM ('SHOPPER_VOLUNTARY','BRAND_CANCELLATION','ORDINARY_DISPUTE','STATUTORY_REMEDY','JUMP_NOT_APPLIED','CAPTURE_NOT_FULFILLED');
CREATE TYPE "ReasonRefundFeePayer" AS ENUM ('NONE','BRAND','ARU');
CREATE TYPE "ReasonRefundComponentKind" AS ENUM ('STANDARD','CUSTOM','JUMP','UNAPPLIED_CAPTURE');
CREATE TYPE "ReasonRefundObligationStatus" AS ENUM ('RESERVED','SUBMITTING','AMBIGUOUS','SETTLED','VOIDED');
ALTER TYPE "BrandBalanceAdjustmentType" ADD VALUE 'REFUND_FEE_REIMBURSEMENT';
CREATE TABLE "ReasonRefundCapture" (
  "paymentAttemptId" UUID PRIMARY KEY REFERENCES "PaymentAttempt"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "providerTransactionId" TEXT NOT NULL,
  "currency" VARCHAR(3) NOT NULL,
  "principalMinor" BIGINT NOT NULL CHECK ("principalMinor">0),
  "verifiedFeeMinor" BIGINT NOT NULL CHECK ("verifiedFeeMinor">=0),
  "grossMinor" BIGINT NOT NULL CHECK ("grossMinor"="principalMinor"+"verifiedFeeMinor"),
  "buyerTermsVersion" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE "ReasonRefundComponent" (
  "paymentAttemptId" UUID NOT NULL REFERENCES "ReasonRefundCapture"("paymentAttemptId") ON DELETE RESTRICT ON UPDATE CASCADE,
  "componentKey" TEXT NOT NULL,
  "kind" "ReasonRefundComponentKind" NOT NULL,
  "brandId" UUID REFERENCES "Brand"("_id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "sellerTermsVersion" TEXT,
  "sellerTermsAcceptanceId" UUID,
  "principalMinor" BIGINT NOT NULL CHECK ("principalMinor">0),
  "feeMinor" BIGINT NOT NULL CHECK ("feeMinor">=0),
  PRIMARY KEY ("paymentAttemptId","componentKey")
);
CREATE TABLE "ReasonRefundObligation" (
  "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "paymentAttemptId" UUID NOT NULL,
  "componentKey" TEXT NOT NULL,
  "sourceKey" TEXT NOT NULL UNIQUE,
  "cause" "ReasonRefundCause" NOT NULL,
  "feePayer" "ReasonRefundFeePayer" NOT NULL,
  "actorId" UUID,
  "evidenceId" TEXT NOT NULL,
  "policyVersion" TEXT NOT NULL,
  "buyerTermsVersion" TEXT NOT NULL,
  "sellerTermsVersion" TEXT,
  "principalMinor" BIGINT NOT NULL CHECK ("principalMinor">=0),
  "feeMinor" BIGINT NOT NULL CHECK ("feeMinor">=0),
  "currency" VARCHAR(3) NOT NULL,
  "quoteHash" TEXT NOT NULL,
  "status" "ReasonRefundObligationStatus" NOT NULL DEFAULT 'RESERVED',
  "reservationLedgerId" UUID REFERENCES "LedgerTransaction"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "settlementLedgerId" UUID REFERENCES "LedgerTransaction"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "voidLedgerId" UUID REFERENCES "LedgerTransaction"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "brandAdjustmentId" UUID REFERENCES "BrandBalanceAdjustment"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "providerRefundId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY ("paymentAttemptId","componentKey") REFERENCES "ReasonRefundComponent"("paymentAttemptId","componentKey") ON DELETE RESTRICT ON UPDATE CASCADE,
  CHECK ("principalMinor"+"feeMinor">0),
  CHECK (("feeMinor"=0 AND "feePayer"='NONE') OR ("feeMinor">0 AND "feePayer"<>'NONE')),
  CHECK ("status"<>'SETTLED' OR ("settlementLedgerId" IS NOT NULL AND "providerRefundId" IS NOT NULL)),
  CHECK ("status"<>'VOIDED' OR "voidLedgerId" IS NOT NULL)
);
CREATE INDEX "ReasonRefundObligation_capture_status_idx" ON "ReasonRefundObligation"("paymentAttemptId","status");
CREATE FUNCTION reject_reason_refund_snapshot_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'REFUND_POLICY_CAPTURE_SNAPSHOT_IMMUTABLE'; END;
$$;
CREATE TRIGGER reason_refund_capture_immutable BEFORE UPDATE OR DELETE ON "ReasonRefundCapture" FOR EACH ROW EXECUTE FUNCTION reject_reason_refund_snapshot_mutation();
CREATE TRIGGER reason_refund_component_immutable BEFORE UPDATE OR DELETE ON "ReasonRefundComponent" FOR EACH ROW EXECUTE FUNCTION reject_reason_refund_snapshot_mutation();

-- Lock the capture before checking cumulative exposure. Ambiguous or submitting
-- obligations keep their reservation; only an audited, journal-linked void frees it.
CREATE FUNCTION guard_reason_refund_obligation() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  cap "ReasonRefundCapture"%ROWTYPE;
  component "ReasonRefundComponent"%ROWTYPE;
  component_principal BIGINT;
  component_fee BIGINT;
  cap_principal BIGINT;
  cap_fee BIGINT;
  allocated_principal BIGINT;
  allocated_fee BIGINT;
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'REFUND_POLICY_OBLIGATION_IMMUTABLE'; END IF;
  IF TG_OP = 'UPDATE' THEN
    IF ROW(NEW."paymentAttemptId",NEW."componentKey",NEW."sourceKey",NEW."cause",NEW."feePayer",NEW."actorId",NEW."evidenceId",NEW."policyVersion",NEW."buyerTermsVersion",NEW."sellerTermsVersion",NEW."principalMinor",NEW."feeMinor",NEW."currency",NEW."quoteHash",NEW."reservationLedgerId",NEW."brandAdjustmentId")
      IS DISTINCT FROM ROW(OLD."paymentAttemptId",OLD."componentKey",OLD."sourceKey",OLD."cause",OLD."feePayer",OLD."actorId",OLD."evidenceId",OLD."policyVersion",OLD."buyerTermsVersion",OLD."sellerTermsVersion",OLD."principalMinor",OLD."feeMinor",OLD."currency",OLD."quoteHash",OLD."reservationLedgerId",OLD."brandAdjustmentId")
      THEN RAISE EXCEPTION 'REFUND_POLICY_OBLIGATION_IMMUTABLE'; END IF;
    IF OLD."status" IN ('SETTLED','VOIDED') OR
      (NEW."status" <> OLD."status" AND NOT (
        (OLD."status"='RESERVED' AND NEW."status" IN ('SUBMITTING','VOIDED')) OR
        (OLD."status"='SUBMITTING' AND NEW."status" IN ('AMBIGUOUS','SETTLED')) OR
        (OLD."status"='AMBIGUOUS' AND NEW."status"='SETTLED')
      )) THEN RAISE EXCEPTION 'REFUND_POLICY_OBLIGATION_TRANSITION_INVALID'; END IF;
    IF OLD."providerRefundId" IS NOT NULL AND NEW."providerRefundId" IS DISTINCT FROM OLD."providerRefundId"
      THEN RAISE EXCEPTION 'REFUND_POLICY_PROVIDER_ID_IMMUTABLE'; END IF;
  ELSIF NEW."status"<>'RESERVED' OR NEW."providerRefundId" IS NOT NULL THEN
    RAISE EXCEPTION 'REFUND_POLICY_INITIAL_RESERVATION_REQUIRED';
  END IF;
  SELECT * INTO STRICT cap FROM "ReasonRefundCapture" WHERE "paymentAttemptId"=NEW."paymentAttemptId" FOR UPDATE;
  SELECT * INTO STRICT component FROM "ReasonRefundComponent" WHERE "paymentAttemptId"=NEW."paymentAttemptId" AND "componentKey"=NEW."componentKey";
  IF NEW."currency"<>cap."currency" OR NEW."buyerTermsVersion"<>cap."buyerTermsVersion" OR
     NEW."policyVersion"<>'2026.12.24-v1.9' OR NEW."reservationLedgerId" IS NULL OR
     length(trim(NEW."evidenceId"))=0 OR length(trim(NEW."sourceKey"))=0 OR length(trim(NEW."quoteHash"))=0
    THEN RAISE EXCEPTION 'REFUND_POLICY_EVIDENCE_REQUIRES_RECONCILIATION'; END IF;
  IF NEW."feePayer"='BRAND' AND (component."brandId" IS NULL OR NEW."brandAdjustmentId" IS NULL OR NEW."sellerTermsVersion" IS DISTINCT FROM NEW."policyVersion" OR component."sellerTermsVersion" IS DISTINCT FROM NEW."sellerTermsVersion" OR component."sellerTermsAcceptanceId" IS NULL)
    THEN RAISE EXCEPTION 'REFUND_POLICY_BRAND_FUNDING_REQUIRES_RECONCILIATION'; END IF;
  IF NEW."feePayer"<>'BRAND' AND NEW."brandAdjustmentId" IS NOT NULL
    THEN RAISE EXCEPTION 'REFUND_POLICY_BRAND_FUNDING_MISMATCH'; END IF;
  SELECT COALESCE(sum("principalMinor"),0), COALESCE(sum("feeMinor"),0) INTO allocated_principal,allocated_fee
    FROM "ReasonRefundComponent" WHERE "paymentAttemptId"=NEW."paymentAttemptId";
  IF allocated_principal<>cap."principalMinor" OR allocated_fee<>cap."verifiedFeeMinor"
    THEN RAISE EXCEPTION 'REFUND_POLICY_ALLOCATION_INCOMPLETE'; END IF;
  SELECT COALESCE(sum("principalMinor"),0), COALESCE(sum("feeMinor"),0) INTO component_principal,component_fee FROM "ReasonRefundObligation"
    WHERE "paymentAttemptId"=NEW."paymentAttemptId" AND "componentKey"=NEW."componentKey" AND id<>NEW.id AND "status"<>'VOIDED';
  SELECT COALESCE(sum("principalMinor"),0), COALESCE(sum("feeMinor"),0) INTO cap_principal,cap_fee FROM "ReasonRefundObligation"
    WHERE "paymentAttemptId"=NEW."paymentAttemptId" AND id<>NEW.id AND "status"<>'VOIDED';
  IF NEW."status"<>'VOIDED' AND (
    component_principal+NEW."principalMinor">component."principalMinor" OR
    component_fee+NEW."feeMinor">component."feeMinor" OR
    cap_principal+NEW."principalMinor">cap."principalMinor" OR
    cap_fee+NEW."feeMinor">cap."verifiedFeeMinor" OR
    cap_principal+cap_fee+NEW."principalMinor"+NEW."feeMinor">cap."grossMinor")
    THEN RAISE EXCEPTION 'REFUND_POLICY_CAPTURE_CEILING'; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER reason_refund_obligation_guard BEFORE INSERT OR UPDATE OR DELETE ON "ReasonRefundObligation" FOR EACH ROW EXECUTE FUNCTION guard_reason_refund_obligation();
