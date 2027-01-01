console.error('[SELECTED_SIT_DISPOSABLE_IMPORT] B1_BUILTINS');
const assert = require('node:assert/strict');
const { randomUUID, randomBytes, createHash } = require('node:crypto');
console.error('[SELECTED_SIT_DISPOSABLE_IMPORT] B1_NEST_CONFIG');
const { ConfigService } = require('@nestjs/config');
console.error('[SELECTED_SIT_DISPOSABLE_IMPORT] B1_NEST_JWT');
const { JwtService } = require('@nestjs/jwt');
console.error('[SELECTED_SIT_DISPOSABLE_IMPORT] B1_TOKEN_SERVICE');
const { TokenService } = require('../src/auth/helper/general.helper');
console.error('[SELECTED_SIT_DISPOSABLE_IMPORT] B1_TOKEN_SELECT');
const { authTokenClaimsSelect } = require('../src/auth/helper/prisma-select.helper');
console.error('[SELECTED_SIT_DISPOSABLE_IMPORT] B1_CURRENT_PRINCIPAL');
const { resolveCurrentPrincipal } = require('../src/auth/access/current-principal');
console.error('[SELECTED_SIT_DISPOSABLE_IMPORT] B1_TRANSACTION_ACTOR');
const { lockCurrentSecurityActor } = require('../src/auth/access/security-actor');
console.error('[SELECTED_SIT_DISPOSABLE_IMPORT] B1_RESERVATION_MODULE');
const { seedReservationDigest } = require('../src/auth/access/seeded-superadmin-reservation.stage-a');
console.error('[SELECTED_SIT_DISPOSABLE_IMPORT] B1_BINDING_MODULE');
const { bindSelectedSitSuperAdminStageB1 } = require('../src/auth/access/seeded-superadmin-binding.stage-b1');

console.error('[SELECTED_SIT_DISPOSABLE_IMPORT] B1_MODULE_READY');
module.exports = async ({ prisma, reservation, intent, baseline }) => {
  // This module is invoked only by the exact official disposable Stage A runner.
  console.log('[SELECTED_SIT_DISPOSABLE_PHASE] B1_IDENTITY_FENCE');
  assert.equal(process.env.GITHUB_ACTIONS, 'true');
  assert.equal(process.env.SELECTED_SIT_SUPERADMIN_DISPOSABLE_TEST, '1');
  const [{ name, addr }] = await prisma.$queryRaw`SELECT current_database() AS name, host(inet_server_addr()) AS addr`;
  assert(/^wiez_seed_reservation_test_[a-f0-9]{32}$/.test(name));
  assert(['127.0.0.1', '::1'].includes(addr));
  const saved = {
    APP_ENV: process.env.APP_ENV,
    SELECTED_SIT_SUPERADMIN_BINDING_ENABLED: process.env.SELECTED_SIT_SUPERADMIN_BINDING_ENABLED,
    SELECTED_SIT_SUPERADMIN_RESERVATION_ENABLED: process.env.SELECTED_SIT_SUPERADMIN_RESERVATION_ENABLED,
  };
  const authority = { trustedDeploymentVerified: true, ownerAuthorizationVerified: true,
    ownerAuthorizedRequestDigest: seedReservationDigest(intent) };
  const bind = (extra = {}) => bindSelectedSitSuperAdminStageB1(prisma, reservation.id, intent, { ...authority, ...extra });
  try {
    console.log('[SELECTED_SIT_DISPOSABLE_PHASE] B1_DISABLED_AUTHORITY_NEGATIVES');
    process.env.SELECTED_SIT_SUPERADMIN_BINDING_ENABLED = 'false';
    await assert.rejects(() => bind());
    process.env.SELECTED_SIT_SUPERADMIN_BINDING_ENABLED = 'true';
    process.env.SELECTED_SIT_SUPERADMIN_RESERVATION_ENABLED = 'false';
    await assert.rejects(() => bind());
    process.env.SELECTED_SIT_SUPERADMIN_RESERVATION_ENABLED = 'true';
    for (const env of ['production', 'uat', 'test', '']) {
      process.env.APP_ENV = env;
      await assert.rejects(() => bind());
    }
    process.env.APP_ENV = 'sit';
    await assert.rejects(() => bind({ trustedDeploymentVerified: false }));
    await assert.rejects(() => bind({ ownerAuthorizationVerified: false }));
    await assert.rejects(() => bind({ ownerAuthorizedRequestDigest: '0'.repeat(64) }));
    assert.equal(await prisma.selectedSitSuperAdminBinding.count(), 0);

    console.log('[SELECTED_SIT_DISPOSABLE_PHASE] B1_ORDINARY_CONTROL_SETUP');
    const tokenService = new TokenService(new JwtService(), prisma, new ConfigService({
      JWT_ACCESS_SECRET: randomBytes(32).toString('hex'), REFRESH_TOKEN_HASH_SECRET: randomBytes(32).toString('hex'), NODE_ENV: 'test',
    }));
    const req = { headers: { 'x-client-platform': 'mobile', 'x-wiez-security-device': 'synthetic-stage-b-device',
      'x-wiez-device-name': 'Synthetic Stage B', 'user-agent': 'Disposable fixture' }, ip: '127.0.0.1' };
    const controlResponse = { cookie() {}, clearCookie() {} };
    const markerDenied = error => error?.getStatus?.() === 401 && error.message === 'Account setup is not complete';
    const controlRow = baseline.find(row => row.role === 'User');
    assert(controlRow, 'Unmarked ordinary fixture required');
    const control = await prisma.user.findUniqueOrThrow({ where: { id: controlRow.id }, select: authTokenClaimsSelect });
    console.log('[SELECTED_SIT_DISPOSABLE_PHASE] B1_ORDINARY_TOKEN_ISSUE');
    const controlTokens = await tokenService.generateTokens(control, req, controlResponse);
    assert(controlTokens.accessToken && controlTokens.refreshToken);
    const controlSid = controlTokens.refreshToken.split('.')[0];
    console.log('[SELECTED_SIT_DISPOSABLE_PHASE] B1_ORDINARY_PRINCIPAL');
    assert.equal((await resolveCurrentPrincipal(prisma, { sub: control.id, sid: controlSid, authVersion: control.authVersion,
      role: control.role, type: control.type })).id, control.id);
    console.log('[SELECTED_SIT_DISPOSABLE_PHASE] B1_ORDINARY_TRANSACTION_LOCK');
    assert.equal((await prisma.$transaction(tx => lockCurrentSecurityActor(tx, {
      id: control.id, sid: controlSid, authVersion: control.authVersion, role: control.role,
    }))).user.id, control.id);
    console.log('[SELECTED_SIT_DISPOSABLE_PHASE] B1_ORDINARY_REFRESH');
    const controlRefreshed = await tokenService.refreshToken(controlTokens.refreshToken, req, controlResponse);
    assert(controlRefreshed.accessToken && controlRefreshed.refreshToken);
    console.log('[SELECTED_SIT_DISPOSABLE_PHASE] B1_BASELINE');
    const baselineAudit = await prisma.adminAuditLog.findMany({ orderBy: { id: 'asc' } });
    const baselineEmailChanges = await prisma.adminEmailChangeRequest.findMany({ orderBy: { id: 'asc' } });
    const baselineSessions = await prisma.refreshToken.findMany({ orderBy: { id: 'asc' } });
    const baselineFactors = await prisma.securityFactor.findMany({ orderBy: { id: 'asc' } });
    const baselineEmail = await prisma.emailOutbox.findMany({ orderBy: { id: 'asc' } });

    // An ordinary sign-up may have claimed the email after reservation. Binding must recheck and never overwrite it.
    console.log('[SELECTED_SIT_DISPOSABLE_PHASE] B1_ACCOUNT_COLLISION');
    const collisionId = randomUUID();
    await prisma.user.create({ data: { id: collisionId, username: 'collision_' + collisionId.replaceAll('-', ''),
      email: reservation.normalizedEmail, role: 'User', isEmailVerified: false, password: null, passwordCredentialStatus: 'NOT_SET' } });
    const collision = await prisma.user.findUniqueOrThrow({ where: { id: collisionId } });
    await assert.rejects(() => bind());
    assert.deepEqual(await prisma.user.findUniqueOrThrow({ where: { id: collisionId } }), collision);
    await prisma.user.delete({ where: { id: collisionId } });

    console.log('[SELECTED_SIT_DISPOSABLE_PHASE] B1_PENDING_EMAIL_COLLISION');
    const pendingId = randomUUID();
    await prisma.user.create({ data: { id: pendingId, username: 'pending_' + pendingId.replaceAll('-', ''),
      email: 'pending-b1-' + pendingId + '@example.invalid', pendingEmail: reservation.normalizedEmail,
      role: 'User', isEmailVerified: false, password: null, passwordCredentialStatus: 'NOT_SET' } });
    const pending = await prisma.user.findUniqueOrThrow({ where: { id: pendingId } });
    await assert.rejects(() => bind());
    assert.deepEqual(await prisma.user.findUniqueOrThrow({ where: { id: pendingId } }), pending);
    await prisma.user.delete({ where: { id: pendingId } });

    console.log('[SELECTED_SIT_DISPOSABLE_PHASE] B1_PENDING_ADMIN_EMAIL_COLLISION');
    const incumbent = baseline.find(row => row.role === 'SuperAdmin');
    assert(incumbent);
    const pendingAdminId = randomUUID();
    await prisma.adminEmailChangeRequest.create({ data: { id: pendingAdminId, adminId: incumbent.id, currentEmail: incumbent.email,
      newEmail: reservation.normalizedEmail, status: 'PENDING_APPROVAL' } });
    const pendingAdmin = await prisma.adminEmailChangeRequest.findUniqueOrThrow({ where: { id: pendingAdminId } });
    await assert.rejects(() => bind());
    assert.deepEqual(await prisma.adminEmailChangeRequest.findUniqueOrThrow({ where: { id: pendingAdminId } }), pendingAdmin);
    await prisma.adminEmailChangeRequest.delete({ where: { id: pendingAdminId } });

    console.log('[SELECTED_SIT_DISPOSABLE_PHASE] B1_LEGACY_CAP_DENIAL');
    const secondLegacyId = randomUUID();
    await prisma.user.create({ data: { id: secondLegacyId, username: 'extra_legacy_' + secondLegacyId.replaceAll('-', ''),
      email: 'legacy-b1-' + secondLegacyId + '@example.invalid', role: 'SuperAdmin', status: 'DEACTIVATED',
      isEmailVerified: false, password: null, passwordCredentialStatus: 'NOT_SET' } });
    await assert.rejects(() => bind());
    assert.equal(await prisma.selectedSitSuperAdminBinding.count(), 0);
    await prisma.user.delete({ where: { id: secondLegacyId } });

    // Force marker insertion failure on this actual isolated database; new User creation must roll back.
    console.log('[SELECTED_SIT_DISPOSABLE_PHASE] B1_ATOMIC_ROLLBACK');
    await prisma.$executeRawUnsafe(`CREATE FUNCTION "fixtureDenySelectedBinding"() RETURNS trigger LANGUAGE plpgsql AS $test$
      BEGIN RAISE EXCEPTION 'Synthetic marker rollback'; END; $test$`);
    await prisma.$executeRawUnsafe(`CREATE TRIGGER "fixture_deny_selected_binding" BEFORE INSERT ON "SelectedSitSuperAdminBinding"
      FOR EACH ROW EXECUTE FUNCTION "fixtureDenySelectedBinding"()`);
    await assert.rejects(() => bind());
    assert.equal(await prisma.user.count({ where: { email: reservation.normalizedEmail } }), 0);
    assert.equal(await prisma.selectedSitSuperAdminBinding.count(), 0);
    await prisma.$executeRawUnsafe(`DROP TRIGGER "fixture_deny_selected_binding" ON "SelectedSitSuperAdminBinding"`);
    await prisma.$executeRawUnsafe(`DROP FUNCTION "fixtureDenySelectedBinding"()`);

    console.log('[SELECTED_SIT_DISPOSABLE_PHASE] B1_CONCURRENT_ADMISSION');
    const concurrent = await Promise.allSettled([bind(), bind()]);
    assert.equal(concurrent.filter(x => x.status === 'fulfilled').length, 1);
    const marker = await prisma.selectedSitSuperAdminBinding.findUniqueOrThrow({ where: { reservationId: reservation.id } });
    console.log('[SELECTED_SIT_DISPOSABLE_PHASE] B1_QUARANTINE_INVARIANTS');
    assert.equal(marker.state, 'PENDING_QUARANTINE');
    const user = await prisma.user.findUniqueOrThrow({ where: { id: marker.userId } });
    assert.equal(user.role, 'SuperAdmin');
    assert.equal(user.isEmailVerified, false);
    assert.equal(user.mustResetPassword, true);
    assert.equal(user.passwordCredentialStatus, 'NOT_SET');
    assert.equal(user.password, null);
    assert.equal(await prisma.refreshToken.count({ where: { userId: user.id } }), 0);
    assert.equal(await prisma.securityFactor.count({ where: { userId: user.id } }), 0);
    assert.equal(await prisma.emailOutbox.count({ where: { recipientUserId: user.id } }), 0);
    assert.equal(await prisma.user.count({ where: { role: 'SuperAdmin' } }), 2);
    console.log('[SELECTED_SIT_DISPOSABLE_PHASE] B1_IMMUTABILITY');
    await assert.rejects(() => bind());
    await assert.rejects(() => prisma.selectedSitSuperAdminBinding.update({ where: { id: marker.id }, data: { state: 'ACTIVE' } }));
    await assert.rejects(() => prisma.selectedSitSuperAdminBinding.delete({ where: { id: marker.id } }));
    assert.deepEqual(await prisma.user.findMany({ where: { id: { in: baseline.map(u => u.id) } }, orderBy: { id: 'asc' } }), baseline);

    console.log('[SELECTED_SIT_DISPOSABLE_PHASE] B1_B2B_NESTED');
    await require('./selected-sit-superadmin-stage-b2b-scenarios.cjs')({ prisma, user, marker, ordinaryEmail: control.email, tokenService, req });

    // Adversarial disposable-only evidence: even an account with flags set by a privileged fixture cannot use normal authority.
    console.log('[SELECTED_SIT_DISPOSABLE_PHASE] B1_ADVERSARIAL_FLAGS');
    await prisma.user.update({ where: { id: user.id }, data: {
      mustResetPassword: false, isEmailVerified: true, passwordCredentialStatus: 'ENABLED', password: 'synthetic-fixture-hash',
    } });
    const principal = await prisma.user.findUniqueOrThrow({ where: { id: user.id }, select: authTokenClaimsSelect });

    const res = { cookie() { assert.fail('Quarantined identity must not receive normal cookies'); }, clearCookie() {} };
    console.log('[SELECTED_SIT_DISPOSABLE_PHASE] B1_TOKEN_DENIAL');
    await assert.rejects(() => tokenService.generateTokens(principal, req, res), markerDenied);
    assert.equal(await prisma.refreshToken.count({ where: { userId: user.id } }), 0);
    // Forge only a disposable historical normal session via the existing private test harness primitive.
    // This verifies a cryptographically valid normal refresh still cannot revive a quarantined principal.
    console.log('[SELECTED_SIT_DISPOSABLE_PHASE] B1_HISTORICAL_REFRESH_DENIAL');
    const raw = await prisma.$transaction(tx => tokenService.issueRefreshToken(user.id, principal.authVersion, req, 60_000, tx));
    const sid = raw.split('.')[0];
    const sessionBefore = await prisma.refreshToken.findUniqueOrThrow({ where: { id: sid } });
    await assert.rejects(() => tokenService.refreshToken(raw, req, res), markerDenied);
    console.log('[SELECTED_SIT_DISPOSABLE_PHASE] B1_PRINCIPAL_TRANSACTION_DENIAL');
    await assert.rejects(() => resolveCurrentPrincipal(prisma, { sub: user.id, sid, authVersion: principal.authVersion,
      role: 'SuperAdmin', type: principal.type }), markerDenied);
    await assert.rejects(() => prisma.$transaction(tx => lockCurrentSecurityActor(tx, {
      id: user.id, sid, authVersion: principal.authVersion, role: 'SuperAdmin',
    })), markerDenied);
    assert.deepEqual(await prisma.refreshToken.findUniqueOrThrow({ where: { id: sid } }), sessionBefore);
    assert.deepEqual(await prisma.selectedSitSuperAdminBinding.findUniqueOrThrow({ where: { id: marker.id } }), marker);

    // Explicit expired reservation fixture (never an issued account); insert only after all actual capacity checks.
    console.log('[SELECTED_SIT_DISPOSABLE_PHASE] B1_EXPIRED_RESERVATION');
    const expiredId = randomUUID();
    const digest = value => createHash('sha256').update(value).digest('hex');
    const expiredIntent = { ...intent, email: 'expired-b1@example.invalid', expiresAt: new Date(Date.now() - 10_000).toISOString(), actionExpiresAt: new Date(Date.now() - 20_000).toISOString(),
      nonceDigest: digest(randomUUID()) };
    const expiredDigest = seedReservationDigest(expiredIntent);
    await prisma.selectedSitSuperAdminReservation.create({ data: { id: expiredId, slot: 1, configuredCap: 2,
      normalizedEmail: expiredIntent.email, requestDigest: expiredDigest, nonceDigest: expiredIntent.nonceDigest,
      deploymentActorDigest: expiredIntent.deploymentActorDigest, ownerAuthorityDigest: expiredIntent.ownerAuthorityDigest,
      issuedAt: new Date(Date.now() - 60_000), expiresAt: new Date(expiredIntent.expiresAt), state: 'UNBOUND_QUARANTINE' } });
    await assert.rejects(() => bindSelectedSitSuperAdminStageB1(prisma, expiredId, expiredIntent, {
      ...authority, ownerAuthorizedRequestDigest: expiredDigest,
    }));
    assert.equal(await prisma.user.count({ where: { email: expiredIntent.email } }), 0);
    assert.equal(await prisma.selectedSitSuperAdminBinding.count(), 1);

    console.log('[SELECTED_SIT_DISPOSABLE_PHASE] B1_FINAL_BASELINE');
    assert.deepEqual(await prisma.adminAuditLog.findMany({ orderBy: { id: 'asc' } }), baselineAudit);
    assert.deepEqual(await prisma.adminEmailChangeRequest.findMany({ orderBy: { id: 'asc' } }), baselineEmailChanges);
    assert.deepEqual((await prisma.refreshToken.findMany({ orderBy: { id: 'asc' } })).filter(row => row.userId !== user.id), baselineSessions);
    assert.deepEqual((await prisma.securityFactor.findMany({ orderBy: { id: 'asc' } })).filter(row => row.userId !== user.id), baselineFactors);
    assert.deepEqual((await prisma.emailOutbox.findMany({ orderBy: { id: 'asc' } })).filter(row => row.recipientUserId !== user.id), baselineEmail);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
};
