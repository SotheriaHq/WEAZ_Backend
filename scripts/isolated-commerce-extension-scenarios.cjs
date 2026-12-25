const assert=require('node:assert/strict');
const {randomUUID,randomBytes}=require('node:crypto');
const {TOTP,Secret}=require('otpauth');
const {CustomOrderDisputeService}=require('../src/custom-orders/custom-order-dispute.service');
const {CustomOrdersService}=require('../src/custom-orders/custom-orders.service');
const {CustomOrderAccessService}=require('../src/custom-orders/custom-order-access.service');
const {BrandPermissionService}=require('../src/brands/permissions/brand-permission.service');
const {createSecurityLease,securityRequestContext}=require('../src/auth/access/security-request-context');

module.exports=async({prisma,makeUser,access,strong,getEmailCode,record})=>{
 const names=['APP_ENV','ARU_ISOLATED_COMMERCE_RUNTIME','PAYSTACK_DEPLOYMENT','PAYSTACK_MERCHANT_ID','PAYSTACK_SECRET_KEY','PAYSTACK_SECRET','PAYSTACK_SECRET_API','PAYSTACK_TEST_SECRET_API','PAYSTACK_HISTORICAL_SECRET_KEY','PAYSTACK_HISTORICAL_MERCHANT_ID'];
 const previous=Object.fromEntries(names.map(name=>[name,process.env[name]]));
 try{
  process.env.APP_ENV='sit';process.env.ARU_ISOLATED_COMMERCE_RUNTIME='exact-commerce-api-v1';
  process.env.PAYSTACK_DEPLOYMENT='sit';process.env.PAYSTACK_MERCHANT_ID='fixture-isolated-extension';
  process.env.PAYSTACK_SECRET_KEY=['sk','test',randomBytes(20).toString('hex')].join('_');
  delete process.env.PAYSTACK_SECRET;delete process.env.PAYSTACK_SECRET_API;delete process.env.PAYSTACK_TEST_SECRET_API;
  delete process.env.PAYSTACK_HISTORICAL_SECRET_KEY;delete process.env.PAYSTACK_HISTORICAL_MERCHANT_ID;
  const buyer=await makeUser(),seller=await makeUser(),claimant=await makeUser('Admin'),approver=await makeUser('SuperAdmin');
  await prisma.user.update({where:{id:buyer.actor.id},data:{type:'REGULAR'}});
  const source=await prisma.collection.create({data:{id:randomUUID(),ownerId:seller.actor.id,title:'Synthetic extension fixture'}});
  const basis=await prisma.customFabricRuleBasis.create({data:{label:'Synthetic extension fixture',brandId:seller.brandId}});
  const config=await prisma.customOrderConfiguration.create({data:{brandId:seller.brandId,sourceType:'DESIGN',sourceId:source.id,title:'Synthetic extension fixture',fabricRuleBasisId:basis.id,baseProductionCharge:100,fabricCostPerYard:0,productionLeadDays:2,deliveryMinDays:1,deliveryMaxDays:2,deliveryScope:'LOCAL',revisionPolicy:'Fixture',returnPolicy:'Fixture',defectPolicy:'Fixture',fabricSourcingMode:'BRAND_SOURCED'}});
  const version=await prisma.customOrderConfigurationVersion.create({data:{configurationId:config.id,version:1,snapshotJson:{},createdById:seller.actor.id}});
  const id=randomUUID(), reference='fixture-extension-'+id, now=new Date();
  const order=await prisma.customOrder.create({data:{brandId:seller.brandId,buyerId:buyer.actor.id,sourceType:'DESIGN',sourceId:source.id,sourceTitleSnapshot:'Synthetic extension fixture',configurationId:config.id,configurationVersionId:version.id,status:'PENDING_BRAND_ACCEPTANCE',lane:'ACTIVE',activatedAt:now,paymentStatus:'PAID',baseProductionChargeSnapshot:100,fabricCostPerYardSnapshot:0,computedYards:0,internalPriceBreakdownJson:{},buyerPriceSummaryJson:{grandTotal:100,currency:'NGN'},measurementSnapshotJson:{},measurementConfirmedAt:now,productionLeadDaysSnapshot:2,deliveryMinDaysSnapshot:1,deliveryMaxDaysSnapshot:2,paymentReference:reference}});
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
  const service=new CustomOrdersService(prisma,{}, {enqueueNotification:fail}, {initiateRefund:fail}, {postCustomOrderImmediateRelease:fail},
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
  const claimOp={actor:claimant.actor,policy:{scope:'ADMIN',sensitivity:'SENSITIVE_READ',action:'admin.access'},method:'POST',route:claimRoute,path:'/admin/dispute-queue/'+dispute.id+'/claim',body:{},requiredAdminPermissions:['disputes.claim'],requestId:randomUUID()};
  claimOp.operationDigest=access.digest(claimOp);
  const claimRisk={actorId:claimant.actor.id,sessionId:claimant.actor.sid,authVersion:claimant.actor.authVersion,sequence:1,observedAt:Date.now(),state:'NORMAL',score:0,reasons:[]};
  try{await access.authorize(claimOp,claimRisk);}catch(error){assert.equal(error.getStatus(),428);claimOp.proof=(await strong.verify(claimant.actor,error.getResponse().challengeId,{recoveryCode:factor.recoveryCodes[0]})).actionProof;await access.authorize(claimOp,claimRisk);}
  const claimLease=createSecurityLease();
  try{await securityRequestContext.run({operation:claimOp,request:claimLease,riskObservation:claimRisk},()=>new CustomOrderDisputeService(prisma,{initiateRefund:fail},{enqueueNotification:fail}).claim(dispute.id,claimant.actor.id,id));}finally{claimLease.close();}
  state=await prisma.isolatedCommercePilot.findUniqueOrThrow({where:{id}});assert.equal(state.stage,'CLAIMED');
  assert.equal((await prisma.customOrderDispute.findUniqueOrThrow({where:{id:dispute.id}})).claimedByAdminId,claimant.actor.id);
  record('Canonical seller acceptance and extension, buyer rejection, DISPUTED status and real independently authenticated claimant commit with durable exact stages from a synthetic paid baseline on disposable PostgreSQL; no provider/refund invoked');
 }finally{for(const [name,value]of Object.entries(previous)){if(value===undefined)delete process.env[name];else process.env[name]=value;}}
};
