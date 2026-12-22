import { assessSandboxLateCheckoutRecovery, previewSandboxProviderFeeEvidence, sandboxProviderFeePreviewAvailable } from './paystack-readonly-evidence-preview';

describe('SIT-only read-only provider fee evidence preview',()=>{
 const reference='TH-UC-example-123';
 const env={PAYSTACK_DEPLOYMENT:'sit',PAYSTACK_MERCHANT_ID:'fixture',PAYSTACK_SECRET_KEY:'sk_test_'+'f'.repeat(40),PAYSTACK_SANDBOX_ACTOR_IDS:'buyer-fixture'};
 const attempt={reference,subjectType:'UNIFIED_CHECKOUT',buyerId:'buyer-fixture',provider:'PAYSTACK',paystackEnvironment:'test',paystackMerchantId:'fixture',currency:'NGN',amount:97500,status:'PROCESSING',requestSnapshot:{},responseSnapshot:{providerEvidenceReview:{outcome:'DISCREPANCY',reasons:['OVERPAID']}},checkoutSessionId:'checkout-1',checkoutSession:{status:'PAYMENT_PROCESSING',expiresAt:new Date('2030-01-01')}};
 const data={reference,domain:'test',currency:'NGN',status:'success',id:12345,amount:9908630,requested_amount:9750000,fees:158630,channel:'card',customer:{email:'not-for-output@example.invalid'},authorization:{authorization_code:'secret-not-for-output'}};
 const build=(row:unknown=attempt,payload:unknown={status:true,data})=>({db:{paymentAttempt:{findUnique:jest.fn().mockResolvedValue(row)}} as any,fetcher:jest.fn().mockResolvedValue({ok:true,json:async()=>payload})});
 it('only advertises the Admin detail button for an authorized existing sandbox overpayment',()=>{
   expect(sandboxProviderFeePreviewAvailable(attempt,env)).toBe(true);
   expect(sandboxProviderFeePreviewAvailable({...attempt,paystackEnvironment:'live'},env)).toBe(false);
   expect(sandboxProviderFeePreviewAvailable(attempt,{...env,PAYSTACK_DEPLOYMENT:'production'})).toBe(false);
   expect(sandboxProviderFeePreviewAvailable({...attempt,buyerId:'other'},env)).toBe(false);
   expect(sandboxProviderFeePreviewAvailable({...attempt,checkoutSessionId:null},env)).toBe(false);
 });
 it('reports exact provider fields as evidence only, without disclosing sensitive raw fields or performing writes',async()=>{
   const {db,fetcher}=build();
   const result=await previewSandboxProviderFeeEvidence(db,reference,fetcher,env);
   expect(result).toMatchObject({expectedMinor:9750000,provider:{amountMinor:9908630,requestedMinor:9750000,feesMinor:158630,transactionId:'12345'},amountAndFeeArithmeticMatches:true,evidenceOutcome:'DISCREPANCY',actionPerformed:false});
   expect(JSON.stringify(result)).not.toContain('not-for-output');
   expect(db.paymentAttempt.findUnique).toHaveBeenCalledTimes(1);
   expect(fetcher).toHaveBeenCalledWith('https://api.paystack.co/transaction/verify/'+reference,expect.objectContaining({method:'GET',redirect:'error'}));
 });
 it('preserves absent requested/fee values instead of inventing a fee',async()=>{
   const {db,fetcher}=build(attempt,{status:true,data:{...data,requested_amount:null,fees:null}});
   expect(await previewSandboxProviderFeeEvidence(db,reference,fetcher,env)).toMatchObject({provider:{requestedMinor:null,feesMinor:null},amountAndFeeArithmeticMatches:false,actionPerformed:false});
 });
 it.each([null,{...attempt,paystackMerchantId:'other'},{...attempt,paystackEnvironment:'live'},{...attempt,buyerId:'other'},{...attempt,responseSnapshot:{}},{...attempt,reference:'other'}])('does not query provider for missing or foreign attempts',async(row)=>{
   const {db,fetcher}=build(row);
   await expect(previewSandboxProviderFeeEvidence(db,reference,fetcher,env)).rejects.toThrow('unavailable');
   expect(fetcher).not.toHaveBeenCalled();
 });
 it('blocks non-SIT or arbitrary references before DB lookup',async()=>{
   const {db,fetcher}=build();
   await expect(previewSandboxProviderFeeEvidence(db,reference,fetcher,{...env,PAYSTACK_DEPLOYMENT:'test'})).rejects.toThrow('unavailable');
   await expect(previewSandboxProviderFeeEvidence(db,'../../invalid',fetcher,env)).rejects.toThrow('unavailable');
   expect(db.paymentAttempt.findUnique).not.toHaveBeenCalled();
   expect(fetcher).not.toHaveBeenCalled();
 });
 it('rejects mismatched provider identity and sanitized unavailable transport failures',async()=>{
   const {db,fetcher}=build(attempt,{status:true,data:{...data,reference:'foreign'}});
   await expect(previewSandboxProviderFeeEvidence(db,reference,fetcher,env)).rejects.toThrow('identity');
   fetcher.mockRejectedValueOnce(new Error('secret-not-for-output'));
   await expect(previewSandboxProviderFeeEvidence(db,reference,fetcher,env)).rejects.toThrow('Authenticated provider evidence unavailable');
 });
});


describe('late checkout recovery decision scaffold', () => {
  const now = new Date('2026-12-22T12:00:00Z');
  const expiresAt = new Date('2026-12-22T13:00:00Z');
  const checkout = {
    status: 'PAYMENT_PROCESSING', originalNetMinor: 9750000, expiresAt,
    lines: [{ id: 'line', lineType: 'STANDARD_ITEM', status: 'PENDING', quantity: 1, orderId: null, customOrderId: null }],
    inventoryReservations: [{ checkoutSessionLineId: 'line', status: 'RESERVED', expiresAt, quantity: 1 }],
  };
  const original = {
    originalNetMinor: 9750000, providerFeeProven: true, attemptStatus: 'PROCESSING', holdReleased: false,
    disputeOrChargeback: false, refundRecords: 0, recoveryStatus: null, checkout, now,
  };

  it('offers only further review even when exact untouched terms and reservations match', () => {
    expect(assessSandboxLateCheckoutRecovery(original)).toEqual({
      disposition: 'CHECK_EXISTING_RECONCILIATION', reasons: [], actionPerformed: false,
    });
  });

  it('blocks expired/released, mixed, cancelled, price-changed and missing stock commitments', () => {
    const changed = {
      ...original, attemptStatus: 'EXPIRED', holdReleased: true,
      checkout: { ...checkout, originalNetMinor: 1, lines: [...checkout.lines, { ...checkout.lines[0], id: 'custom', lineType: 'CUSTOM_ORDER', status: 'CANCELLED' }], inventoryReservations: [] },
    };
    expect(assessSandboxLateCheckoutRecovery(changed)).toMatchObject({
      disposition: 'REFUND_OR_NEW_COMMITMENT_REVIEW', actionPerformed: false,
      reasons: expect.arrayContaining([
        'ORIGINAL_HOLD_RELEASED', 'ORIGINAL_COMMITMENT_NOT_ACTIVE', 'ORIGINAL_AMOUNT_NOT_MATCHED',
        'ORIGINAL_LINES_NOT_UNCHANGED', 'CUSTOM_OR_MIXED_COMMITMENT_REQUIRES_REVIEW', 'EXACT_ORIGINAL_RESERVATION_MISSING',
      ]),
    });
  });

  it('keeps unknown capture evidence, existing refunds and existing orders on separate read-only paths', () => {
    expect(assessSandboxLateCheckoutRecovery({ ...original, providerFeeProven: false }).disposition).toBe('VERIFY_CAPTURE_EVIDENCE');
    expect(assessSandboxLateCheckoutRecovery({ ...original, refundRecords: 1 }).disposition).toBe('EXISTING_OUTCOME_REVIEW');
    expect(assessSandboxLateCheckoutRecovery({ ...original, attemptStatus: 'PAID' }).reasons).toContain('ALREADY_FINALIZED_OR_REFUNDED');
  });
});
