const assert = require('node:assert/strict');
const { randomUUID, randomBytes, createHash } = require('node:crypto');
const { ConfigService } = require('@nestjs/config');
const { PrismaService } = require('../src/prisma/prisma.service');
const { installSelectedSitSetupMount } = require('../src/auth/access/selected-sit-setup-runtime-mount');
const express = require('express');
const http = require('node:http');
const { JwtService } = require('@nestjs/jwt');
const { TOTP, Secret } = require('otpauth');
const { encryptFactor } = require('../src/auth/access/security-factor-crypto');
const { EmailService } = require('../src/email/email.service');
const { selectedSitSetupProofStillDeliverable } = require('../src/email/selected-sit-setup-outbox-policy');
const { EmailOutboxDispatcherService } = require('../src/notifications/email-outbox-dispatcher.service');
const { readOutboxBody } = require('../src/email/email-outbox-body');
const { PasswordService } = require('../src/auth/helper/password.service');
const { TokenService } = require('../src/auth/helper/general.helper');
const { authTokenClaimsSelect } = require('../src/auth/helper/prisma-select.helper');
const { reserveSelectedSitSuperAdminStageA, seedReservationDigest } = require('../src/auth/access/seeded-superadmin-reservation.stage-a');
const { bindSelectedSitSuperAdminStageB1 } = require('../src/auth/access/seeded-superadmin-binding.stage-b1');
const { executeSelectedSitSeedBrokerPrivate,selectedBrokerCommitment,selectedBrokerApprovalComment } = require('../src/auth/access/selected-sit-seed-broker.private');
const { SelectedSitSuperAdminSetupStageB2b } = require('../src/auth/access/seeded-superadmin-setup.stage-b2b');
const { SelectedSitSuperAdminFirstFactorStageB2c, revokeSelectedSitSuperAdminStageB2c } = require('../src/auth/access/seeded-superadmin-factor.stage-b2c');
const { resolveCurrentPrincipal } = require('../src/auth/access/current-principal');
const { lockCurrentSecurityActor } = require('../src/auth/access/security-actor');
const { AdaptiveAccessService } = require('../src/auth/access/adaptive-access.service');
const { StrongAuthenticationService } = require('../src/auth/access/strong-authentication.service');
const { securityRequestContext, createSecurityLease } = require('../src/auth/access/security-request-context');
const { withSecurityTransaction } = require('../src/auth/access/transactional-enforcement');
const { hasSuperAdminTestMfaException, requiredRecoveryApprovals } = require('../src/auth/access/mfa-environment-policy');

module.exports = async ({ prisma, database }) => {
  console.log('[SELECTED_SIT_DISPOSABLE_PHASE] B2C_IDENTITY_FENCE');
  assert.equal(process.env.GITHUB_ACTIONS, 'true');
  assert.equal(process.env.SELECTED_SIT_SUPERADMIN_DISPOSABLE_TEST, '1');
  const [{ name, addr }] = await prisma.$queryRaw`SELECT current_database() AS name, host(inet_server_addr()) AS addr`;
  assert.equal(name, database);
  assert(/^wiez_seed_factor_test_[a-f0-9]{32}$/.test(name));
  assert(['127.0.0.1', '::1'].includes(addr));
  const keys = ['APP_ENV','SELECTED_SIT_SUPERADMIN_RESERVATION_ENABLED','SELECTED_SIT_SUPERADMIN_BINDING_ENABLED',
    'SELECTED_SIT_SUPERADMIN_SETUP_ENABLED','SELECTED_SIT_SUPERADMIN_ACTIVATION_ENABLED','EMAIL_OUTBOX_ENCRYPT_BODIES',
    'EMAIL_OUTBOX_BODY_KEY','EMAIL_OUTBOX_BODY_KEY_PREVIOUS','SELECTED_SIT_SUPERADMIN_OWNER_ROUTE_ENABLED','SELECTED_SIT_SETUP_EDGE_VERIFIED','SELECTED_SIT_SETUP_LIMITER_KEY','APP_HOST','TRUST_PROXY'];
  const saved = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  let mountedServer, closeMount;
  try {
    console.log('[SELECTED_SIT_DISPOSABLE_PHASE] B2C_SYNTHETIC_SETUP');
    Object.assign(process.env, { APP_ENV: 'sit', SELECTED_SIT_SUPERADMIN_RESERVATION_ENABLED: 'true',
      SELECTED_SIT_SUPERADMIN_BINDING_ENABLED: 'true', SELECTED_SIT_SUPERADMIN_SETUP_ENABLED: 'true',
      SELECTED_SIT_SUPERADMIN_ACTIVATION_ENABLED: 'true', EMAIL_OUTBOX_ENCRYPT_BODIES: 'true',
      EMAIL_OUTBOX_BODY_KEY: randomBytes(32).toString('base64'), SELECTED_SIT_SUPERADMIN_OWNER_ROUTE_ENABLED:'true', SELECTED_SIT_SETUP_EDGE_VERIFIED:'true', SELECTED_SIT_SETUP_LIMITER_KEY:randomBytes(32).toString('base64'), APP_HOST:'127.0.0.1', TRUST_PROXY:'1' });
    delete process.env.EMAIL_OUTBOX_BODY_KEY_PREVIOUS;
    const incumbent = await prisma.user.create({ data: { id: randomUUID(), username: 'synthetic_legacy_' + randomUUID(),
      role: 'SuperAdmin', email: 'legacy-factor@example.invalid', isEmailVerified: false,
      password: null, passwordCredentialStatus: 'NOT_SET' } });
    const digest = value => createHash('sha256').update(value).digest('hex');
    // Real disposable PostgreSQL broker v2 reservation+binding, synthetic external
    // owner and IMDS proof only. Personal deadline remains short; account max2h.
    const intent={email:'selected-factor@example.invalid'};
    const [db]=await prisma.$queryRawUnsafe("SELECT current_database() db, inet_server_addr()::text server, current_user actor");
    const url=new URL(process.env.DATABASE_URL),now=new Date(),actionEnd=new Date(now.getTime()+60_000);
    const claim={version:'aru-selected-sit-broker-v2',repository:'SotheriaHq/WEAZ_Backend',environment:'sit',
      commit:'a'.repeat(40),tree:'b'.repeat(40),email:intent.email,cap:2,accountLifetimeMinutes:120,nonce:digest(randomUUID()),
      issuedAt:new Date(now.getTime()-5000).toISOString(),expiresAt:actionEnd.toISOString(),commentId:'12345',
      instanceHash:digest('fixture-instance'),compartmentHash:digest('fixture-compartment'),
      dbTargetHash:digest(JSON.stringify([url.protocol,url.hostname,url.port,url.pathname])),
      dbNameHash:digest('/'+encodeURIComponent(db.db)),dbServerHash:digest(db.server??'local-socket'),dbActorHash:digest(db.actor),machinePrincipalHash:digest('fixture-peer')};
    const policy={...Object.fromEntries(['commit','tree','instanceHash','compartmentHash','dbTargetHash','dbNameHash','dbServerHash','dbActorHash','machinePrincipalHash'].map(k=>[k,claim[k]])),
      allowedCommitment:selectedBrokerCommitment(claim),approvalIssueNumber:419,peerUid:2001,brokerUid:2002};
    const owner={id:12345,user:{id:289674758,login:'SotheriaHq'},author_association:'OWNER',issue_url:'https://api.github.com/repos/SotheriaHq/WEAZ_Backend/issues/419',body:selectedBrokerApprovalComment(claim),created_at:now.toISOString(),updated_at:now.toISOString()};
    const boundary={authenticatedPeerUid:2001,actualBrokerUid:2002,actualCommit:claim.commit,actualTree:claim.tree,
      rootOwnedExecutableVerified:true,rootOwnedPolicyVerified:true,endpointAclVerified:true,configuredAppEnv:'sit',configuredDbTargetHash:claim.dbTargetHash,clock:()=>new Date()};
    const previousFetch=global.fetch;
    let bound;
    try {
      global.fetch=async(uri,options)=>{assert.equal(options.redirect,'error');const fixtures={'http://169.254.169.254/opc/v2/instance/id':'fixture-instance','http://169.254.169.254/opc/v2/instance/compartmentId':'fixture-compartment','https://api.github.com/repos/SotheriaHq/WEAZ_Backend/issues/comments/12345':JSON.stringify(owner)};assert(Object.hasOwn(fixtures,uri));return new Response(fixtures[uri]);};
      bound=await executeSelectedSitSeedBrokerPrivate(prisma,claim,policy,boundary);
      await assert.rejects(()=>executeSelectedSitSeedBrokerPrivate(prisma,claim,policy,boundary),/denied/);
    } finally {global.fetch=previousFetch;}
    const marker=await prisma.selectedSitSuperAdminBinding.findUniqueOrThrow({where:{id:bound.bindingId},include:{reservation:true}});
    const lifetime=marker.expiresAt.getTime()-marker.boundAt.getTime();
    assert(lifetime<=7_200_000 && lifetime>=7_190_000);
    assert(marker.expiresAt.getTime()>actionEnd.getTime()+7_000_000);
    assert.equal(marker.reservation.expiresAt.getTime(),marker.expiresAt.getTime());
    assert.equal(await prisma.selectedSitSuperAdminReservation.count(),1);
    console.log('[SELECTED_SIT_DISPOSABLE_PHASE] B2C_REAL_BROKER_TWO_HOUR_ACCOUNT_SHORT_PERSONAL_PROOF_REPLAY_DENIED');
    console.log('[SELECTED_SIT_DISPOSABLE_PHASE] B2C_OUTBOX_FACTOR_SERVICES');
    const actualOutbox = Object.create(EmailService.prototype);
    actualOutbox.emailConfig = { mode: 'live', resendApiKey: 'synthetic-fixture-not-a-provider-key', from: 'Synthetic <fixture@example.invalid>',
      fromAddress: 'fixture@example.invalid', redirectTo: null, logIntendedRecipient: false };
    const email = { canDeliverSelectedSitSetupProof: address => actualOutbox.canDeliverSelectedSitSetupProof(address),
      send: async (...args) => { assert(args[5] && !args[4]?.dispatchImmediately, 'No external provider transport'); return actualOutbox.send(...args); } };
    const passwords = new PasswordService();
    const config = new ConfigService({ JWT_ACCESS_SECRET: randomBytes(32).toString('hex'), REFRESH_TOKEN_HASH_SECRET: randomBytes(32).toString('hex'),
      SECURITY_FACTOR_ENCRYPTION_KEY: randomBytes(32).toString('base64'), NODE_ENV: 'test' });
    const tokens = new TokenService(new JwtService(), prisma, config);
    const setup = new SelectedSitSuperAdminSetupStageB2b(prisma, passwords, email);
    const factor = new SelectedSitSuperAdminFirstFactorStageB2c(prisma, config, passwords, email);
    // Actual bootstrap mount, real disposable PostgreSQL + Redis, real encrypted
    // outbox, provider transport fenced by the existing synthetic Email port.
    assert.equal(process.env.REDIS_URL,'redis://localhost:6379');
    const httpApp=express();httpApp.set('trust proxy',1);
    const deps=new Map([[PrismaService,prisma],[PasswordService,passwords],[EmailService,email]]);
    closeMount=installSelectedSitSetupMount({get(k){assert(deps.has(k));return deps.get(k);},use(fn){httpApp.use(fn);}},config);
    httpApp.use((_req,res)=>res.status(299).end());
    mountedServer=await new Promise(resolve=>{const server=httpApp.listen(0,'127.0.0.1',()=>resolve(server));});
    const requestMounted=(path,method='GET',body,cap,extra={},duplicateHost=false)=>new Promise((resolve,reject)=>{
      const encoded=body===undefined?null:JSON.stringify(body);
      const headers={host:'api.weaz.me','x-forwarded-proto':'https','x-forwarded-host':'api.weaz.me','x-forwarded-for':'127.0.0.1',...(encoded===null?{}:{origin:'https://api.weaz.me','content-type':'application/json','content-length':Buffer.byteLength(encoded)}),...(cap?{'x-aru-selected-setup-capability':cap}:{}),...extra};
      const wireHeaders=duplicateHost?Object.entries(headers).flatMap(([k,v])=>Array.isArray(v)?v.flatMap(x=>[k,String(x)]):[k,String(v)]).concat(['Host','api.weaz.me']):headers;
      const req=http.request({host:'127.0.0.1',port:mountedServer.address().port,method,path,headers:wireHeaders},res=>{
        const chunks=[];let total=0;res.on('data',c=>{total+=c.length;if(total>65536){req.destroy(new Error('Mounted response overflow'));return;}chunks.push(c);});
        res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,body:Buffer.concat(chunks).toString('utf8')}));
      });req.setTimeout(5000,()=>req.destroy(new Error('Mounted response timeout')));req.on('error',reject);req.end(encoded??undefined);
    });
    const mounted=async(route,body,cap)=>{
      const res=await requestMounted('/auth/selected-sit-setup/'+route,'POST',body,cap);
      assert.equal(res.status,200);assert.equal(res.headers['cache-control'],'private, no-store');
      const result=JSON.parse(res.body);assert.equal(result.ok,true);return result;
    };
    const screen='/auth/selected-sit-setup-screen/';
    const view=await requestMounted(screen);assert.equal(view.status,200);
    assert.match(view.body,/Set up your selected test account/);assert.match(view.headers['content-security-policy'],/connect-src 'self'/);
    assert.match(view.headers['cache-control'],/no-store/);assert.equal(view.headers['set-cookie'],undefined);
    for(const path of [screen+'selected-sit-setup-private.js',screen+'selected-sit-setup-private.css'])assert.equal((await requestMounted(path)).status,200);
    for(const [path,extra] of [[screen+'?proof=fixture',{}],[screen,{cookie:'x=fixture'}],[screen,{'x-forwarded-proto':'http'}],[screen,{host:'foreign.example.invalid'}],[screen,{'x-forwarded-host':'foreign.example.invalid'}],[screen,{'x-forwarded-proto':['https','https']}],[screen,{'x-forwarded-for':'127.0.0.1, 198.51.100.1'}],[screen,{'x-real-ip':'127.0.0.1'}],[screen,{'forwarded':'proto=https'}],['/AUTH/SELECTED-SIT-SETUP-SCREEN/',{}]])assert.equal((await requestMounted(path,'GET',undefined,undefined,extra)).status,404);
    for(const extra of [{'x-forwarded-host':'foreign.example.invalid'},{'x-forwarded-proto':['https','https']},{'x-forwarded-for':['127.0.0.1','127.0.0.1']},{host:'foreign.example.invalid'},{'x-forwarded-for':'not-an-ip'},{'x-forwarded-port':'443'},{'x-forwarded-host':['api.weaz.me','api.weaz.me']},{host:'api.weaz.me:443'}]){
      const rejected=await requestMounted('/auth/selected-sit-setup/password/request','POST',{email:intent.email},undefined,extra);assert.equal(rejected.status,404);
    }
    const duplicateHost=await requestMounted('/auth/selected-sit-setup/password/request','POST',{email:intent.email},undefined,{},true);
    assert([400,404].includes(duplicateHost.status));
    assert.equal(await prisma.selectedSitSuperAdminSetupProof.count(),0);
    assert.equal((await requestMounted('/ordinary')).status,299);
    console.log('[SELECTED_SIT_DISPOSABLE_PHASE] B2C_MOUNTED_PRIVATE_SCREEN_AND_EDGE');

    const mailboxProof = async (scenario, prefix) => {
      const row = await prisma.emailOutbox.findFirstOrThrow({ where: { recipientUserId: marker.userId, scenarioKey: scenario },
        orderBy: { createdAt: 'desc' } });
      assert(row.html.startsWith('aru-mail:v1.') && row.text === null);
      const found = readOutboxBody(row).text.match(new RegExp(prefix + '\\.[a-f0-9-]{36}\\.[A-Za-z0-9_-]{43}'));
      assert(found); return found[0];
    };
    const setupPasswordAndMailbox = async password => {
      await mounted('password/request',{email:intent.email});
      const passwordProof = await mailboxProof('auth.selected_sit_superadmin.password_setup', 'saspassword1');
      const { setupCapability } = await mounted('password/confirm',{proof:passwordProof,password});
      await mounted('mailbox/request',{},setupCapability);
      const proof = await mailboxProof('auth.selected_sit_superadmin.mailbox_verify', 'sasmailbox1');
      await mounted('mailbox/confirm',{proof},setupCapability);
      return setupCapability;
    };
    const firstPassword = 'FixtureBetterVault93!';
    console.log('[SELECTED_SIT_DISPOSABLE_PHASE] B2C_PASSWORD_MAILBOX_FIRST');
    const firstCap = await setupPasswordAndMailbox(firstPassword);
    console.log('[SELECTED_SIT_DISPOSABLE_PHASE] B2C_FACTOR_BEGIN_NEGATIVES');
    await assert.rejects(() => factor.beginTotp(firstCap, 'IncorrectFixturePassword'));
    const first = await factor.beginTotp(firstCap, firstPassword);
    await assert.rejects(() => factor.beginTotp(firstCap, firstPassword));
    console.log('[SELECTED_SIT_DISPOSABLE_PHASE] B2C_ATTEMPT_CEILING');
    for (let i = 0; i < 5; i++) await assert.rejects(() => factor.confirmTotp(firstCap, first.factorId, 'invalid', firstPassword));
    const attempt = await prisma.selectedSitSuperAdminSetupFactorAttempt.findUniqueOrThrow({ where: { factorId: first.factorId } });
    assert.equal(attempt.attempts, 5); assert.equal(attempt.confirmedAt, null);
    const firstTotp = new TOTP({ issuer: 'ARU', secret: Secret.fromBase32(first.secret), algorithm: 'SHA1', digits: 6, period: 30 });
    await assert.rejects(() => factor.confirmTotp(firstCap, first.factorId, firstTotp.generate(), firstPassword));
    assert.equal(await prisma.selectedSitSuperAdminActivation.count(), 0);
    assert.equal(await prisma.securityFactor.count({ where: { userId: marker.userId, verifiedAt: { not: null } } }), 0);
    const request = { headers: { 'x-client-platform': 'mobile', 'x-wiez-security-device': 'synthetic-stage-c-device',
      'x-wiez-device-name': 'Synthetic Stage C', 'user-agent': 'Disposable fixture' }, ip: '127.0.0.1' };
    const response = { cookie() {}, clearCookie() {} };
    const getPrincipal = () => prisma.user.findUniqueOrThrow({ where: { id: marker.userId }, select: authTokenClaimsSelect });
    const denied = error => error?.getStatus?.() === 401 && error.message === 'Account setup is not complete';
    console.log('[SELECTED_SIT_DISPOSABLE_PHASE] B2C_NORMAL_TOKEN_DENIAL');
    await assert.rejects(async () => tokens.generateTokens(await getPrincipal(), request, response), denied);
    console.log('[SELECTED_SIT_DISPOSABLE_PHASE] B2C_CANCEL_RESTART');
    const firstCapId = firstCap.split('.')[1];
    const firstCapRow = await prisma.selectedSitSuperAdminSetupCapability.findUniqueOrThrow({ where: { id: firstCapId } });
    const firstFactorBefore = await prisma.securityFactor.findUniqueOrThrow({ where: { id: first.factorId } });
    // A genuine DB failure during retirement must roll back the cap revocation.
    await prisma.$executeRawUnsafe(`ALTER TABLE "SecurityFactor" ADD CONSTRAINT selected_factor_retire_rollback_fixture
      CHECK ("id" <> '${first.factorId}'::uuid OR "revokedAt" IS NULL)`);
    try { await assert.rejects(() => setup.cancel(firstCap)); }
    finally { await prisma.$executeRawUnsafe('ALTER TABLE "SecurityFactor" DROP CONSTRAINT selected_factor_retire_rollback_fixture'); }
    assert.deepEqual(await prisma.selectedSitSuperAdminSetupCapability.findUniqueOrThrow({ where: { id: firstCapId } }), firstCapRow);
    assert.deepEqual(await prisma.securityFactor.findUniqueOrThrow({ where: { id: first.factorId } }), firstFactorBefore);
    assert.deepEqual(await prisma.selectedSitSuperAdminSetupFactorAttempt.findUniqueOrThrow({ where: { factorId: first.factorId } }), attempt);
    // Two concurrent cancellations may claim the exact same setup lease only once.
    const cancelled = await Promise.allSettled([setup.cancel(firstCap), setup.cancel(firstCap)]);
    assert.deepEqual(cancelled.filter(row => row.status === 'fulfilled').map(row => row.value), [{ next: 'RESTART_SETUP' }]);
    assert.equal(cancelled.filter(row => row.status === 'rejected').length, 1);
    const firstRetired = await prisma.securityFactor.findUniqueOrThrow({ where: { id: first.factorId } });
    assert(firstRetired.revokedAt && firstRetired.secretCiphertext === null && firstRetired.verifiedAt === null);
    assert.deepEqual(await prisma.selectedSitSuperAdminSetupFactorAttempt.findUniqueOrThrow({ where: { factorId: first.factorId } }), attempt);
    await assert.rejects(() => setup.cancel(firstCap));
    await assert.rejects(() => factor.beginTotp(firstCap, firstPassword));

    // Unrelated non-selected pending factor is not eligible for selected setup cleanup.
    const unrelatedId = randomUUID();
    const unrelatedFactor = await prisma.securityFactor.create({ data: { id: unrelatedId, userId: incumbent.id, kind: 'TOTP',
      label: 'Synthetic unrelated pending factor', createdBySessionId: randomUUID(),
      secretCiphertext: encryptFactor(config, incumbent.id, unrelatedId, new Secret({size:20}).base32),
      expiresAt: new Date(Date.now()+300_000) } });
    // Simulate legacy abandoned pending rows in this disposable DB: first a revoked cap,
    // then an expired cap. Real fresh password proof must retire each without touching the attempt history.
    const seedAbandoned = async revoked => {
      const prior = await prisma.user.findUniqueOrThrow({where:{id:marker.userId},select:{authVersion:true}});
      const capId = randomUUID(), factorId = randomUUID(), now = Date.now();
      const issuedAt = new Date(now-120_000);
      const expiresAt = new Date(now+(revoked ? 120_000 : -60_000));
      await prisma.selectedSitSuperAdminSetupCapability.create({data:{id:capId,bindingId:marker.id,
        tokenHash:digest(randomUUID()),authVersion:prior.authVersion,emailDigest:firstCapRow.emailDigest,
        issuedAt,expiresAt,revokedAt:revoked?new Date(now-30_000):null}});
      await prisma.securityFactor.create({data:{id:factorId,userId:marker.userId,kind:'TOTP',label:'Synthetic abandoned factor',
        createdBySessionId:capId,secretCiphertext:encryptFactor(config,marker.userId,factorId,new Secret({size:20}).base32),expiresAt}});
      return prisma.selectedSitSuperAdminSetupFactorAttempt.create({data:{id:randomUUID(),capabilityId:capId,factorId,issuedAt,expiresAt}});
    };
    const assertRetired = async oldAttempt => {
      const retired = await prisma.securityFactor.findUniqueOrThrow({where:{id:oldAttempt.factorId}});
      assert(retired.revokedAt && retired.secretCiphertext===null && retired.verifiedAt===null);
      assert.deepEqual(await prisma.selectedSitSuperAdminSetupFactorAttempt.findUniqueOrThrow({where:{id:oldAttempt.id}}),oldAttempt);
      assert.deepEqual(await prisma.securityFactor.findUniqueOrThrow({where:{id:unrelatedId}}),unrelatedFactor);
    };
    console.log('[SELECTED_SIT_DISPOSABLE_PHASE] B2C_RESTART_REVOKED_CAP_RETIREMENT');
    const revokedAttempt=await seedAbandoned(true);
    const intermediatePassword='IntermediateFixtureVault95!';
    await setup.requestPasswordProof(intent.email);
    const restartProof=await mailboxProof('auth.selected_sit_superadmin.password_setup','saspassword1');
    const restartProofBefore=await prisma.selectedSitSuperAdminSetupProof.findUniqueOrThrow({where:{id:restartProof.split('.')[1]}});
    const restartUserBefore=await prisma.user.findUniqueOrThrow({where:{id:marker.userId}});
    const abandonedBefore=await prisma.securityFactor.findUniqueOrThrow({where:{id:revokedAttempt.factorId}});
    await prisma.$executeRawUnsafe(`ALTER TABLE "SecurityFactor" ADD CONSTRAINT selected_factor_restart_rollback_fixture
      CHECK ("id" <> '${revokedAttempt.factorId}'::uuid OR "revokedAt" IS NULL)`);
    try { await assert.rejects(()=>setup.confirmPasswordProof(restartProof,intermediatePassword)); }
    finally { await prisma.$executeRawUnsafe('ALTER TABLE "SecurityFactor" DROP CONSTRAINT selected_factor_restart_rollback_fixture'); }
    assert.deepEqual(await prisma.selectedSitSuperAdminSetupProof.findUniqueOrThrow({where:{id:restartProofBefore.id}}),restartProofBefore);
    assert.deepEqual(await prisma.user.findUniqueOrThrow({where:{id:marker.userId}}),restartUserBefore);
    assert.deepEqual(await prisma.securityFactor.findUniqueOrThrow({where:{id:revokedAttempt.factorId}}),abandonedBefore);
    const {setupCapability:intermediateCap}=await setup.confirmPasswordProof(restartProof,intermediatePassword);
    await setup.requestMailboxProof(intermediateCap);
    await setup.confirmMailboxProof(intermediateCap,await mailboxProof('auth.selected_sit_superadmin.mailbox_verify','sasmailbox1'));
    await assertRetired(revokedAttempt);
    await assert.rejects(()=>factor.confirmTotp(intermediateCap,revokedAttempt.factorId,'000000',intermediatePassword));
    await setup.cancel(intermediateCap);
    console.log('[SELECTED_SIT_DISPOSABLE_PHASE] B2C_RESTART_EXPIRED_CAP_RETIREMENT');
    const expiredAttempt=await seedAbandoned(false);
    const secondPassword = 'NewFixtureVault94!';
    console.log('[SELECTED_SIT_DISPOSABLE_PHASE] B2C_PASSWORD_MAILBOX_SECOND');
    const cap = await setupPasswordAndMailbox(secondPassword);
    await assertRetired(expiredAttempt);
    await assertRetired(revokedAttempt);
    assert.equal(await prisma.refreshToken.count({where:{userId:marker.userId}}),0);
    await assert.rejects(() => factor.beginTotp(firstCap, secondPassword));
    console.log('[SELECTED_SIT_DISPOSABLE_PHASE] B2C_FACTOR_REPLACEMENT_ATTEMPT');
    const pending = await mounted('factor/begin',{password:secondPassword},cap);
    const otp = new TOTP({ issuer: 'ARU', secret: Secret.fromBase32(pending.secret), algorithm: 'SHA1', digits: 6, period: 30 });
    await assert.rejects(() => factor.confirmTotp(cap, first.factorId, otp.generate(), secondPassword));
    await assert.rejects(() => factor.confirmTotp(cap, expiredAttempt.factorId, otp.generate(), secondPassword));
    await assert.rejects(() => factor.confirmTotp(cap, revokedAttempt.factorId, otp.generate(), secondPassword));
    console.log('[SELECTED_SIT_DISPOSABLE_PHASE] B2C_NOTICE_ROLLBACK');
    const failedNotice = new SelectedSitSuperAdminFirstFactorStageB2c(prisma, config, passwords, {
      canDeliverSelectedSitSetupProof: () => true, send: async () => ({ dispatchStatus: 'FAILED' }),
    });
    await assert.rejects(() => failedNotice.confirmTotp(cap, pending.factorId, otp.generate(), secondPassword));
    assert.equal(await prisma.selectedSitSuperAdminActivation.count(), 0);
    assert.equal((await prisma.securityFactor.findUniqueOrThrow({ where: { id: pending.factorId } })).verifiedAt, null);
    assert.equal((await prisma.selectedSitSuperAdminSetupFactorAttempt.findUniqueOrThrow({ where: { factorId: pending.factorId } })).attempts, 0);
    assert.equal(await prisma.securityRecoveryCode.count({ where: { userId: marker.userId } }), 0);
    await assert.rejects(async () => tokens.generateTokens(await getPrincipal(), request, response), denied);

    console.log('[SELECTED_SIT_DISPOSABLE_PHASE] B2C_ACTIVATION');
    const activated = await mounted('factor/confirm',{factorId:pending.factorId,code:otp.generate(),password:secondPassword},cap);
    assert.deepEqual(Object.keys(activated).sort(), ['expiresAt','next','ok','recoveryCodes']);
    assert.equal(activated.next, 'SIGN_IN_AGAIN');
    assert.equal(activated.recoveryCodes.length, 10);
    const activation = await prisma.selectedSitSuperAdminActivation.findUniqueOrThrow({ where: { bindingId: marker.id } });
    assert.equal(activation.factorId, pending.factorId);
    assert.equal(await prisma.securityFactor.count({ where: { userId: marker.userId, verifiedAt: { not: null } } }), 1);
    const storedCodes = await prisma.securityRecoveryCode.findMany({ where: { userId: marker.userId } });
    console.log('[SELECTED_SIT_DISPOSABLE_PHASE] B2C_RECOVERY_CODE_HASH_REPLAY');
    assert.equal(storedCodes.length, 10);
    assert(storedCodes.every(row => /^[a-f0-9]{64}$/.test(row.codeHash) && !activated.recoveryCodes.includes(row.codeHash)));
    assert.equal(await prisma.refreshToken.count({ where: { userId: marker.userId } }), 0);
    await assert.rejects(() => factor.confirmTotp(cap, pending.factorId, otp.generate(), secondPassword));
    console.log('[SELECTED_SIT_DISPOSABLE_PHASE] B2C_ENCRYPTED_NOTICE');
    const notice = await prisma.emailOutbox.findFirstOrThrow({ where: { recipientUserId: marker.userId,
      scenarioKey: 'auth.selected_sit_superadmin.factor_verified' } });
    assert(notice.html.startsWith('aru-mail:v1.') && notice.text === null);
    const noticeBody = readOutboxBody(notice);
    assert(activated.recoveryCodes.every(code => !noticeBody.text.includes(code)));
    assert.equal(await selectedSitSetupProofStillDeliverable(prisma, notice), true);
    console.log('[SELECTED_SIT_DISPOSABLE_PHASE] B2C_STALE_NOTICE_DISPATCH');
    delete process.env.SELECTED_SIT_SUPERADMIN_ACTIVATION_ENABLED;
    try {
      assert.equal(await selectedSitSetupProofStillDeliverable(prisma, notice), false);
      let providerCalls = 0;
      const dispatcher = new EmailOutboxDispatcherService(prisma, {
        canDeliverSelectedSitSetupProof: () => true,
        sendNow: async () => { providerCalls++; throw new Error('No provider call is allowed'); },
      });
      assert.equal(await dispatcher.dispatchRow({ id: notice.id }), 'SKIPPED');
      assert.equal(providerCalls, 0);
      const skipped = await prisma.emailOutbox.findUniqueOrThrow({ where: { id: notice.id } });
      assert.equal(skipped.status, 'COMPLETED');
      assert.equal(skipped.lastError, 'SELECTED_SETUP_PROOF_UNAVAILABLE');
    } finally { process.env.SELECTED_SIT_SUPERADMIN_ACTIVATION_ENABLED = 'true'; }

    // Normal access begins only after owner signs in anew; selected identity cannot inherit the SIT MFA exemption.
    console.log('[SELECTED_SIT_DISPOSABLE_PHASE] B2C_FRESH_NORMAL_TOKEN');
    const principal = await getPrincipal();
    const issued = await tokens.generateTokens(principal, request, response);
    const sid = issued.refreshToken.split('.')[0];
    const actor = { id: principal.id, sid, authVersion: principal.authVersion, role: 'SuperAdmin' };
    assert.equal((await resolveCurrentPrincipal(prisma, { sub: actor.id, sid, authVersion: actor.authVersion,
      role: actor.role, type: principal.type })).id, actor.id);
    assert.equal((await prisma.$transaction(tx => lockCurrentSecurityActor(tx, actor))).user.id, actor.id);
    console.log('[SELECTED_SIT_DISPOSABLE_PHASE] B2C_STRICT_MFA_POLICY');
    assert.equal(hasSuperAdminTestMfaException('SuperAdmin', 'sit', false), true);
    assert.equal(hasSuperAdminTestMfaException('SuperAdmin', 'sit', true), false);
    assert.equal(requiredRecoveryApprovals('SuperAdmin', true), 2);
    assert.equal(requiredRecoveryApprovals('SuperAdmin', false), 0);
    const access = new AdaptiveAccessService(prisma, config);
    const strong = new StrongAuthenticationService(prisma, config, passwords, email);
    const operation = (sensitivity, method, route) => {
      const raw = { actor, policy: { sensitivity, scope: 'ADMIN', action: 'admin.selected-fixture' }, method, route, path: route,
        body: method === 'GET' ? null : { fixture: true }, requiredRoles: ['SuperAdmin'], requiredAdminPermissions: [] };
      return { ...raw, requestId: randomUUID(), operationDigest: access.digest(raw) };
    };
    const risk = { actorId: actor.id, sessionId: sid, authVersion: actor.authVersion, sequence: 1,
      observedAt: Date.now(), state: 'NORMAL', score: 0, reasons: [] };
    console.log('[SELECTED_SIT_DISPOSABLE_PHASE] B2C_SENSITIVE_READ_PROOF');
    const read = operation('SENSITIVE_READ','GET','/admin/users');
    let readChallenge;
    try { await access.authorize(read, risk); assert.fail('Selected SA must require strong verification'); }
    catch (error) { assert.equal(error.getStatus(), 428); readChallenge = error.getResponse().challengeId; }
    assert(readChallenge);
    await strong.verify(actor, readChallenge, { recoveryCode: activated.recoveryCodes[0] });
    await access.authorize(read, { ...risk, observedAt: Date.now() });
    console.log('[SELECTED_SIT_DISPOSABLE_PHASE] B2C_CRITICAL_ACTION_PROOF');
    const critical = operation('CRITICAL_CHANGE','POST','/admin/users/fixture');
    let criticalChallenge;
    try { await access.authorize(critical, risk); assert.fail('Selected SA critical action needs exact proof'); }
    catch (error) { assert.equal(error.getStatus(), 428); criticalChallenge = error.getResponse().challengeId; }
    assert(criticalChallenge);
    critical.proof = (await strong.verify(actor, criticalChallenge, { recoveryCode: activated.recoveryCodes[1] })).actionProof;
    await access.authorize(critical, { ...risk, observedAt: Date.now() });
    console.log('[SELECTED_SIT_DISPOSABLE_PHASE] B2C_ACTION_PROOF_CONSUMPTION');
    await securityRequestContext.run({ operation: critical, request: createSecurityLease() },
      () => withSecurityTransaction(prisma, async () => 'fixture-no-effect'));
    const consumed = await prisma.securityStepUpChallenge.findUniqueOrThrow({ where: { id: criticalChallenge } });
    assert(consumed.usedAt && consumed.usedByRequestId === critical.requestId);

    console.log('[SELECTED_SIT_DISPOSABLE_PHASE] B2C_DISTINCT_REVIEWERS_NESTED');
    await require('./selected-sit-superadmin-reviewed-recovery-scenarios.cjs')({prisma,config,passwords,email,tokens,request,response,actor,
      selectedPassword:secondPassword,selectedCodes:activated.recoveryCodes.slice(2),selectedFactorId:pending.factorId,incumbentId:incumbent.id});
    console.log('[SELECTED_SIT_DISPOSABLE_PHASE] B2C_LEASE_EXPIRY');
    // Recovery may revoke the old session: issue and verify a fresh current session first.
    const freshPrincipal=await getPrincipal();
    const fresh=await tokens.generateTokens(freshPrincipal,request,response);
    const freshSid=fresh.refreshToken.split('.')[0];
    const freshActor={id:freshPrincipal.id,sid:freshSid,authVersion:freshPrincipal.authVersion,role:'SuperAdmin'};
    const freshClaims={sub:freshActor.id,sid:freshSid,authVersion:freshActor.authVersion,role:freshActor.role,type:freshPrincipal.type};
    assert.equal((await resolveCurrentPrincipal(prisma,freshClaims)).id,freshActor.id);
    assert.equal((await prisma.$transaction(tx=>lockCurrentSecurityActor(tx,freshActor))).user.id,freshActor.id);
    const freshRow=await prisma.refreshToken.findUniqueOrThrow({where:{id:freshSid}});
    assert(freshRow.expiresAt.getTime()<=marker.expiresAt.getTime());
    const decoded=new JwtService().decode(fresh.accessToken);
    assert(decoded.exp*1000<=marker.expiresAt.getTime());
    const originalClock = Date.now;
    Date.now = () => marker.expiresAt.getTime() + 1;
    try {
      await assert.rejects(()=>tokens.generateTokens(freshPrincipal,request,response),denied);
      await assert.rejects(()=>tokens.refreshToken(fresh.refreshToken,request,response),denied);
      await assert.rejects(()=>resolveCurrentPrincipal(prisma,freshClaims),denied);
      await assert.rejects(()=>prisma.$transaction(tx=>lockCurrentSecurityActor(tx,freshActor)),denied);
    } finally { Date.now = originalClock; }
    assert.equal(await prisma.selectedSitSuperAdminReservation.count(),1);
    console.log('[SELECTED_SIT_DISPOSABLE_PHASE] B2C_ACCOUNT_EXPIRY_ALL_NORMAL_AUTHORITY_DENIED');
    // Late action proof cannot bind a future account expiry, even with an
    // immutable matching fixture reservation. No role/session is created.
    const lateId=randomUUID(),lateNow=Date.now(),lateIntent={email:'late-bind@example.invalid',configuredCap:2,
      expiresAt:new Date(lateNow+60_000).toISOString(),actionExpiresAt:new Date(lateNow-1000).toISOString(),
      nonceDigest:digest(randomUUID()),deploymentActorDigest:digest('fixture-deployment'),ownerAuthorityDigest:digest('fixture-owner')};
    const lateDigest=seedReservationDigest(lateIntent);
    await prisma.selectedSitSuperAdminReservation.create({data:{id:lateId,slot:1,configuredCap:2,normalizedEmail:lateIntent.email,requestDigest:lateDigest,
      nonceDigest:lateIntent.nonceDigest,deploymentActorDigest:lateIntent.deploymentActorDigest,ownerAuthorityDigest:lateIntent.ownerAuthorityDigest,
      issuedAt:new Date(lateNow-60_000),expiresAt:new Date(lateIntent.expiresAt),state:'UNBOUND_QUARANTINE'}});
    await assert.rejects(()=>bindSelectedSitSuperAdminStageB1(prisma,lateId,lateIntent,{trustedDeploymentVerified:true,ownerAuthorizationVerified:true,ownerAuthorizedRequestDigest:lateDigest}));
    assert.equal(await prisma.selectedSitSuperAdminBinding.count(),1);
    assert.equal(await prisma.user.count({where:{email:lateIntent.email}}),0);
    console.log('[SELECTED_SIT_DISPOSABLE_PHASE] B2C_LEASE_REVOCATION');
    const reasonDigest = digest('synthetic selected lease revocation');
    const ownerAuthorizationDigest = digest(JSON.stringify(['selected-sit-revoke-v1', marker.id, reasonDigest]));
    await assert.rejects(() => revokeSelectedSitSuperAdminStageB2c(prisma, { bindingId: marker.id, reasonDigest,
      ownerAuthorizationDigest, trustedDeploymentVerified: true, ownerAuthorizationVerified: false }));
    await revokeSelectedSitSuperAdminStageB2c(prisma, { bindingId: marker.id, reasonDigest,
      ownerAuthorizationDigest, trustedDeploymentVerified: true, ownerAuthorizationVerified: true });
    assert.equal(await prisma.refreshToken.count({ where: { userId: marker.userId } }), 0);
    await assert.rejects(async () => tokens.generateTokens(await getPrincipal(), request, response), denied);
    for (const oldAttempt of [attempt, revokedAttempt, expiredAttempt]) {
      assert.deepEqual(await prisma.selectedSitSuperAdminSetupFactorAttempt.findUniqueOrThrow({where:{id:oldAttempt.id}}),oldAttempt);
    }
    assert.deepEqual(await prisma.securityFactor.findUniqueOrThrow({where:{id:unrelatedId}}),unrelatedFactor);
    assert.deepEqual(await prisma.user.findUniqueOrThrow({ where: { id: incumbent.id } }), incumbent);
    assert.equal(await prisma.user.count({ where: { role: 'SuperAdmin' } }), 2);
  } finally {
    if(mountedServer)await new Promise(resolve=>{mountedServer.close(resolve);mountedServer.closeAllConnections?.();});
    closeMount?.();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
};
