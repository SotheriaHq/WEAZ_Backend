const assert = require('node:assert/strict');
const { randomBytes, randomUUID, createHash } = require('node:crypto');
const { EmailOutboxDispatcherService } = require('../src/notifications/email-outbox-dispatcher.service');
const { selectedSitSetupProofStillDeliverable } = require('../src/email/selected-sit-setup-outbox-policy');
const { EmailService } = require('../src/email/email.service');
const { readOutboxBody } = require('../src/email/email-outbox-body');
const { PasswordService } = require('../src/auth/helper/password.service');
const { SelectedSitSuperAdminSetupStageB2b, lockSelectedSitSetupActor } = require('../src/auth/access/seeded-superadmin-setup.stage-b2b');

module.exports = async ({ prisma, user, marker, ordinaryEmail, tokenService, req }) => {
  console.log('[SELECTED_SIT_DISPOSABLE_PHASE] B2B_IDENTITY_FENCE');
  assert.equal(process.env.GITHUB_ACTIONS, 'true');
  assert.equal(process.env.SELECTED_SIT_SUPERADMIN_DISPOSABLE_TEST, '1');
  const [{ name, addr }] = await prisma.$queryRaw`SELECT current_database() AS name, host(inet_server_addr()) AS addr`;
  assert(/^wiez_seed_reservation_test_[a-f0-9]{32}$/.test(name));
  assert(['127.0.0.1', '::1'].includes(addr));
  const keys = ['SELECTED_SIT_SUPERADMIN_SETUP_ENABLED', 'EMAIL_OUTBOX_ENCRYPT_BODIES', 'EMAIL_OUTBOX_BODY_KEY', 'EMAIL_OUTBOX_BODY_KEY_PREVIOUS'];
  const saved = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  // Real transactional encrypted outbox method; deliberately no provider or transport constructed.
  console.log('[SELECTED_SIT_DISPOSABLE_PHASE] B2B_OUTBOX_SETUP');
  const actualOutbox = Object.create(EmailService.prototype);
  const realFixtureConfig = { mode: 'live', resendApiKey: 'synthetic-fixture-not-a-provider-key', from: 'Synthetic <fixture@example.invalid>',
    fromAddress: 'fixture@example.invalid', redirectTo: null, logIntendedRecipient: false };
  actualOutbox.emailConfig = realFixtureConfig;
  const email = { canDeliverSelectedSitSetupProof: address => actualOutbox.canDeliverSelectedSitSetupProof(address), send: async (...args) => {
    assert(args[5], 'Setup mail must use the actual transaction, never transport');
    assert(!args[4]?.dispatchImmediately);
    return actualOutbox.send(...args);
  } };
  const svc = new SelectedSitSuperAdminSetupStageB2b(prisma, new PasswordService(), email);
  const proofRows = prisma.selectedSitSuperAdminSetupProof;
  const caps = prisma.selectedSitSuperAdminSetupCapability;
  const mailboxToken = async (scenario, prefix) => {
    const row = await prisma.emailOutbox.findFirstOrThrow({ where: { recipientUserId: user.id, scenarioKey: scenario }, orderBy: { createdAt: 'desc' } });
    assert(row.html.startsWith('aru-mail:v1.'));
    assert.equal(row.text, null);
    const body = readOutboxBody(row);
    const found = body.text.match(new RegExp(prefix + '\\.[a-f0-9-]{36}\\.[A-Za-z0-9_-]{43}'));
    assert(found, 'Synthetic encrypted outbox proof must decode in memory');
    assert(!row.html.includes(found[0]));
    return found[0];
  };
  const neutral = { message: 'If the selected account is eligible, a setup proof will be sent.' };
  try {
    console.log('[SELECTED_SIT_DISPOSABLE_PHASE] B2B_DISABLED_ENCRYPTION_NEGATIVES');
    process.env.SELECTED_SIT_SUPERADMIN_SETUP_ENABLED = 'false';
    process.env.EMAIL_OUTBOX_ENCRYPT_BODIES = 'true';
    process.env.EMAIL_OUTBOX_BODY_KEY = randomBytes(32).toString('base64');
    delete process.env.EMAIL_OUTBOX_BODY_KEY_PREVIOUS;
    assert.deepEqual(await svc.requestPasswordProof(user.email), neutral);
    assert.equal(await proofRows.count(), 0);
    process.env.SELECTED_SIT_SUPERADMIN_SETUP_ENABLED = 'true';
    process.env.EMAIL_OUTBOX_ENCRYPT_BODIES = 'false';
    assert.deepEqual(await svc.requestPasswordProof(user.email), neutral);
    assert.equal(await proofRows.count(), 0);
    process.env.EMAIL_OUTBOX_ENCRYPT_BODIES = 'true';
    console.log('[SELECTED_SIT_DISPOSABLE_PHASE] B2B_ORDINARY_EMAIL_NEGATIVE');
    assert.deepEqual(await svc.requestPasswordProof(ordinaryEmail), neutral);
    assert.equal(await proofRows.count(), 0);
    console.log('[SELECTED_SIT_DISPOSABLE_PHASE] B2B_MAIL_TRANSPORT_POLICY');
    for (const config of [
      { ...realFixtureConfig, mode: 'log_only' },
      { ...realFixtureConfig, mode: 'redirect', redirectTo: 'wrong-recipient@example.invalid' },
      { ...realFixtureConfig, mode: 'redirect', redirectTo: user.email, logIntendedRecipient: true },
    ]) {
      actualOutbox.emailConfig = config;
      assert.equal(actualOutbox.canDeliverSelectedSitSetupProof(user.email), false);
      assert.deepEqual(await svc.requestPasswordProof(user.email), neutral);
      assert.equal(await proofRows.count(), 0);
    }
    actualOutbox.emailConfig = { ...realFixtureConfig, mode: 'redirect', redirectTo: user.email };
    assert.equal(actualOutbox.canDeliverSelectedSitSetupProof(user.email), true);
    actualOutbox.emailConfig = realFixtureConfig;
    console.log('[SELECTED_SIT_DISPOSABLE_PHASE] B2B_FAILED_OUTBOX_ROLLBACK');
    const failedOutbox = new SelectedSitSuperAdminSetupStageB2b(prisma, new PasswordService(), { canDeliverSelectedSitSetupProof: () => true, send: async () => ({ dispatchStatus: 'FAILED' }) });
    assert.deepEqual(await failedOutbox.requestPasswordProof(user.email), neutral);
    assert.equal(await proofRows.count(), 0);
    console.log('[SELECTED_SIT_DISPOSABLE_PHASE] B2B_PASSWORD_REQUEST');
    assert.deepEqual(await svc.requestPasswordProof(user.email), neutral);
    assert.equal(await proofRows.count(), 1);
    console.log('[SELECTED_SIT_DISPOSABLE_PHASE] B2B_ENCRYPTED_PASSWORD_PROOF');
    const rawPassword = await mailboxToken('auth.selected_sit_superadmin.password_setup', 'saspassword1');
    const passwordRow = await prisma.emailOutbox.findFirstOrThrow({ where: { recipientUserId: user.id,
      scenarioKey: 'auth.selected_sit_superadmin.password_setup' } });
    assert(await selectedSitSetupProofStillDeliverable(prisma, passwordRow));
    assert.equal(await selectedSitSetupProofStillDeliverable(prisma, { ...passwordRow, recipientEmailSnapshot: 'wrong@example.invalid' }), false);
    console.log('[SELECTED_SIT_DISPOSABLE_PHASE] B2B_CROSS_PURPOSE_TAMPER_DENIAL');
    await assert.rejects(() => svc.requestMailboxProof(rawPassword));
    const tampered = rawPassword.slice(0, -1) + (rawPassword.endsWith('A') ? 'B' : 'A');
    await assert.rejects(() => svc.confirmPasswordProof(tampered, 'FixtureBetterVault93!'));

    console.log('[SELECTED_SIT_DISPOSABLE_PHASE] B2B_CAPABILITY_ATOMIC_ROLLBACK');
    await prisma.$executeRawUnsafe(`CREATE FUNCTION "fixtureDenySetupCapability"() RETURNS trigger LANGUAGE plpgsql AS $test$
      BEGIN RAISE EXCEPTION 'Synthetic capability rollback'; END; $test$`);
    await prisma.$executeRawUnsafe(`CREATE TRIGGER "fixture_deny_setup_capability" BEFORE INSERT ON "SelectedSitSuperAdminSetupCapability"
      FOR EACH ROW EXECUTE FUNCTION "fixtureDenySetupCapability"()`);
    await assert.rejects(() => svc.confirmPasswordProof(rawPassword, 'FixtureBetterVault93!'));
    assert.equal((await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).password, null);
    assert.equal((await proofRows.findFirstOrThrow()).consumedAt, null);
    assert.equal(await caps.count(), 0);
    await prisma.$executeRawUnsafe(`DROP TRIGGER "fixture_deny_setup_capability" ON "SelectedSitSuperAdminSetupCapability"`);
    await prisma.$executeRawUnsafe(`DROP FUNCTION "fixtureDenySetupCapability"()`);

    console.log('[SELECTED_SIT_DISPOSABLE_PHASE] B2B_PASSWORD_CONFIRM');
    const setup = await svc.confirmPasswordProof(rawPassword, 'FixtureBetterVault93!');
    assert.deepEqual(Object.keys(setup).sort(), ['expiresAt','next','setupCapability']);
    assert(setup.setupCapability.startsWith('sascapability1.'));
    assert.equal(setup.next, 'VERIFY_MAILBOX');
    const passwordSet = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    assert.equal(passwordSet.mustResetPassword, false);
    assert.equal(passwordSet.isEmailVerified, false);
    assert.equal(passwordSet.authVersion, user.authVersion + 1);
    assert.equal(await selectedSitSetupProofStillDeliverable(prisma, passwordRow), false);
    console.log('[SELECTED_SIT_DISPOSABLE_PHASE] B2B_PASSWORD_REPLAY_HASH');
    assert(await new PasswordService().verifyPassword(passwordSet.password, 'FixtureBetterVault93!'));
    await assert.rejects(() => svc.confirmPasswordProof(rawPassword, 'FixtureBetterVault94!'));
    assert.equal(await caps.count(), 1);
    const capRow = await caps.findFirstOrThrow();
    assert(capRow.tokenHash !== setup.setupCapability && /^[a-f0-9]{64}$/.test(capRow.tokenHash));
    console.log('[SELECTED_SIT_DISPOSABLE_PHASE] B2B_CAPABILITY_TAMPER');
    const tamperedCapability = setup.setupCapability.slice(0,-1) + (setup.setupCapability.endsWith('A') ? 'B' : 'A');
    await assert.rejects(() => svc.requestMailboxProof(tamperedCapability));
    console.log('[SELECTED_SIT_DISPOSABLE_PHASE] B2B_MAILBOX_REQUEST');
    await svc.requestMailboxProof(setup.setupCapability);
    const rawMailbox = await mailboxToken('auth.selected_sit_superadmin.mailbox_verify', 'sasmailbox1');
    const mailboxRow = await prisma.emailOutbox.findFirstOrThrow({ where: { recipientUserId: user.id,
      scenarioKey: 'auth.selected_sit_superadmin.mailbox_verify' } });
    assert(await selectedSitSetupProofStillDeliverable(prisma, mailboxRow));
    console.log('[SELECTED_SIT_DISPOSABLE_PHASE] B2B_MAILBOX_CONFIRM_REPLAY');
    await assert.rejects(() => svc.confirmMailboxProof(setup.setupCapability, rawPassword));
    await assert.rejects(() => svc.confirmMailboxProof(tamperedCapability, rawMailbox));
    assert.deepEqual(await svc.confirmMailboxProof(setup.setupCapability, rawMailbox), { next: 'ENROLL_FIRST_FACTOR' });
    await assert.rejects(() => svc.confirmMailboxProof(setup.setupCapability, rawMailbox));
    const mailboxVerified = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    assert.equal(mailboxVerified.isEmailVerified, true);
    assert.equal(mailboxVerified.authVersion, passwordSet.authVersion);
    assert.equal(await selectedSitSetupProofStillDeliverable(prisma, mailboxRow), false);

    // Adversarial stale worker fixtures: a delayed expired proof and stale authVersion proof remain unusable.
    console.log('[SELECTED_SIT_DISPOSABLE_PHASE] B2B_EXPIRED_STALE_WORKER');
    for (const expired of [true, false]) {
      const id = randomUUID();
      const expiresAt = new Date(Date.now() + (expired ? -10_000 : 60_000));
      const issuedAt = new Date(Date.now() - 60_000);
      const authVersion = expired ? mailboxVerified.authVersion : mailboxVerified.authVersion - 1;
      const secretHash = createHash('sha256').update(randomUUID()).digest('hex');
      await prisma.$transaction(async tx => {
        await tx.selectedSitSuperAdminSetupProof.create({ data: { id, bindingId: marker.id,
          purpose: 'PASSWORD_SETUP', tokenHash: secretHash, authVersion, emailDigest: capRow.emailDigest, issuedAt, expiresAt } });
        const result = await actualOutbox.send(user.email, 'Synthetic delayed proof', '<p>synthetic expired fixture</p>', 'synthetic expired fixture', {
          recipientUserId: user.id, scenarioKey: 'auth.selected_sit_superadmin.password_setup',
          priority: 'P0_SECURITY', idempotencyKey: 'selected-setup-proof:' + id,
          payloadJson: { selectedSetupProofId: id, selectedSetupBindingId: marker.id,
            selectedSetupAuthVersion: authVersion, selectedSetupExpiresAtMs: expiresAt.getTime() },
        }, tx);
        assert.equal(result.dispatchStatus, 'QUEUED');
      });
      const row = await prisma.emailOutbox.findUniqueOrThrow({ where: { idempotencyKey: 'selected-setup-proof:' + id } });
      assert.equal(await selectedSitSetupProofStillDeliverable(prisma, row), false);
    }
    console.log('[SELECTED_SIT_DISPOSABLE_PHASE] B2B_STALE_OUTBOX_DISPATCH');
    let sends = 0;
    const worker = new EmailOutboxDispatcherService(prisma, {
      canDeliverSelectedSitSetupProof: address => actualOutbox.canDeliverSelectedSitSetupProof(address),
      sendNow: async () => { sends++; throw new Error('No provider call is permitted in selected-proof test'); },
    });
    await worker.dispatchPendingEmails();
    assert.equal(sends, 0);
    const selectedOutbox = await prisma.emailOutbox.findMany({ where: { recipientUserId: user.id } });
    assert.equal(selectedOutbox.length, 4);
    assert(selectedOutbox.every(row => row.status === 'COMPLETED' && row.lastError === 'SELECTED_SETUP_PROOF_UNAVAILABLE' && row.html === '' && row.text === null));
    console.log('[SELECTED_SIT_DISPOSABLE_PHASE] B2B_NORMAL_TOKEN_DENIAL');
    assert.equal(await prisma.securityFactor.count({ where: { userId: user.id } }), 0);
    assert.equal(await prisma.refreshToken.count({ where: { userId: user.id } }), 0);
    const principal = await prisma.user.findUniqueOrThrow({ where: { id: user.id },
      select: require('../src/auth/helper/prisma-select.helper').authTokenClaimsSelect });
    await assert.rejects(() => tokenService.generateTokens(principal, req, { cookie() { assert.fail('No normal setup cookie'); }, clearCookie() {} }),
      e => e?.getStatus?.() === 401 && e.message === 'Account setup is not complete');
    console.log('[SELECTED_SIT_DISPOSABLE_PHASE] B2B_QUARANTINE_ACTOR_LOCK');
    const validated = await prisma.$transaction(tx => lockSelectedSitSetupActor(tx, setup.setupCapability));
    assert.equal(validated.actor.purpose, 'SELECTED_SIT_SUPERADMIN_SETUP');
    assert.equal(validated.actor.userId, user.id);
    assert.equal(validated.actor.capabilityId, capRow.id);
    assert.equal((await prisma.selectedSitSuperAdminBinding.findUniqueOrThrow({ where: { id: marker.id } })).state, 'PENDING_QUARANTINE');

    // Revoked capability must fail; malformed normal refresh shape and cross-purpose proof never authenticate.
    console.log('[SELECTED_SIT_DISPOSABLE_PHASE] B2B_REVOKED_CAPABILITY');
    await caps.update({ where: { id: capRow.id }, data: { revokedAt: new Date() } });
    await assert.rejects(() => prisma.$transaction(tx => lockSelectedSitSetupActor(tx, setup.setupCapability)));
    await assert.rejects(() => svc.requestMailboxProof(rawMailbox));
    console.log('[SELECTED_SIT_DISPOSABLE_PHASE] B2B_EXPIRED_CAPABILITY');
    const expiredId = randomUUID();
    const expiredRaw = 'sascapability1.' + expiredId + '.' + randomBytes(32).toString('base64url');
    const expiredHash = createHash('sha256').update('aru:selected-sit:sascapability1:v1:' + expiredRaw).digest('hex');
    await caps.create({ data: { id: expiredId, bindingId: marker.id, tokenHash: expiredHash, authVersion: mailboxVerified.authVersion,
      emailDigest: capRow.emailDigest, issuedAt: new Date(Date.now() - 60_000), expiresAt: new Date(Date.now() - 10_000) } });
    await assert.rejects(() => prisma.$transaction(tx => lockSelectedSitSetupActor(tx, expiredRaw)));
    assert.equal(await prisma.refreshToken.count({ where: { userId: user.id } }), 0);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
};
