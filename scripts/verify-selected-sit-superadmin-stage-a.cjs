// Source-only Stage A. Run only inside the exact existing GitHub Actions disposable PostgreSQL service.
const assert = require('node:assert/strict');
const { randomUUID, createHash } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { Client } = require('pg');
const path = require('node:path');

// Fixed diagnostic phase only: never emit exception strings, DB addresses, URLs or record values.
let phase = 'PREFLIGHT';
async function main() {
  assert.equal(process.env.SELECTED_SIT_SUPERADMIN_DISPOSABLE_TEST, '1', 'Explicit disposable test opt-in required');
  assert(process.env.GITHUB_ACTIONS === 'true', 'Official isolated CI runner required');
  assert(process.env.DATABASE_URL === 'postgresql://postgres:ci-disposable-only@localhost:5432/postgres', 'Exact official disposable database service required');
  const source = new URL(process.env.DATABASE_URL || '');
  assert(['postgres:', 'postgresql:'].includes(source.protocol));
  assert(['localhost', '127.0.0.1', '[::1]'].includes(source.hostname), 'A loopback database is required');
  assert(!source.searchParams.has('host') && !source.searchParams.has('hostaddr') && !source.searchParams.has('service'), 'No connection routing overrides');
  const database = 'wiez_seed_reservation_test_' + randomUUID().replaceAll('-', '');
  assert(/^wiez_seed_reservation_test_[a-f0-9]{32}$/.test(database));
  const adminUrl = new URL(source); adminUrl.pathname = '/postgres';
  const testUrl = new URL(source); testUrl.pathname = '/' + database;
  const admin = new Client({ connectionString: adminUrl.toString() });
  const originalEnv = { DATABASE_URL: process.env.DATABASE_URL, APP_ENV: process.env.APP_ENV,
    SELECTED_SIT_SUPERADMIN_RESERVATION_ENABLED: process.env.SELECTED_SIT_SUPERADMIN_RESERVATION_ENABLED };
  let prisma, created = false, passed = false, cleanupPassed = false;
  try {
    phase = 'ADMIN_CONNECT';
    await admin.connect();
    phase = 'TEMP_DB_CREATE';
    await admin.query('CREATE DATABASE "' + database + '"'); created = true;
    phase = 'MIGRATION_DEPLOY';
    const result = spawnSync(process.execPath, ['node_modules/prisma/build/index.js', 'migrate', 'deploy'], {
      cwd: path.resolve(__dirname, '..'),
      env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, SystemRoot: process.env.SystemRoot,
        DATABASE_URL: testUrl.toString(), NODE_ENV: 'test', THREADLY_PRISMA_SKIP_SEED: 'true' },
      encoding: 'utf8', timeout: 300_000,
    });
    assert.equal(result.status, 0, 'Disposable migrations must succeed (logs withheld to avoid connection details)');
    phase = 'PRISMA_BOOTSTRAP';
    process.env.DATABASE_URL = testUrl.toString();
    process.env.APP_ENV = 'sit';
    process.env.SELECTED_SIT_SUPERADMIN_RESERVATION_ENABLED = 'true';
    require('ts-node').register({ transpileOnly: true });
    require('tsconfig-paths/register');
    const { PrismaService } = require('../src/prisma/prisma.service');
    const { reserveSelectedSitSuperAdminStageA, seedReservationDigest } = require('../src/auth/access/seeded-superadmin-reservation.stage-a');
    prisma = new PrismaService(); await prisma.onModuleInit();
    phase = 'TEMP_DB_IDENTITY_QUERY';
    const [db] = await prisma.$queryRaw`SELECT current_database() AS name, host(inet_server_addr()) AS addr`;
    phase = 'TEMP_DB_NAME_FENCE';
    assert.equal(db.name, database);
    phase = 'SERVER_LOOPBACK_ADDRESS_FENCE';
    assert(['127.0.0.1', '::1'].includes(db.addr), 'Disposable loopback DB identity mismatch');
    phase = 'SYNTHETIC_FIXTURE_SETUP';
    const digest = (s) => createHash('sha256').update(s).digest('hex');
    const makeIntent = (email, cap = 2) => ({ email, configuredCap: cap, expiresAt: new Date(Date.now() + 3_600_000).toISOString(), actionExpiresAt: new Date(Date.now() + 600_000).toISOString(),
      nonceDigest: digest(randomUUID()), deploymentActorDigest: digest('synthetic-deployment'), ownerAuthorityDigest: digest('synthetic-owner') });
    const authority = (intent, extra = {}) => ({ trustedDeploymentVerified: true, ownerAuthorizationVerified: true,
      ownerAuthorizedRequestDigest: seedReservationDigest(intent), ...extra });
    const reserve = (intent, extra = {}) => reserveSelectedSitSuperAdminStageA(prisma, intent, authority(intent, extra));
    const rows = prisma.selectedSitSuperAdminReservation;
    const userData = (id, email, role, extra = {}) => ({ id, username: 'fixture_' + id.replaceAll('-', ''), email,
      role, isEmailVerified: false, mustResetPassword: true, passwordCredentialStatus: 'NOT_SET', password: null, ...extra });
    const incumbent = randomUUID(), existing = randomUUID();
    await prisma.user.create({ data: userData(incumbent, 'incumbent@example.invalid', 'SuperAdmin', { status: 'DEACTIVATED' }) });
    await prisma.user.create({ data: userData(existing, 'existing@example.invalid', 'User', { pendingEmail: 'pending@example.invalid' }) });
    await prisma.adminEmailChangeRequest.create({ data: { id: randomUUID(), adminId: incumbent, currentEmail: 'incumbent@example.invalid',
      newEmail: 'pending-admin@example.invalid', status: 'PENDING_APPROVAL' } });
    const baseline = await prisma.user.findMany({ orderBy: { id: 'asc' } });
    const baselineSessions = await prisma.refreshToken.count();
    const baselineFactors = await prisma.securityFactor.count();
    const baselineEmail = await prisma.emailOutbox.count();
    const baselineAudit = await prisma.adminAuditLog.findMany({ orderBy: { id: 'asc' } });
    const baselineEmailChanges = await prisma.adminEmailChangeRequest.findMany({ orderBy: { id: 'asc' } });

    phase = 'BROKER_NEGATIVE_REAL_PG';
    await require('./selected-sit-seed-broker-negative-pg.cjs')({ prisma });
    phase = 'RESERVATION_NEGATIVE_CASES';
    const good = makeIntent('selected@example.invalid');
    process.env.SELECTED_SIT_SUPERADMIN_RESERVATION_ENABLED = 'false';
    await assert.rejects(() => reserve(good));
    process.env.SELECTED_SIT_SUPERADMIN_RESERVATION_ENABLED = 'true';
    for (const env of ['production', 'uat', 'test', '']) {
      process.env.APP_ENV = env; await assert.rejects(() => reserve(good));
    }
    process.env.APP_ENV = 'sit';
    await assert.rejects(() => reserve(good, { trustedDeploymentVerified: false }));
    await assert.rejects(() => reserve(good, { ownerAuthorizationVerified: false }));
    await assert.rejects(() => reserve(good, { ownerAuthorizedRequestDigest: digest('changed') }));
    await assert.rejects(() => reserve(makeIntent('selected@example.invalid', 1)));
    for (const email of ['existing@example.invalid', 'pending@example.invalid', 'pending-admin@example.invalid']) {
      await assert.rejects(() => reserve(makeIntent(email)));
    }
    await assert.rejects(() => reserve({ ...makeIntent('invalid@example.invalid'), expiresAt: new Date(Date.now() - 1000).toISOString() }));
    await assert.rejects(() => reserve({ ...makeIntent('late-action@example.invalid'), actionExpiresAt: new Date(Date.now() - 1000).toISOString() }));
    await assert.rejects(() => reserve({ ...makeIntent('too-long-action@example.invalid'), actionExpiresAt: new Date(Date.now() + 901_000).toISOString() }));
    assert.equal(await rows.count(), 0);

    phase = 'RESERVATION_ATOMIC_ROLLBACK';
    // Actual database rejection rolls back the atomic reservation/audit insert; no user writes.
    await prisma.$executeRawUnsafe(`CREATE FUNCTION "fixtureDenySeedReservation"() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF NEW."normalizedEmail" = 'rollback@example.invalid' THEN RAISE EXCEPTION 'Synthetic rollback'; END IF; RETURN NEW; END; $$`);
    await prisma.$executeRawUnsafe(`CREATE TRIGGER "fixture_deny_seed_reservation" BEFORE INSERT ON "SelectedSitSuperAdminReservation"
      FOR EACH ROW EXECUTE FUNCTION "fixtureDenySeedReservation"()`);
    await assert.rejects(() => reserve(makeIntent('rollback@example.invalid')));
    assert.equal(await rows.count(), 0);
    await prisma.$executeRawUnsafe(`DROP TRIGGER "fixture_deny_seed_reservation" ON "SelectedSitSuperAdminReservation"`);
    await prisma.$executeRawUnsafe(`DROP FUNCTION "fixtureDenySeedReservation"()`);

    phase = 'RESERVATION_CONCURRENT_CAP';
    // With a deactivated incumbent consuming slot 1, concurrent requests can reserve at most slot 2.
    const pair = [makeIntent('selected-a@example.invalid'), makeIntent('selected-b@example.invalid')];
    const outcomes = await Promise.allSettled(pair.map(intent => reserve(intent)));
    assert.equal(outcomes.filter(r => r.status === 'fulfilled').length, 1);
    assert.equal(await rows.count(), 1);
    const selected = await rows.findFirstOrThrow();
    assert.equal(selected.slot, 2); assert.equal(selected.state, 'UNBOUND_QUARANTINE');
    const selectedIntent = pair.find(intent => intent.email === selected.normalizedEmail);
    phase = 'RESERVATION_IMMUTABILITY';
    await assert.rejects(() => reserve(selectedIntent));
    await assert.rejects(() => reserve({ ...makeIntent('other@example.invalid'), nonceDigest: selected.nonceDigest }));
    await assert.rejects(() => reserve(makeIntent('third@example.invalid')));
    await assert.rejects(() => rows.update({ where: { id: selected.id }, data: { normalizedEmail: 'overwrite@example.invalid' } }));
    await assert.rejects(() => rows.delete({ where: { id: selected.id } }));
    assert.deepEqual(await rows.findFirstOrThrow(), selected);
    phase = 'NO_MUTATION_BASELINE';
    assert.deepEqual(await prisma.user.findMany({ orderBy: { id: 'asc' } }), baseline);
    assert.equal(await prisma.refreshToken.count(), baselineSessions);
    assert.equal(await prisma.securityFactor.count(), baselineFactors);
    assert.equal(await prisma.emailOutbox.count(), baselineEmail);
    assert.deepEqual(await prisma.adminAuditLog.findMany({ orderBy: { id: 'asc' } }), baselineAudit);
    assert.deepEqual(await prisma.adminEmailChangeRequest.findMany({ orderBy: { id: 'asc' } }), baselineEmailChanges);
    assert.equal(await prisma.user.count({ where: { email: selected.normalizedEmail } }), 0);
    phase = 'B1_B2B_SCENARIOS';
    await require('./selected-sit-superadmin-stage-b1-scenarios.cjs')({ prisma, reservation: selected, intent: selectedIntent, baseline });
    passed = true;
  } finally {
    // Preserve the last scenario phase unless cleanup itself throws.
    const priorPhase = phase;
    phase = 'DISPOSABLE_CLEANUP';
    try { if (prisma) await prisma.$disconnect(); }
    finally {
      try {
        if (created) {
          await admin.query('DROP DATABASE "' + database + '" WITH (FORCE)');
          const found = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [database]);
          cleanupPassed = found.rowCount === 0;
        }
      } finally {
        await admin.end().catch(() => undefined);
        for (const [key, value] of Object.entries(originalEnv)) {
          if (value === undefined) delete process.env[key]; else process.env[key] = value;
        }
      }
    }
    phase = priorPhase;
  }
  phase = 'CLEANUP_VERIFICATION';
  assert.equal(cleanupPassed, true, 'Disposable database cleanup unverified');
  console.log(JSON.stringify({ proof: 'SELECTED_SIT_SUPERADMIN_STAGE_A_B1_B2B_DISPOSABLE_SETUP_ONLY', passed, cleanupPassed,
    disposableBoundPrincipal: true, liveAccountCreated: false, liveCredentialIssued: false, liveRoleChanged: false, providerActions: 0 }));
}
main().catch(error => {
  // Fixed category only, never serialize the exception, message, stack or arbitrary code.
  const kind = error?.code === 'MODULE_NOT_FOUND' || error?.code === 'ERR_MODULE_NOT_FOUND' ? 'MODULE_NOT_FOUND'
    : error?.code === 'ERR_REQUIRE_ESM' ? 'REQUIRE_ESM'
    : error?.code === 'ERR_UNKNOWN_FILE_EXTENSION' ? 'UNKNOWN_FILE_EXTENSION'
    : error?.code === 'ERR_PACKAGE_PATH_NOT_EXPORTED' ? 'PACKAGE_EXPORT'
    : error?.name === 'TSError' ? 'TYPESCRIPT'
    : error?.code === 'ERR_ASSERTION' ? 'ASSERTION'
    : error instanceof SyntaxError ? 'SYNTAX'
    : error instanceof ReferenceError ? 'REFERENCE'
    : error instanceof TypeError ? 'TYPE'
    : 'OTHER';
  console.error(JSON.stringify({proof:'SELECTED_SIT_SUPERADMIN_STAGE_A_FAILURE_PHASE',phase,kind,passed:false}));
  process.exitCode = 1;
});
