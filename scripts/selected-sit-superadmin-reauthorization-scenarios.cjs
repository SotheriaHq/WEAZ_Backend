const assert=require('node:assert/strict');
const {randomUUID,randomBytes,createHash}=require('node:crypto');
const {ConfigService}=require('@nestjs/config');
const {PrismaService}=require('../src/prisma/prisma.service');
const {PasswordService}=require('../src/auth/helper/password.service');
const {TokenService}=require('../src/auth/helper/general.helper');
const {authTokenClaimsSelect}=require('../src/auth/helper/prisma-select.helper');
const {resolveCurrentPrincipal}=require('../src/auth/access/current-principal');
const {JwtService}=require('@nestjs/jwt');
const {EmailService}=require('../src/email/email.service');
const {encryptFactor}=require('../src/auth/access/security-factor-crypto');
const {Secret,TOTP}=require('otpauth');
const {executeSelectedSitReauthorizationBrokerPrivate, executeSelectedSitReauthorizationRevokeBrokerPrivate, selectedBrokerCommitment,selectedBrokerApprovalComment}=require('../src/auth/access/selected-sit-seed-broker.private');
const {prepareSelectedSitReauthorization,selectedReauthorizationIntentDigest,SelectedSitReauthorizationActivationService}=require('../src/auth/access/selected-sit-reauthorization.private');
const {selectedSitSuperAdminBindingAuthSelect,selectedSitSuperAdminNormalAuthorityAllowed}=require('../src/auth/access/selected-sit-superadmin-normal-authority');
const {installSelectedSitSetupMount}=require('../src/auth/access/selected-sit-setup-runtime-mount');
const express=require('express'),http=require('node:http');
const sha=value=>createHash('sha256').update(value).digest('hex');
const phase=label=>console.log('[SELECTED_SIT_DISPOSABLE_PHASE] REAUTH_'+label);
module.exports=async({prisma,database})=>{
  assert.equal(process.env.GITHUB_ACTIONS,'true');assert.equal(process.env.SELECTED_SIT_SUPERADMIN_DISPOSABLE_TEST,'1');
  phase('EXACT_DISPOSABLE_IDENTITY');
  const [identity]=await prisma.$queryRawUnsafe('SELECT current_database() db, inet_server_addr()::text server, host(inet_server_addr()) loopback, current_user actor');
  assert.equal(identity.db,database);assert(/^wiez_seed_reauth_test_[a-f0-9]{32}$/.test(database));
  assert(['127.0.0.1','::1'].includes(identity.loopback));
  assert(identity.server===identity.loopback||identity.server===(identity.loopback==='127.0.0.1'?'127.0.0.1/32':'::1/128'));
  const settings={APP_ENV:'sit',SELECTED_SIT_SUPERADMIN_RESERVATION_ENABLED:'true',SELECTED_SIT_SUPERADMIN_BINDING_ENABLED:'true',
    SELECTED_SIT_SUPERADMIN_SETUP_ENABLED:'true',SELECTED_SIT_SUPERADMIN_ACTIVATION_ENABLED:'true',SELECTED_SIT_SUPERADMIN_REAUTHORIZATION_ENABLED:'true',
    SELECTED_SIT_SUPERADMIN_OWNER_ROUTE_ENABLED:'true',SELECTED_SIT_SETUP_EDGE_VERIFIED:'true',EMAIL_OUTBOX_ENCRYPT_BODIES:'true',
    EMAIL_OUTBOX_BODY_KEY:randomBytes(32).toString('base64'),SELECTED_SIT_SETUP_LIMITER_KEY:randomBytes(32).toString('base64'),APP_HOST:'127.0.0.1',TRUST_PROXY:'1'};
  const saved=Object.fromEntries(Object.keys(settings).map(k=>[k,process.env[k]]));
  let server,closeMount;const oldFetch=global.fetch;
  try{
    Object.assign(process.env,settings);
    const id=randomUUID(),email='reauth-selected@example.invalid',password='PrivateSyntheticVault93!';
    phase('SYNTHETIC_USERS');
    const passwords=new PasswordService(),config=new ConfigService({REDIS_URL:'redis://localhost:6379/0',SECURITY_FACTOR_ENCRYPTION_KEY:randomBytes(32).toString('base64'),JWT_ACCESS_SECRET:randomBytes(32).toString('hex'),REFRESH_TOKEN_HASH_SECRET:randomBytes(32).toString('hex'),NODE_ENV:'test'});
    const incumbent=await prisma.user.create({data:{id:randomUUID(),username:'incumbent-'+randomUUID(),email:'incumbent@example.invalid',role:'SuperAdmin',status:'ACTIVE'}});
    const selected=await prisma.user.create({data:{id,username:'selected-'+randomUUID(),email,role:'SuperAdmin',status:'ACTIVE',isEmailVerified:true,mustResetPassword:false,passwordCredentialStatus:'ENABLED',password:await passwords.hashPassword(password)}});
    const past=Date.now()-3600000,issuedAt=new Date(past-60000),expiresAt=new Date(past),activationTime=new Date(past-30000);
    phase('ORIGINAL_IMMUTABLE_BINDING');
    const reservation=await prisma.selectedSitSuperAdminReservation.create({data:{id:randomUUID(),slot:2,configuredCap:2,normalizedEmail:email,requestDigest:sha(randomUUID()),nonceDigest:sha(randomUUID()),ownerAuthorityDigest:sha(randomUUID()),deploymentActorDigest:sha(randomUUID()),issuedAt,expiresAt}});
    const binding=await prisma.selectedSitSuperAdminBinding.create({data:{id:randomUUID(),reservationId:reservation.id,userId:id,boundAt:issuedAt,expiresAt}});
    const cap=await prisma.selectedSitSuperAdminSetupCapability.create({data:{id:randomUUID(),bindingId:binding.id,tokenHash:sha(randomUUID()),emailDigest:sha(email),authVersion:selected.authVersion,issuedAt,expiresAt,consumedAt:activationTime}});
    const factorId=randomUUID(),secret=new Secret({size:20}),verifier=new TOTP({issuer:'ARU',label:'ARU',algorithm:'SHA1',digits:6,period:30,secret});
    await prisma.securityFactor.create({data:{id:factorId,userId:id,kind:'TOTP',label:'Synthetic authenticator',createdBySessionId:cap.id,secretCiphertext:encryptFactor(config,id,factorId,secret.base32),verifiedAt:activationTime}});
    const original=await prisma.selectedSitSuperAdminActivation.create({data:{id:randomUUID(),bindingId:binding.id,capabilityId:cap.id,factorId,authVersion:selected.authVersion,activatedAt:activationTime}});
    const marker=()=>prisma.selectedSitSuperAdminBinding.findUniqueOrThrow({where:{id:binding.id},...selectedSitSuperAdminBindingAuthSelect});
    assert.equal(selectedSitSuperAdminNormalAuthorityAllowed(await marker()),false);
    phase('OLD_SESSION_AND_PERMITS');
    const oldSession=await prisma.refreshToken.create({data:{id:randomUUID(),tokenHash:sha(randomUUID()),userId:id,issuedAuthVersion:selected.authVersion,expiresAt:new Date(Date.now()+600000)}});
    const unused=await prisma.standardDeliveryPilotPermit.create({data:{id:randomUUID(),shopperId:randomUUID(),sellerId:randomUUID(),sellerOwnerId:randomUUID(),variantId:randomUUID(),issuedById:id,issuedByAuthVersion:selected.authVersion,merchant:'fixture-merchant',destinationCatalog:[],issuedAt,expiresAt}});
    const url=new URL(process.env.DATABASE_URL);
    const scope={repository:'SotheriaHq/WEAZ_Backend',environment:'sit',commit:'a'.repeat(40),tree:'b'.repeat(40),
      instanceHash:sha('fixture-instance'),compartmentHash:sha('fixture-compartment'),dbTargetHash:sha(JSON.stringify([url.protocol,url.hostname,url.port,url.pathname])),
      dbNameHash:sha('/'+encodeURIComponent(identity.db)),dbServerHash:sha(identity.server??'local-socket'),dbActorHash:sha(identity.actor),machinePrincipalHash:sha('fixture-peer')};
    let serial=12345;
    const claimFor=(extra)=>{const now=new Date();return {...scope,...extra,nonce:sha(randomUUID()),issuedAt:new Date(now.getTime()-5000).toISOString(),expiresAt:new Date(now.getTime()+60000).toISOString(),commentId:String(++serial)};};
    const execute=async(claim,fn,wrongOwner=false)=>{
      const policy={...Object.fromEntries(['commit','tree','instanceHash','compartmentHash','dbTargetHash','dbNameHash','dbServerHash','dbActorHash','machinePrincipalHash'].map(k=>[k,claim[k]])),allowedCommitment:selectedBrokerCommitment(claim),approvalIssueNumber:432,peerUid:2001,brokerUid:2002};
      const now=new Date().toISOString(),owner={id:Number(claim.commentId),user:{id:wrongOwner?1:289674758,login:'SotheriaHq'},author_association:'OWNER',issue_url:'https://api.github.com/repos/SotheriaHq/WEAZ_Backend/issues/432',body:selectedBrokerApprovalComment(claim),created_at:now,updated_at:now};
      const prior=global.fetch;
      try{global.fetch=async(uri,options)=>{assert.equal(options.redirect,'error');const fixtures={'http://169.254.169.254/opc/v2/instance/id':'fixture-instance','http://169.254.169.254/opc/v2/instance/compartmentId':'fixture-compartment',['https://api.github.com/repos/SotheriaHq/WEAZ_Backend/issues/comments/'+claim.commentId]:JSON.stringify(owner)};assert(Object.hasOwn(fixtures,uri));return new Response(fixtures[uri]);};
      return await fn(prisma,claim,policy,{authenticatedPeerUid:2001,actualBrokerUid:2002,actualCommit:claim.commit,actualTree:claim.tree,rootOwnedExecutableVerified:true,rootOwnedPolicyVerified:true,endpointAclVerified:true,configuredAppEnv:'sit',configuredDbTargetHash:claim.dbTargetHash,clock:()=>new Date()});}finally{global.fetch=prior;}
    };
    const makeGrant=()=>claimFor({version:'aru-selected-sit-reauth-v1',leaseId:randomUUID(),bindingId:binding.id,originalActivationId:original.id,expectedAuthVersion:selected.authVersion,accountLifetimeMinutes:120});
    phase('EXACT_OWNER_BROKER_NEGATIVES');
    const grant=makeGrant();
    const expiredGrant={...makeGrant(),issuedAt:new Date(Date.now()-60000).toISOString(),expiresAt:new Date(Date.now()-1).toISOString()};
    await assert.rejects(()=>execute(expiredGrant,executeSelectedSitReauthorizationBrokerPrivate),/denied/);
    await assert.rejects(()=>execute(grant,executeSelectedSitReauthorizationBrokerPrivate,true),/denied/);
    assert.equal(await prisma.selectedSitSuperAdminReauthorizationLease.count(),0);
    phase('PENDING_ONE_USE_GRANT');
    const pending=await execute(grant,executeSelectedSitReauthorizationBrokerPrivate);
    assert.equal(pending.state,'PENDING_REAUTHORIZATION');assert.equal(pending.leaseId,grant.leaseId);
    await assert.rejects(()=>execute(grant,executeSelectedSitReauthorizationBrokerPrivate),/denied/);
    await assert.rejects(()=>execute(makeGrant(),executeSelectedSitReauthorizationBrokerPrivate),/denied/);
    assert.equal(await prisma.selectedSitSuperAdminReauthorizationLease.count(),1);assert.equal(await prisma.user.count({where:{role:'SuperAdmin'}}),2);
    assert.equal(selectedSitSuperAdminNormalAuthorityAllowed(await marker()),false);
    assert.equal(await prisma.selectedSitSuperAdminReauthorizationActivation.count(),0);
    const lease=await prisma.selectedSitSuperAdminReauthorizationLease.findUniqueOrThrow({where:{id:pending.leaseId}});
    assert(lease.expiresAt-lease.issuedAt<=7200000);assert(lease.activationDeadline-lease.issuedAt<=900000);assert(lease.actionExpiresAt>lease.issuedAt);
    phase('REAL_MOUNT_REDIS_EDGE');
    global.fetch=async()=>{throw Error('No provider transport in disposable reauthorization fixture');};
    const mail={send:async()=>{throw Error('No mail allowed');},canDeliverSelectedSitSetupProof:()=>false};
    const httpApp=express();httpApp.set('trust proxy',1);const deps=new Map([[PrismaService,prisma],[PasswordService,passwords],[EmailService,mail]]);
    closeMount=installSelectedSitSetupMount({get(k){assert(deps.has(k));return deps.get(k);},use(fn){httpApp.use(fn);}},config);
    httpApp.use((_req,res)=>res.status(299).end());
    server=await new Promise(resolve=>{const s=httpApp.listen(0,'127.0.0.1',()=>resolve(s));});
    const req=(path,method='GET',body,extra={})=>new Promise((resolve,reject)=>{
      const encoded=body===undefined?null:JSON.stringify(body),headers={host:'api.weaz.me','x-forwarded-proto':'https','x-forwarded-host':'api.weaz.me','x-forwarded-for':'127.0.0.1',...(encoded===null?{}:{origin:'https://api.weaz.me','content-type':'application/json','content-length':Buffer.byteLength(encoded)}),...extra};
      const q=http.request({host:'127.0.0.1',port:server.address().port,method,path,headers},res=>{const chunks=[];let n=0;res.on('data',v=>{n+=v.length;if(n>65536){q.destroy();return;}chunks.push(v);});res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,body:Buffer.concat(chunks).toString('utf8')}));});q.setTimeout(10000,()=>q.destroy(Error('fixture timeout')));q.on('error',reject);q.end(encoded??undefined);
    });
    const screen='/auth/selected-sit-setup-screen/reauthorize/',route='/auth/selected-sit-setup/reauthorize/confirm';
    const view=await req(screen);assert.equal(view.status,200);assert.match(view.body,/Reauthorize your selected test account/);assert.match(view.headers['cache-control'],/no-store/);
    assert.equal((await req(screen+'selected-sit-reauthorize-private.js')).status,200);
    assert.equal((await req(screen+'?x=1')).status,404);assert.equal((await req(screen,'GET',undefined,{cookie:'x=1'})).status,404);
    phase('PERSONAL_PASSWORD_TOTP_NEGATIVES');
    const confirmation={email,password,code:verifier.generate()};
    assert.equal(JSON.parse((await req(route,'POST',confirmation,{origin:'https://foreign.example.invalid'})).body).ok,false);
    assert.equal(JSON.parse((await req(route,'POST',confirmation,{'x-aru-selected-setup-capability':'not-allowed'})).body).ok,false);
    assert.equal(JSON.parse((await req(route,'POST',{...confirmation,password:'WrongSyntheticPassword93!'})).body).ok,false);
    // Valid-format but incorrect code preserves attempt count and never activates.
    let incorrect='000000';while(verifier.validate({token:incorrect,window:1})!==null){incorrect=String(Number(incorrect)+1).padStart(6,'0');}
    assert.equal(JSON.parse((await req(route,'POST',{...confirmation,code:incorrect})).body).ok,false);
    assert.equal(await prisma.selectedSitSuperAdminReauthorizationActivation.count(),0);
    assert.equal((await prisma.selectedSitSuperAdminReauthorizationChallenge.findUniqueOrThrow({where:{leaseId:lease.id}})).attempts,2);
    phase('ATOMIC_EPOCH_ACTIVATION');
    const firstPersonalCode=verifier.generate();
    const applied=await req(route,'POST',{email,password,code:firstPersonalCode});
    const response=JSON.parse(applied.body);assert.deepEqual(Object.keys(response).sort(),['expiresAt','next','ok']);assert.equal(response.ok,true);assert.equal(response.next,'SIGN_IN_AGAIN');assert.equal(applied.headers['set-cookie'],undefined);
    assert.equal((await prisma.user.findUniqueOrThrow({where:{id}})).authVersion,selected.authVersion+1);
    assert.equal(await prisma.refreshToken.count({where:{id:oldSession.id}}),0);
    assert((await prisma.standardDeliveryPilotPermit.findUniqueOrThrow({where:{id:unused.id}})).revokedAt);
    // The production single_open index permits only one unrevoked row.
    // Exercise the unused cancellation on activation first, then an exact
    // historical bound permit on revocation (same retireSelectedEpoch path).
    const captured=await prisma.standardDeliveryPilotPermit.create({data:{id:randomUUID(),shopperId:randomUUID(),sellerId:randomUUID(),sellerOwnerId:randomUUID(),variantId:randomUUID(),issuedById:id,issuedByAuthVersion:selected.authVersion,merchant:'fixture-merchant',destinationCatalog:[],issuedAt,expiresAt,quoteId:randomUUID(),checkoutSessionId:randomUUID(),reference:'TH-UC-synthetic-captured-'+randomUUID()}});
    assert.equal(captured.revokedAt,null);
    assert.deepEqual(await prisma.selectedSitSuperAdminBinding.findUniqueOrThrow({where:{id:binding.id}}),binding);
    assert.deepEqual(await prisma.selectedSitSuperAdminActivation.findUniqueOrThrow({where:{id:original.id}}),original);
    assert.equal((await prisma.user.findUniqueOrThrow({where:{id:incumbent.id}})).authVersion,incumbent.authVersion);
    assert.equal(selectedSitSuperAdminNormalAuthorityAllowed(await marker()),true);
    assert.equal(selectedSitSuperAdminNormalAuthorityAllowed(await marker(),lease.expiresAt.getTime()),false);
    phase('NORMAL_MINT_EPOCH_AND_EXPIRY');
    const tokens=new TokenService(new JwtService(),prisma,config);
    const request={headers:{'x-client-platform':'mobile','x-wiez-security-device':'synthetic-reauth-device','x-wiez-device-name':'Synthetic Reauth','user-agent':'Disposable fixture'},ip:'127.0.0.1'};
    const cookieResponse={cookie(){},clearCookie(){}};
    const principal=await prisma.user.findUniqueOrThrow({where:{id},select:authTokenClaimsSelect});
    await assert.rejects(()=>resolveCurrentPrincipal(prisma,{sub:id,sid:oldSession.id,authVersion:selected.authVersion,role:'SuperAdmin',type:'REGULAR'}));
    const fresh=await tokens.generateTokens(principal,request,cookieResponse);
    const freshSid=fresh.refreshToken.split('.')[0],freshClaims={sub:id,sid:freshSid,authVersion:principal.authVersion,role:'SuperAdmin',type:principal.type};
    assert.equal((await resolveCurrentPrincipal(prisma,freshClaims)).id,id);
    assert((await prisma.refreshToken.findUniqueOrThrow({where:{id:freshSid}})).expiresAt.getTime()<=lease.expiresAt.getTime());
    assert(new JwtService().decode(fresh.accessToken).exp*1000<=lease.expiresAt.getTime());
    assert.equal(await prisma.selectedSitSuperAdminReauthorizationActivation.count(),1);
    phase('EXACT_REVOKE_OLD_REFRESH');
    const revoke=claimFor({version:'aru-selected-sit-reauth-revoke-v1',bindingId:binding.id,leaseId:lease.id});
    await execute(revoke,executeSelectedSitReauthorizationRevokeBrokerPrivate);
    assert.deepEqual(await prisma.standardDeliveryPilotPermit.findUniqueOrThrow({where:{id:captured.id}}),captured);
    await assert.rejects(()=>execute(revoke,executeSelectedSitReauthorizationRevokeBrokerPrivate),/denied/);
    assert.equal(selectedSitSuperAdminNormalAuthorityAllowed(await marker()),false);
    assert.equal(await prisma.selectedSitSuperAdminReauthorizationRevocation.count(),1);
    await assert.rejects(()=>resolveCurrentPrincipal(prisma,freshClaims));
    await assert.rejects(()=>tokens.refreshToken(fresh.refreshToken,request,cookieResponse));
    phase('SECOND_FRESH_LEASE_PRESERVES_BOUND_CAPTURE');
    // Fresh actual one-use synthetic owner proof with the same verified factor.
    // Wait at most one TOTP period so the next actual code is not a replay.
    const factorAfterFirst=await prisma.securityFactor.findUniqueOrThrow({where:{id:factorId},select:{lastUsedStep:true}});
    const nextBoundary=(Number(factorAfterFirst.lastUsedStep)+1)*30000;
    const waitMs=Math.max(0,nextBoundary-Date.now()+100);
    assert(waitMs<=30100);
    if(waitMs)await new Promise(resolve=>setTimeout(resolve,waitMs));
    const secondVersion=(await prisma.user.findUniqueOrThrow({where:{id},select:{authVersion:true}})).authVersion;
    const secondGrant=claimFor({version:'aru-selected-sit-reauth-v1',leaseId:randomUUID(),bindingId:binding.id,originalActivationId:original.id,expectedAuthVersion:secondVersion,accountLifetimeMinutes:120});
    const secondPending=await execute(secondGrant,executeSelectedSitReauthorizationBrokerPrivate);
    assert.equal(secondPending.state,'PENDING_REAUTHORIZATION');
    assert.equal(selectedSitSuperAdminNormalAuthorityAllowed(await marker()),false);
    const personal=new SelectedSitReauthorizationActivationService(prisma,config,passwords);
    const freshCode=verifier.generate();
    assert.notEqual(freshCode,firstPersonalCode);
    await assert.rejects(()=>personal.confirm(email,password,firstPersonalCode),/denied/i);
    const secondActive=await personal.confirm(email,password,freshCode);
    assert.equal(secondActive.next,'SIGN_IN_AGAIN');
    assert.equal(selectedSitSuperAdminNormalAuthorityAllowed(await marker()),true);
    assert.equal((await prisma.user.findUniqueOrThrow({where:{id}})).authVersion,secondVersion+1);
    assert.deepEqual(await prisma.standardDeliveryPilotPermit.findUniqueOrThrow({where:{id:captured.id}}),captured);
    assert((await prisma.standardDeliveryPilotPermit.findUniqueOrThrow({where:{id:unused.id}})).revokedAt);
    const secondRevoke=claimFor({version:'aru-selected-sit-reauth-revoke-v1',bindingId:binding.id,leaseId:secondPending.leaseId});
    await execute(secondRevoke,executeSelectedSitReauthorizationRevokeBrokerPrivate);
    assert.equal(selectedSitSuperAdminNormalAuthorityAllowed(await marker()),false);
    assert.deepEqual(await prisma.standardDeliveryPilotPermit.findUniqueOrThrow({where:{id:captured.id}}),captured);
    assert.equal(await prisma.selectedSitSuperAdminReauthorizationActivation.count(),2);
    assert.equal(await prisma.selectedSitSuperAdminReauthorizationRevocation.count(),2);
    const version=(await prisma.user.findUniqueOrThrow({where:{id},select:{authVersion:true}})).authVersion;
    const makeIntent=()=>({leaseId:randomUUID(),bindingId:binding.id,originalActivationId:original.id,expectedAuthVersion:version,
      expiresAt:new Date(Date.now()+600000).toISOString(),actionExpiresAt:new Date(Date.now()+30000).toISOString(),nonceDigest:sha(randomUUID()),ownerAuthorityDigest:sha(randomUUID()),deploymentActorDigest:sha(randomUUID())});
    const prepare=i=>prepareSelectedSitReauthorization(prisma,i,{trustedDeploymentVerified:true,ownerAuthorizationVerified:true,ownerAuthorizedRequestDigest:selectedReauthorizationIntentDigest(i)});
    // Actual migrated PG concurrent two grants on same binding: only one pending
    // transaction may commit (different proof/nonce/lease IDs, same owner scope).
    phase('PENDING_GRANT_RACE');
    const race=await Promise.allSettled([prepare(makeIntent()),prepare(makeIntent())]);
    assert.equal(race.filter(x=>x.status==='fulfilled').length,1);
    assert.equal(race.filter(x=>x.status==='rejected').length,1);
    assert.equal(await prisma.selectedSitSuperAdminReauthorizationLease.count(),3);
    // A pending lease, even after previous verified activation, cannot mint.
    assert.equal(selectedSitSuperAdminNormalAuthorityAllowed(await marker()),false);
    const pendingPrincipal=await prisma.user.findUniqueOrThrow({where:{id},select:authTokenClaimsSelect});
    await assert.rejects(()=>tokens.generateTokens(pendingPrincipal,request,cookieResponse));
    // Database immutable audit guards reject direct accidental mutation.
    phase('IMMUTABLE_SQL_AUDIT');
    await assert.rejects(()=>prisma.selectedSitSuperAdminReauthorizationLease.update({where:{id:lease.id},data:{expiresAt:new Date(Date.now()+7200000)}}));
    await assert.rejects(()=>prisma.selectedSitSuperAdminReauthorizationActivation.delete({where:{leaseId:lease.id}}));
    console.log('[SELECTED_SIT_DISPOSABLE_PHASE] REAUTH_REAL_PG_MOUNTED_PENDING_PASSWORD_TOTP_EPOCH_REPLAY_EXPIRY_REVOKE_RACE');
  }finally{
    global.fetch=oldFetch;
    if(server)await new Promise(resolve=>server.close(resolve));
    if(closeMount)await closeMount();
    for(const [k,v] of Object.entries(saved)){if(v===undefined)delete process.env[k];else process.env[k]=v;}
  }
};
