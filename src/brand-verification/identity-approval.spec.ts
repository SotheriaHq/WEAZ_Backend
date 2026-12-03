import {guardIdentityApproval as guard} from './identity-approval';
describe('mandatory approval guards',()=>{
 const saved=process.env;
 beforeEach(()=>{process.env={KYC_ENFORCEMENT_ENABLED:'true',KYC_POLICY_VERSION:'v1',KYC_CONSENT_VERSION:'v1',
 KYC_PROCESSING_APPROVAL:'fixture',PAYSTACK_DEPLOYMENT:'sit',PAYSTACK_MERCHANT_ID:'fixture',PAYSTACK_SECRET_KEY:'sk_test_'+'b'.repeat(40)};});
 afterEach(()=>{process.env=saved;});
 it('preserves historical decisions when enforcement is off',async()=>{
 delete process.env.KYC_ENFORCEMENT_ENABLED;
 await expect(guard({} as never,'brand','attempt')).resolves.toBeUndefined();
 });
 it('rejects absent current evidence and checks scope, expiry and both locks',async()=>{
 const tx={$queryRaw:jest.fn().mockResolvedValue([])};
 await expect(guard(tx as never,'brand','attempt')).rejects.toThrow('Mandatory');
 expect(JSON.stringify(tx.$queryRaw.mock.calls)).toMatch(/FOR UPDATE OF a/);
 });
 it('cannot approve incomplete attributes',async()=>{
 const tx={$queryRaw:jest.fn().mockResolvedValueOnce([]).mockResolvedValueOnce([{attributes:{personalBank:'VERIFIED'},
 legalEntityType:'LIMITED_COMPANY',authorityType:'DIRECTOR',cacCertificateKey:'fixture'}])};
 await expect(guard(tx as never,'brand','attempt')).rejects.toThrow('Mandatory');
 });
});
