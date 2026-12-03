import {reconcileIdentity} from './identity-reconciliation';
import {readPersonalIdentityResult} from './identity-result';
describe('evidence consumption',()=>{
 const original=process.env;
 beforeEach(()=>{process.env={KYC_PROVIDER_ENABLED:'true',KYC_PROCESSING_APPROVAL:'fixture',KYC_POLICY_VERSION:'v1',
 KYC_CONSENT_VERSION:'v1',PAYSTACK_DEPLOYMENT:'test',KYC_RESULT_VALID_HOURS:'1',PAYSTACK_MERCHANT_ID:'merchant',
 PAYSTACK_SECRET_KEY:'sk_test_'+'a'.repeat(40)};});
 afterEach(()=>{process.env=original;});
 it('never fetches profile names without attributable evidence',async()=>{
 const provider={profile:jest.fn()};await reconcileIdentity({$queryRaw:jest.fn().mockResolvedValue([])} as never,provider as never);
 expect(provider.profile).not.toHaveBeenCalled();
 });
 it.each([['customeridentification.success',false,'VERIFIED'],['customeridentification.failed',false,'FAILED'],['customeridentification.success',true,'REVIEW']])(
 'handles synthetic correlated %s, contradiction %s',async(outcome,conflict,state)=>{
 const row={id:'attempt',merchant:'merchant',code:'CUS_fixture',firstName:'Ada',lastName:'Eze',outcome,digest:'fixture'};
 const tx={$queryRaw:jest.fn().mockResolvedValueOnce([{id:row.id}]).mockResolvedValueOnce(conflict?[{digest:'other'}]:[]),$executeRaw:jest.fn()};
 const db={$queryRaw:jest.fn().mockResolvedValue([row]),$transaction:(fn:Function)=>fn(tx)};
 const provider={profile:jest.fn().mockResolvedValue({firstName:'Ada',lastName:'Eze'})};
 await reconcileIdentity(db as never,provider as never);
 expect(provider.profile).toHaveBeenCalledTimes(outcome==='customeridentification.success'?1:0);
 expect(tx.$executeRaw.mock.calls[0]).toContain(state);
 });
 const binding={subject:'person',brandId:'brand',applicationId:'app',attemptId:'attempt',revision:'1',merchant:'merchant',environment:'test' as const,policy:'v1',purpose:'brand-kyc' as const};
 it('prevents reuse across subject and denies stale evidence',async()=>{
 const tx={$queryRaw:jest.fn().mockResolvedValue([])};
 expect(await readPersonalIdentityResult(tx as never,'other',binding)).toBeNull();expect(tx.$queryRaw).not.toHaveBeenCalled();
 expect(await readPersonalIdentityResult(tx as never,'person',binding)).toBeNull();
 });
 it('returns personal evidence only for an eligible binding',async()=>{
 const tx={$queryRaw:jest.fn().mockResolvedValue([{id:'attempt',verifiedAt:new Date(),expiresAt:new Date()}])};
 expect(await readPersonalIdentityResult(tx as never,'person',binding)).toMatchObject({version:1,payoutDestinationOwnership:'UNAVAILABLE'});
 });
});
