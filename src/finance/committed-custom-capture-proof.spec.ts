import { committedCustomCaptureDenial, CommittedCustomCaptureEvidence } from './committed-custom-capture-proof';

const fixture = (): CommittedCustomCaptureEvidence => ({
  attempt: { id:'attempt', reference:'ref', buyerId:'buyer', currency:'NGN', provider:'PAYSTACK', environment:'test',
    merchant:'merchant', transactionId:'transaction', status:'PAID', confirmed:true, subject:'UNIFIED_CHECKOUT',
    checkoutSessionId:'session', customOrderId:null, checkoutIntentId:null, verifiedGrossMinor:102000n,
    orderNetMinor:100000n, verifiedFeeMinor:2000n, verificationProven:true },
  order: { id:'custom', buyerId:'buyer', brandId:'brand', currency:'NGN', paymentStatus:'PAID',
    paymentReference:'ref', checkoutIntentId:'intent', unifiedCheckoutSessionId:'session', grandTotalMinor:80000n, jumpFeeMinor:5000n },
  captures: [{ attemptId:'attempt', reference:'ref', provider:'PAYSTACK', environment:'test', merchant:'merchant',
    transactionId:'transaction', currency:'NGN', grossMinor:102000n, disposition:'APPLIED' }],
  intent: { id:'intent', buyerId:'buyer', currency:'NGN', consumed:true, totalMinor:80000n },
  customSession: { orderId:'custom', intentId:'intent', buyerId:'buyer', status:'PAID_CONFIRMED', lastAttemptId:'attempt', lastAttemptReference:'ref' },
  unifiedSession: { id:'session', buyerId:'buyer', currency:'NGN', status:'COMPLETED', totalMinor:100000n },
  unifiedLines: [{ id:'line', sessionId:'session', brandId:'brand', orderId:'custom', intentId:'intent',
    status:'COMMITTED', type:'CUSTOM_ORDER', currency:'NGN', totalMinor:80000n }],
  intentLinks: [{ attemptId:'attempt', sessionId:'session', lineId:'line', intentId:'intent', status:'COMMITTED', finalized:true }],
  snapshots: [{ orderId:'custom', brandId:'brand', currency:'NGN', grossMinor:75000n,
    finalGrossMinor:30000n, finalCommissionMinor:3000n, finalNetMinor:27000n }],
  allocations: [{ orderId:'custom', currency:'NGN', type:'FINAL_COMPLETION_PORTION', grossMinor:30000n,
    commissionMinor:3000n, netMinor:27000n, status:'HELD', hasEligibility:false, hasPayout:false, hasReversal:false }],
});

describe('committed custom capture release evidence contract', () => {
  it('proves the exact mixed checkout member, not the whole payment or its processor fee', () => {
    expect(committedCustomCaptureDenial(fixture())).toBeNull();
  });
  it('proves a direct custom attempt only if exact order, intent, custom session and full net match', () => {
    const p = fixture();
    p.attempt = { ...p.attempt, subject:'CUSTOM_ORDER', customOrderId:'custom', checkoutIntentId:'intent', checkoutSessionId:null,
      orderNetMinor:80000n, verifiedGrossMinor:82000n };
    p.order.unifiedCheckoutSessionId = null;
    p.captures = [{ ...p.captures[0], grossMinor:82000n }];
    p.unifiedSession = null; p.unifiedLines = []; p.intentLinks = [];
    expect(committedCustomCaptureDenial(p)).toBeNull();
    p.attempt.customOrderId = 'different-order';
    expect(committedCustomCaptureDenial(p)).toBe('ORDER_MEMBERSHIP_UNPROVEN');
  });
  it.each([
    ['foreign capture', (p: CommittedCustomCaptureEvidence) => { p.captures=[{...p.captures[0], merchant:'foreign'}]; }, 'CAPTURE_IDENTITY_UNPROVEN'],
    ['unresolved capture', (p: CommittedCustomCaptureEvidence) => { p.captures=[{...p.captures[0], disposition:'UNRESOLVED_REVIEW'}]; }, 'CAPTURE_IDENTITY_UNPROVEN'],
    ['duplicate capture', (p: CommittedCustomCaptureEvidence) => { p.captures=[...p.captures,p.captures[0]]; }, 'CAPTURE_IDENTITY_UNPROVEN'],
    ['fee mismatch', (p: CommittedCustomCaptureEvidence) => { p.attempt.verifiedFeeMinor=2100n; }, 'CAPTURE_AMOUNT_UNPROVEN'],
    ['other buyer', (p: CommittedCustomCaptureEvidence) => { p.order.buyerId='other'; }, 'ORDER_MEMBERSHIP_UNPROVEN'],
    ['missing reference', (p: CommittedCustomCaptureEvidence) => { p.order.paymentReference=null; }, 'ORDER_MEMBERSHIP_UNPROVEN'],
    ['unconsumed intent', (p: CommittedCustomCaptureEvidence) => { p.intent.consumed=false; }, 'INTENT_MEMBERSHIP_UNPROVEN'],
    ['other custom session attempt', (p: CommittedCustomCaptureEvidence) => { p.customSession.lastAttemptId='other'; }, 'SESSION_MEMBERSHIP_UNPROVEN'],
    ['uncompleted unified session', (p: CommittedCustomCaptureEvidence) => { p.unifiedSession!.status='PAID'; }, 'SESSION_MEMBERSHIP_UNPROVEN'],
    ['foreign committed line', (p: CommittedCustomCaptureEvidence) => { p.unifiedLines=[{...p.unifiedLines[0], brandId:'other'}]; }, 'LINE_MEMBERSHIP_UNPROVEN'],
    ['wrong link line', (p: CommittedCustomCaptureEvidence) => { p.intentLinks=[{...p.intentLinks[0], lineId:'other'}]; }, 'LINE_MEMBERSHIP_UNPROVEN'],
    ['duplicate committed lines', (p: CommittedCustomCaptureEvidence) => { p.unifiedLines=[...p.unifiedLines,p.unifiedLines[0]]; }, 'LINE_MEMBERSHIP_UNPROVEN'],
    ['processor fee in settlement', (p: CommittedCustomCaptureEvidence) => { p.snapshots=[{...p.snapshots[0], grossMinor:77000n}]; }, 'SETTLEMENT_SNAPSHOT_UNPROVEN'],
    ['already eligible', (p: CommittedCustomCaptureEvidence) => { p.allocations=[{...p.allocations[0], hasEligibility:true}]; }, 'FINAL_ALLOCATION_NOT_FRESH'],
    ['wrong allocation split', (p: CommittedCustomCaptureEvidence) => { p.allocations=[{...p.allocations[0], commissionMinor:3100n}]; }, 'FINAL_ALLOCATION_NOT_FRESH'],
  ])('rejects %s', (_name, mutate, reason) => {
    const p = fixture();
    (mutate as (p:CommittedCustomCaptureEvidence)=>void)(p);
    expect(committedCustomCaptureDenial(p)).toBe(reason);
  });
});
