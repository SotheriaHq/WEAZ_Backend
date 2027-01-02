import { randomUUID } from 'node:crypto';
import { checkoutHoldDeadline } from './payment-hold-deadline';
import { exactLateTestWindow, lateTestWindowAudit, expectedLateTestHostedCard } from './standard-delivery-late-test-window';
import { boundPilotCaptureCandidate, boundShopperPilot, capturedPilotForQuote, priorBoundPilotDecisionAllowed, readShopperPilot, standardSellerTermsEligible, currentPilotSellerTerms, exactPilot24hScopeAllowed, readAcceptedPilotSellerTermsForPlacement, provedPilot24hCaptureFields } from './standard-delivery-pilot';
import { classifyPaystackTransaction } from './paystack-evidence';
import { PAYSTACK_LOCAL_CUSTOMER_FEE_POLICY, estimatePaystackLocalCustomerFee } from './paystack-customer-fee';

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

  const scope24h={sellerId:'11111111-1111-4111-8111-111111111111',variantId:'22222222-2222-4222-8222-222222222222'};
  const enable24h=()=>{
    process.env.STANDARD_DELIVERY_PILOT_24H_ENABLED='true';
    process.env.STANDARD_DELIVERY_PILOT_24H_SCOPE=scope24h.sellerId+':'+scope24h.variantId;
  };
  const policy24h={shippingRules:{orderSettings:{orderCancellationWindow:'24h'}},returnsAccepted:false,
    returnConditions:[],returnWindow:null,refundMethod:null};
  it('allows exactly 24h only under the explicitly enabled exact canonical SIT pilot pair',()=>{
    delete process.env.STANDARD_DELIVERY_PILOT_24H_ENABLED;
    delete process.env.STANDARD_DELIVERY_PILOT_24H_SCOPE;
    expect(standardSellerTermsEligible(policy24h)).toBe(false);
    expect(standardSellerTermsEligible(policy24h,scope24h)).toBe(false);
    enable24h();
    expect(exactPilot24hScopeAllowed(scope24h)).toBe(true);
    expect(standardSellerTermsEligible(policy24h,scope24h)).toBe(true);
    expect(currentPilotSellerTerms(policy24h,scope24h)).toEqual({cancellationWindow:'24h',
      cancellationPolicyVersion:'{"cancellation":"24h"}',returnsPolicyVersion:'{"accepted":false,"conditions":[],"method":null,"window":null}'});
    for(const wrong of [{...scope24h,sellerId:'33333333-3333-4333-8333-333333333333'},
      {...scope24h,variantId:'44444444-4444-4444-8444-444444444444'},{...scope24h,variantId:'*'},
      {...scope24h,sellerId:'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA'}]) {
      expect(standardSellerTermsEligible(policy24h,wrong)).toBe(false);
    }
    for(const config of [scope24h.sellerId+':*',scope24h.sellerId+':'+scope24h.variantId+',other',' '+scope24h.sellerId+':'+scope24h.variantId]){
      process.env.STANDARD_DELIVERY_PILOT_24H_SCOPE=config;
      expect(standardSellerTermsEligible(policy24h,scope24h)).toBe(false);
    }
    enable24h();
    for(const window of ['1h','6h',null,undefined,' 24h','24H']){
      expect(standardSellerTermsEligible({...policy24h,shippingRules:{orderSettings:{orderCancellationWindow:window}}},scope24h)).toBe(false);
    }
    expect(standardSellerTermsEligible({...policy24h,returnsAccepted:true},scope24h)).toBe(false);
    expect(standardSellerTermsEligible({...policy24h,shippingRules:{orderSettings:{orderCancellationWindow:'none'}}})).toBe(true);
    process.env.APP_ENV='production';
    expect(standardSellerTermsEligible(policy24h,scope24h)).toBe(false);
  });
  const placementFixture=()=>{
    const f=priorFixture('ACCEPT_UPDATED_TERMS');
    enable24h();
    f.permit.sellerId=scope24h.sellerId;f.permit.variantId=scope24h.variantId;
    f.prior.originalOffer.terms.lines[0].sellerId=scope24h.sellerId;
    f.prior.originalOffer.terms.lines[0].variantId=scope24h.variantId;
    f.prior.originalOffer.terms.delivery[0].sellerId=scope24h.sellerId;
    const policy={...policy24h};
    const terms=currentPilotSellerTerms(policy,scope24h)!;
    f.prior.originalOffer.terms.sellerTerms[0]={sellerId:scope24h.sellerId,cancellationPolicyVersion:terms.cancellationPolicyVersion,
      returnsPolicyVersion:terms.returnsPolicyVersion};
    f.db.standardDeliveryCheckoutQuote.findFirst=jest.fn().mockResolvedValue({...f.quote,offer:f.prior.originalOffer});
    f.db.paymentEvent.count=jest.fn().mockResolvedValue(1);
    f.db.inventoryReservation={findMany:jest.fn().mockResolvedValue([{productId:'item',productVariantId:scope24h.variantId,quantity:1}])};
    f.db.storePolicy={findUnique:jest.fn().mockResolvedValue(policy)};
    f.db.$queryRaw=jest.fn().mockResolvedValue([]);
    const context={attempt:{...f.attempt,requestSnapshot:{customerFeePolicy:PAYSTACK_LOCAL_CUSTOMER_FEE_POLICY,
      customerFeeAcceptedAt:f.quote.acceptedAt.toISOString()},responseSnapshot:{
        providerCustomerFeeBreakdown:{outcome:'PROVEN',orderNetMinor:10000,feeMinor:250,grossMinor:10250},
        providerVerificationAmount:'102.50',providerVerificationFeesMinor:250,providerVerificationCurrency:'NGN',
        providerVerificationTransactionId:'123',providerVerificationStatus:'PAID'}},quoteId:'quote',checkoutSessionId:'session',buyerId:'buyer',
      lines:[{id:'line',brandId:scope24h.sellerId,productId:'item',quantity:1}],customLineCount:0};
    return {...f,policy,context,terms};
  };
  it('freezes accepted original 24h seller terms only after exact binding, reserved variant and locked current policy agree',async()=>{
    const f=placementFixture();
    expect(await readAcceptedPilotSellerTermsForPlacement(f.db,f.context)).toEqual({kind:'pilot',snapshot:{
      version:1,pilotPermitId:'permit',quoteId:'quote',checkoutSessionId:'session',paymentAttemptId:'attempt',sellerId:scope24h.sellerId,...f.terms}});
  });
  it('checks historical pilot evidence even with no checkout summary quote marker',async()=>{
    const f=placementFixture();
    for(const badQuoteId of [null,'','malformed','foreign']) {
      expect(await readAcceptedPilotSellerTermsForPlacement(f.db,{...f.context,quoteId:badQuoteId})).toBeNull();
    }
    expect(f.db.standardDeliveryCheckoutQuote.findFirst).not.toHaveBeenCalled();
    f.db.standardDeliveryPilotPermit.findUnique.mockResolvedValue(null);
    expect(await readAcceptedPilotSellerTermsForPlacement(f.db,{...f.context,quoteId:null})).toBeNull(); // event only
    f.db.standardDeliveryPilotPermit.findUnique.mockResolvedValue(f.permit);
    f.db.paymentEvent.count.mockResolvedValue(0);
    expect(await readAcceptedPilotSellerTermsForPlacement(f.db,{...f.context,quoteId:null})).toBeNull(); // permit only
    f.db.standardDeliveryPilotPermit.findUnique.mockResolvedValue(null);
    expect(await readAcceptedPilotSellerTermsForPlacement(f.db,{...f.context,quoteId:null})).toEqual({kind:'ordinary'});
    expect(f.db.standardDeliveryCheckoutQuote.findFirst).not.toHaveBeenCalled();
  });
  it.each(['missing-event','wrong-event','foreign-seller','wrong-variant','policy-drift','returns-drift','no-fee-assent','no-capture-proof','nonpilot-24h','scope-disabled','scope-mismatch'] as const)
  ('denies placement on %s, no source mutation',async kind=>{
    const f=placementFixture();
    if(kind==='missing-event')f.db.paymentEvent.count.mockResolvedValue(0);
    if(kind==='wrong-event')f.event.payload.reference='TH-UC-other';
    if(kind==='foreign-seller')f.context.lines[0].brandId='foreign';
    if(kind==='wrong-variant')f.db.inventoryReservation.findMany.mockResolvedValue([{productId:'item',productVariantId:'foreign',quantity:1}]);
    if(kind==='policy-drift')f.db.storePolicy.findUnique.mockResolvedValue({...f.policy,shippingRules:{orderSettings:{orderCancellationWindow:'none'}}});
    if(kind==='returns-drift')f.db.storePolicy.findUnique.mockResolvedValue({...f.policy,returnConditions:['different']});
    if(kind==='no-fee-assent')Object.assign(f.context.attempt.requestSnapshot,{customerFeeAcceptedAt:undefined});
    if(kind==='no-capture-proof')Object.assign(f.context.attempt.responseSnapshot,{providerVerificationFeesMinor:undefined});
    if(kind==='nonpilot-24h'){f.db.standardDeliveryPilotPermit.findUnique.mockResolvedValue(null);f.db.paymentEvent.count.mockResolvedValue(0);}
    if(kind==='scope-disabled')delete process.env.STANDARD_DELIVERY_PILOT_24H_ENABLED;
    if(kind==='scope-mismatch')process.env.STANDARD_DELIVERY_PILOT_24H_SCOPE=scope24h.sellerId+':33333333-3333-4333-8333-333333333333';
    expect(await readAcceptedPilotSellerTermsForPlacement(f.db,f.context)).toBeNull();
  });
  it('copies only the exact provider-confirmed gross, fee, currency and identity with authentic prior consent',()=>{
    const net=9750000, priced=estimatePaystackLocalCustomerFee(net), reference='TH-UC-fixture';
    const provider={id:'123',reference,domain:'test',status:'success',currency:'NGN',channel:'card',
      authorization:{country_code:'NG'},amount:priced.grossMinor,requested_amount:net,fees:priced.feeMinor};
    const evidence=classifyPaystackTransaction(provider,{reference,currency:'NGN',amount:97500,environment:'test',customerFeePolicy:PAYSTACK_LOCAL_CUSTOMER_FEE_POLICY});
    expect(evidence.outcome).toBe('CONFIRMED');
    const attempt={reference,providerTransactionId:'123',amount:97500,currency:'NGN',requestSnapshot:{
      customerFeePolicy:PAYSTACK_LOCAL_CUSTOMER_FEE_POLICY,customerFeeAcceptedAt:'2027-01-02T00:00:00Z'}};
    const verified={status:'PAID',reference,transactionId:'123',currency:'NGN',amount:provider.amount/100,feesMinor:provider.fees,evidence};
    expect(provedPilot24hCaptureFields(attempt,verified)).toEqual({providerVerificationAmount:provider.amount/100,
      providerVerificationFeesMinor:provider.fees,providerVerificationRequestedMinor:provider.requested_amount,providerVerificationCurrency:provider.currency});
    for(const changed of [{...verified,feesMinor:null},{...verified,amount:verified.amount+1},
      {...verified,reference:'TH-UC-other'},{...verified,transactionId:'other'},{...verified,currency:'USD'},
      {...verified,evidence:{...evidence,providerFeeMinor:null}},{...verified,evidence:{...evidence,requestedMinor:null}},
      {...verified,evidence:{...evidence,amountMinor:null}},{...verified,evidence:{...evidence,customerFeeProof:undefined}}]){
      expect(provedPilot24hCaptureFields(attempt,changed)).toBeNull();
    }
    expect(provedPilot24hCaptureFields({...attempt,requestSnapshot:{customerFeePolicy:PAYSTACK_LOCAL_CUSTOMER_FEE_POLICY}},verified)).toBeNull();
  });
});

describe('one exact SIT standard delivery late capture rehearsal window',()=>{
  function fixture() {
    const scope={permitId:randomUUID(),shopperId:randomUUID(),sellerId:randomUUID(),variantId:randomUUID(),
      quoteId:randomUUID(),merchant:'test-fixture-merchant'};
    const admittedAt=new Date(), reference='TH-UC-1234567890-ab012345', checkoutSessionId=randomUUID();
    const bound={...scope,admittedAt,reference,checkoutSessionId,destinationId:'ng-la',provider:'PAYSTACK',
      providerMode:'live',currency:'NGN',channel:'CARD',hostedCardOnly:true,reservedSingleStandardLine:true};
    const env={STANDARD_DELIVERY_LATE_CAPTURE_TEST_ENABLED:'true',STANDARD_DELIVERY_LATE_CAPTURE_TEST_SCOPE:JSON.stringify(scope),
      APP_ENV:'sit',PAYSTACK_DEPLOYMENT:'sit',PAYSTACK_MERCHANT_ID:scope.merchant,PAYSTACK_SECRET_KEY:'sk_test_'+'x'.repeat(40),
      PAYSTACK_SANDBOX_ACTOR_IDS:scope.shopperId,PAYSTACK_CUSTOMER_FEE_MERCHANT_ID:scope.merchant,
      PAYSTACK_CUSTOMER_FEE_POLICY:PAYSTACK_LOCAL_CUSTOMER_FEE_POLICY};
    const permit={id:scope.permitId,...scope,reference,checkoutSessionId,revokedAt:null,
      issuedAt:new Date(admittedAt.getTime()-60000),expiresAt:new Date(admittedAt.getTime()+60000)};
    const db={standardDeliveryPilotPermit:{findUnique:jest.fn().mockResolvedValue(permit)}};
    return {scope,admittedAt,bound,env,permit,db};
  }
  it('only changes duration for the exact bound original; ordinary deadline unchanged',async()=>{
    const {scope,admittedAt,bound,env,db}=fixture();
    const ordinary=checkoutHoldDeadline(admittedAt,new Date(admittedAt.getTime()+30*60000));
    const window=await exactLateTestWindow(db as never,bound,env);
    expect(window!.deadline.getTime()-admittedAt.getTime()).toBe(5*60000);
    expect(ordinary.getTime()-admittedAt.getTime()).toBe(150*60000);
    expect(lateTestWindowAudit(window!,ordinary)).toMatchObject({...scope,reference:bound.reference,
      checkoutSessionId:bound.checkoutSessionId,holdDeadlineAt:window!.deadline.toISOString(),
      ordinaryHoldDeadlineAt:ordinary.toISOString()});
    expect(db.standardDeliveryPilotPermit.findUnique).toHaveBeenCalledWith({where:{id:scope.permitId}});
  });
  it.each([
    ['flag off',{STANDARD_DELIVERY_LATE_CAPTURE_TEST_ENABLED:'false'}],
    ['flag missing',{STANDARD_DELIVERY_LATE_CAPTURE_TEST_ENABLED:undefined}],
    ['prod',{APP_ENV:'production'}],['other deployment',{PAYSTACK_DEPLOYMENT:'test'}],
    ['live key',{PAYSTACK_SECRET_KEY:'sk_live_'+'x'.repeat(40)}],
    ['merchant mismatch',{PAYSTACK_MERCHANT_ID:'another-merchant'}],
    ['fee mismatch',{PAYSTACK_CUSTOMER_FEE_POLICY:'another-policy'}],
    ['actor not allowed',{PAYSTACK_SANDBOX_ACTOR_IDS:randomUUID()}],
    ['malformed config',{STANDARD_DELIVERY_LATE_CAPTURE_TEST_SCOPE:'{}'}],
  ])('disabled or invalid config leaves ordinary checkout unmodified: %s',async(_label,override)=>{
    const {bound,env,db}=fixture();
    expect(await exactLateTestWindow(db as never,bound,{...env,...override})).toBeNull();
    expect(db.standardDeliveryPilotPermit.findUnique).not.toHaveBeenCalled();
  });
  it('rejects duplicate keys, reordering, extra properties and whitespace instead of canonical host scope',async()=>{
    const {scope,bound,env,db}=fixture();
    const canonical=JSON.stringify(scope);
    for (const invalid of [canonical.replace('{','{"permitId":"'+scope.permitId+'",'),JSON.stringify({...scope,extra:true}),
      ' '+canonical,JSON.stringify({merchant:scope.merchant,...scope})]) {
      expect(await exactLateTestWindow(db as never,bound,{...env,STANDARD_DELIVERY_LATE_CAPTURE_TEST_SCOPE:invalid})).toBeNull();
    }
    expect(db.standardDeliveryPilotPermit.findUnique).not.toHaveBeenCalled();
  });
  it('a second/new permit can never consume the same host scope',async()=>{
    const {bound,env,db}=fixture();
    expect(await exactLateTestWindow(db as never,{...bound,permitId:randomUUID()},env)).toBeNull();
    expect(db.standardDeliveryPilotPermit.findUnique).not.toHaveBeenCalled();
  });
  it.each([
    {shopperId:randomUUID()},{sellerId:randomUUID()},{variantId:randomUUID()},{quoteId:randomUUID()},
    {merchant:'foreign'},{provider:'OTHER'},{providerMode:'mock'},{channel:'BANK_TRANSFER'},
    {currency:'USD'},{destinationId:'other'},{hostedCardOnly:false},{reservedSingleStandardLine:false},
    {reference:'unrelated-reference'},{checkoutSessionId:'malformed'},{admittedAt:new Date(NaN)},
    {admittedAt:new Date(Date.now()+60000)},
  ])('exact targeted permit rejects mismatched scope %j',async(override)=>{
    const {bound,env,db}=fixture();
    await expect(exactLateTestWindow(db as never,{...bound,...override},env)).rejects.toThrow('no longer eligible');
  });
  it.each([
    {reference:null},{reference:'TH-UC-1234567890-abcdef12'},{quoteId:null},{quoteId:randomUUID()},
    {checkoutSessionId:null},{checkoutSessionId:randomUUID()},{revokedAt:new Date()},
    {expiresAt:new Date(0)},{issuedAt:new Date(Date.now()+60000)},
  ])('requires persisted current original binding, not request claims %j',async(override)=>{
    const {bound,env,db,permit}=fixture();
    db.standardDeliveryPilotPermit.findUnique.mockResolvedValue({...permit,...override});
    await expect(exactLateTestWindow(db as never,bound,env)).rejects.toThrow('no longer eligible');
  });
});

describe('late test window only after the exact official hosted CARD response',()=>{
  const reference='TH-UC-1234567890-ab012345';
  const response={gateway:'PAYSTACK',providerReference:reference,channel:'CARD',status:'REQUIRES_ACTION',
    nextAction:{type:'INLINE_POPUP'},providerAccessCode:'fixture',authorizationUrl:'https://checkout.paystack.com/fixture'};
  it('does not require or expose card details',()=>expect(expectedLateTestHostedCard(response,reference)).toBe(true));
  it.each([
    {gateway:'OTHER'},{providerReference:'another-reference'},{channel:'BANK_TRANSFER'},{status:'PAID'},
    {nextAction:{type:'OTHER'}},{nextAction:undefined},{expiresAt:new Date().toISOString()},
    {bankAccount:{}},{providerAccessCode:''},{providerAccessCode:' '},{authorizationUrl:undefined},
    {authorizationUrl:'https://checkout.paystack.com.example.test/fixture'},{authorizationUrl:'http://checkout.paystack.com/fixture'},
  ])('rejects unexpected provider response %j',override=>expect(expectedLateTestHostedCard({...response,...override},reference)).toBe(false));
});
