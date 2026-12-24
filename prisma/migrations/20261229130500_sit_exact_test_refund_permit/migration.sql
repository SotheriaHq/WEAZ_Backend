ALTER TYPE "AdminAuditAction" ADD VALUE 'ADMIN_SIT_TEST_REFUND_PERMIT_ISSUE';
CREATE TABLE "PaystackTestRefundPermit" (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "paymentAttemptId" UUID NOT NULL REFERENCES "PaymentAttempt"(id) ON DELETE RESTRICT ON UPDATE CASCADE,
  "customOrderId" UUID NOT NULL REFERENCES "CustomOrder"(id) ON DELETE RESTRICT ON UPDATE CASCADE,
  "disputeId" UUID NOT NULL REFERENCES "CustomOrderDispute"(id) ON DELETE RESTRICT ON UPDATE CASCADE,
  reference TEXT NOT NULL,
  "transactionId" TEXT NOT NULL,
  "merchantId" TEXT NOT NULL,
  "buyerId" UUID NOT NULL,
  "claimedAdminId" UUID NOT NULL,
  "claimedAt" TIMESTAMP(3) NOT NULL,
  "claimedAdminAuthVersion" INTEGER NOT NULL,
  "approvedById" UUID NOT NULL,
  "approvedByAuthVersion" INTEGER NOT NULL,
  "netMinor" BIGINT NOT NULL CHECK ("netMinor">0),
  "feeMinor" BIGINT NOT NULL CHECK ("feeMinor">0),
  "grossMinor" BIGINT NOT NULL CHECK ("grossMinor"="netMinor"+"feeMinor"),
  reason TEXT NOT NULL,
  "issuedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  "consumedAt" TIMESTAMP(3),
  "consumedRefundId" UUID UNIQUE REFERENCES "CustomOrderQueueRefund"(id) ON DELETE RESTRICT ON UPDATE CASCADE,
  "consumedLeaseToken" UUID,
  "revokedAt" TIMESTAMP(3),
  CHECK ("expiresAt">"issuedAt" AND "expiresAt"<="issuedAt"+interval '10 minutes'),
  CHECK (("consumedAt" IS NULL)=("consumedRefundId" IS NULL) AND ("consumedAt" IS NULL)=("consumedLeaseToken" IS NULL)),
  CHECK ("consumedAt" IS NULL OR ("revokedAt" IS NULL AND "consumedAt">="issuedAt" AND "consumedAt"<"expiresAt")),
  CHECK ("approvedById"<>"claimedAdminId")
);
CREATE INDEX "PaystackTestRefundPermit_capture_idx" ON "PaystackTestRefundPermit"("paymentAttemptId");
CREATE UNIQUE INDEX "PaystackTestRefundPermit_consumed_capture_key" ON "PaystackTestRefundPermit"("paymentAttemptId") WHERE "consumedAt" IS NOT NULL;
CREATE UNIQUE INDEX "PaystackTestRefundPermit_active_capture_key" ON "PaystackTestRefundPermit"("paymentAttemptId") WHERE "consumedAt" IS NULL AND "revokedAt" IS NULL;
CREATE FUNCTION guard_paystack_test_refund_permit() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' THEN RAISE EXCEPTION 'TEST_REFUND_PERMIT_IMMUTABLE'; END IF;
  IF ROW(NEW."paymentAttemptId",NEW."customOrderId",NEW."disputeId",NEW.reference,NEW."transactionId",NEW."merchantId",NEW."buyerId",NEW."claimedAdminId",NEW."claimedAt",NEW."claimedAdminAuthVersion",NEW."approvedById",NEW."approvedByAuthVersion",NEW."netMinor",NEW."feeMinor",NEW."grossMinor",NEW.reason,NEW."issuedAt",NEW."expiresAt")
    IS DISTINCT FROM ROW(OLD."paymentAttemptId",OLD."customOrderId",OLD."disputeId",OLD.reference,OLD."transactionId",OLD."merchantId",OLD."buyerId",OLD."claimedAdminId",OLD."claimedAt",OLD."claimedAdminAuthVersion",OLD."approvedById",OLD."approvedByAuthVersion",OLD."netMinor",OLD."feeMinor",OLD."grossMinor",OLD.reason,OLD."issuedAt",OLD."expiresAt")
    OR OLD."consumedAt" IS NOT NULL OR OLD."revokedAt" IS NOT NULL
    THEN RAISE EXCEPTION 'TEST_REFUND_PERMIT_IMMUTABLE'; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_paystack_test_refund_permit BEFORE UPDATE OR DELETE ON "PaystackTestRefundPermit" FOR EACH ROW EXECUTE FUNCTION guard_paystack_test_refund_permit();
