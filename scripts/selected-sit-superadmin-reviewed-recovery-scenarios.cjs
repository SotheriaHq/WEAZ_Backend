const assert=require('node:assert/strict');
const { randomUUID }=require('node:crypto');
const { TOTP,Secret }=require('otpauth');
const { StrongAuthenticationService }=require('../src/auth/access/strong-authentication.service');
const { MfaRecoveryService }=require('../src/auth/access/mfa-recovery.service');
const { AdaptiveAccessService }=require('../src/auth/access/adaptive-access.service');
const { classifyAdaptiveAction }=require('../src/auth/access/adaptive-action-policy');
const { createSecurityLease,securityRequestContext }=require('../src/auth/access/security-request-context');
const { ADMIN_PERMISSIONS }=require('../src/admin/constants/permissions');
const { authTokenClaimsSelect }=require('../src/auth/helper/prisma-select.helper');
module.exports=async ({prisma,config,passwords,email,tokens,request,response,actor,selectedPassword,selectedCodes,selectedFactorId,incumbentId})=>{
  console.log('[SELECTED_SIT_DISPOSABLE_PHASE] RECOVERY_IDENTITY_FENCE');
  assert.equal(process.env.GITHUB_ACTIONS,'true');
  assert.equal(process.env.SELECTED_SIT_SUPERADMIN_DISPOSABLE_TEST,'1');
  const [{name,addr}]=await prisma.$queryRaw`SELECT current_database() AS name, host(inet_server_addr()) AS addr`;
  assert(/^wiez_seed_factor_test_[a-f0-9]{32}$/.test(name));assert(['127.0.0.1','::1'].includes(addr));
  let emailCode,refuseNotice=false;
  const mail={send:async(...args)=>{
    assert(args[0].endsWith('@example.invalid')&&args[5],'Synthetic transactional outbox only');
    const match=args[3]?.match(/code is (\d{8})/);if(match)emailCode=match[1];
    if(refuseNotice&&args[4]?.scenarioKey==='auth.mfa.changed')return {dispatchStatus:'SKIPPED'};
    return email.send(...args);
  }};
  const strong=new StrongAuthenticationService(prisma,config,passwords,mail);
  const recovery=new MfaRecoveryService(prisma,config,passwords,mail);
  const access=new AdaptiveAccessService(prisma,config);
  const reviewerPassword='SyntheticReviewVault86!';
  console.log('[SELECTED_SIT_DISPOSABLE_PHASE] RECOVERY_REVIEWER_PASSWORD_FIXTURE');
  const reviewerHash=await passwords.hashPassword(reviewerPassword);
  async function reviewer(grant){
    const id=randomUUID();await prisma.user.create({data:{id,username:'synthetic_reviewer_'+id,email:id+'@example.invalid',role:'Admin',
      password:reviewerHash,passwordCredentialStatus:'ENABLED',mustResetPassword:false,isEmailVerified:true}});
    if(grant)await prisma.adminPermissionGrant.create({data:{id:randomUUID(),userId:id,permissionCode:ADMIN_PERMISSIONS.USERS_MFA_RECOVER,grantedById:incumbentId}});
    const user=await prisma.user.findUniqueOrThrow({where:{id},select:authTokenClaimsSelect});
    const issued=await tokens.generateTokens(user,request,response);
    const who={id,sid:issued.refreshToken.split('.')[0],authVersion:user.authVersion,role:user.role};
    const challenge=await strong.requestEnrollmentEmail(who,reviewerPassword);
    const proof=await strong.confirmEnrollmentEmail(who,challenge.challengeId,emailCode);
    const setup=await strong.beginTotp(who,reviewerPassword,proof.enrollmentProof);
    const otp=new TOTP({secret:Secret.fromBase32(setup.secret),period:30,digits:6});
    const enabled=await strong.confirmTotp(who,setup.factorId,otp.generate());
    return {actor:who,backups:[...enabled.recoveryCodes]};
  }
  console.log('[SELECTED_SIT_DISPOSABLE_PHASE] RECOVERY_TWO_ORDINARY_REVIEWERS');
  const first=await reviewer(true),second=await reviewer(true),outsider=await reviewer(false);
  const owner={actor,backups:[...selectedCodes]};
  async function review(who,recoveryRequest,decision='APPROVE',message){
    const body={revision:recoveryRequest.revision,decision,identityVerified:true,evidenceReference:'Disposable synthetic identity verification',...(message?{message}:{})};
    const route='/admin/security/mfa-recovery/:id/review';
    const operation={actor:who.actor,policy:classifyAdaptiveAction('POST',route),method:'POST',route,
      path:'/admin/security/mfa-recovery/'+recoveryRequest.id+'/review',body,
      requiredAdminPermissions:[ADMIN_PERMISSIONS.USERS_MFA_RECOVER],requestId:randomUUID()};
    operation.operationDigest=access.digest(operation);
    let challengeId;
    await assert.rejects(access.authorize(operation,{actorId:who.actor.id,sessionId:who.actor.sid,authVersion:who.actor.authVersion,
      sequence:1,observedAt:Date.now(),state:'NORMAL',score:0,reasons:[]}),error=>{
        if(error.getStatus()!==428)throw error;challengeId=error.getResponse().challengeId;return Boolean(challengeId);
      });
    operation.proof=(await strong.verify(who.actor,challengeId,{recoveryCode:who.backups.shift()})).actionProof;
    return securityRequestContext.run({operation,request:createSecurityLease()},()=>recovery.review(who.actor,recoveryRequest.id,body));
  }
  const original=await prisma.securityFactor.findUniqueOrThrow({where:{id:selectedFactorId}});
  console.log('[SELECTED_SIT_DISPOSABLE_PHASE] RECOVERY_REJECT_NO_CODE');
  let item=(await recovery.request(actor,selectedPassword,'Synthetic selected account denied recovery')).request;
  assert.equal(item.status,'PENDING_REVIEW');assert.equal(item.requiredApprovals,2);
  await assert.rejects(recovery.requestCode(actor,item.id,selectedPassword),e=>e.getStatus()===409);
  await review(first,item,'REJECT','Synthetic verification was not sufficient.');
  assert.equal((await recovery.status(actor)).request.status,'REJECTED');
  assert.equal((await prisma.securityFactor.findUniqueOrThrow({where:{id:selectedFactorId}})).secretCiphertext,original.secretCiphertext);
  console.log('[SELECTED_SIT_DISPOSABLE_PHASE] RECOVERY_SELF_OUTSIDER_DENIAL');
  item=(await recovery.request(actor,selectedPassword,'Synthetic selected account stale reviewer')).request;
  await assert.rejects(review(owner,item),e=>e.getStatus()===403);
  await assert.rejects(review(outsider,item),e=>e.getStatus()===403);
  assert.equal((await recovery.status(actor)).request.approvals,0);
  console.log('[SELECTED_SIT_DISPOSABLE_PHASE] RECOVERY_FIRST_APPROVAL_DUPLICATE');
  await review(first,item);assert.equal((await recovery.status(actor)).request.approvals,1);
  await assert.rejects(review(first,item),e=>e.getStatus()===409);
  await assert.rejects(recovery.requestCode(actor,item.id,selectedPassword),e=>e.getStatus()===409);
  console.log('[SELECTED_SIT_DISPOSABLE_PHASE] RECOVERY_SECOND_STALE_GRANT');
  await review(second,item);assert.equal((await recovery.status(actor)).request.status,'APPROVED');
  await prisma.adminPermissionGrant.deleteMany({where:{userId:second.actor.id,permissionCode:ADMIN_PERMISSIONS.USERS_MFA_RECOVER}});
  await assert.rejects(recovery.requestCode(actor,item.id,selectedPassword),e=>e.getStatus()===403);
  assert.equal((await recovery.status(actor)).request.reviewChanged,true);
  await recovery.update(actor,item.id,selectedPassword,null);
  await prisma.adminPermissionGrant.create({data:{id:randomUUID(),userId:second.actor.id,permissionCode:ADMIN_PERMISSIONS.USERS_MFA_RECOVER,grantedById:incumbentId}});
  console.log('[SELECTED_SIT_DISPOSABLE_PHASE] RECOVERY_TWO_CURRENT_APPROVALS');
  item=(await recovery.request(actor,selectedPassword,'Synthetic selected account verified replacement')).request;
  await review(first,item);await review(second,item);
  const status=(await recovery.status(actor)).request;assert.equal(status.status,'APPROVED');assert.equal(status.approvals,2);
  const approvalRows=await prisma.securityMfaRecoveryReview.findMany({where:{requestId:item.id,decision:'APPROVE'}});
  assert.deepEqual(new Set(approvalRows.map(row=>row.reviewerId)),new Set([first.actor.id,second.actor.id]));
  console.log('[SELECTED_SIT_DISPOSABLE_PHASE] RECOVERY_MAILBOX_WRONG_VALID');
  const sent=await recovery.requestCode(actor,item.id,selectedPassword);
  await assert.rejects(recovery.confirmCode(actor,item.id,sent.challengeId,emailCode==='00000000'?'11111111':'00000000'),e=>e.getStatus()===400);
  const proof=await recovery.confirmCode(actor,item.id,sent.challengeId,emailCode);
  console.log('[SELECTED_SIT_DISPOSABLE_PHASE] RECOVERY_REPLACEMENT_FACTOR_BEGIN');
  const setup=await strong.beginRecoveryTotp(actor,item.id,selectedPassword,proof.enrollmentProof);
  assert.equal((await prisma.securityFactor.findUniqueOrThrow({where:{id:selectedFactorId}})).revokedAt,null);
  const code=new TOTP({secret:Secret.fromBase32(setup.secret),period:30,digits:6}).generate();
  console.log('[SELECTED_SIT_DISPOSABLE_PHASE] RECOVERY_NOTICE_ROLLBACK');
  refuseNotice=true;try{await assert.rejects(strong.confirmTotp(actor,setup.factorId,code),e=>e.getStatus()===503);}finally{refuseNotice=false;}
  assert.equal((await recovery.status(actor)).request.status,'APPROVED');
  assert.equal((await prisma.securityFactor.findUniqueOrThrow({where:{id:selectedFactorId}})).revokedAt,null);
  assert.equal((await prisma.securityFactor.findUniqueOrThrow({where:{id:setup.factorId}})).verifiedAt,null);
  console.log('[SELECTED_SIT_DISPOSABLE_PHASE] RECOVERY_REPLACEMENT_FACTOR_SUCCESS');
  const complete=await strong.confirmTotp(actor,setup.factorId,code);
  assert.equal(complete.recoveryCodes.length,10);
  assert.equal((await recovery.status(actor)).request.status,'COMPLETED');
  const retired=await prisma.securityFactor.findUniqueOrThrow({where:{id:selectedFactorId}});
  assert(retired.revokedAt&&retired.secretCiphertext===null);
  assert.equal(await prisma.securityFactor.count({where:{userId:actor.id,verifiedAt:{not:null},revokedAt:null}}),1);
  assert.equal(await prisma.securityRecoveryCode.count({where:{userId:actor.id,usedAt:null}}),10);
  assert.equal(await prisma.user.count({where:{role:'SuperAdmin'}}),2,'No third SuperAdmin created');
  console.log(JSON.stringify({proof:'SELECTED_SIT_SUPERADMIN_TWO_CURRENT_DISTINCT_RECOVERY_REVIEWERS',passed:true,
    reviewers:2,ordinaryAdminReviewers:true,providerActions:0,liveAccountChanged:false}));
};
