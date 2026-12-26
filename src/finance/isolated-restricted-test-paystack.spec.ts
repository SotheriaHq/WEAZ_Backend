import { createHash } from 'node:crypto';
import { resolveIsolatedRestrictedTestKey, assertRestrictedTestCapture, assertRestrictedTestRefund, exactRestrictedTestRequest, type RestrictedTestBinding, type ExactRestrictedPayment } from './isolated-restricted-test-paystack';
const key=['rk','test','a'.repeat(40)].join('_');
const now=new Date('2026-01-01T12:00:00Z');
const binding:RestrictedTestBinding={stage:'REFUND_SUBMIT',merchantId:'merchant-fixture',integrationId:'123',credentialSha256:createHash('sha256').update(key).digest('hex'),
 expiresAt:new Date('2026-01-08T00:00:00Z'),approvedUntil:new Date('2026-01-01T13:00:00Z'),scopes:['transactions:read','disputes_refunds:write']};
const env={APP_ENV:'sit',PAYSTACK_DEPLOYMENT:'sit',PAYSTACK_MERCHANT_ID:binding.merchantId,ARU_ISOLATED_REFUND_RUNTIME:'exact-refund-worker-v1',ARU_ISOLATED_REFUND_STAGE:'SUBMIT',ARU_RESTRICTED_TEST_REFUND_KEY:key};
const payment:ExactRestrictedPayment={merchantId:binding.merchantId,integrationId:binding.integrationId,reference:'exact-pilot-fixture',transactionId:'987',grossMinor:12000n,netMinor:10000n,refundReference:'refund-fixture-987'};
const capture={id:987,domain:'test',status:'success',reference:payment.reference,amount:12000,currency:'NGN'};
const refund={id:456,integration:123,domain:'test',status:'pending',reference:payment.refundReference,amount:10000,currency:'NGN',transaction:{id:987,reference:payment.reference,domain:'test',amount:12000,currency:'NGN'}};
describe('isolated restricted TEST provider boundary',()=>{
 test('resolves only separately bound role and exact restricted credential',()=>{
  expect(resolveIsolatedRestrictedTestKey(binding,now,env)).toBe(key);
  const c={...binding,stage:'CHECKOUT' as const,scopes:['transactions:write' as const]};
  expect(resolveIsolatedRestrictedTestKey(c,now,{APP_ENV:'sit',PAYSTACK_DEPLOYMENT:'sit',PAYSTACK_MERCHANT_ID:binding.merchantId,ARU_ISOLATED_COMMERCE_RUNTIME:'exact-commerce-api-v1',ARU_ISOLATED_COMMERCE_PROVIDER_STAGE:'CHECKOUT_WRITE',ARU_RESTRICTED_TEST_CHECKOUT_KEY:key})).toBe(key);
  const v={...binding,stage:'CHECKOUT_VERIFY' as const,scopes:['transactions:read' as const]};
  expect(resolveIsolatedRestrictedTestKey(v,now,{APP_ENV:'sit',PAYSTACK_DEPLOYMENT:'sit',PAYSTACK_MERCHANT_ID:binding.merchantId,ARU_ISOLATED_COMMERCE_RUNTIME:'exact-commerce-api-v1',ARU_ISOLATED_COMMERCE_PROVIDER_STAGE:'CHECKOUT_READ',ARU_RESTRICTED_TEST_VERIFY_KEY:key})).toBe(key);
  expect(()=>exactRestrictedTestRequest(c,payment,'VERIFY_CAPTURE')).toThrow();
  expect(()=>exactRestrictedTestRequest(v,payment,'SUBMIT_REFUND')).toThrow();
  expect(resolveIsolatedRestrictedTestKey({...binding,stage:'REFUND_POLL'},now,{...env,ARU_ISOLATED_REFUND_STAGE:'POLL'})).toBe(key);
 });
 test.each([{APP_ENV:'production'},{PAYSTACK_DEPLOYMENT:'production'},{PAYSTACK_MERCHANT_ID:'wrong'},{ARU_ISOLATED_REFUND_STAGE:'POLL'},{ARU_ISOLATED_COMMERCE_RUNTIME:'exact-commerce-api-v1'},
 {ARU_RESTRICTED_TEST_REFUND_KEY:['rk','live','a'.repeat(40)].join('_')},{ARU_RESTRICTED_TEST_REFUND_KEY:['sk','test','a'.repeat(40)].join('_')},
 {ARU_RESTRICTED_TEST_REFUND_KEY:key+'x'},{PAYSTACK_SECRET_KEY:'fixture'},{PAYSTACK_HISTORICAL_MERCHANT_ID:'legacy'},{ARU_RESTRICTED_TEST_CHECKOUT_KEY:'other'}])('denies environment mutation %j',patch=>{
   expect(()=>resolveIsolatedRestrictedTestKey(binding,now,{...env,...patch})).toThrow('ISOLATED_RESTRICTED_TEST_CREDENTIAL_DENIED');
 });
 test.each([
  {...binding,scopes:['transactions:read'] as const},
  {...binding,scopes:['transactions:read','disputes_refunds:write','transactions:write'] as const},
  {...binding,credentialSha256:'0'.repeat(64)},
  {...binding,expiresAt:now},{...binding,approvedUntil:now},{...binding,expiresAt:new Date('2026-01-10T00:00:00Z')},
 ])('denies insufficient binding %#',candidate=>{
  expect(()=>resolveIsolatedRestrictedTestKey(candidate,now,env)).toThrow('ISOLATED_RESTRICTED_TEST_CREDENTIAL_DENIED');
 });
 test('capture verifies documented response without integration; if present must agree',()=>{
  expect(()=>assertRestrictedTestCapture(binding,payment,{status:true,data:capture})).not.toThrow();
  expect(()=>assertRestrictedTestCapture(binding,payment,{status:true,data:{...capture,integration:123}})).not.toThrow();
 });
 test.each([{domain:'live'},{domain:undefined},{status:'failed'},{reference:'other-reference'},{amount:10000},{currency:'USD'},{id:999},{id:Number.MAX_SAFE_INTEGER+1},{integration:321}])('rejects mismatched capture %#',patch=>{
  expect(()=>assertRestrictedTestCapture(binding,payment,{status:true,data:{...capture,...patch}})).toThrow();
 });
 test('rejects missing/failed response and wrong bound merchant',()=>{
  expect(()=>assertRestrictedTestCapture(binding,payment,{status:false,data:capture})).toThrow();
  expect(()=>assertRestrictedTestCapture(binding,payment,null)).toThrow();
  expect(()=>assertRestrictedTestCapture(binding,{...payment,merchantId:'other'},{status:true,data:capture})).toThrow();
 });
 test('refund submit verifies exact reference, net and original linked capture; poll matches refund identity',()=>{
  expect(assertRestrictedTestRefund(binding,payment,{status:true,data:refund},null)).toBe('456');
  const poll={...binding,stage:'REFUND_POLL' as const};
  expect(assertRestrictedTestRefund(poll,payment,{status:true,data:{...refund,transaction:987,status:'processed'}},'456')).toBe('456');
  expect(()=>assertRestrictedTestRefund(poll,payment,{status:true,data:refund},'654')).toThrow();
  expect(()=>assertRestrictedTestRefund(poll,payment,{status:true,data:refund},null)).toThrow();
 });
 test.each([{domain:'live'},{domain:undefined},{reference:'other-refund'},{reference:undefined},{amount:12000},{integration:321},{integration:undefined},
  {transaction:888},{transaction:{...refund.transaction,reference:'legacy-ref'}},{transaction:{...refund.transaction,domain:'live'}},{transaction:{...refund.transaction,amount:10000}},
  {currency:'USD'},{status:'unknown'},{id:Number.MAX_SAFE_INTEGER+1}])('rejects mismatched refund %#',patch=>{
   expect(()=>assertRestrictedTestRefund(binding,payment,{status:true,data:{...refund,...patch}},null)).toThrow();
 });
});

test('exact requests permit only current stage and exact identity',()=>{
 const post=exactRestrictedTestRequest(binding,payment,'SUBMIT_REFUND');
 expect(post).toEqual({method:'POST',url:'https://api.paystack.co/refund',body:{transaction:payment.reference,amount:10000,currency:'NGN',reference:payment.refundReference}});
 const poll={...binding,stage:'REFUND_POLL' as const};
 expect(exactRestrictedTestRequest(poll,payment,'POLL_REFUND','456')).toEqual({method:'GET',url:'https://api.paystack.co/refund/456'});
 expect(()=>exactRestrictedTestRequest(poll,payment,'SUBMIT_REFUND')).toThrow();
 expect(()=>exactRestrictedTestRequest(binding,payment,'POLL_REFUND','456')).toThrow();
 expect(()=>exactRestrictedTestRequest(poll,payment,'POLL_REFUND','../refund')).toThrow();
 expect(()=>exactRestrictedTestRequest(binding,{...payment,merchantId:'other'},'SUBMIT_REFUND')).toThrow();
});
