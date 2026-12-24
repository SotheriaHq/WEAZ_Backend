import { allocateVerifiedFee, reasonRefundTerms, preActiveReasonedPrincipal, REASON_REFUND_POLICY_VERSION as version } from './reason-refund-policy';
const components = [
  { id:'z', kind:'CUSTOM' as const, principalMinor:100n, brandId:'b2' },
  { id:'a', kind:'STANDARD' as const, principalMinor:100n, brandId:'b1' },
  { id:'j', kind:'JUMP' as const, principalMinor:100n, brandId:'b2' },
];
const [standard,jump,custom] = allocateVerifiedFee(components, 300n, 10n);
const base = {component: custom, eligiblePrincipalMinor:100n, priorPrincipalMinor:0n, priorFeeMinor:0n, originalBuyerTermsVersion:version};
describe('reason based refund draft', () => {
  it('allocates exact gross surcharge by stable integer largest remainder', () => {
    expect([standard.feeMinor,jump.feeMinor,custom.feeMinor]).toEqual([4n,3n,3n]);
    expect(allocateVerifiedFee([...components].reverse(),300n,10n)).toEqual([standard,jump,custom]);
    expect(() => allocateVerifiedFee(components,301n,10n)).toThrow();
    expect(() => allocateVerifiedFee([...components,components[0]],400n,10n)).toThrow();
  });
  it('brand funds fee, shopper and ordinary dispute exclude it', () => {
    expect(reasonRefundTerms({...base, authority:{cause:'BRAND_CANCELLATION',actor:'BRAND',evidenceId:'event',sellerTermsVersion:version}})).toMatchObject({processingFeeMinor:3n,totalRefundMinor:103n,processingFeePayer:'BRAND'});
    expect(reasonRefundTerms({...base, authority:{cause:'SHOPPER_VOLUNTARY',actor:'BUYER',evidenceId:'event'}})).toMatchObject({processingFeeMinor:0n});
    expect(reasonRefundTerms({...base, authority:{cause:'ORDINARY_DISPUTE',actor:'ADMIN',evidenceId:'event'}})).toMatchObject({processingFeeMinor:0n});
    expect(() => reasonRefundTerms({...base, authority:{cause:'BRAND_CANCELLATION',actor:'BRAND',evidenceId:'event',sellerTermsVersion:'old'}})).toThrow();
  });
  it('statutory full remedy overrides prior partial voluntary exclusions without duplicating fee', () => {
    expect(reasonRefundTerms({...base, eligiblePrincipalMinor:50n,priorPrincipalMinor:50n,priorFeeMinor:1n,authority:{cause:'STATUTORY_REMEDY',actor:'ADMIN',evidenceId:'case'}})).toMatchObject({processingFeeMinor:2n,processingFeePayer:'ARU'});
    expect(() => reasonRefundTerms({...base,eligiblePrincipalMinor:49n,priorPrincipalMinor:50n,authority:{cause:'STATUTORY_REMEDY',actor:'ADMIN',evidenceId:'case'}})).toThrow();
  });
  it('reimburses only failed unfulfilled component, never completed jump', () => {
    const authority = {cause:'JUMP_NOT_APPLIED' as const,actor:'SYSTEM' as const,evidenceId:'failed',terminalFailureProven:true as const,jumpApplied:false as const};
    expect(reasonRefundTerms({...base,component:jump,authority})).toMatchObject({processingFeeMinor:3n,processingFeePayer:'ARU'});
    expect(() => reasonRefundTerms({...base,authority})).toThrow();
    expect(() => reasonRefundTerms({...base,component:jump,authority:{...authority,jumpApplied:true} as any})).toThrow();
  });
  it('successive brand partial reimbursement never exceeds allocation', () => {
    const authority={cause:'BRAND_CANCELLATION' as const,actor:'BRAND' as const,evidenceId:'event',sellerTermsVersion:version};
    const first=reasonRefundTerms({...base,eligiblePrincipalMinor:50n,authority});
    const next=reasonRefundTerms({...base,eligiblePrincipalMinor:50n,priorPrincipalMinor:50n,priorFeeMinor:first.processingFeeMinor,authority});
    expect(first.processingFeeMinor+next.processingFeeMinor).toBe(custom.feeMinor);
  });
  it('deducts only evidenced lawful voluntary charges, never tax or brand-caused fees',()=>{
    const price={originalBuyerTermsVersion:version,garmentMinor:10000n,deliveryMinor:1000n,taxMinor:750n,jumpMinor:1000n,capturedPrincipalMinor:12750n};
    const voluntary={cause:'SHOPPER_VOLUNTARY' as const,actor:'BUYER' as const,evidenceId:'cancel'};
    expect(()=>preActiveReasonedPrincipal({...price,authority:voluntary})).toThrow();
    expect(preActiveReasonedPrincipal({...price,authority:voluntary,lawfulVoluntaryCharges:{evidenceId:'fair-charge',fairGarmentMaximumMinor:700n,fairJumpMaximumMinor:200n}})).toEqual({principalMinor:11950n,garmentChargeMinor:700n,jumpChargeMinor:100n,taxChargeMinor:0n});
    expect(preActiveReasonedPrincipal({...price,authority:{cause:'BRAND_CANCELLATION',actor:'BRAND',evidenceId:'brand',sellerTermsVersion:version}})).toMatchObject({principalMinor:12750n,taxChargeMinor:0n});
    expect(preActiveReasonedPrincipal({...price,originalBuyerTermsVersion:'legacy',authority:{cause:'STATUTORY_REMEDY',actor:'ADMIN',evidenceId:'legal'}})).toMatchObject({principalMinor:12750n});
  });
});
