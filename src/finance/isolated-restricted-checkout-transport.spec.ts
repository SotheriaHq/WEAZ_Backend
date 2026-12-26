import { createHash } from 'node:crypto';
import { PrivateRestrictedCheckoutTransport } from './isolated-restricted-checkout-transport';
import type { RestrictedTestBinding } from './isolated-restricted-test-paystack';
const write=['rk','test','w'.repeat(40)].join('_'),read=['rk','test','r'.repeat(40)].join('_');
const expected={merchantId:'fixture-merchant',integrationId:'42',reference:'fixture-checkout',netMinor:10000n,callbackUrl:'https://example.invalid/payment',email:'buyer@example.invalid'};
const binding=(stage:'CHECKOUT'|'CHECKOUT_VERIFY',key:string):RestrictedTestBinding=>({stage,merchantId:expected.merchantId,integrationId:expected.integrationId,
 credentialSha256:createHash('sha256').update(key).digest('hex'),expiresAt:new Date(Date.now()+600000),approvedUntil:new Date(Date.now()+300000),
 scopes:stage==='CHECKOUT'?['transactions:write']:['transactions:read']});
const previous=process.env;
const select=(stage:'CHECKOUT_WRITE'|'CHECKOUT_READ')=>{process.env={APP_ENV:'sit',PAYSTACK_DEPLOYMENT:'sit',PAYSTACK_MERCHANT_ID:expected.merchantId,
 ARU_ISOLATED_COMMERCE_RUNTIME:'exact-commerce-api-v1',ARU_ISOLATED_COMMERCE_PROVIDER_STAGE:stage,
 ...(stage==='CHECKOUT_WRITE'?{ARU_RESTRICTED_TEST_CHECKOUT_KEY:write}:{ARU_RESTRICTED_TEST_VERIFY_KEY:read})};};
const json=(value:unknown)=>new Response(JSON.stringify(value),{status:200,headers:{'Content-Type':'application/json'}});
const init={status:true,data:{reference:expected.reference,access_code:'fixture-access-code',authorization_url:'https://checkout.paystack.com/example'}};
const verify={status:true,data:{reference:expected.reference,id:1000,domain:'test',currency:'NGN',amount:10200,status:'success',integration:42}};
afterEach(()=>{process.env=previous;});
describe('Private checkout transport with separately scoped injected fake network',()=>{
 test('write sends exactly one hosted card initialization request; no generic verification or mixed key',async()=>{
  select('CHECKOUT_WRITE');
  const send=jest.fn<ReturnType<typeof fetch>,Parameters<typeof fetch>>().mockResolvedValueOnce(json(init));
  const service=new PrivateRestrictedCheckoutTransport(send),grant=binding('CHECKOUT',write);
  const response=await service.request(grant,expected,'initialize');expect(await response.json()).toEqual(init);
  expect(send.mock.calls[0][0]).toBe('https://api.paystack.co/transaction/initialize');
  expect(send.mock.calls[0][1]?.method).toBe('POST');
  expect(JSON.parse(String(send.mock.calls[0][1]?.body))).toEqual({email:expected.email,amount:10000,currency:'NGN',reference:expected.reference,callback_url:expected.callbackUrl,
    channels:['card'],metadata:{wiezReference:expected.reference,wiezChannel:'CARD',source:'aru-private-checkout'}});
  await expect(service.request(grant,expected,'verify')).rejects.toThrow();
  process.env.ARU_RESTRICTED_TEST_VERIFY_KEY=read;
  await expect(service.request(grant,expected,'initialize')).rejects.toThrow();
  expect(send).toHaveBeenCalledTimes(1);
 });
 test('separate read key sends only exact transaction reference, returns bounded evidence to canonical fee classifier',async()=>{
  select('CHECKOUT_READ');
  const send=jest.fn<ReturnType<typeof fetch>,Parameters<typeof fetch>>().mockResolvedValueOnce(json(verify)).mockResolvedValueOnce(json({...verify,data:{...verify.data,reference:'wrong'}}));
  const service=new PrivateRestrictedCheckoutTransport(send),grant=binding('CHECKOUT_VERIFY',read);
  const response=await service.request(grant,expected,'verify');expect(await response.json()).toEqual(verify);
  expect(send.mock.calls[0][0]).toBe('https://api.paystack.co/transaction/verify/fixture-checkout');
  expect(send.mock.calls[0][1]?.method).toBe('GET');expect(send.mock.calls[0][1]?.body).toBeUndefined();
  await expect(service.request(grant,expected,'initialize')).rejects.toThrow();
  await expect(service.request(grant,{...expected,merchantId:'other'},'verify')).rejects.toThrow();
  await expect(service.request(grant,expected,'verify')).rejects.toThrow();
  expect(send).toHaveBeenCalledTimes(2);
 });
 test('ambiguous initialization is reported without automatic retry; foreign hosted URL fails closed',async()=>{
  select('CHECKOUT_WRITE');
  const send=jest.fn<ReturnType<typeof fetch>,Parameters<typeof fetch>>().mockRejectedValueOnce(new Error('lost response')).mockResolvedValueOnce(json({...init,data:{...init.data,authorization_url:'https://example.invalid/other'}}));
  const service=new PrivateRestrictedCheckoutTransport(send),grant=binding('CHECKOUT',write);
  await expect(service.request(grant,expected,'initialize')).rejects.toMatchObject({name:'ProviderSubmissionUncertainError'});
  expect(send).toHaveBeenCalledTimes(1);
  await expect(service.request(grant,expected,'initialize')).rejects.toMatchObject({name:'ProviderSubmissionUncertainError'});
  expect(send).toHaveBeenCalledTimes(2);
 });
});
