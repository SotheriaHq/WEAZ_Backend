const assert=require('node:assert/strict');
const {randomUUID,randomBytes}=require('node:crypto');
const {TOTP,Secret}=require('otpauth');
const {assertIsolatedRefundPilot}=require('../src/finance/isolated-refund-profile');
const {issueIsolatedTestRefundPermit}=require('../src/finance/sit-test-fee-refund-permit');
const {CustomOrderQueueService}=require('../src/custom-orders/queue/custom-order-queue.service');
const {CustomOrderRefundService}=require('../src/custom-orders/custom-order-refund.service');
const {LedgerService}=require('../src/finance/ledger.service');
const {CustomOrderDisputeService}=require('../src/custom-orders/custom-order-dispute.service');
const {CustomOrdersService}=require('../src/custom-orders/custom-orders.service');
const {CustomOrderAccessService}=require('../src/custom-orders/custom-order-access.service');
const {BrandPermissionService}=require('../src/brands/permissions/brand-permission.service');
const {createSecurityLease,securityRequestContext}=require('../src/auth/access/security-request-context');

module.exports=async({prisma,makeUser,access,strong,getEmailCode,record})=>{
 const names=['APP_ENV','ARU_ISOLATED_COMMERCE_RUNTIME','PAYSTACK_DEPLOYMENT','PAYSTACK_MERCHANT_ID','PAYSTACK_SECRET_KEY','PAYSTACK_SECRET','PAYSTACK_SECRET_API','PAYSTACK_TEST_SECRET_API','PAYSTACK_HISTORICAL_SECRET_KEY','PAYSTACK_HISTORICAL_MERCHANT_ID','PAYSTACK_EXECUTION_SUSPENDED','PAYSTACK_REFUND_ENABLED','PAYSTACK_SANDBOX_ACTOR_IDS'];
 const previous=Object.fromEntries(names.map(name=>[name,process.env[name]]));
 try{
  process.env.APP_ENV='sit';delete process.env.ARU_ISOLATED_COMMERCE_RUNTIME;
  process.env.PAYSTACK_DEPLOYMENT='sit';process.env.PAYSTACK_MERCHANT_ID='fixture-isolated-extension';
  process.env.PAYSTACK_SECRET_KEY=['sk','test',randomBytes(20).toString('hex')].join('_');
  delete process.env.PAYSTACK_SECRET;delete process.env.PAYSTACK_SECRET_API;delete process.env.PAYSTACK_TEST_SECRET_API;
  delete process.env.PAYSTACK_HISTORICAL_SECRET_KEY;delete process.env.PAYSTACK_HISTORICAL_MERCHANT_ID;
  const buyer=await makeUser(),seller=await makeUser(),claimant=await makeUser('Admin'),approver=await makeUser('SuperAdmin');
  process.env.ARU_ISOLATED_COMMERCE_RUNTIME='exact-commerce-api-v1';
  await prisma.user.update({where:{id:buyer.actor.id},data:{type:'REGULAR'}});
  const source=await prisma.collection.create({data:{id:randomUUID(),ownerId:seller.actor.id,title:'Synthetic extension fixture'}});
  const basis=await prisma.customFabricRuleBasis.create({data:{label:'Synthetic extension fixture',brandId:seller.brandId}});
  const config=await prisma.customOrderConfiguration.create({data:{brandId:seller.brandId,sourceType:'DESIGN',sourceId:source.id,title:'Synthetic extension fixture',fabricRuleBasisId:basis.id,baseProductionCharge:100,fabricCostPerYard:0,productionLeadDays:2,deliveryMinDays:1,deliveryMaxDays:2,deliveryScope:'LOCAL',revisionPolicy:'Fixture',returnPolicy:'Fixture',defectPolicy:'Fixture',fabricSourcingMode:'BRAND_SOURCED'}});
  const version=await prisma.customOrderConfigurationVersion.create({data:{configurationId:config.id,version:1,snapshotJson:{},createdById:seller.actor.id}});
  const id=randomUUID(), reference='fixture-extension-'+id, now=new Date();
  const order=await prisma.customOrder.create({data:{brandId:seller.brandId,buyerId:buyer.actor.id,sourceType:'DESIGN',sourceId:source.id,sourceTitleSnapshot:'Synthetic extension fixture',configurationId:config.id,configurationVersionId:version.id,status:'PENDING_BRAND_ACCEPTANCE',lane:'ACTIVE',activatedAt:now,paymentStatus:'PAID',baseProductionChargeSnapshot:100,fabricCostPerYardSnapshot:0,computedYards:0,internalPriceBreakdownJson:{},buyerPriceSummaryJson:{grandTotal:100,currency:'NGN'},measurementSnapshotJson:{},measurementConfirmedAt:now,productionLeadDaysSnapshot:2,deliveryMinDaysSnapshot:1,deliveryMaxDaysSnapshot:2,paymentReference:reference}});
  const transactionId=String(Date.now())+String(Math.floor(Math.random()*1000));
  const attempt=await prisma.paymentAttempt.create({data:{buyerId:buyer.actor.id,customOrderId:order.id,provider:'PAYSTACK',providerMode:'test',paymentMethod:'PAYSTACK',status:'PAID',reference,providerTransactionId:transactionId,amount:100,currency:'NGN',settlementAmount:100,settlementCurrency:'NGN',subjectType:'CUSTOM_ORDER',paystackMerchantId:process.env.PAYSTACK_MERCHANT_ID,paystackEnvironment:'test',requestSnapshot:{customerFeePolicy:'PAYSTACK_NG_LOCAL_AUTO_PASS_V1',customerFeeAcceptedAt:now.toISOString()},responseSnapshot:{providerCustomerFeeBreakdown:{outcome:'PROVEN',orderNetMinor:10000,feeMinor:200,grossMinor:10200},providerVerificationAmount:102,providerVerificationFeesMinor:200,providerVerificationCurrency:'NGN',providerVerificationTransactionId:transactionId}}});
  await prisma.paymentCaptureEvidence.create({data:{paymentAttemptId:attempt.id,provider:'PAYSTACK',environment:'test',paystackMerchantId:process.env.PAYSTACK_MERCHANT_ID,providerTransactionId:transactionId,reference,currency:'NGN',amountMinor:10200n,disposition:'APPLIED',discoverySource:'synthetic-fixture'}});
  const ledger=new LedgerService(prisma);
  await prisma.$transaction(tx=>ledger.postCustomOrderPaymentReceived(tx,{customOrderId:order.id,totalAmount:100,currency:'NGN'}));
  const callback='https://example.invalid/payment',quote='fixture-'+id;
  await prisma.isolatedCommercePilot.create({data:{id,environment:'sit',merchantId:process.env.PAYSTACK_MERCHANT_ID,buyerId:buyer.actor.id,buyerAuthVersion:buyer.actor.authVersion,sellerOwnerId:seller.actor.id,sellerOwnerAuthVersion:seller.actor.authVersion,extensionTargetType:'PRODUCTION',extensionDays:2,claimantId:claimant.actor.id,claimantAuthVersion:claimant.actor.authVersion,approverId:approver.actor.id,approverAuthVersion:approver.actor.authVersion,configurationId:config.id,configurationVersionId:version.id,stage:'EMPTY',expiresAt:new Date(Date.now()+600000),callbackUrl:callback}});
  const move=(stage,data={})=>prisma.isolatedCommercePilot.update({where:{id},data:{...data,stage,version:{increment:1}}});
  await move('PREVIEWED',{intentId:randomUUID()});await move('BAGGED',{customSessionId:randomUUID()});
  await move('QUOTED',{quoteDigest:quote,quoteExpiresAt:new Date(Date.now()+400000),idempotencyKey:quote,netMinor:10000n});
  await prisma.isolatedCommerceCheckoutApproval.create({data:{pilotId:id,approverId:approver.actor.id,authVersion:approver.actor.authVersion,sessionId:approver.actor.sid,quoteDigest:quote,idempotencyKey:quote,netMinor:10000n,callbackUrl:callback,expiresAt:new Date(Date.now()+300000)}});
  await prisma.$transaction(async tx=>{await tx.isolatedCommerceCheckoutApproval.update({where:{pilotId:id},data:{consumedAt:new Date(),consumedRequestId:randomUUID()}});await tx.isolatedCommercePilot.update({where:{id},data:{stage:'INITIALIZING',version:{increment:1}}});});
  await move('INITIALIZED',{unifiedSessionId:randomUUID(),reference});await move('CAPTURED',{orderId:order.id,grossMinor:10200n,feeMinor:200n});
  // The paid baseline above is synthetic. Acceptance, extension and dispute are actual canonical writes.
  const fail=()=>{throw Error('Unexpected external or financial side effect in extension fixture');};
  const service=new CustomOrdersService(prisma,{}, {enqueueNotification:fail}, {initiateRefund:fail}, ledger,
    new CustomOrderAccessService(prisma,new BrandPermissionService(prisma)),{}, {getDebtSnapshot:async()=>({inDebt:false,outstanding:0})});
  const operation=async(subject,route,path,body,work)=>{
   const op={actor:subject.actor,policy:{scope:'SELF',sensitivity:'ACCOUNT',action:'account.access'},method:'POST',route,path,body,requiredAdminPermissions:[],requestId:randomUUID()};
   op.operationDigest=access.digest(op);
   const risk={actorId:subject.actor.id,sessionId:subject.actor.sid,authVersion:subject.actor.authVersion,sequence:1,observedAt:Date.now(),state:'NORMAL',score:0,reasons:[]};
   await access.authorize(op,risk);
   const lease=createSecurityLease();
   try{return await securityRequestContext.run({operation:op,request:lease,riskObservation:risk},work);}finally{lease.close();}
  };
  const prefix='/brands/'+seller.brandId+'/custom-orders/'+order.id;
  await operation(seller,'/brands/:brandId/custom-orders/:id/accept',prefix+'/accept',{},()=>service.acceptBrandOrder(seller.actor.id,seller.brandId,order.id,{},id));
  assert.equal((await prisma.customOrder.findUniqueOrThrow({where:{id:order.id}})).status,'ACCEPTED');
  assert.equal((await prisma.isolatedCommercePilot.findUniqueOrThrow({where:{id}})).stage,'BRAND_ACCEPTED');
  const request={targetType:'PRODUCTION',requestedExtraDays:2,reason:'Synthetic approved extension'};
  await operation(seller,'/brands/:brandId/custom-orders/:id/extension-requests',prefix+'/extension-requests',request,()=>service.createExtensionRequest(seller.actor.id,seller.brandId,order.id,request,id));
  let state=await prisma.isolatedCommercePilot.findUniqueOrThrow({where:{id}});
  assert.equal(state.stage,'EXTENSION_REQUESTED');assert(state.extensionRequestId);
  const extension=await prisma.customOrderExtensionRequest.findUniqueOrThrow({where:{id:state.extensionRequestId}});
  assert.equal(extension.buyerResponseStatus,'OPEN');
  const response={response:'REJECTED',note:'Synthetic refusal'};
  const buyerPath='/custom-orders/'+order.id+'/extension-requests/'+extension.id+'/respond';
  await operation(buyer,'/custom-orders/:id/extension-requests/:requestId/respond',buyerPath,response,()=>service.respondToExtension(buyer.actor.id,order.id,extension.id,response,id));
  state=await prisma.isolatedCommercePilot.findUniqueOrThrow({where:{id}});
  assert.equal(state.stage,'DISPUTE_OPEN');assert(state.disputeId);
  const current=await prisma.customOrder.findUniqueOrThrow({where:{id:order.id}});
  assert.equal(current.status,'DISPUTED');assert.equal(current.lane,'ACTIVE');
  const dispute=await prisma.customOrderDispute.findUniqueOrThrow({where:{id:state.disputeId}});
  assert.equal(dispute.reasonType,'UNREASONABLE_DELAY');assert.equal(dispute.openedById,buyer.actor.id);
  assert.equal(await prisma.customOrderQueueRefund.count({where:{customOrderId:order.id}}),0);
  await prisma.adminPermissionGrant.create({data:{id:randomUUID(),userId:claimant.actor.id,permissionCode:'disputes.claim',grantedById:approver.actor.id}});
  const enrollmentRequest=await strong.requestEnrollmentEmail(claimant.actor,'correct fixture password');
  const enrollmentApproval=await strong.confirmEnrollmentEmail(claimant.actor,enrollmentRequest.challengeId,getEmailCode());
  const setup=await strong.beginTotp(claimant.actor,'correct fixture password',enrollmentApproval.enrollmentProof);
  const factor=await strong.confirmTotp(claimant.actor,setup.factorId,new TOTP({secret:Secret.fromBase32(setup.secret),period:30,digits:6}).generate());
  const claimRoute='/admin/dispute-queue/:id/claim';
  const claimOp={actor:claimant.actor,policy:{scope:'ADMIN',sensitivity:'CRITICAL_CHANGE',action:'admin.critical-change'},method:'POST',route:claimRoute,path:'/admin/dispute-queue/'+dispute.id+'/claim',body:{},requiredAdminPermissions:['disputes.claim'],requestId:randomUUID()};
  claimOp.operationDigest=access.digest(claimOp);
  const claimRisk={actorId:claimant.actor.id,sessionId:claimant.actor.sid,authVersion:claimant.actor.authVersion,sequence:1,observedAt:Date.now(),state:'NORMAL',score:0,reasons:[]};
  try{await access.authorize(claimOp,claimRisk);}catch(error){assert.equal(error.getStatus(),428);claimOp.proof=(await strong.verify(claimant.actor,error.getResponse().challengeId,{recoveryCode:factor.recoveryCodes[0]})).actionProof;await access.authorize(claimOp,claimRisk);}
  const claimLease=createSecurityLease();
  try{await securityRequestContext.run({operation:claimOp,request:claimLease,riskObservation:claimRisk},()=>new CustomOrderDisputeService(prisma,{initiateRefund:fail},{enqueueNotification:fail}).claim(dispute.id,claimant.actor.id,id));}finally{claimLease.close();}
  state=await prisma.isolatedCommercePilot.findUniqueOrThrow({where:{id}});assert.equal(state.stage,'CLAIMED');
  assert.equal((await prisma.customOrderDispute.findUniqueOrThrow({where:{id:dispute.id}})).claimedByAdminId,claimant.actor.id);
  await prisma.adminPermissionGrant.create({data:{id:randomUUID(),userId:claimant.actor.id,permissionCode:'disputes.refund',grantedById:approver.actor.id}});
  process.env.PAYSTACK_EXECUTION_SUSPENDED='false';process.env.PAYSTACK_REFUND_ENABLED='true';process.env.PAYSTACK_SANDBOX_ACTOR_IDS=buyer.actor.id;
  const ownerEnrollment=await strong.requestEnrollmentEmail(approver.actor,'correct fixture password');
  const ownerApproval=await strong.confirmEnrollmentEmail(approver.actor,ownerEnrollment.challengeId,getEmailCode());
  const ownerSetup=await strong.beginTotp(approver.actor,'correct fixture password',ownerApproval.enrollmentProof);
  const ownerFactor=await strong.confirmTotp(approver.actor,ownerSetup.factorId,new TOTP({secret:Secret.fromBase32(ownerSetup.secret),period:30,digits:6}).generate());
  const permitRequest={reference,disputeId:dispute.id,netMinor:'10000',grossMinor:'10200',reason:'Synthetic mock-capture permit fixture only'};
  const permitOp={actor:approver.actor,policy:{scope:'ADMIN',sensitivity:'CRITICAL_CHANGE',action:'admin.critical-change'},method:'POST',route:'/admin/custom-order-queue/orders/:id/test-fee-refund-permit',path:'/admin/custom-order-queue/orders/'+order.id+'/test-fee-refund-permit',body:permitRequest,requiredAdminPermissions:['disputes.refund'],requiredRoles:['SuperAdmin'],requestId:randomUUID()};
  permitOp.operationDigest=access.digest(permitOp);
  const ownerRisk={actorId:approver.actor.id,sessionId:approver.actor.sid,authVersion:approver.actor.authVersion,sequence:1,observedAt:Date.now(),state:'NORMAL',score:0,reasons:[]};
  let ownerChallenge;try{await access.authorize(permitOp,ownerRisk);assert.fail('Permit must require real action proof');}catch(error){assert.equal(error.getStatus(),428);ownerChallenge=error.getResponse().challengeId;}
  permitOp.proof=(await strong.verify(approver.actor,ownerChallenge,{recoveryCode:ownerFactor.recoveryCodes[0]})).actionProof;
  await access.authorize(permitOp,ownerRisk);
  const permitLease=createSecurityLease();let permit;
  try{permit=await securityRequestContext.run({operation:permitOp,request:permitLease,riskObservation:ownerRisk},()=>issueIsolatedTestRefundPermit(prisma,id,order.id,approver.actor.id,permitRequest));}finally{permitLease.close();}
  state=await prisma.isolatedCommercePilot.findUniqueOrThrow({where:{id}});assert.equal(state.stage,'PERMIT_ISSUED');assert.equal(state.permitId,permit.id);
  assert((await prisma.securityStepUpChallenge.findUniqueOrThrow({where:{id:ownerChallenge}})).usedAt);
  assert.equal((await prisma.paystackTestRefundPermit.findUniqueOrThrow({where:{id:permit.id}})).consumedAt,null);
  assert.equal(await prisma.customOrderQueueRefund.count({where:{customOrderId:order.id}}),0);
  await prisma.adminPermissionGrant.create({data:{id:randomUUID(),userId:claimant.actor.id,permissionCode:'disputes.resolve',grantedById:approver.actor.id}});
  const resolveRoute='/admin/dispute-queue/:id/test-fee-refund-resolution';
  const resolveOp={actor:claimant.actor,policy:{scope:'ADMIN',sensitivity:'CRITICAL_CHANGE',action:'admin.critical-change'},method:'POST',route:resolveRoute,path:'/admin/dispute-queue/'+dispute.id+'/test-fee-refund-resolution',body:{permitId:permit.id},requiredAdminPermissions:['disputes.resolve','disputes.refund'],requestId:randomUUID()};
  resolveOp.operationDigest=access.digest(resolveOp);
  let resolveChallenge;try{await access.authorize(resolveOp,{...claimRisk,observedAt:Date.now()});assert.fail('Resolution requires exact new proof');}catch(error){assert.equal(error.getStatus(),428);resolveChallenge=error.getResponse().challengeId;}
  resolveOp.proof=(await strong.verify(claimant.actor,resolveChallenge,{recoveryCode:factor.recoveryCodes[1]})).actionProof;
  const resolveRisk={...claimRisk,observedAt:Date.now()};await access.authorize(resolveOp,resolveRisk);
  const resolveLease=createSecurityLease();
  const queue=new CustomOrderQueueService(prisma,new BrandPermissionService(prisma),{},ledger);
  const refundService=new CustomOrderRefundService(queue);
  try{await securityRequestContext.run({operation:resolveOp,request:resolveLease,riskObservation:resolveRisk},()=>new CustomOrderDisputeService(prisma,refundService,{enqueueNotification:fail}).resolveExactTestRefund(dispute.id,claimant.actor.id,permit.id,id));}finally{resolveLease.close();}
  state=await prisma.isolatedCommercePilot.findUniqueOrThrow({where:{id}});assert.equal(state.stage,'HANDOFF');assert(state.refundId);
  const pendingRefund=await prisma.customOrderQueueRefund.findUniqueOrThrow({where:{id:state.refundId}});
  assert.equal(pendingRefund.status,'REQUESTED');assert.equal(Number(pendingRefund.amount),100);assert.equal(pendingRefund.providerRefundId,null);
  assert.equal((await prisma.customOrderDispute.findUniqueOrThrow({where:{id:dispute.id}})).resolution,'CANCEL_AND_REFUND');
  assert((await prisma.securityStepUpChallenge.findUniqueOrThrow({where:{id:resolveChallenge}})).usedAt);
  assert.equal((await prisma.paystackTestRefundPermit.findUniqueOrThrow({where:{id:permit.id}})).consumedAt,null);
  assert.equal(await prisma.customOrderQueueRefund.count({where:{customOrderId:order.id}}),1);
  const workerScope={pilotId:id,stage:'SUBMIT',merchantId:state.merchantId,buyerId:buyer.actor.id,orderId:order.id,refundId:state.refundId,permitId:permit.id,reference,netMinor:10000n,grossMinor:10200n,providerRefundId:null};
  assert.doesNotThrow(()=>assertIsolatedRefundPilot(workerScope,state,new Date()));
  assert.throws(()=>assertIsolatedRefundPilot({...workerScope,refundId:randomUUID()},state,new Date()));
  record('Canonical seller acceptance and extension, buyer rejection, DISPUTED status and real independently authenticated claimant and strict owner permit commit (mock capture evidence) with durable exact stages from a synthetic paid baseline on disposable PostgreSQL; one exact net refund queued; no provider invoked');
 }finally{for(const [name,value]of Object.entries(previous)){if(value===undefined)delete process.env[name];else process.env[name]=value;}}
};
