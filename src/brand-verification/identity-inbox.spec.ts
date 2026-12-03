import {recordIdentityEvent} from './identity-inbox';
describe('merchant-scoped identity inbox',()=>{
 const saved=process.env;
 beforeEach(()=>{process.env={...saved,PAYSTACK_DEPLOYMENT:'test',KYC_PROVIDER_ENABLED:'true',KYC_POLICY_VERSION:'v1',
 KYC_CONSENT_VERSION:'v1',KYC_PROCESSING_APPROVAL:'fixture',KYC_ACTIVE_KEY_ID:'v1',KYC_HMAC_KEY_v1:'a'.repeat(64),KYC_RETENTION_HOURS:'1'};});
 afterEach(()=>{process.env=saved;});
 it.each(['customeridentification.failed','customeridentification.success'])('quarantines %s with no financial or verification update',async event=>{
 const tx={$queryRaw:jest.fn().mockResolvedValueOnce([{id:'fixture'}]).mockResolvedValueOnce([]),$executeRaw:jest.fn()};
 const data={customer_code:'CUS_fixture',customer_id:'1',identification:{bvn:'SENSITIVE_INPUT'}};
 await recordIdentityEvent(tx as never,'sandbox',{event,data});
 const sql=JSON.stringify(tx.$executeRaw.mock.calls);
 expect(sql).toContain('CORRELATION_REQUIRED');
 expect(sql).not.toMatch(/SENSITIVE_INPUT|UPDATE|PaymentAttempt|Payout|Ledger|Order/);
 });
});
