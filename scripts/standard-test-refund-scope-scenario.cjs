// Real disposable migrated PostgreSQL + existing loopback Paystack simulator.
// No production credentials, network or selected live identity.
const assert=require('node:assert/strict');
const {randomUUID,createHash}=require('node:crypto');
const {StoreService}=require('../src/store/store.service');
const {standardTestRefundOwnerCommitment}=require('../src/finance/standard-test-refund-admission');
const {PAYSTACK_LOCAL_CUSTOMER_FEE_POLICY}=require('../src/payment/paystack-customer-fee');
const {selectedSitSuperAdminBindingAuthSelect,selectedSitSuperAdminEffectiveDeadline}=require('../src/auth/access/selected-sit-superadmin-normal-authority');
const sha=s=>createHash('sha256').update(s).digest('hex');
module.exports=async({prisma,refunds,escrow,simulator,buyer,ownerId,brandId,paid,request,only,refundRow,posts,providerRefund,settledJournals,admin,database})=>{
 // The parent runner connects to a strictly loopback URL and creates this random DB.
 // PostgreSQL in the isolated CI container sees its private server interface, not the host's forwarding endpoint.
 assert(/^wiez_refund_integrity_[a-f0-9]{32}$/.test(database),'Disposable database name required');
 await prisma.$transaction(async tx=>{
  const [db]=await tx.$queryRawUnsafe('SELECT current_database()::text db,host(inet_server_addr()) server,inet_server_port() port,pg_backend_pid() pid');
  const {rows:[parent]}=await admin.query('SELECT host(inet_server_addr()) server,inet_server_port() port');
  assert(db.db===database&&typeof db.server==='string'&&db.server===parent.server&&Number.isInteger(db.port)&&db.port===parent.port&&Number.isInteger(db.pid)&&db.pid>0,'Exact loopback-runner server identity required');
  const activity=await admin.query('SELECT 1 FROM pg_stat_activity WHERE datname=$1 AND pid=$2 AND backend_type=\'client backend\'',[database,db.pid]);
  assert.equal(activity.rowCount,1,'Exact parent-created disposable database connection required');
 });
 const settings={APP_ENV:'sit',PAYSTACK_DEPLOYMENT:'sit',PAYSTACK_REFUND_ENABLED:'false',PAYSTACK_STANDARD_TEST_REFUND_ENABLED:'true',PAYSTACK_MERCHANT_ID:'123456',PAYSTACK_SANDBOX_ACTOR_IDS:buyer,SELECTED_SIT_SUPERADMIN_RESERVATION_ENABLED:'true',SELECTED_SIT_SUPERADMIN_BINDING_ENABLED:'true',SELECTED_SIT_SUPERADMIN_SETUP_ENABLED:'true',SELECTED_SIT_SUPERADMIN_ACTIVATION_ENABLED:'true',SELECTED_SIT_SUPERADMIN_REAUTHORIZATION_ENABLED:'true'};
 const old=Object.fromEntries([...Object.keys(settings),'PAYSTACK_STANDARD_TEST_REFUND_SCOPE'].map(k=>[k,process.env[k]]));
 let scope;
 try {
  Object.assign(process.env,settings);
  const now=Date.now(),at=ms=>new Date(now+ms),email='scoped-standard-'+randomUUID()+'@example.invalid';
  const approver=await prisma.user.create({data:{id:randomUUID(),username:'scoped-standard-'+randomUUID(),email,role:'SuperAdmin',status:'ACTIVE',isEmailVerified:true,mustResetPassword:false,passwordCredentialStatus:'ENABLED',password:'synthetic-hash-not-a-login'}});
  const reservation=await prisma.selectedSitSuperAdminReservation.create({data:{id:randomUUID(),slot:2,configuredCap:2,normalizedEmail:email,requestDigest:sha(randomUUID()),nonceDigest:sha(randomUUID()),ownerAuthorityDigest:sha(randomUUID()),deploymentActorDigest:sha(randomUUID()),issuedAt:at(-60000),expiresAt:at(3600000)}});
  const binding=await prisma.selectedSitSuperAdminBinding.create({data:{id:randomUUID(),reservationId:reservation.id,userId:approver.id,boundAt:reservation.issuedAt,expiresAt:reservation.expiresAt}});
  const cap=await prisma.selectedSitSuperAdminSetupCapability.create({data:{id:randomUUID(),bindingId:binding.id,tokenHash:sha(randomUUID()),emailDigest:sha(email),authVersion:approver.authVersion,issuedAt:reservation.issuedAt,expiresAt:at(600000),consumedAt:at(-30000)}});
  const factor=await prisma.securityFactor.create({data:{id:randomUUID(),userId:approver.id,kind:'TOTP',label:'synthetic disposable factor',createdBySessionId:cap.id,secretCiphertext:'synthetic-fixture-unused',verifiedAt:at(-30000)}});
  await prisma.selectedSitSuperAdminActivation.create({data:{id:randomUUID(),bindingId:binding.id,capabilityId:cap.id,factorId:factor.id,authVersion:approver.authVersion,activatedAt:at(-30000)}});
  const marker=await prisma.selectedSitSuperAdminBinding.findUniqueOrThrow({where:{id:binding.id},...selectedSitSuperAdminBindingAuthSelect});
  assert(selectedSitSuperAdminEffectiveDeadline(marker)>Date.now()+600000);
  await prisma.settlementPolicy.create({data:{orderType:'STANDARD_ORDER',scope:'BRAND',brandId,currency:'NGN',releaseMode:'HOLD_UNTIL_DELIVERY',upfrontReleaseEnabled:false,upfrontReleasePercent:0,isActive:true,effectiveFrom:at(-1000)}});
  const orderId=randomUUID(),attemptId=randomUUID(),permitId=randomUUID(),quoteId=randomUUID(),sessionId=randomUUID(),variantId=randomUUID(),reference='TH-UC-standard-exact-refund-'+randomUUID(),transactionId='9851234';
  const net=10000,fee=100,gross=10100;
  await prisma.checkoutSession.create({data:{id:sessionId,buyerId:buyer,status:'COMPLETED',idempotencyKey:randomUUID(),paymentMethod:'PAYSTACK',currency:'NGN',subtotal:100,grandTotal:100,expiresAt:at(600000),completedAt:at(-1000)}});
  const order=await prisma.order.create({data:{id:orderId,brandId,buyerId:buyer,customerName:'Synthetic exact standard refund',items:[],totalAmount:100,currency:'NGN',status:'PENDING',paymentStatus:'PAID',paymentReference:reference,paidAt:at(-1000),unifiedCheckoutSessionId:sessionId,cancellationWindow:'24h',acceptedStandardSellerTerms:{version:1,pilotPermitId:permitId,quoteId,checkoutSessionId:sessionId,paymentAttemptId:attemptId,sellerId:brandId,cancellationWindow:'24h',cancellationPolicyVersion:'{"cancellation":"24h"}',returnsPolicyVersion:'{"accepted":false,"conditions":[],"method":null,"window":null}'}}});
  await prisma.paymentAttempt.create({data:{id:attemptId,buyerId:buyer,checkoutSessionId:sessionId,provider:'PAYSTACK',providerMode:'test',paystackMerchantId:settings.PAYSTACK_MERCHANT_ID,paystackEnvironment:'test',paymentMethod:'PAYSTACK',status:'PAID',reference,providerTransactionId:transactionId,amount:100,currency:'NGN',settlementAmount:100,settlementCurrency:'NGN',orderIds:[orderId],subjectType:'UNIFIED_CHECKOUT',requestSnapshot:{customerFeePolicy:PAYSTACK_LOCAL_CUSTOMER_FEE_POLICY,customerFeeAcceptedAt:at(-1000).toISOString()},responseSnapshot:{providerVerificationCurrency:'NGN',providerVerificationAmount:'101',providerVerificationTransactionId:transactionId,providerVerificationFeesMinor:fee,providerCustomerFeeBreakdown:{outcome:'PROVEN',orderNetMinor:net,feeMinor:fee,grossMinor:gross}}}});
  await prisma.standardDeliveryPilotPermit.create({data:{id:permitId,shopperId:buyer,sellerId:brandId,sellerOwnerId:ownerId,variantId,issuedById:approver.id,issuedByAuthVersion:approver.authVersion,merchant:settings.PAYSTACK_MERCHANT_ID,destinationCatalog:[],issuedAt:at(-60000),expiresAt:at(600000),quoteId,checkoutSessionId:sessionId,reference}});
  await prisma.paymentEvent.create({data:{paymentAttemptId:attemptId,type:'STANDARD_DELIVERY_PILOT_BOUND',source:'standard-delivery-pilot',processedAt:at(-1000),payload:{pilotPermitId:permitId,quoteId,reference}}});
  await prisma.paymentCaptureEvidence.create({data:{paymentAttemptId:attemptId,provider:'PAYSTACK',environment:'test',paystackMerchantId:settings.PAYSTACK_MERCHANT_ID,providerTransactionId:transactionId,reference,currency:'NGN',amountMinor:BigInt(gross),disposition:'APPLIED',discoverySource:'isolated-loopback',createdAt:at(-1000)}});
  simulator.state.transactions.set(reference,{id:Number(transactionId),amount:gross,currency:'NGN'});
  await prisma.$transaction(tx=>escrow.ensureHoldsForPaidOrders(tx,[order],100,'NGN'),{timeout:20000});
  const held=await prisma.escrowHold.findUniqueOrThrow({where:{orderId}});assert.equal(held.status,'HELD');assert.equal(held.firstReleasedAt,null);
  scope={version:'aru-standard-test-refund-v1',orderId,attemptId,permitId,buyerId:buyer,sellerId:brandId,variantId,reference,transactionId,merchantId:settings.PAYSTACK_MERCHANT_ID,currency:'NGN',netMinor:String(net),feeMinor:String(fee),grossMinor:String(gross),approverId:approver.id,approverBindingId:binding.id,approverAuthVersion:approver.authVersion,ownerNonceDigest:sha(randomUUID()),ownerCommentId:'12345',approvalDigest:'',issuedAt:new Date(Date.now()-1000).toISOString(),expiresAt:new Date(Date.now()+600000).toISOString()};
  scope.approvalDigest=standardTestRefundOwnerCommitment(scope);
  process.env.PAYSTACK_STANDARD_TEST_REFUND_SCOPE=JSON.stringify(scope);
  // Canonical shopper service owns cancellation and reserve transaction; repeat
  // is read-only. Only UI response shaping is stubbed in this disposable runner.
  const store={prisma,standardOrderRefunds:refunds,getMyOrder:async()=>null};
  await StoreService.prototype.cancelMyOrder.call(store,buyer,orderId);
  await StoreService.prototype.cancelMyOrder.call(store,buyer,orderId);
  const scoped=await prisma.standardOrderRefund.findUniqueOrThrow({where:{orderId}});
  assert.equal(scoped.trigger,'SHOPPER_CANCEL');assert.equal(scoped.amount.toFixed(2),'100.00');
  assert.equal(await prisma.standardOrderRefund.count({where:{paymentAttemptId:attemptId}}),1);
  // A separate ordinary refund cannot POST even with the scoped capability.
  const other=await paid({brandId,amount:100,merchant:settings.PAYSTACK_MERCHANT_ID});
  const otherRefund=await request(other.order.id);
  await only([scoped.id,otherRefund.id]);await refunds.processPending();
  let linked=await refundRow(scoped.id);
  assert.equal(linked.status,'PROCESSING');assert.equal(posts(reference),1);assert.equal(posts(other.reference),0);
  assert.equal(providerRefund(linked.providerRefundId).amount,net);
  assert.equal(await prisma.paymentEvent.count({where:{paymentAttemptId:attemptId,type:'SIT_EXACT_STANDARD_TEST_REFUND_ADMITTED'}}),1);
  delete process.env.PAYSTACK_STANDARD_TEST_REFUND_SCOPE;process.env.PAYSTACK_STANDARD_TEST_REFUND_ENABLED='false';
  providerRefund(linked.providerRefundId).status='processed';
  await only([scoped.id]);await refunds.processPending();await refunds.processPending();
  linked=await refundRow(scoped.id);assert.equal(linked.status,'SETTLED');
  assert.equal((await prisma.order.findUniqueOrThrow({where:{id:orderId}})).paymentStatus,'REFUNDED');
  assert.equal((await prisma.escrowHold.findUniqueOrThrow({where:{orderId}})).status,'REFUNDED');
  assert.equal(await settledJournals(scoped.id),1);assert.equal(posts(reference),1);assert.equal(posts(other.reference),0);
  return 'exact TEST-only standard shopper cancellation under globally disabled refund execution: one canonical leased net POST after original gross and empty refund history proof, no other reference POST, one durable admission and settlement, no second charge/refund after scope off';
 } finally {
  for(const [key,value] of Object.entries(old)){if(value===undefined)delete process.env[key];else process.env[key]=value;}
 }
};
