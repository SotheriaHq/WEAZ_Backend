-- Draft storage only. No backfill or execution path.
CREATE TYPE "ReasonRefundCause" AS ENUM ('SHOPPER_VOLUNTARY','BRAND_CANCELLATION','ORDINARY_DISPUTE','STATUTORY_REMEDY','JUMP_NOT_APPLIED','CAPTURE_NOT_FULFILLED');
CREATE TYPE "ReasonRefundFeePayer" AS ENUM ('NONE','BRAND','ARU');
CREATE TYPE "ReasonRefundComponentKind" AS ENUM ('STANDARD','CUSTOM','JUMP','UNAPPLIED_CAPTURE');
CREATE TYPE "ReasonRefundObligationStatus" AS ENUM ('RESERVED','SUBMITTING','AMBIGUOUS','SETTLED','VOIDED');
ALTER TYPE "BrandBalanceAdjustmentType" ADD VALUE 'REFUND_FEE_REIMBURSEMENT';
CREATE TABLE "ReasonRefundCapture" (
  "paymentAttemptId" UUID PRIMARY KEY REFERENCES "PaymentAttempt"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "provider" TEXT NOT NULL,
  "environment" TEXT NOT NULL,
  "merchantId" TEXT NOT NULL,
  "providerTransactionId" TEXT NOT NULL,
  CONSTRAINT "ReasonRefundCapture_provider_origin_tx_key" UNIQUE ("provider","environment","providerTransactionId"),
  "currency" VARCHAR(3) NOT NULL,
  "principalMinor" BIGINT NOT NULL CHECK ("principalMinor">0),
  "verifiedFeeMinor" BIGINT NOT NULL CHECK ("verifiedFeeMinor">=0),
  "grossMinor" BIGINT NOT NULL CHECK ("grossMinor"="principalMinor"+"verifiedFeeMinor"),
  "buyerTermsVersion" TEXT NOT NULL,
  "buyerTermsAcceptanceId" UUID NOT NULL,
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
CREATE TABLE "ReasonRefundCaptureExposure" (
  "paymentAttemptId" UUID PRIMARY KEY REFERENCES "ReasonRefundCapture"("paymentAttemptId") ON DELETE RESTRICT ON UPDATE CASCADE,
  "principalReservedMinor" BIGINT NOT NULL DEFAULT 0 CHECK ("principalReservedMinor">=0),
  "feeReservedMinor" BIGINT NOT NULL DEFAULT 0 CHECK ("feeReservedMinor">=0)
);
CREATE TABLE "ReasonRefundComponentExposure" (
  "paymentAttemptId" UUID NOT NULL,
  "componentKey" TEXT NOT NULL,
  "principalReservedMinor" BIGINT NOT NULL DEFAULT 0 CHECK ("principalReservedMinor">=0),
  "feeReservedMinor" BIGINT NOT NULL DEFAULT 0 CHECK ("feeReservedMinor">=0),
  PRIMARY KEY ("paymentAttemptId","componentKey"),
  FOREIGN KEY ("paymentAttemptId","componentKey") REFERENCES "ReasonRefundComponent"("paymentAttemptId","componentKey") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE FUNCTION initialize_reason_refund_exposure() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME='ReasonRefundCapture' THEN
    INSERT INTO "ReasonRefundCaptureExposure" ("paymentAttemptId") VALUES (NEW."paymentAttemptId");
  ELSE
    INSERT INTO "ReasonRefundComponentExposure" ("paymentAttemptId","componentKey") VALUES(NEW."paymentAttemptId",NEW."componentKey");
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER initialize_reason_refund_capture_exposure AFTER INSERT ON "ReasonRefundCapture" FOR EACH ROW EXECUTE FUNCTION initialize_reason_refund_exposure();
CREATE TRIGGER initialize_reason_refund_component_exposure AFTER INSERT ON "ReasonRefundComponent" FOR EACH ROW EXECUTE FUNCTION initialize_reason_refund_exposure();
CREATE TABLE "ReasonRefundObligation" (
  "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "paymentAttemptId" UUID NOT NULL,
  "componentKey" TEXT NOT NULL,
  "sourceKey" TEXT NOT NULL UNIQUE,
  "netSourceType" TEXT,
  "netSourceId" UUID,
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
  "submissionLeaseToken" UUID,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY ("paymentAttemptId","componentKey") REFERENCES "ReasonRefundComponent"("paymentAttemptId","componentKey") ON DELETE RESTRICT ON UPDATE CASCADE,
  CHECK ("principalMinor"+"feeMinor">0),
  CHECK (("netSourceType" IS NULL)=("netSourceId" IS NULL)),
  CHECK ("netSourceType" IS NULL OR "netSourceType" IN ('STANDARD','CUSTOM')),
  CHECK (("feeMinor"=0 AND "feePayer"='NONE') OR ("feeMinor">0 AND "feePayer"<>'NONE')),
  CHECK ("status"<>'SETTLED' OR ("settlementLedgerId" IS NOT NULL AND "providerRefundId" IS NOT NULL)),
  CHECK ("status"<>'VOIDED' OR "voidLedgerId" IS NOT NULL)
);
CREATE INDEX "ReasonRefundObligation_net_source_idx" ON "ReasonRefundObligation"("netSourceType","netSourceId");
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
  allocated_principal BIGINT;
  allocated_fee BIGINT;
  delta_principal BIGINT:=0;
  delta_fee BIGINT:=0;
  changed INTEGER;
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'REFUND_POLICY_OBLIGATION_IMMUTABLE'; END IF;
  IF TG_OP = 'UPDATE' THEN
    IF ROW(NEW."paymentAttemptId",NEW."componentKey",NEW."sourceKey",NEW."netSourceType",NEW."netSourceId",NEW."cause",NEW."feePayer",NEW."actorId",NEW."evidenceId",NEW."policyVersion",NEW."buyerTermsVersion",NEW."sellerTermsVersion",NEW."principalMinor",NEW."feeMinor",NEW."currency",NEW."quoteHash",NEW."reservationLedgerId",NEW."brandAdjustmentId")
      IS DISTINCT FROM ROW(OLD."paymentAttemptId",OLD."componentKey",OLD."sourceKey",OLD."netSourceType",OLD."netSourceId",OLD."cause",OLD."feePayer",OLD."actorId",OLD."evidenceId",OLD."policyVersion",OLD."buyerTermsVersion",OLD."sellerTermsVersion",OLD."principalMinor",OLD."feeMinor",OLD."currency",OLD."quoteHash",OLD."reservationLedgerId",OLD."brandAdjustmentId")
      THEN RAISE EXCEPTION 'REFUND_POLICY_OBLIGATION_IMMUTABLE'; END IF;
    IF OLD."status" IN ('SETTLED','VOIDED') OR
      (NEW."status" <> OLD."status" AND NOT (
        (OLD."status"='RESERVED' AND NEW."status" IN ('SUBMITTING','VOIDED')) OR
        (OLD."status"='SUBMITTING' AND NEW."status" IN ('AMBIGUOUS','SETTLED')) OR
        (OLD."status"='AMBIGUOUS' AND NEW."status"='SETTLED')
      )) THEN RAISE EXCEPTION 'REFUND_POLICY_OBLIGATION_TRANSITION_INVALID'; END IF;
    IF OLD."providerRefundId" IS NOT NULL AND NEW."providerRefundId" IS DISTINCT FROM OLD."providerRefundId"
      THEN RAISE EXCEPTION 'REFUND_POLICY_PROVIDER_ID_IMMUTABLE'; END IF;
    IF OLD."submissionLeaseToken" IS NOT NULL AND NEW."submissionLeaseToken" IS DISTINCT FROM OLD."submissionLeaseToken"
      THEN RAISE EXCEPTION 'REFUND_POLICY_SUBMISSION_LEASE_IMMUTABLE'; END IF;
    IF NEW."netSourceId" IS NOT NULL AND NEW."status"='SUBMITTING' AND NEW."submissionLeaseToken" IS NULL
      THEN RAISE EXCEPTION 'REFUND_POLICY_SUBMISSION_LEASE_REQUIRED'; END IF;
  ELSIF NEW."status"<>'RESERVED' OR NEW."providerRefundId" IS NOT NULL OR NEW."settlementLedgerId" IS NOT NULL OR NEW."voidLedgerId" IS NOT NULL THEN
    RAISE EXCEPTION 'REFUND_POLICY_INITIAL_RESERVATION_REQUIRED';
  END IF;
  SELECT * INTO STRICT cap FROM "ReasonRefundCapture" WHERE "paymentAttemptId"=NEW."paymentAttemptId";
  SELECT * INTO STRICT component FROM "ReasonRefundComponent" WHERE "paymentAttemptId"=NEW."paymentAttemptId" AND "componentKey"=NEW."componentKey";
  IF NEW."currency"<>cap."currency" OR NEW."buyerTermsVersion"<>cap."buyerTermsVersion" OR
     NEW."policyVersion"<>'2026.12.24-v1.9' OR (NEW."feeMinor">0 AND NEW."reservationLedgerId" IS NULL) OR
     length(trim(NEW."evidenceId"))=0 OR length(trim(NEW."sourceKey"))=0 OR length(trim(NEW."quoteHash"))=0
    THEN RAISE EXCEPTION 'REFUND_POLICY_EVIDENCE_REQUIRES_RECONCILIATION'; END IF;
  IF NEW."feePayer"='BRAND' AND (component."brandId" IS NULL OR NEW."brandAdjustmentId" IS NULL OR NEW."sellerTermsVersion" IS DISTINCT FROM NEW."policyVersion" OR component."sellerTermsVersion" IS DISTINCT FROM NEW."sellerTermsVersion" OR component."sellerTermsAcceptanceId" IS NULL)
    THEN RAISE EXCEPTION 'REFUND_POLICY_BRAND_FUNDING_REQUIRES_RECONCILIATION'; END IF;
  IF NEW."feePayer"<>'BRAND' AND NEW."brandAdjustmentId" IS NOT NULL
    THEN RAISE EXCEPTION 'REFUND_POLICY_BRAND_FUNDING_MISMATCH'; END IF;
  IF (NEW."cause" IN ('SHOPPER_VOLUNTARY','ORDINARY_DISPUTE') AND NEW."feeMinor"<>0)
     OR (NEW."cause"='BRAND_CANCELLATION' AND (NEW."actorId" IS NULL OR (NEW."feeMinor">0 AND NEW."feePayer"<>'BRAND')))
     OR (NEW."cause"='JUMP_NOT_APPLIED' AND (component."kind"<>'JUMP' OR (NEW."feeMinor">0 AND NEW."feePayer"<>'ARU')))
     OR (NEW."cause"='CAPTURE_NOT_FULFILLED' AND (component."kind"<>'UNAPPLIED_CAPTURE' OR (NEW."feeMinor">0 AND NEW."feePayer"<>'ARU')))
     THEN RAISE EXCEPTION 'REFUND_POLICY_CAUSE_MISMATCH'; END IF;
  IF NEW."feeMinor">0 AND NOT EXISTS (
    SELECT 1 FROM "LedgerTransaction" l WHERE l.id=NEW."reservationLedgerId"
      AND l.currency=NEW."currency" AND l.type='REVERSAL' AND l."totalAmount"*100=NEW."feeMinor"
      AND l."idempotencyKey"='ledger:'||NEW."sourceKey"
      AND (NEW."netSourceId" IS NULL OR (l."referenceType"='ReasonRefundFee' AND l."referenceId"=NEW."netSourceId"))
      AND (SELECT count(*) FROM "LedgerEntry" e WHERE e."transactionId"=l.id)=2
      AND EXISTS(SELECT 1 FROM "LedgerEntry" e JOIN "LedgerAccount" a ON a.id=e."accountId"
        WHERE e."transactionId"=l.id AND a.currency=l.currency AND a.code='SYSTEM:REFUND_PAYABLE' AND e.direction='CREDIT' AND e.amount*100=NEW."feeMinor")
      AND EXISTS(SELECT 1 FROM "LedgerEntry" e JOIN "LedgerAccount" a ON a.id=e."accountId"
        WHERE e."transactionId"=l.id AND a.currency=l.currency AND e.direction='DEBIT' AND e.amount*100=NEW."feeMinor"
          AND ((NEW."feePayer"='BRAND' AND a.code='BRAND_WALLET:'||component."brandId"::text AND a."subType"='BRAND_AVAILABLE')
            OR (NEW."feePayer"='ARU' AND a.code='SYSTEM:REFUND_FEE_REIMBURSEMENT_EXPENSE' AND a.type='EXPENSE')))
    ) THEN RAISE EXCEPTION 'REFUND_POLICY_RESERVATION_JOURNAL_MISMATCH'; END IF;
  IF NEW."feePayer"='BRAND' AND NOT EXISTS (
    SELECT 1 FROM "BrandBalanceAdjustment" a WHERE a.id=NEW."brandAdjustmentId" AND a."brandId"=component."brandId"
      AND a.type::text='REFUND_FEE_REIMBURSEMENT' AND a.currency=NEW.currency AND a.amount*100=NEW."feeMinor" AND a."sourceKey"='brand:'||NEW."sourceKey"
    ) THEN RAISE EXCEPTION 'REFUND_POLICY_BRAND_ADJUSTMENT_MISMATCH'; END IF;
  IF NEW."status"='SETTLED' AND NOT EXISTS (
    SELECT 1 FROM "ProviderRefundIdentity" i JOIN "PaymentAttempt" p ON p.id=NEW."paymentAttemptId"
      WHERE i."paymentAttemptId"=p.id AND i.provider=upper(p.provider) AND i.origin=aru_refund_origin(p)
        AND i."providerRefundId"=NEW."providerRefundId" AND
        ((NEW."netSourceType"='STANDARD' AND i."standardRefundId"=NEW."netSourceId") OR
         (NEW."netSourceType"='CUSTOM' AND i."customRefundId"=NEW."netSourceId"))
    ) THEN RAISE EXCEPTION 'REFUND_POLICY_PROVIDER_IDENTITY_MISMATCH'; END IF;
  IF NEW."status"='SETTLED' AND NEW."feeMinor">0 AND NOT EXISTS (
    SELECT 1 FROM "LedgerTransaction" l WHERE l.id=NEW."settlementLedgerId" AND l.currency=NEW.currency
      AND l.type='REFUND_ISSUED' AND l."totalAmount"*100=NEW."feeMinor" AND l."idempotencyKey"='settlement:'||NEW."sourceKey"
    ) THEN RAISE EXCEPTION 'REFUND_POLICY_SETTLEMENT_JOURNAL_MISMATCH'; END IF;
  IF NEW."status"='VOIDED' AND NOT EXISTS (
    SELECT 1 FROM "LedgerTransaction" l WHERE l.id=NEW."voidLedgerId" AND l.currency=NEW.currency
      AND l.type='REVERSAL' AND l."totalAmount"*100=NEW."feeMinor" AND l."idempotencyKey"='void:'||NEW."sourceKey"
    ) THEN RAISE EXCEPTION 'REFUND_POLICY_VOID_JOURNAL_MISMATCH'; END IF;
  SELECT COALESCE(sum("principalMinor"),0), COALESCE(sum("feeMinor"),0) INTO allocated_principal,allocated_fee
    FROM "ReasonRefundComponent" WHERE "paymentAttemptId"=NEW."paymentAttemptId";
  IF allocated_principal<>cap."principalMinor" OR allocated_fee<>cap."verifiedFeeMinor"
    THEN RAISE EXCEPTION 'REFUND_POLICY_ALLOCATION_INCOMPLETE'; END IF;
  IF TG_OP='INSERT' THEN delta_principal:=NEW."principalMinor"; delta_fee:=NEW."feeMinor";
  ELSIF NEW."status"='VOIDED' AND OLD."status"<>'VOIDED' THEN delta_principal:=-NEW."principalMinor"; delta_fee:=-NEW."feeMinor"; END IF;
  -- Atomic mutable counters: writes either observe latest row in Read Committed
  -- or serialize-fail in Repeatable Read. A stale read cannot reserve twice.
  IF delta_principal<>0 OR delta_fee<>0 THEN
    UPDATE "ReasonRefundCaptureExposure" SET
      "principalReservedMinor"="principalReservedMinor"+delta_principal,
      "feeReservedMinor"="feeReservedMinor"+delta_fee
      WHERE "paymentAttemptId"=NEW."paymentAttemptId"
        AND "principalReservedMinor"+delta_principal BETWEEN 0 AND cap."principalMinor"
        AND "feeReservedMinor"+delta_fee BETWEEN 0 AND cap."verifiedFeeMinor"
        AND "principalReservedMinor"+"feeReservedMinor"+delta_principal+delta_fee<=cap."grossMinor";
    GET DIAGNOSTICS changed=ROW_COUNT;
    IF changed<>1 THEN RAISE EXCEPTION 'REFUND_POLICY_CAPTURE_CEILING'; END IF;
    UPDATE "ReasonRefundComponentExposure" SET
      "principalReservedMinor"="principalReservedMinor"+delta_principal,
      "feeReservedMinor"="feeReservedMinor"+delta_fee
      WHERE "paymentAttemptId"=NEW."paymentAttemptId" AND "componentKey"=NEW."componentKey"
        AND "principalReservedMinor"+delta_principal BETWEEN 0 AND component."principalMinor"
        AND "feeReservedMinor"+delta_fee BETWEEN 0 AND component."feeMinor";
    GET DIAGNOSTICS changed=ROW_COUNT;
    IF changed<>1 THEN RAISE EXCEPTION 'REFUND_POLICY_CAPTURE_CEILING'; END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER reason_refund_obligation_guard BEFORE INSERT OR UPDATE OR DELETE ON "ReasonRefundObligation" FOR EACH ROW EXECUTE FUNCTION guard_reason_refund_obligation();

-- A reason-linked canonical request must be claimed as a coordinated fee batch.
-- The existing net-only submission worker has no such lease and fails closed.
CREATE FUNCTION guard_legacy_reason_refund_submission() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE source_type TEXT;
BEGIN
  source_type:=CASE WHEN TG_TABLE_NAME='StandardOrderRefund' THEN 'STANDARD' ELSE 'CUSTOM' END;
  IF NEW.status='SUBMITTING' AND OLD.status<>'SUBMITTING' AND EXISTS(
    SELECT 1 FROM "ReasonRefundObligation" r WHERE r."netSourceType"=source_type AND r."netSourceId"=NEW.id AND r.status<>'VOIDED'
  ) AND (
    NEW."leaseToken" IS NULL OR EXISTS(
      SELECT 1 FROM "ReasonRefundObligation" r WHERE r."netSourceType"=source_type AND r."netSourceId"=NEW.id AND r.status<>'VOIDED'
        AND (r.status<>'SUBMITTING' OR r."submissionLeaseToken" IS DISTINCT FROM NEW."leaseToken")
    )
  ) THEN RAISE EXCEPTION 'REFUND_POLICY_COORDINATED_SUBMISSION_REQUIRED'; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_standard_reason_refund_submission BEFORE UPDATE ON "StandardOrderRefund" FOR EACH ROW EXECUTE FUNCTION guard_legacy_reason_refund_submission();
CREATE TRIGGER guard_custom_reason_refund_submission BEFORE UPDATE ON "CustomOrderQueueRefund" FOR EACH ROW EXECUTE FUNCTION guard_legacy_reason_refund_submission();
