const assert = require('node:assert/strict');
const { randomUUID, randomBytes, createHash } = require('node:crypto');
const { ConfigService } = require('@nestjs/config');
const { JwtService } = require('@nestjs/jwt');
const { TOTP, Secret } = require('otpauth');
const { EmailService } = require('../src/email/email.service');
const { selectedSitSetupProofStillDeliverable } = require('../src/email/selected-sit-setup-outbox-policy');
const { EmailOutboxDispatcherService } = require('../src/notifications/email-outbox-dispatcher.service');
const { readOutboxBody } = require('../src/email/email-outbox-body');
const { PasswordService } = require('../src/auth/helper/password.service');
const { TokenService } = require('../src/auth/helper/general.helper');
const { authTokenClaimsSelect } = require('../src/auth/helper/prisma-select.helper');
const { reserveSelectedSitSuperAdminStageA, seedReservationDigest } = require('../src/auth/access/seeded-superadmin-reservation.stage-a');
const { bindSelectedSitSuperAdminStageB1 } = require('../src/auth/access/seeded-superadmin-binding.stage-b1');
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
    'EMAIL_OUTBOX_BODY_KEY','EMAIL_OUTBOX_BODY_KEY_PREVIOUS'];
  const saved = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  try {
    console.log('[SELECTED_SIT_DISPOSABLE_PHASE] B2C_SYNTHETIC_SETUP');
    Object.assign(process.env, { APP_ENV: 'sit', SELECTED_SIT_SUPERADMIN_RESERVATION_ENABLED: 'true',
      SELECTED_SIT_SUPERADMIN_BINDING_ENABLED: 'true', SELECTED_SIT_SUPERADMIN_SETUP_ENABLED: 'true',
      SELECTED_SIT_SUPERADMIN_ACTIVATION_ENABLED: 'true', EMAIL_OUTBOX_ENCRYPT_BODIES: 'true',
      EMAIL_OUTBOX_BODY_KEY: randomBytes(32).toString('base64') });
    delete process.env.EMAIL_OUTBOX_BODY_KEY_PREVIOUS;
    const incumbent = await prisma.user.create({ data: { id: randomUUID(), username: 'synthetic_legacy_' + randomUUID(),
      role: 'SuperAdmin', email: 'legacy-factor@example.invalid', isEmailVerified: false,
      password: null, passwordCredentialStatus: 'NOT_SET' } });
    const digest = value => createHash('sha256').update(value).digest('hex');
    const intent = { email: 'selected-factor@example.invalid', configuredCap: 2, expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      nonceDigest: digest(randomUUID()), deploymentActorDigest: digest('synthetic-deployment'), ownerAuthorityDigest: digest('synthetic-owner') };
    const authority = { trustedDeploymentVerified: true, ownerAuthorizationVerified: true, ownerAuthorizedRequestDigest: seedReservationDigest(intent) };
    console.log('[SELECTED_SIT_DISPOSABLE_PHASE] B2C_RESERVE_BIND');
    const reserve = await reserveSelectedSitSuperAdminStageA(prisma, intent, authority);
    const binding = await bindSelectedSitSuperAdminStageB1(prisma, reserve.id, intent, authority);
    const marker = await prisma.selectedSitSuperAdminBinding.findUniqueOrThrow({ where: { id: binding.id } });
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
    const mailboxProof = async (scenario, prefix) => {
      const row = await prisma.emailOutbox.findFirstOrThrow({ where: { recipientUserId: marker.userId, scenarioKey: scenario },
        orderBy: { createdAt: 'desc' } });
      assert(row.html.startsWith('aru-mail:v1.') && row.text === null);
      const found = readOutboxBody(row).text.match(new RegExp(prefix + '\\.[a-f0-9-]{36}\\.[A-Za-z0-9_-]{43}'));
      assert(found); return found[0];
    };
    const setupPasswordAndMailbox = async password => {
      await setup.requestPasswordProof(intent.email);
      const passwordProof = await mailboxProof('auth.selected_sit_superadmin.password_setup', 'saspassword1');
      const { setupCapability } = await setup.confirmPasswordProof(passwordProof, password);
      await setup.requestMailboxProof(setupCapability);
      const proof = await mailboxProof('auth.selected_sit_superadmin.mailbox_verify', 'sasmailbox1');
      await setup.confirmMailboxProof(setupCapability, proof);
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
    assert.deepEqual(await setup.cancel(firstCap), { next: 'RESTART_SETUP' });
    await assert.rejects(() => setup.cancel(firstCap));
    await assert.rejects(() => factor.beginTotp(firstCap, firstPassword));
    const secondPassword = 'NewFixtureVault94!';
    console.log('[SELECTED_SIT_DISPOSABLE_PHASE] B2C_PASSWORD_MAILBOX_SECOND');
    const cap = await setupPasswordAndMailbox(secondPassword);
    await assert.rejects(() => factor.beginTotp(firstCap, secondPassword));
    console.log('[SELECTED_SIT_DISPOSABLE_PHASE] B2C_FACTOR_REPLACEMENT_ATTEMPT');
    const pending = await factor.beginTotp(cap, secondPassword);
    const otp = new TOTP({ issuer: 'ARU', secret: Secret.fromBase32(pending.secret), algorithm: 'SHA1', digits: 6, period: 30 });
    await assert.rejects(() => factor.confirmTotp(cap, first.factorId, otp.generate(), secondPassword));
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
    const activated = await factor.confirmTotp(cap, pending.factorId, otp.generate(), secondPassword);
    assert.deepEqual(Object.keys(activated).sort(), ['expiresAt','next','recoveryCodes']);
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
    const originalClock = Date.now;
    Date.now = () => marker.expiresAt.getTime() + 1;
    try { await assert.rejects(() => tokens.generateTokens(principal, request, response), denied); }
    finally { Date.now = originalClock; }
    console.log('[SELECTED_SIT_DISPOSABLE_PHASE] B2C_LEASE_REVOCATION');
    const reasonDigest = digest('synthetic selected lease revocation');
    const ownerAuthorizationDigest = digest(JSON.stringify(['selected-sit-revoke-v1', marker.id, reasonDigest]));
    await assert.rejects(() => revokeSelectedSitSuperAdminStageB2c(prisma, { bindingId: marker.id, reasonDigest,
      ownerAuthorizationDigest, trustedDeploymentVerified: true, ownerAuthorizationVerified: false }));
    await revokeSelectedSitSuperAdminStageB2c(prisma, { bindingId: marker.id, reasonDigest,
      ownerAuthorizationDigest, trustedDeploymentVerified: true, ownerAuthorizationVerified: true });
    assert.equal(await prisma.refreshToken.count({ where: { userId: marker.userId } }), 0);
    await assert.rejects(async () => tokens.generateTokens(await getPrincipal(), request, response), denied);
    assert.deepEqual(await prisma.user.findUniqueOrThrow({ where: { id: incumbent.id } }), incumbent);
    assert.equal(await prisma.user.count({ where: { role: 'SuperAdmin' } }), 2);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
};
