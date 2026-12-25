import { createHash } from 'node:crypto';
import { PrivateRestrictedRefundTransport } from './isolated-restricted-refund-transport';
import type { RestrictedTestBinding, ExactRestrictedPayment } from './isolated-restricted-test-paystack';
const key=['rk','test','q'.repeat(40)].join('_');
const fixture=()=>({binding:{stage:'REFUND_SUBMIT',merchantId:'fixture-restricted',integrationId:'42',credentialSha256:createHash('sha256').update(key).digest('hex'),
 expiresAt:new Date(Date.now()+600000),approvedUntil:new Date(Date.now()+300000),scopes:['transactions:read','disputes_refunds:write']} as RestrictedTestBinding,
 expected:{merchantId:'fixture-restricted',integrationId:'42',reference:'fixture-capture',transactionId:'1000',grossMinor:10200n,netMinor:10000n,refundReference:'fixture-refund-1'} as ExactRestrictedPayment});
const env=process.env;
const capture={status:true,data:{domain:'test',currency:'NGN',status:'success',id:1000,reference:'fixture-capture',amount:10200,integration:42}};
const history={status:true,data:[],meta:{page:1,pageCount:0,total:0,skipped:0}};
const refund={status:true,data:{domain:'test',currency:'NGN',id:5000,transaction:1000,integration:42,reference:'fixture-refund-1',amount:10000,status:'processed'}};
const json=(data:unknown)=>new Response(JSON.stringify(data),{status:200,headers:{'Content-Type':'application/json'}});
beforeEach(()=>{process.env={APP_ENV:'sit',PAYSTACK_DEPLOYMENT:'sit',PAYSTACK_MERCHANT_ID:'fixture-restricted',
 ARU_ISOLATED_REFUND_RUNTIME:'exact-refund-worker-v1',ARU_ISOLATED_REFUND_STAGE:'SUBMIT',ARU_RESTRICTED_TEST_REFUND_KEY:key};});
afterEach(()=>{process.env=env;});
describe('Private restricted transport with injected fake fetch only',()=>{
 it('sends only exact permitted URL/method/body; validates capture, empty history and response before returning',async()=>{
  const {binding,expected}=fixture();
  const send=jest.fn<ReturnType<typeof fetch>,Parameters<typeof fetch>>().mockResolvedValueOnce(json(capture)).mockResolvedValueOnce(json(history)).mockResolvedValueOnce(json(refund));
  const client=new PrivateRestrictedRefundTransport(send);
  await expect(client.execute(binding,expected,'VERIFY_CAPTURE')).resolves.toMatchObject(capture);
  await expect(client.execute(binding,expected,'REFUND_HISTORY')).resolves.toMatchObject(history);
  await expect(client.execute(binding,expected,'SUBMIT_REFUND')).resolves.toMatchObject(refund);
  expect(send.mock.calls[0][0]).toBe('https://api.paystack.co/transaction/verify/fixture-capture');
  expect(send.mock.calls[1][0]).toBe('https://api.paystack.co/refund?transaction=1000&perPage=100&page=1');
  expect(send.mock.calls[2][0]).toBe('https://api.paystack.co/refund');
  expect(send.mock.calls[2][1]?.method).toBe('POST');
  expect(send.mock.calls[2][1]?.redirect).toBe('error');
  expect(JSON.parse(String(send.mock.calls[2][1]?.body))).toEqual({transaction:'fixture-capture',amount:10000,currency:'NGN',reference:'fixture-refund-1'});
 });
 it('fails before transport on mixed, wrong, expired or wrong-stage key',async()=>{
  const {binding,expected}=fixture(),send=jest.fn<ReturnType<typeof fetch>,Parameters<typeof fetch>>();
  const client=new PrivateRestrictedRefundTransport(send);
  process.env.PAYSTACK_SECRET_KEY='forbidden-fixture';
  await expect(client.execute(binding,expected,'SUBMIT_REFUND')).rejects.toMatchObject({definitelyNotSubmitted:true});
  delete process.env.PAYSTACK_SECRET_KEY;
  await expect(client.execute({...binding,credentialSha256:'a'.repeat(64)},expected,'SUBMIT_REFUND')).rejects.toThrow();
  await expect(client.execute({...binding,approvedUntil:new Date(0)},expected,'SUBMIT_REFUND')).rejects.toThrow();
  await expect(client.execute(binding,expected,'POLL_REFUND','5000')).rejects.toThrow();
  expect(send).not.toHaveBeenCalled();
 });
 it('rejects wrong merchant/amount/domain/history and reports ambiguous POST without automatic retry',async()=>{
  const {binding,expected}=fixture();
  const send=jest.fn<ReturnType<typeof fetch>,Parameters<typeof fetch>>()
   .mockResolvedValueOnce(json({...capture,data:{...capture.data,domain:'live'}}))
   .mockResolvedValueOnce(json({...history,data:[{id:1}]}))
   .mockResolvedValueOnce(json({...refund,data:{...refund.data,amount:10001}})).mockRejectedValueOnce(new Error('ambiguous'));
  const client=new PrivateRestrictedRefundTransport(send);
  await expect(client.execute(binding,{...expected,merchantId:'other'},'SUBMIT_REFUND')).rejects.toThrow();
  expect(send).not.toHaveBeenCalled();
  await expect(client.execute(binding,expected,'VERIFY_CAPTURE')).rejects.toMatchObject({definitelyNotSubmitted:true});
  await expect(client.execute(binding,expected,'REFUND_HISTORY')).rejects.toMatchObject({definitelyNotSubmitted:true});
  await expect(client.execute(binding,expected,'SUBMIT_REFUND')).rejects.toMatchObject({definitelyNotSubmitted:false});
  await expect(client.execute(binding,expected,'SUBMIT_REFUND')).rejects.toMatchObject({definitelyNotSubmitted:false});
  expect(send).toHaveBeenCalledTimes(4);
 });
 it('poll permits only exact linked provider refund identity',async()=>{
  const {binding,expected}=fixture();
  process.env.ARU_ISOLATED_REFUND_STAGE='POLL';
  const send=jest.fn<ReturnType<typeof fetch>,Parameters<typeof fetch>>().mockResolvedValueOnce(json(refund)).mockResolvedValueOnce(json(refund));
  const client=new PrivateRestrictedRefundTransport(send),poll={...binding,stage:'REFUND_POLL' as const};
  await expect(client.execute(poll,expected,'POLL_REFUND','5000')).resolves.toMatchObject(refund);
  await expect(client.execute(poll,expected,'POLL_REFUND','5001')).rejects.toThrow();
  await expect(client.execute(poll,expected,'SUBMIT_REFUND')).rejects.toThrow();
  expect(send).toHaveBeenCalledTimes(2);
 });
});
