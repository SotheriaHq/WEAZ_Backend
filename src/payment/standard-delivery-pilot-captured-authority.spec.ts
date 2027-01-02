import { boundPilotCaptureCandidate, boundShopperPilot, capturedPilotForQuote, priorBoundPilotDecisionAllowed, readShopperPilot } from './standard-delivery-pilot';
import { PAYSTACK_LOCAL_CUSTOMER_FEE_POLICY } from './paystack-customer-fee';

describe('captured standard TEST pilot authority', () => {
  const original=process.env;
  beforeEach(() => {
    process.env={...original,APP_ENV:'sit',PAYSTACK_DEPLOYMENT:'sit',PAYSTACK_SANDBOX_ACTOR_IDS:'buyer',
      PAYSTACK_MERCHANT_ID:'fixture-merchant',PAYSTACK_SECRET_KEY:['sk','test','a'.repeat(40)].join('_'),
      PAYSTACK_CUSTOMER_FEE_MERCHANT_ID:'fixture-merchant',PAYSTACK_CUSTOMER_FEE_POLICY:PAYSTACK_LOCAL_CUSTOMER_FEE_POLICY};
  });
  afterEach(()=>{process.env=original;});
  const fixture=()=>{
    const now=Date.now(), attempt={id:'attempt',buyerId:'buyer',checkoutSessionId:'session',reference:'TH-UC-fixture',
      paystackMerchantId:'fixture-merchant',paystackEnvironment:'test'};
    const permit={id:'permit',shopperId:'buyer',sellerId:'seller',sellerOwnerId:'owner',variantId:'variant',
      issuedById:'issuer',issuedByAuthVersion:1,merchant:'fixture-merchant',reference:attempt.reference,quoteId:'quote',
      checkoutSessionId:'session',issuedAt:new Date(now-10000),expiresAt:new Date(now-1000),revokedAt:new Date(now-500)};
    const event={source:'standard-delivery-pilot',processedAt:new Date(now-3000),
      payload:{pilotPermitId:'permit',reference:attempt.reference,quoteId:'quote'}};
    const current={...attempt,provider:'PAYSTACK',providerMode:'test',subjectType:'UNIFIED_CHECKOUT',status:'EXPIRED',
      currency:'NGN',amount:'100',holdReleasedAt:new Date(now-400),orderIds:[],customOrderId:null,
      providerTransactionId:'123',requestSnapshot:{customerFeePolicy:PAYSTACK_LOCAL_CUSTOMER_FEE_POLICY}};
    const quote={id:'quote',buyerId:'buyer',checkoutSessionId:'session',acceptedAt:new Date(now-4000),expiresAt:new Date(now-2000),
      offer:{quoteId:'quote',terms:{version:2,buyerId:'buyer',currency:'NGN',netMinor:10000,feeMinor:250,grossMinor:10250,
        feePolicyVersion:PAYSTACK_LOCAL_CUSTOMER_FEE_POLICY,lines:[{sellerId:'seller',variantId:'variant',quantity:1}]}},
      windows:[{sellerId:'seller',destinationId:'ng-la'}]};
    const session={buyerId:'buyer',summaryJson:{standardDeliveryQuoteId:'quote'},status:'EXPIRED',failureReason:'ATTEMPT_EXPIRED',
      lines:[{lineType:'STANDARD_ITEM',brandId:'seller',quantity:1}]};
    const capture={provider:'PAYSTACK',environment:'test',paystackMerchantId:'fixture-merchant',providerTransactionId:'123',
      reference:attempt.reference,currency:'NGN',amountMinor:10250n,disposition:'LATE_LIABILITY'};
    const liability={status:'DETECTED',buyerId:'buyer',paymentReference:attempt.reference,provider:'PAYSTACK',providerMode:'test',
      providerTransactionId:'123',captureCurrency:'NGN',captureAmount:'102.50',unappliedLedgerTxId:'ledger',
      providerRefundId:null,settlementLedgerTxId:null,refundLeaseToken:null,refundAttempts:0};
    const db={paymentAttempt:{findUnique:jest.fn().mockResolvedValue(current)},
      standardDeliveryPilotPermit:{findUnique:jest.fn().mockResolvedValue(permit),findFirst:jest.fn().mockResolvedValue(null)},
      paymentEvent:{findMany:jest.fn().mockResolvedValue([event])},
      standardDeliveryCheckoutQuote:{findUnique:jest.fn().mockResolvedValue(quote)},
      checkoutSession:{findUnique:jest.fn().mockResolvedValue(session)},
      paymentCaptureEvidence:{findMany:jest.fn().mockResolvedValue([capture])},
      lateCaptureRecovery:{findUnique:jest.fn().mockResolvedValue(liability)},
      user:{findUnique:jest.fn().mockResolvedValue({role:'SuperAdmin',status:'ACTIVE',authVersion:2,mustResetPassword:false,selectedSitSuperAdminBinding:null})}} as any;
    return {attempt,permit,event,current,quote,session,capture,liability,db};
  };
  it('restores only the canonical recorded captured liability despite historical permit expiry or changed issuer epoch',async()=>{
    const f=fixture();
    expect(await readShopperPilot(f.db,'buyer')).toBeNull();
    const admission=await boundShopperPilot(f.db,f.attempt);
    expect(admission?.permit.id).toBe('permit');
    expect(f.db.user.findUnique).not.toHaveBeenCalled();
    expect(capturedPilotForQuote(admission!,'buyer','quote')?.id).toBe('permit');
    expect(capturedPilotForQuote({...admission!},'buyer','quote')).toBeNull();
    expect(capturedPilotForQuote(admission!,'foreign','quote')).toBeNull();
    expect(capturedPilotForQuote(admission!,'buyer','other')).toBeNull();
  });
  it.each(['no-event','duplicate-event','wrong-event','outside-window','foreign-attempt','wrong-quote','no-capture','duplicate-capture','wrong-gross','wrong-transaction','no-liability','refund-started'] as const)
  ('fails closed for %s',async kind=>{
    const f=fixture();
    if(kind==='no-event')f.db.paymentEvent.findMany.mockResolvedValue([]);
    if(kind==='duplicate-event')f.db.paymentEvent.findMany.mockResolvedValue([f.event,f.event]);
    if(kind==='wrong-event')f.event.payload.reference='TH-UC-other';
    if(kind==='outside-window')f.event.processedAt=f.permit.expiresAt;
    if(kind==='foreign-attempt')f.current.buyerId='foreign';
    if(kind==='wrong-quote')f.quote.offer.terms.lines[0].variantId='foreign';
    if(kind==='no-capture')f.db.paymentCaptureEvidence.findMany.mockResolvedValue([]);
    if(kind==='duplicate-capture')f.db.paymentCaptureEvidence.findMany.mockResolvedValue([f.capture,f.capture]);
    if(kind==='wrong-gross')f.capture.amountMinor=10251n;
    if(kind==='wrong-transaction')f.capture.providerTransactionId='456';
    if(kind==='no-liability')f.db.lateCaptureRecovery.findUnique.mockResolvedValue(null);
    if(kind==='refund-started')f.liability.refundAttempts=1;
    expect(await boundShopperPilot(f.db,f.attempt)).toBeNull();
  });
  it('bound event alone permits only the existing verification candidate, never captured reconciliation',async()=>{
    const f=fixture();f.db.paymentCaptureEvidence.findMany.mockResolvedValue([]);
    expect((await boundPilotCaptureCandidate(f.db,f.attempt))?.permit.id).toBe('permit');
    expect(await boundShopperPilot(f.db,f.attempt)).toBeNull();
  });

  const priorFixture=(choice:'ACCEPT_UPDATED_TERMS'|'REFUND_REVIEW')=>{
    const f=fixture(), now=Date.now(), terms={...f.quote.offer.terms,subtotalMinor:10000,shippingMinor:0,discountMinor:0,
      checkoutTermsVersion:'v1',lines:[{lineId:'line',sellerId:'seller',itemId:'item',itemName:'fixture',variantId:'variant',
        quantity:1,size:'M',color:'navy',unitMinor:10000,inventoryPolicyVersion:'stock',fittingPolicyVersion:'standard'}],
      delivery:[{sellerId:'seller',methodId:'standard',rateMinor:0,addressSnapshotId:'address',termsVersion:'v1',
        earliestDate:'2027-01-02',latestDate:'2027-01-03'}],
      sellerTerms:[{sellerId:'seller',returnsPolicyVersion:'v1',cancellationPolicyVersion:'none'}]};
    const prior={paymentAttemptId:f.attempt.id,buyerId:'buyer',reference:f.attempt.reference,checkoutSessionId:'session',
      providerTransactionId:'123',originalQuoteId:'quote',proposalDigest:'a'.repeat(64),choice,currency:'NGN',
      originalOffer:{quoteId:'quote',issuedAt:new Date(now-9000).toISOString(),
        acceptedAt:f.quote.acceptedAt.toISOString(),expiresAt:f.quote.expiresAt.toISOString(),terms},
      originalWindows:f.quote.windows,netMinor:10000n,feeMinor:250n,grossMinor:10250n,
      acceptedAt:new Date(now-100),expiresAt:new Date(now+1000)};
    const attempt={...f.current,status:choice==='ACCEPT_UPDATED_TERMS'?'PAID':'EXPIRED',
      orderIds:choice==='ACCEPT_UPDATED_TERMS'?['order']:[]};
    // Successful placement deletes the original quote and settles liability. Prior replay
    // deliberately reads the immutable decision snapshot and bound event, not fresh capture.
    f.db.standardDeliveryCheckoutQuote.findUnique.mockResolvedValue(null);
    f.db.lateCaptureRecovery.findUnique.mockResolvedValue(null);
    return {...f,prior,attempt};
  };
  it.each(['ACCEPT_UPDATED_TERMS','REFUND_REVIEW'] as const)('returns only the historical owned decision for %s',async choice=>{
    const f=priorFixture(choice);
    expect(await priorBoundPilotDecisionAllowed(f.db,f.attempt,f.prior)).toBe(true);
    expect(f.db.standardDeliveryCheckoutQuote.findUnique).not.toHaveBeenCalled();
    expect(f.db.paymentCaptureEvidence.findMany).not.toHaveBeenCalled();
    expect(f.db.lateCaptureRecovery.findUnique).not.toHaveBeenCalled();
    expect(f.db.user.findUnique).not.toHaveBeenCalled();
  });
  it.each(['foreign','wrong-reference','wrong-transaction','wrong-session','wrong-quote','wrong-money','bad-digest','bad-choice',
    'unsettled-place','duplicate-event','wrong-variant','malformed-snapshot'] as const)('rejects malformed historical replay %s',async kind=>{
    const f=priorFixture('ACCEPT_UPDATED_TERMS');
    if(kind==='foreign')f.prior.buyerId='foreign';
    if(kind==='wrong-reference')f.prior.reference='TH-UC-other';
    if(kind==='wrong-transaction')f.prior.providerTransactionId='other';
    if(kind==='wrong-session')f.prior.checkoutSessionId='other';
    if(kind==='wrong-quote')f.prior.originalQuoteId='other';
    if(kind==='wrong-money')f.prior.grossMinor=10251n;
    if(kind==='bad-digest')f.prior.proposalDigest='bad';
    if(kind==='bad-choice')Object.assign(f.prior,{choice:'other'});
    if(kind==='unsettled-place')f.attempt.status='EXPIRED';
    if(kind==='duplicate-event')f.db.paymentEvent.findMany.mockResolvedValue([f.event,f.event]);
    if(kind==='wrong-variant')f.prior.originalOffer.terms.lines[0].variantId='other';
    if(kind==='malformed-snapshot')f.prior.originalOffer.acceptedAt='invalid';
    expect(await priorBoundPilotDecisionAllowed(f.db,f.attempt,f.prior)).toBe(false);
  });
});
