// A pre-release proof contract for committed orders only. All rows must come
// from the same locked transaction, not a client request. This module does not
// execute, authorize, repair or post a ledger transaction.
type Capture = {
  attemptId: string; reference: string; provider: string; environment: string;
  merchant: string; transactionId: string; currency: string; grossMinor: bigint;
  disposition: string;
};
type Attempt = {
  id: string; reference: string; buyerId: string; currency: string;
  provider: string; environment: string; merchant: string; transactionId: string;
  status: string; confirmed: boolean; subject: string; checkoutSessionId: string | null;
  customOrderId: string | null; checkoutIntentId: string | null;
  verifiedGrossMinor: bigint; orderNetMinor: bigint; verifiedFeeMinor: bigint;
  verificationProven: boolean;
};
type CustomOrder = {
  id: string; buyerId: string; brandId: string; currency: string; paymentStatus: string;
  paymentReference: string | null; checkoutIntentId: string | null;
  unifiedCheckoutSessionId: string | null; grandTotalMinor: bigint; jumpFeeMinor: bigint;
};
type Intent = {
  id: string; buyerId: string; currency: string; consumed: boolean; totalMinor: bigint;
};
type CustomSession = {
  orderId: string; intentId: string; buyerId: string; status: string;
  lastAttemptId: string; lastAttemptReference: string;
};
type UnifiedSession = { id: string; buyerId: string; currency: string; status: string; totalMinor: bigint };
type UnifiedLine = {
  id: string; sessionId: string; brandId: string; orderId: string; intentId: string;
  status: string; type: string; currency: string; totalMinor: bigint;
};
type IntentLink = { attemptId: string; sessionId: string; lineId: string; intentId: string; status: string; finalized: boolean };
type Settlement = {
  orderId: string; brandId: string; currency: string; grossMinor: bigint;
  finalGrossMinor: bigint; finalCommissionMinor: bigint; finalNetMinor: bigint;
};
type Allocation = {
  orderId: string; currency: string; type: string; grossMinor: bigint;
  commissionMinor: bigint; netMinor: bigint; status: string;
  hasEligibility: boolean; hasPayout: boolean; hasReversal: boolean;
};
export type CommittedCustomCaptureEvidence = {
  attempt: Attempt; order: CustomOrder; captures: readonly Capture[]; intent: Intent;
  customSession: CustomSession; unifiedSession: UnifiedSession | null;
  unifiedLines: readonly UnifiedLine[]; intentLinks: readonly IntentLink[];
  snapshots: readonly Settlement[]; allocations: readonly Allocation[];
};
export type CommittedCustomCaptureDenial =
  | 'CAPTURE_IDENTITY_UNPROVEN' | 'CAPTURE_AMOUNT_UNPROVEN' | 'ORDER_MEMBERSHIP_UNPROVEN'
  | 'INTENT_MEMBERSHIP_UNPROVEN' | 'SESSION_MEMBERSHIP_UNPROVEN' | 'LINE_MEMBERSHIP_UNPROVEN'
  | 'SETTLEMENT_SNAPSHOT_UNPROVEN' | 'FINAL_ALLOCATION_NOT_FRESH';

export function committedCustomCaptureDenial(p: CommittedCustomCaptureEvidence): CommittedCustomCaptureDenial | null {
  const { attempt: a, order: o, intent: i, customSession: cs } = p;
  // A second or unresolved capture is not silently selected.
  if (a.provider !== 'PAYSTACK' || a.environment !== 'test' || !a.merchant || !a.transactionId ||
      a.status !== 'PAID' || !a.confirmed || !a.verificationProven || p.captures.length !== 1)
    return 'CAPTURE_IDENTITY_UNPROVEN';
  const [c] = p.captures;
  if (c.disposition !== 'APPLIED' || c.attemptId !== a.id || c.reference !== a.reference ||
      c.provider !== a.provider || c.environment !== a.environment || c.merchant !== a.merchant ||
      c.transactionId !== a.transactionId || c.currency !== a.currency)
    return 'CAPTURE_IDENTITY_UNPROVEN';
  if (a.currency !== 'NGN' || a.orderNetMinor <= 0n || a.verifiedFeeMinor < 0n ||
      a.verifiedGrossMinor !== a.orderNetMinor + a.verifiedFeeMinor || c.grossMinor !== a.verifiedGrossMinor)
    return 'CAPTURE_AMOUNT_UNPROVEN';
  if (o.paymentStatus !== 'PAID' || o.paymentReference !== a.reference || o.buyerId !== a.buyerId ||
      o.currency !== a.currency || !o.brandId || o.grandTotalMinor <= 0n || o.jumpFeeMinor < 0n ||
      o.grandTotalMinor > a.orderNetMinor)
    return 'ORDER_MEMBERSHIP_UNPROVEN';
  if (!o.checkoutIntentId || i.id !== o.checkoutIntentId || i.buyerId !== o.buyerId ||
      i.currency !== o.currency || !i.consumed || i.totalMinor !== o.grandTotalMinor)
    return 'INTENT_MEMBERSHIP_UNPROVEN';
  if (cs.orderId !== o.id || cs.intentId !== i.id || cs.buyerId !== o.buyerId ||
      cs.status !== 'PAID_CONFIRMED' || cs.lastAttemptId !== a.id || cs.lastAttemptReference !== a.reference)
    return 'SESSION_MEMBERSHIP_UNPROVEN';
  if (a.subject === 'CUSTOM_ORDER') {
    if (a.customOrderId !== o.id || a.checkoutIntentId !== i.id || a.checkoutSessionId !== null ||
        o.unifiedCheckoutSessionId !== null || p.unifiedSession !== null ||
        p.unifiedLines.length || p.intentLinks.length || a.orderNetMinor !== o.grandTotalMinor)
      return 'ORDER_MEMBERSHIP_UNPROVEN';
  } else if (a.subject === 'UNIFIED_CHECKOUT') {
    const s = p.unifiedSession;
    if (!s || !a.checkoutSessionId || s.id !== a.checkoutSessionId || s.id !== o.unifiedCheckoutSessionId ||
        s.buyerId !== o.buyerId || s.currency !== o.currency || s.status !== 'COMPLETED' ||
        s.totalMinor !== a.orderNetMinor) return 'SESSION_MEMBERSHIP_UNPROVEN';
    if (p.unifiedLines.length !== 1 || p.intentLinks.length !== 1) return 'LINE_MEMBERSHIP_UNPROVEN';
    const [l] = p.unifiedLines, [k] = p.intentLinks;
    if (l.sessionId !== s.id || l.brandId !== o.brandId || l.orderId !== o.id || l.intentId !== i.id ||
        l.type !== 'CUSTOM_ORDER' || l.status !== 'COMMITTED' || l.currency !== o.currency ||
        l.totalMinor !== o.grandTotalMinor || k.attemptId !== a.id || k.sessionId !== s.id ||
        k.lineId !== l.id || k.intentId !== i.id || k.status !== 'COMMITTED' || !k.finalized)
      return 'LINE_MEMBERSHIP_UNPROVEN';
  } else return 'ORDER_MEMBERSHIP_UNPROVEN';
  if (p.snapshots.length !== 1) return 'SETTLEMENT_SNAPSHOT_UNPROVEN';
  const [s] = p.snapshots;
  if (s.orderId !== o.id || s.brandId !== o.brandId || s.currency !== o.currency ||
      s.grossMinor + o.jumpFeeMinor !== o.grandTotalMinor || s.finalGrossMinor <= 0n ||
      s.finalGrossMinor > s.grossMinor || s.finalNetMinor < 0n || s.finalCommissionMinor < 0n ||
      s.finalNetMinor + s.finalCommissionMinor !== s.finalGrossMinor) return 'SETTLEMENT_SNAPSHOT_UNPROVEN';
  if (p.allocations.length !== 1) return 'FINAL_ALLOCATION_NOT_FRESH';
  const [f] = p.allocations;
  if (f.orderId !== o.id || f.currency !== o.currency || f.type !== 'FINAL_COMPLETION_PORTION' ||
      f.status !== 'HELD' || f.hasEligibility || f.hasPayout || f.hasReversal ||
      f.grossMinor !== s.finalGrossMinor || f.commissionMinor !== s.finalCommissionMinor ||
      f.netMinor !== s.finalNetMinor) return 'FINAL_ALLOCATION_NOT_FRESH';
  return null;
}
