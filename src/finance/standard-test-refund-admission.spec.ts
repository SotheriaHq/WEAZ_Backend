import { Prisma } from '@prisma/client';
import { RefundProviderClient, RefundCapture } from './refund-provider.client';
import { readStandardTestRefundScope, prepareStandardTestRefundAdmission, authorizeStandardTestRefundPost, hasStandardTestRefundAdmission, standardTestRefundOwnerCommitment } from './standard-test-refund-admission';
import { PAYSTACK_LOCAL_CUSTOMER_FEE_POLICY } from '../payment/paystack-customer-fee';
const id=(n:number)=>`00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
const now=new Date('2027-01-02T12:00:00.000Z');
const at=(ms:number)=>new Date(+now+ms);
const unsigned={version:'aru-standard-test-refund-v1',orderId:id(1),attemptId:id(2),permitId:id(3),buyerId:id(4),sellerId:id(5),variantId:id(6),reference:'TH-UC-fixture',transactionId:'501',merchantId:'123456',currency:'NGN',netMinor:'10000',feeMinor:'100',grossMinor:'10100',approverId:id(7),approverBindingId:id(8),approverAuthVersion:2,ownerNonceDigest:'a'.repeat(64),ownerCommentId:'12345',issuedAt:at(-1000).toISOString(),expiresAt:at(60000).toISOString()};
const scope={...unsigned,approvalDigest:standardTestRefundOwnerCommitment(unsigned as any)};
const canonicalScope=JSON.stringify(Object.fromEntries(['version','orderId','attemptId','permitId','buyerId','sellerId','variantId','reference','transactionId','merchantId','currency','netMinor','feeMinor','grossMinor','approverId','approverBindingId','approverAuthVersion','ownerNonceDigest','ownerCommentId','approvalDigest','issuedAt','expiresAt'].map(k=>[k,(scope as any)[k]])));
const settings={APP_ENV:'sit',PAYSTACK_DEPLOYMENT:'sit',PAYSTACK_EXECUTION_SUSPENDED:'false',PAYSTACK_REFUND_ENABLED:'false',PAYSTACK_STANDARD_TEST_REFUND_ENABLED:'true',PAYSTACK_STANDARD_TEST_REFUND_SCOPE:canonicalScope,PAYSTACK_MERCHANT_ID:scope.merchantId,PAYSTACK_SECRET_KEY:['sk','test','a'.repeat(40)].join('_'),PAYSTACK_SANDBOX_ACTOR_IDS:scope.buyerId,SELECTED_SIT_SUPERADMIN_RESERVATION_ENABLED:'true',SELECTED_SIT_SUPERADMIN_BINDING_ENABLED:'true',SELECTED_SIT_SUPERADMIN_SETUP_ENABLED:'true',SELECTED_SIT_SUPERADMIN_ACTIVATION_ENABLED:'true',SELECTED_SIT_SUPERADMIN_REAUTHORIZATION_ENABLED:'true'};
const box=(body:unknown)=>({ok:true,status:200,json:async()=>body}) as Response;
describe('one scoped standard SIT test refund admission',()=>{
 const saved=process.env,oldFetch=global.fetch;
 let tx:any,row:any,markers:any[],capture:RefundCapture,fetchMock:jest.Mock,client:RefundProviderClient;
 beforeEach(()=>{
   jest.useFakeTimers().setSystemTime(now);
   process.env={...saved,...settings};
   for(const key of ['PAYSTACK_SECRET','PAYSTACK_SECRET_API','PAYSTACK_TEST_SECRET_API','PAYSTACK_HISTORICAL_SECRET_KEY','PAYSTACK_HISTORICAL_MERCHANT_ID','PAYSTACK_FEE_REFUND_TEST_REFERENCES'])delete process.env[key];
   fetchMock=jest.fn();global.fetch=fetchMock as any; client=new RefundProviderClient({PAYSTACK:'https://paystack.test'});
   capture={reference:scope.reference,provider:'PAYSTACK',providerMode:'test',paystackMerchantId:scope.merchantId,paystackEnvironment:'test',providerTransactionId:scope.transactionId,status:'PAID',amount:new Prisma.Decimal('100'),currency:'NGN',settlementAmount:new Prisma.Decimal('100'),settlementCurrency:'NGN',requestSnapshot:{customerFeePolicy:PAYSTACK_LOCAL_CUSTOMER_FEE_POLICY,customerFeeAcceptedAt:at(-100).toISOString()},responseSnapshot:{providerVerificationCurrency:'NGN',providerVerificationAmount:'101',providerVerificationTransactionId:scope.transactionId,providerVerificationFeesMinor:100,providerCustomerFeeBreakdown:{outcome:'PROVEN',orderNetMinor:10000,feeMinor:100,grossMinor:10100}}};
   row={id:id(9),orderId:scope.orderId,paymentAttemptId:scope.attemptId,buyerId:scope.buyerId,trigger:'SHOPPER_CANCEL',actorId:scope.buyerId,reason:'SHOPPER_CANCELLED_IN_WINDOW',requestKey:`standard-order:${scope.orderId}:refund`,status:'SUBMITTING',leaseToken:'lease',attempts:1,submissionGeneration:0,providerRefundId:null,provider:'PAYSTACK',currency:'NGN',amount:new Prisma.Decimal('100'),capture,escrowHoldId:id(10),createdAt:now};
   const permit={id:scope.permitId,shopperId:scope.buyerId,sellerId:scope.sellerId,variantId:scope.variantId,merchant:scope.merchantId,reference:scope.reference,quoteId:id(11),checkoutSessionId:id(12),issuedAt:at(-60000),expiresAt:at(60000),revokedAt:null};
   const order={id:scope.orderId,buyerId:scope.buyerId,brandId:scope.sellerId,paymentReference:scope.reference,status:'CANCELLED',paymentStatus:'PAID',currency:'NGN',cancellationWindow:'24h',createdAt:at(-30000),totalAmount:new Prisma.Decimal('100'),unifiedCheckoutSessionId:permit.checkoutSessionId,acceptedStandardSellerTerms:{version:1,pilotPermitId:permit.id,quoteId:permit.quoteId,checkoutSessionId:permit.checkoutSessionId,paymentAttemptId:scope.attemptId,sellerId:scope.sellerId,cancellationWindow:'24h',cancellationPolicyVersion:'{"cancellation":"24h"}',returnsPolicyVersion:'{"accepted":false,"conditions":[],"method":null,"window":null}'}};
   const marker={id:scope.approverBindingId,expiresAt:at(-120000),activation:{id:id(13),activatedAt:at(-180000),factorId:id(14)},revocation:null,reauthorizationLeases:[{id:id(15),bindingId:scope.approverBindingId,originalActivationId:id(13),baseAuthVersion:1,issuedAt:at(-60000),expiresAt:at(120000),activationDeadline:at(30000),actionExpiresAt:at(30000),activation:{leaseId:id(15),authVersion:2,activatedAt:at(-30000)},revocation:null}],user:{role:'SuperAdmin',status:'ACTIVE',authVersion:2,isEmailVerified:true,mustResetPassword:false,passwordCredentialStatus:'ENABLED',password:'synthetic',securityFactors:[{id:id(14),kind:'TOTP',expiresAt:null}]}};
   markers=[];
   tx={$queryRaw:jest.fn(async (q:any)=>String(q).includes('clock_timestamp')?[{now:new Date(Date.now())}]:[]),
     order:{findUnique:jest.fn().mockResolvedValue(order),count:jest.fn().mockResolvedValue(1)},
     standardDeliveryPilotPermit:{findUnique:jest.fn().mockResolvedValue(permit)},
     paymentAttempt:{findUnique:jest.fn().mockResolvedValue({buyerId:scope.buyerId,checkoutSessionId:permit.checkoutSessionId,status:'PAID',reference:scope.reference,providerTransactionId:scope.transactionId,orderIds:[order.id]})},
     escrowHold:{findUnique:jest.fn().mockResolvedValue({id:row.escrowHoldId,status:'REFUND_PENDING',frozenAt:null,firstReleasedAt:null,secondReleasedAt:null,brandId:scope.sellerId,currency:'NGN',totalAmount:new Prisma.Decimal('100')})},
     paymentCaptureEvidence:{findMany:jest.fn().mockResolvedValue([{disposition:'APPLIED',provider:'PAYSTACK',environment:'test',paystackMerchantId:scope.merchantId,providerTransactionId:scope.transactionId,reference:scope.reference,currency:'NGN',amountMinor:10100n,createdAt:at(-30000)}])},
     standardOrderRefund:{count:jest.fn().mockResolvedValue(1)},customOrderQueueRefund:{count:jest.fn().mockResolvedValue(0)},lateCaptureRecovery:{count:jest.fn().mockResolvedValue(0)},paymentCaptureRefund:{count:jest.fn().mockResolvedValue(0)},providerRefundIdentity:{count:jest.fn().mockResolvedValue(0)},
     paymentEvent:{count:jest.fn(async()=>markers.length),findMany:jest.fn(async({where}:any)=>where.type==='STANDARD_DELIVERY_PILOT_BOUND'?[{source:'standard-delivery-pilot',processedAt:at(-30000),payload:{pilotPermitId:permit.id,quoteId:permit.quoteId,reference:permit.reference}}]:markers),create:jest.fn(async({data}:any)=>{markers.push(data);return data;})},
     user:{findUnique:jest.fn().mockResolvedValue({status:'ACTIVE',role:'SuperAdmin',authVersion:2,mustResetPassword:false,selectedSitSuperAdminBinding:marker})}};
 });
 afterEach(()=>{process.env=saved;global.fetch=oldFetch;jest.useRealTimers();});
 it('rejects default, global-on, wrong environment, actor, merchant, malformed/expired scope and noncanonical/duplicate fields',()=>{
   expect(readStandardTestRefundScope()).toEqual(scope);
   for(const patch of [{approvalDigest:'b'.repeat(64)},{ownerNonceDigest:'b'.repeat(64)},{reference:'TH-UC-other'},{ownerCommentId:'0'}])expect(readStandardTestRefundScope({...process.env,PAYSTACK_STANDARD_TEST_REFUND_SCOPE:JSON.stringify({...JSON.parse(canonicalScope),...patch})})).toBeNull();
   for(const patch of [{PAYSTACK_STANDARD_TEST_REFUND_ENABLED:'false'},{APP_ENV:'production'},{PAYSTACK_REFUND_ENABLED:'true'},{PAYSTACK_EXECUTION_SUSPENDED:'true'},{PAYSTACK_SANDBOX_ACTOR_IDS:id(99)},{PAYSTACK_MERCHANT_ID:'123457'},{PAYSTACK_STANDARD_TEST_REFUND_SCOPE:JSON.stringify({...scope,grossMinor:'10101'})},{PAYSTACK_STANDARD_TEST_REFUND_SCOPE:JSON.stringify({...scope,expiresAt:now.toISOString()})},{PAYSTACK_STANDARD_TEST_REFUND_SCOPE:'{"version":"other",'+JSON.stringify(scope).slice(1)}])expect(readStandardTestRefundScope({...process.env,...patch})).toBeNull();
 });
 it('fails closed for wrong actor, wrong capture, history, wrong epoch and mismatched monetary context',async()=>{
   await expect(prepareStandardTestRefundAdmission(tx,{...row,actorId:id(99)},'lease')).rejects.toThrow();
   await expect(prepareStandardTestRefundAdmission(tx,{...row,capture:{...capture,providerTransactionId:'502'}},'lease')).rejects.toThrow();
   tx.customOrderQueueRefund.count.mockResolvedValueOnce(1);await expect(prepareStandardTestRefundAdmission(tx,row,'lease')).rejects.toThrow();
   tx.user.findUnique.mockResolvedValueOnce({status:'ACTIVE',role:'SuperAdmin',authVersion:1});await expect(prepareStandardTestRefundAdmission(tx,row,'lease')).rejects.toThrow();
   await expect(prepareStandardTestRefundAdmission(tx,{...row,amount:new Prisma.Decimal('101')},'lease')).rejects.toThrow();
   tx.$queryRaw.mockImplementationOnce(async()=>[]).mockImplementationOnce(async()=>[{now:at(120000)}]);
   await expect(prepareStandardTestRefundAdmission(tx,row,'lease')).rejects.toThrow();
   expect(markers).toHaveLength(0);expect(fetchMock).not.toHaveBeenCalled();
 });
 it('permits precisely one net POST only after actual capture and empty history proof plus a fresh locked authorization',async()=>{
   const admission=await prepareStandardTestRefundAdmission(tx,row,'lease');expect(admission).not.toBeNull();
   const a=admission!,target={amount:new Prisma.Decimal('100'),currency:'NGN'};
   fetchMock.mockResolvedValueOnce(box({status:true,data:{id:501,reference:scope.reference,status:'success',amount:10100,currency:'NGN'}}));
   fetchMock.mockResolvedValueOnce(box({status:true,data:[],meta:{page:1,pageCount:0,total:0,skipped:0}}));
   await client.verifyCapture(capture,a);
   await expect(client.submit({...capture,sandboxSubjectId:scope.buyerId},target,'fixture',a)).rejects.toThrow();
   await authorizeStandardTestRefundPost(tx,row,a);
   fetchMock.mockResolvedValueOnce(box({status:true,data:{id:9,status:'pending',amount:10000,currency:'NGN',transaction:{id:501,reference:scope.reference}}}));
   await client.submit({...capture,sandboxSubjectId:scope.buyerId},target,'fixture',a);
   expect(JSON.parse(fetchMock.mock.calls[2][1].body).amount).toBe(10000);
   await expect(client.submit({...capture,sandboxSubjectId:scope.buyerId},target,'fixture',a)).rejects.toThrow();
   expect(fetchMock.mock.calls.filter(([,init])=>init?.method==='POST')).toHaveLength(1);
   expect(await hasStandardTestRefundAdmission(tx,scope.attemptId)).toBe(true);
   delete process.env.PAYSTACK_STANDARD_TEST_REFUND_SCOPE;await expect(prepareStandardTestRefundAdmission(tx,row,'lease')).rejects.toThrow();
 });
 it('denies near-expiry DB-ahead authorization and backward app time before any POST',async()=>{
   const a=(await prepareStandardTestRefundAdmission(tx,row,'lease'))!;
   fetchMock.mockResolvedValueOnce(box({status:true,data:{id:501,reference:scope.reference,status:'success',amount:10100,currency:'NGN'}}));
   fetchMock.mockResolvedValueOnce(box({status:true,data:[],meta:{page:1,pageCount:0,total:0,skipped:0}}));
   await client.verifyCapture(capture,a);
   jest.useFakeTimers().setSystemTime(at(30000));
   tx.$queryRaw.mockImplementationOnce(async()=>[]).mockImplementationOnce(async()=>[{now:at(55000)}]);
   await expect(authorizeStandardTestRefundPost(tx,row,a)).rejects.toThrow();
   expect(fetchMock.mock.calls.filter(([,init])=>init?.method==='POST')).toHaveLength(0);
   jest.useFakeTimers().setSystemTime(at(1000));
   await authorizeStandardTestRefundPost(tx,row,a);
   jest.useFakeTimers().setSystemTime(at(-100));
   await expect(client.submit({...capture,sandboxSubjectId:scope.buyerId},{amount:new Prisma.Decimal('100'),currency:'NGN'},'fixture',a)).rejects.toThrow();
   expect(fetchMock.mock.calls.filter(([,init])=>init?.method==='POST')).toHaveLength(0);
 });
 it('rejects uncertain provider history and forged admission, never making a POST',async()=>{
   const a=(await prepareStandardTestRefundAdmission(tx,row,'lease'))!;
   await expect(client.verifyCapture(capture,{...a})).rejects.toThrow();expect(fetchMock).not.toHaveBeenCalled();
   fetchMock.mockResolvedValueOnce(box({status:true,data:{id:501,reference:scope.reference,status:'success',amount:10100,currency:'NGN'}}));
   fetchMock.mockResolvedValueOnce(box({status:true,data:[{id:42}],meta:{page:1,pageCount:1,total:1,skipped:0}}));
   await expect(client.verifyCapture(capture,a)).rejects.toThrow();
   await authorizeStandardTestRefundPost(tx,row,a);
   await expect(client.submit({...capture,sandboxSubjectId:scope.buyerId},{amount:new Prisma.Decimal('100'),currency:'NGN'},'fixture',a)).rejects.toThrow();
   expect(fetchMock.mock.calls.filter(([,init])=>init?.method==='POST')).toHaveLength(0);
 });
});
