const assert=require('node:assert/strict');
const {randomUUID,createHash}=require('node:crypto');
const {PasswordService}=require('../src/auth/helper/password.service');
const {LoginLockoutService}=require('../src/auth/helper/login-lockout.service');
const {StrongAuthenticationService}=require('../src/auth/access/strong-authentication.service');
const {PrivatePasswordVerifier}=require('../src/auth/access/private-commerce-password-proof');
const {PrivateCommerceLoginService}=require('../src/finance/isolated-commerce-private-login');
const {verifyPrivateSessionBinding}=require('../src/auth/access/private-commerce-session-authority');
const {resolveCurrentPrincipal}=require('../src/auth/access/current-principal');
const {JwtService}=require('@nestjs/jwt');
const {approveRestrictedCredentialBinding,readRestrictedRefundAuthority,restrictedCredentialScopeDigest,readRestrictedCheckoutAuthority,assertRestrictedCheckoutWritePreflight}=require('../src/finance/isolated-restricted-credential-authority');
const {TOTP,Secret}=require('otpauth');
const {withSecurityTransaction}=require('../src/auth/access/transactional-enforcement');
const {createSecurityLease,securityRequestContext}=require('../src/auth/access/security-request-context');
const {issuePrivateCommerceAdmission,requireCurrentIssuedPilot,revalidatePrivateIssuerAdmission}=require('../src/finance/isolated-commerce-private-scope');
const {classifyAdaptiveAction}=require('../src/auth/access/adaptive-action-policy');
module.exports=async({prisma,makeUser,access,config,tokenService,request,response,email,getEmailCode,record})=>{
 const names=['APP_ENV','ARU_ISOLATED_COMMERCE_RUNTIME','ARU_ISOLATED_COMMERCE_PROVIDER_STAGE','LOGIN_LOCKOUT_ENABLED','ARU_ISOLATED_REFUND_RUNTIME','ARU_ISOLATED_REFUND_STAGE','PAYSTACK_DEPLOYMENT','PAYSTACK_MERCHANT_ID','PAYSTACK_SECRET_KEY','PAYSTACK_SECRET','PAYSTACK_SECRET_API','PAYSTACK_TEST_SECRET_API','PAYSTACK_HISTORICAL_SECRET_KEY','PAYSTACK_HISTORICAL_MERCHANT_ID','ARU_RESTRICTED_TEST_CHECKOUT_KEY','ARU_RESTRICTED_TEST_VERIFY_KEY','ARU_RESTRICTED_TEST_REFUND_KEY'];
 const saved=Object.fromEntries(names.map(key=>[key,process.env[key]]));
 try {
  process.env.APP_ENV='sit';delete process.env.ARU_ISOLATED_COMMERCE_RUNTIME;process.env.LOGIN_LOCKOUT_ENABLED='true';
  const buyer=await makeUser(),seller=await makeUser(),claimant=await makeUser('SuperAdmin'),owner=await makeUser('SuperAdmin');
  const passwordService=new PasswordService(),password='synthetic-private-fixture-password';
  const hash=await passwordService.hashPassword(password);
  await prisma.user.updateMany({where:{id:{in:[buyer.actor.id,seller.actor.id,claimant.actor.id,owner.actor.id]}},data:{password:hash}});
  const strong=new StrongAuthenticationService(prisma,config,passwordService,email);
  await prisma.user.update({where:{id:buyer.actor.id},data:{type:'REGULAR'}});
  const source=await prisma.collection.create({data:{id:randomUUID(),ownerId:seller.actor.id,title:'Synthetic issuer fixture'}});
  const basis=await prisma.customFabricRuleBasis.create({data:{label:'Synthetic issuer fixture',brandId:seller.brandId}});
  const commerceConfiguration=await prisma.customOrderConfiguration.create({data:{brandId:seller.brandId,sourceType:'DESIGN',sourceId:source.id,title:'Synthetic issuer fixture',fabricRuleBasisId:basis.id,
    baseProductionCharge:100,fabricCostPerYard:0,productionLeadDays:2,deliveryMinDays:1,deliveryMaxDays:2,deliveryScope:'LOCAL',revisionPolicy:'Fixture',returnPolicy:'Fixture',defectPolicy:'Fixture',fabricSourcingMode:'BRAND_SOURCED'}});
  const version=await prisma.customOrderConfigurationVersion.create({data:{configurationId:commerceConfiguration.id,version:1,snapshotJson:{},createdById:seller.actor.id}});
  const row=await prisma.isolatedCommercePilot.create({data:{id:randomUUID(),environment:'sit',merchantId:'fixture-private-issuer',buyerId:buyer.actor.id,buyerAuthVersion:buyer.actor.authVersion,
    sellerOwnerId:seller.actor.id,sellerOwnerAuthVersion:seller.actor.authVersion,extensionTargetType:'PRODUCTION',extensionDays:2,
    claimantId:claimant.actor.id,claimantAuthVersion:claimant.actor.authVersion,approverId:owner.actor.id,approverAuthVersion:owner.actor.authVersion,
    configurationId:commerceConfiguration.id,configurationVersionId:version.id,stage:'EMPTY',expiresAt:new Date(Date.now()+600000),callbackUrl:'https://example.invalid/payment'}});
  const manifest={pilotId:row.id,buyerId:row.buyerId,approverId:row.approverId,merchantId:row.merchantId,run:'a'.repeat(24),providerStage:'CONTROL'};
  const enrolled=async(person)=>{
   const request=await strong.requestEnrollmentEmail(person.actor,password);
   const proof=await strong.confirmEnrollmentEmail(person.actor,request.challengeId,getEmailCode());
   const setup=await strong.beginTotp(person.actor,password,proof.enrollmentProof);
   const confirmed=await strong.confirmTotp(person.actor,setup.factorId,new TOTP({secret:Secret.fromBase32(setup.secret),period:30,digits:6}).generate());
   return {factorId:setup.factorId,recoveryCodes:confirmed.recoveryCodes};
  };
  const claimantMfa=await enrolled(claimant),ownerMfa=await enrolled(owner);
  await prisma.refreshToken.deleteMany({where:{userId:{in:[buyer.actor.id,seller.actor.id,claimant.actor.id,owner.actor.id]}}});
  process.env.ARU_ISOLATED_COMMERCE_RUNTIME='exact-commerce-api-v1';process.env.ARU_ISOLATED_COMMERCE_PROVIDER_STAGE='CONTROL';
  const lockout=new LoginLockoutService(prisma),privateLogin=new PrivateCommerceLoginService(new PrivatePasswordVerifier(prisma,passwordService,lockout),tokenService,lockout);
  const actorEmail=async(person)=>(await prisma.user.findUniqueOrThrow({where:{id:person.actor.id},select:{email:true}})).email;
  await assert.rejects(()=>privateLogin.login(manifest,{email:buyer.user.email,password:'wrong-synthetic-password'},request(),response()));
  assert.equal((await prisma.user.findUniqueOrThrow({where:{id:buyer.actor.id}})).failedLoginAttempts,1);
  const jwt=new JwtService();
  for(const person of [buyer,seller,claimant,owner]){
    const result=await privateLogin.login(manifest,{email:await actorEmail(person),password},request(),response());
    assert(result.refreshToken);
    person.actor.sid=result.refreshToken.split('.')[0];
    person.privateTokens=result;
    const claims=jwt.verify(result.accessToken,{secret:config.get('JWT_ACCESS_SECRET')});
    assert.equal((await resolveCurrentPrincipal(prisma,claims)).id,person.actor.id);
    assert.equal((await verifyPrivateSessionBinding(prisma,manifest,person.actor.id,person.actor.sid,person.actor.authVersion)).sessionId,person.actor.sid);
    assert.equal((await prisma.refreshToken.findUniqueOrThrow({where:{id:person.actor.sid}})).expiresAt.getTime(),row.expiresAt.getTime());
  }
  assert.equal((await prisma.user.findUniqueOrThrow({where:{id:buyer.actor.id}})).failedLoginAttempts,0);
  await assert.rejects(()=>privateLogin.login(manifest,{email:buyer.user.email,password},request(),response()));
  const refresh=await tokenService.refreshToken(buyer.privateTokens.refreshToken,request(),response(),manifest);
  assert.equal(refresh.refreshToken.split('.')[0],buyer.actor.sid);
  buyer.privateTokens=refresh;
  await assert.rejects(()=>tokenService.refreshToken(refresh.refreshToken,request(),response()));
  await assert.rejects(()=>verifyPrivateSessionBinding(prisma,{...manifest,pilotId:randomUUID()},buyer.actor.id,buyer.actor.sid,buyer.actor.authVersion));
  const risk=person=>({actorId:person.actor.id,sessionId:person.actor.sid,authVersion:person.actor.authVersion,sequence:1,observedAt:Date.now(),state:'NORMAL',score:0,reasons:[]});
  const operation=(person,route,path,body,permissions=[],roles=undefined)=>{
   const raw={actor:person.actor,policy:classifyAdaptiveAction('POST',route,{},{enrolledMfa:true,actorRole:person.actor.role,adminPermissions:permissions,requiredRoles:roles}),
    method:'POST',route,path,body,requiredAdminPermissions:permissions,requiredRoles:roles,privateCommerce:true};
   return {...raw,requestId:randomUUID(),operationDigest:access.digest(raw)};
  };
  const run=(person,op,work)=>{const lease=createSecurityLease();return securityRequestContext.run({operation:op,request:lease,riskObservation:risk(person)},work).finally(()=>lease.close());};
  const buyerRoute='/custom-orders/price-preview',buyerOp=operation(buyer,buyerRoute,buyerRoute,{});
  const buyerRead=()=>run(buyer,buyerOp,()=>prisma.$transaction(tx=>requireCurrentIssuedPilot(tx,manifest,buyer.actor.id,buyerRoute)));
  await access.authorize(buyerOp,risk(buyer));
  await assert.rejects(buyerRead);
  const body={approved:true,pilotId:row.id,merchantId:row.merchantId,buyerId:row.buyerId,buyerAuthVersion:row.buyerAuthVersion,
    sellerOwnerId:row.sellerOwnerId,sellerOwnerAuthVersion:row.sellerOwnerAuthVersion,claimantId:row.claimantId,claimantAuthVersion:row.claimantAuthVersion,
    approverId:row.approverId,approverAuthVersion:row.approverAuthVersion,configurationId:row.configurationId,configurationVersionId:row.configurationVersionId,
    extensionTargetType:row.extensionTargetType,extensionDays:row.extensionDays,callbackUrl:row.callbackUrl,expiresAt:row.expiresAt.toISOString()};
  const route='/admin/isolated-commerce/:id/issuer-admission',op=operation(owner,route,'/admin/isolated-commerce/'+row.id+'/issuer-admission',body,['disputes.refund'],['SuperAdmin']);
  assert.equal(op.policy.sensitivity,'CRITICAL_CHANGE');
  const issue=(value=manifest)=>run(owner,op,()=>withSecurityTransaction(prisma,tx=>issuePrivateCommerceAdmission(tx,value)));
  await assert.rejects(issue);
  let challenge;try{await access.authorize(op,risk(owner));assert.fail('Genuine isolated issuer proof required');}catch(error){assert.equal(error.getStatus(),428);challenge=error.getResponse().challengeId;}
  op.proof=(await strong.verify(owner.actor,challenge,{recoveryCode:ownerMfa.recoveryCodes[0]})).actionProof;
  await access.authorize(op,risk(owner));
  await assert.rejects(()=>issue({...manifest,approverId:claimant.actor.id}));
  await assert.rejects(()=>issue({...manifest,merchantId:'wrong'}));
  assert.equal(await prisma.isolatedCommerceIssuerAdmission.count({where:{pilotId:row.id}}),0);
  const result=await issue();assert.equal(result.pilotId,row.id);
  assert.equal(Object.keys(result).sort().join(','),'expiresAt,pilotId');
  assert.equal(await buyerRead(),row.id);
  await assert.rejects(issue);
  await assert.rejects(()=>prisma.isolatedCommerceIssuerAdmission.update({where:{pilotId:row.id},data:{claimantSessionId:randomUUID()}}));
  const wrongOp=operation(seller,buyerRoute,buyerRoute,{});
  await assert.rejects(()=>run(seller,wrongOp,()=>prisma.$transaction(tx=>requireCurrentIssuedPilot(tx,manifest,seller.actor.id,buyerRoute))));
  const wrongStage=operation(buyer,'/payment/initialize-unified','/payment/initialize-unified',{});
  await assert.rejects(()=>run(buyer,wrongStage,()=>prisma.$transaction(tx=>requireCurrentIssuedPilot(tx,manifest,buyer.actor.id,wrongStage.route))));
  assert.equal(await prisma.paymentAttempt.count({where:{buyerId:buyer.actor.id}}),0);
  assert.equal((await prisma.isolatedCommercePilot.findUniqueOrThrow({where:{id:row.id}})).stage,'EMPTY');
  const move=(stage,data={})=>prisma.isolatedCommercePilot.update({where:{id:row.id},data:{stage,version:{increment:1},...data}});
  const quote='fixture-issuer-'+row.id;
  const intent=await prisma.customOrderCheckoutIntent.create({data:{buyerId:buyer.actor.id,configurationId:commerceConfiguration.id,configurationVersionId:version.id,
    previewHash:randomUUID(),requestSnapshotJson:{},buyerPriceSummaryJson:{grandTotal:100,currency:'NGN'},expiresAt:new Date(Date.now()+300000)}});
  await move('PREVIEWED',{intentId:intent.id});await move('BAGGED',{customSessionId:randomUUID()});
  const quoted=await move('QUOTED',{quoteDigest:quote,quoteExpiresAt:new Date(Date.now()+180000),idempotencyKey:quote,netMinor:10000n});
  const writeKey=['rk','test','w'.repeat(40)].join('_'),readKey=['rk','test','r'.repeat(40)].join('_');
  const credentialRoute='/admin/isolated-commerce/:id/provider-credential-approval';
  const approveCheckoutCredential=async(pilot,stage,key,code)=>{
    const body={approved:true,pilotId:row.id,stage,merchantId:row.merchantId,integrationId:'42',
      credentialSha256:createHash('sha256').update(key).digest('hex'),scopes:[stage==='CHECKOUT'?'transactions:write':'transactions:read'],
      scopeDigest:restrictedCredentialScopeDigest(pilot,stage),expiresAt:new Date(Date.now()+300000).toISOString(),approvedUntil:new Date(Date.now()+180000).toISOString()};
    const creditOp=operation(owner,credentialRoute,'/admin/isolated-commerce/'+row.id+'/provider-credential-approval',body,['disputes.refund'],['SuperAdmin']);
    let challenge;
    try{await access.authorize(creditOp,risk(owner));assert.fail('Exact Checkout key approval required');}
    catch(error){assert.equal(error.getStatus(),428);challenge=error.getResponse().challengeId;}
    creditOp.proof=(await strong.verify(owner.actor,challenge,{recoveryCode:code})).actionProof;
    await access.authorize(creditOp,risk(owner));
    return run(owner,creditOp,()=>withSecurityTransaction(prisma,tx=>approveRestrictedCredentialBinding(tx,manifest)));
  };
  await approveCheckoutCredential(quoted,'CHECKOUT',writeKey,ownerMfa.recoveryCodes[1]);
  for(const name of ['PAYSTACK_SECRET_KEY','PAYSTACK_SECRET','PAYSTACK_SECRET_API','PAYSTACK_TEST_SECRET_API','PAYSTACK_HISTORICAL_SECRET_KEY','PAYSTACK_HISTORICAL_MERCHANT_ID','ARU_RESTRICTED_TEST_REFUND_KEY','ARU_RESTRICTED_TEST_VERIFY_KEY'])delete process.env[name];
  process.env.PAYSTACK_DEPLOYMENT='sit';process.env.PAYSTACK_MERCHANT_ID=row.merchantId;
  process.env.ARU_ISOLATED_COMMERCE_PROVIDER_STAGE='CHECKOUT_WRITE';process.env.ARU_RESTRICTED_TEST_CHECKOUT_KEY=writeKey;
  const writeManifest={...manifest,providerStage:'CHECKOUT_WRITE'};
  const initRoute='/payment/initialize-unified',initOp=operation(buyer,initRoute,initRoute,{});
  await access.authorize(initOp,risk(buyer));
  await run(buyer,initOp,()=>prisma.$transaction(tx=>assertRestrictedCheckoutWritePreflight(tx,quoted,writeManifest)));
  await prisma.isolatedCommerceCheckoutApproval.create({data:{pilotId:row.id,approverId:owner.actor.id,authVersion:owner.actor.authVersion,
    sessionId:owner.actor.sid,quoteDigest:quote,idempotencyKey:quote,netMinor:10000n,callbackUrl:row.callbackUrl,expiresAt:new Date(Date.now()+120000)}});
  await prisma.$transaction(async tx=>{await tx.isolatedCommerceCheckoutApproval.update({where:{pilotId:row.id},data:{consumedAt:new Date(),consumedRequestId:randomUUID()}});
    await tx.isolatedCommercePilot.update({where:{id:row.id},data:{stage:'INITIALIZING',version:{increment:1}}});});
  const checkout=await prisma.checkoutSession.create({data:{buyerId:buyer.actor.id,idempotencyKey:quote,paymentMethod:'PAYSTACK',currency:'NGN',
    subtotal:100,grandTotal:100,expiresAt:new Date(Date.now()+300000)}});
  const initialized=await move('INITIALIZED',{reference:'fixture-'+row.id,unifiedSessionId:checkout.id});
  const attempt=await prisma.paymentAttempt.create({data:{buyerId:buyer.actor.id,provider:'PAYSTACK',providerMode:'test',paymentMethod:'PAYSTACK',status:'PROCESSING',
    reference:initialized.reference,amount:100,currency:'NGN',settlementAmount:100,settlementCurrency:'NGN',checkoutSessionId:checkout.id,checkoutIntentId:intent.id,
    callbackUrl:row.callbackUrl,subjectType:'UNIFIED_CHECKOUT',paystackMerchantId:row.merchantId,paystackEnvironment:'test'}});
  const savedBuyer=await prisma.user.findUniqueOrThrow({where:{id:buyer.actor.id},select:{email:true}});
  const providerRequest={buyerId:buyer.actor.id,currency:'NGN',netMinor:10000n,email:savedBuyer.email,callbackUrl:row.callbackUrl};
  const initRead=(value=providerRequest)=>run(buyer,initOp,()=>prisma.$transaction(tx=>readRestrictedCheckoutAuthority(tx,writeManifest,initialized.reference,'initialize',value)));
  await assert.rejects(()=>initRead({...providerRequest,netMinor:10001n}));
  const write=await initRead();assert.equal(write.binding.stage,'CHECKOUT');assert.equal(write.expected.netMinor,10000n);
  await assert.rejects(initRead);
  assert.equal(await prisma.paymentEvent.count({where:{paymentAttemptId:attempt.id,type:'ISOLATED_RESTRICTED_CHECKOUT_DISPATCH_AUTHORIZED'}}),1);
  const local=await prisma.isolatedCommerceLocalEvent.findMany({where:{pilotId:row.id,kind:'PAYMENT_RESERVED'}});
  assert.equal(local.length,1);assert.equal(local[0].recipientId,buyer.actor.id);assert.equal(local[0].targetId,initialized.reference);
  await assert.rejects(()=>prisma.isolatedCommerceLocalEvent.create({data:{pilotId:row.id,recipientId:randomUUID(),kind:'PAYMENT_RESERVED',targetId:initialized.reference}}));
  await assert.rejects(()=>prisma.isolatedCommerceLocalEvent.delete({where:{id:local[0].id}}));
  delete process.env.ARU_RESTRICTED_TEST_CHECKOUT_KEY;process.env.ARU_ISOLATED_COMMERCE_PROVIDER_STAGE='CONTROL';
  await approveCheckoutCredential(initialized,'CHECKOUT_VERIFY',readKey,ownerMfa.recoveryCodes[2]);
  process.env.ARU_ISOLATED_COMMERCE_PROVIDER_STAGE='CHECKOUT_READ';process.env.ARU_RESTRICTED_TEST_VERIFY_KEY=readKey;
  const readManifest={...manifest,providerStage:'CHECKOUT_READ'},verifyRoute='/payment/verify',verifyOp=operation(buyer,verifyRoute,verifyRoute,{});
  await access.authorize(verifyOp,risk(buyer));
  const verifyRead=(ref=initialized.reference,value=providerRequest)=>run(buyer,verifyOp,()=>prisma.$transaction(tx=>readRestrictedCheckoutAuthority(tx,readManifest,ref,'verify',value)));
  const read=await verifyRead();assert.equal(read.binding.stage,'CHECKOUT_VERIFY');assert.notEqual(read.binding.credentialSha256,write.binding.credentialSha256);
  await assert.rejects(()=>verifyRead('wrong-reference'));
  await assert.rejects(()=>verifyRead(initialized.reference,{...providerRequest,netMinor:10001n}));
  process.env.ARU_RESTRICTED_TEST_CHECKOUT_KEY=writeKey;await assert.rejects(verifyRead);delete process.env.ARU_RESTRICTED_TEST_CHECKOUT_KEY;
  delete process.env.ARU_RESTRICTED_TEST_VERIFY_KEY;process.env.ARU_ISOLATED_COMMERCE_PROVIDER_STAGE='CONTROL';
  await prisma.paymentAttempt.update({where:{id:attempt.id},data:{providerTransactionId:'1000',status:'PAID'}});
  await move('CAPTURED',{orderId:randomUUID(),grossMinor:10200n,feeMinor:200n});await move('BRAND_ACCEPTED');
  await move('EXTENSION_REQUESTED',{extensionRequestId:randomUUID()});await move('DISPUTE_OPEN',{disputeId:randomUUID()});
  await move('CLAIMED');await move('PERMIT_ISSUED',{permitId:randomUUID()});const handoff=await move('HANDOFF',{refundId:randomUUID()});
  const key=['rk','test','z'.repeat(40)].join('_');
  const stage='REFUND_SUBMIT',credentialBody={approved:true,pilotId:row.id,stage,merchantId:row.merchantId,integrationId:'42',
    credentialSha256:createHash('sha256').update(key).digest('hex'),scopes:['transactions:read','disputes_refunds:write'],
    scopeDigest:restrictedCredentialScopeDigest(handoff,stage),
    expiresAt:new Date(Date.now()+300000).toISOString(),approvedUntil:new Date(Date.now()+180000).toISOString()};
  const credentialOp=operation(owner,credentialRoute,'/admin/isolated-commerce/'+row.id+'/provider-credential-approval',credentialBody,['disputes.refund'],['SuperAdmin']);
  assert.equal(credentialOp.policy.sensitivity,'CRITICAL_CHANGE');
  let credentialChallenge;
  try{await access.authorize(credentialOp,risk(owner));assert.fail('Exact restricted credential approval required');}
  catch(error){assert.equal(error.getStatus(),428);credentialChallenge=error.getResponse().challengeId;}
  credentialOp.proof=(await strong.verify(owner.actor,credentialChallenge,{recoveryCode:ownerMfa.recoveryCodes[3]})).actionProof;
  await access.authorize(credentialOp,risk(owner));
  const approved=await run(owner,credentialOp,()=>withSecurityTransaction(prisma,tx=>approveRestrictedCredentialBinding(tx,manifest)));
  assert.equal(approved.stage,stage);
  assert.equal(Object.keys(approved).sort().join(','),'approvedUntil,pilotId,stage');
  await assert.rejects(()=>run(owner,credentialOp,()=>withSecurityTransaction(prisma,tx=>approveRestrictedCredentialBinding(tx,manifest))));
  for(const name of ['PAYSTACK_SECRET_KEY','PAYSTACK_SECRET','PAYSTACK_SECRET_API','PAYSTACK_TEST_SECRET_API','PAYSTACK_HISTORICAL_SECRET_KEY','PAYSTACK_HISTORICAL_MERCHANT_ID','ARU_RESTRICTED_TEST_CHECKOUT_KEY'])delete process.env[name];
  process.env.PAYSTACK_DEPLOYMENT='sit';process.env.PAYSTACK_MERCHANT_ID=row.merchantId;
  delete process.env.ARU_ISOLATED_COMMERCE_RUNTIME;process.env.ARU_ISOLATED_REFUND_RUNTIME='exact-refund-worker-v1';
  process.env.ARU_ISOLATED_REFUND_STAGE='SUBMIT';process.env.ARU_RESTRICTED_TEST_REFUND_KEY=key;
  const workerScope={pilotId:row.id,stage:'SUBMIT',merchantId:row.merchantId,buyerId:buyer.actor.id,orderId:handoff.orderId,refundId:handoff.refundId,
    permitId:handoff.permitId,reference:handoff.reference,netMinor:10000n,grossMinor:10200n,providerRefundId:null};
  const credentialRead=()=>prisma.$transaction(tx=>readRestrictedRefundAuthority(tx,workerScope));
  const bound=await credentialRead();
  assert.equal(bound.expected.transactionId,'1000');assert.equal(bound.expected.netMinor,10000n);
  assert.equal(bound.binding.credentialSha256,credentialBody.credentialSha256);
  await assert.rejects(()=>prisma.$transaction(tx=>readRestrictedRefundAuthority(tx,workerScope,'post')));
  await assert.rejects(()=>prisma.isolatedCommerceRestrictedCredential.update({where:{pilotId_stage:{pilotId:row.id,stage}},data:{credentialSha256:'a'.repeat(64)}}));
  process.env.ARU_RESTRICTED_TEST_REFUND_KEY=['rk','test','a'.repeat(40)].join('_');
  await assert.rejects(credentialRead);
  process.env.ARU_RESTRICTED_TEST_REFUND_KEY=key;
  const workerCheck=()=>prisma.$transaction(tx=>revalidatePrivateIssuerAdmission(tx,handoff,manifest,claimant.actor.id,'worker'));
  assert.equal((await workerCheck()).issuer.sessionId,owner.actor.sid);
  await assert.rejects(()=>prisma.$transaction(tx=>revalidatePrivateIssuerAdmission(tx,handoff,{...manifest,merchantId:'wrong'},claimant.actor.id,'worker')));
  await prisma.securityFactor.update({where:{id:claimantMfa.factorId},data:{revokedAt:new Date()}});
  await assert.rejects(workerCheck);
  await assert.rejects(credentialRead);
  assert.equal(await prisma.paymentAttempt.count({where:{buyerId:buyer.actor.id}}),1);
  delete process.env.ARU_ISOLATED_REFUND_RUNTIME;process.env.ARU_ISOLATED_COMMERCE_RUNTIME='exact-commerce-api-v1';process.env.ARU_ISOLATED_COMMERCE_PROVIDER_STAGE='CONTROL';
  await tokenService.revokeCurrentSession(buyer.actor.id,buyer.actor.sid);
  await assert.rejects(()=>tokenService.refreshToken(buyer.privateTokens.refreshToken,request(),response(),manifest));
  await assert.rejects(()=>verifyPrivateSessionBinding(prisma,manifest,buyer.actor.id,buyer.actor.sid,buyer.actor.authVersion));
  record('Private custom commerce actual canonical password lockout, exact bound mint/refresh/revocation and independent mailbox-factor enrolled owner and claimant, exact consumed proof, persisted session binding and actor/stage denial, synthetic HANDOFF worker revalidates genuine issuer/claimant admission and actual separated Checkout write/read credential approvals, one dispatch authorization, immutable fingerprint and wrong-key/factor revocation denial; no provider action');
 }finally{
  for(const [key,value] of Object.entries(saved)){if(value===undefined)delete process.env[key];else process.env[key]=value;}
 }
};
