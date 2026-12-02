// Brand-delegation authorization proof: runs the production StoreService and
// brand permission services against a disposable loopback PostgreSQL database
// (fresh migrations, synthetic users, separate pooled connections) and drops it.
//
//   node scripts/verify-cycle-d-authorization.cjs [--env <path to .env>] [--out <evidence.json>]
//
// Only a loopback DATABASE_URL is accepted.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');

const argValue = (flag) => {
  const index = process.argv.indexOf(flag);
  return index > 0 ? process.argv[index + 1] : undefined;
};
const envPath = argValue('--env');
require('dotenv').config({ quiet: true, ...(envPath ? { path: envPath } : {}) });
require('ts-node').register({ transpileOnly: true });
require('tsconfig-paths/register');

const { Client } = require('pg');
const { PrismaClient } = require('@prisma/client');
const { PrismaPg } = require('@prisma/adapter-pg');
const { StoreService } = require('../src/store/store.service');
const { BrandAccessService } = require('../src/brands/brand-access.service');
const { BrandPermissionService } = require('../src/brands/permissions/brand-permission.service');

const settle = (promise) =>
  promise.then(
    (value) => ({ ok: true, value }),
    (error) => ({ ok: false, status: error?.getStatus?.() ?? null, message: error?.message }),
  );

function storeFor(prisma) {
  const permissions = new BrandPermissionService(prisma);
  return Object.assign(Object.create(StoreService.prototype), {
    prisma,
    brandPermissionService: permissions,
    brandAccessService: new BrandAccessService(prisma, permissions),
    decryptStorePaymentValue: () => null,
  });
}

async function createUser(prisma, type = 'REGULAR', status = 'ACTIVE') {
  const id = randomUUID();
  await prisma.user.create({
    data: {
      id, type, status, isEmailVerified: true,
      username: `u${id.replaceAll('-', '').slice(0, 20)}`,
      email: `${id}@example.invalid`,
    },
  });
  return id;
}

async function createBrand(prisma) {
  const ownerId = await createUser(prisma, 'BRAND');
  const brandId = randomUUID();
  await prisma.brand.create({
    data: { id: brandId, ownerId, name: `Synthetic ${brandId.slice(0, 8)}`, contactEmail: 'owner@example.invalid' },
  });
  await prisma.storePaymentAccount.create({
    data: {
      brandId, status: 'ACTIVE', bankCode: '000', bankName: 'Synthetic Bank',
      accountName: 'Synthetic Owner', accountNumberLast4: '9999', subaccountCode: `ACCT_${brandId.slice(0, 8)}`,
    },
  });
  return { ownerId, brandId };
}

async function addMember(prisma, brandId, role, extra = {}) {
  const userId = await createUser(prisma);
  const member = await prisma.brandMember.create({
    data: { brandId, userId, role, status: 'ACTIVE', joinedAt: new Date(), ...extra },
  });
  return { userId, memberId: member.id };
}

async function delegationScenarios(prisma, cases) {
  const store = storeFor(prisma);
  const { ownerId, brandId } = await createBrand(prisma);
  const viewer = await addMember(prisma, brandId, 'VIEWER');
  const support = await addMember(prisma, brandId, 'SUPPORT_AGENT');
  const catalog = await addMember(prisma, brandId, 'CATALOG_MANAGER');
  const manager = await addMember(prisma, brandId, 'MANAGER');
  const contact = async () => (await prisma.brand.findUniqueOrThrow({ where: { id: brandId } })).contactEmail;

  for (const [label, actor] of [['VIEWER', viewer], ['SUPPORT_AGENT', support], ['CATALOG_MANAGER', catalog]]) {
    const result = await settle(store.updateStoreProfile(actor.userId, { contactEmail: 'attacker@example.invalid' }));
    assert.equal(result.ok, false, `${label} profile edit must be refused`);
    assert.equal(result.status, 403);
    assert.equal(await contact(), 'owner@example.invalid');
    cases.push({ id: `D4-01-${label}`, invariant: 'membership without brand.profile.update cannot edit the store profile', result: '403, contactEmail unchanged' });
  }

  const allowed = await settle(store.updateStoreProfile(manager.userId, { tagline: 'Manager tagline' }));
  assert.equal(allowed.ok, true, allowed.message);
  const afterManager = await prisma.brand.findUniqueOrThrow({ where: { id: brandId } });
  assert.equal(afterManager.tagline, 'Manager tagline');
  cases.push({ id: 'D4-01-MANAGER', invariant: 'delegated brand.profile.update still works', result: 'updated' });

  const owner = await settle(store.updateStoreProfile(ownerId, { tagline: 'Owner tagline' }));
  assert.equal(owner.ok, true, owner.message);
  cases.push({ id: 'D4-01-OWNER', invariant: 'legal owner unaffected', result: 'updated' });

  const policyDenied = await settle(store.updateStorePolicies(catalog.userId, { returnsAccepted: false }));
  assert.equal(policyDenied.status, 403);
  assert.equal(await prisma.storePolicy.count({ where: { brandId } }), 0);
  const policyAllowed = await settle(store.updateStorePolicies(manager.userId, { returnsAccepted: false }));
  assert.equal(policyAllowed.ok, true, policyAllowed.message);
  assert.equal((await prisma.storePolicy.findUniqueOrThrow({ where: { brandId } })).returnsAccepted, false);
  cases.push({ id: 'D4-02', invariant: 'store policies need settings.update', result: 'CATALOG_MANAGER 403 with no row; MANAGER upserted' });

  const viewerStatus = await store.getStoreStatus(viewer.userId);
  assert.equal(viewerStatus.brandId, brandId);
  assert.equal(viewerStatus.paymentAccount.status, 'ACTIVE');
  assert.equal(viewerStatus.paymentAccount.isReady, true);
  for (const key of ['bankName', 'accountName', 'maskedAccountNumber', 'subaccountCode', 'bankCode'])
    assert.equal(viewerStatus.paymentAccount[key], null, `${key} must be hidden`);
  const ownerStatus = await store.getStoreStatus(ownerId);
  assert.equal(ownerStatus.paymentAccount.bankName, 'Synthetic Bank');
  assert.equal(ownerStatus.paymentAccount.maskedAccountNumber, '******9999');
  await prisma.brandPermissionGrant.create({ data: { brandMemberId: viewer.memberId, permissionCode: 'payouts.read' } });
  const grantedStatus = await store.getStoreStatus(viewer.userId);
  assert.equal(grantedStatus.paymentAccount.accountName, 'Synthetic Owner');
  assert.equal(grantedStatus.paymentAccount.subaccountCode, `ACCT_${brandId.slice(0, 8)}`);
  cases.push({ id: 'D9-01', invariant: 'payout destination needs payouts.read; setup state stays visible', result: 'VIEWER redacted; owner and explicit grant see details' });

  // Stale authority: suspension, removal and demotion each end the delegated power.
  for (const [label, data] of [['SUSPENDED', { status: 'SUSPENDED' }], ['REMOVED', { status: 'REMOVED' }]]) {
    const target = await addMember(prisma, brandId, 'MANAGER');
    await prisma.brandMember.update({ where: { id: target.memberId }, data });
    const stale = await settle(store.updateStoreProfile(target.userId, { tagline: 'stale' }));
    assert.equal(stale.ok, false, `${label} member must be refused`);
    cases.push({ id: `D8-STALE-${label}`, invariant: 'inactive membership grants nothing', result: `refused (${stale.status})` });
  }
  const demoted = await addMember(prisma, brandId, 'MANAGER');
  await prisma.brandMember.update({ where: { id: demoted.memberId }, data: { role: 'VIEWER' } });
  const demotedResult = await settle(store.updateStoreProfile(demoted.userId, { tagline: 'demoted' }));
  assert.equal(demotedResult.status, 403);
  cases.push({ id: 'D2-DEMOTION', invariant: 'demotion removes role-default permissions immediately', result: '403' });

  // Cross-brand: a manager of brand A cannot reach brand B through these routes.
  const other = await createBrand(prisma);
  const otherBefore = await prisma.brand.findUniqueOrThrow({ where: { id: other.brandId } });
  await store.updateStoreProfile(manager.userId, { tagline: 'still own brand' });
  const otherAfter = await prisma.brand.findUniqueOrThrow({ where: { id: other.brandId } });
  assert.equal(otherAfter.tagline, otherBefore.tagline);
  cases.push({ id: 'D3-CROSS-BRAND', invariant: 'membership-resolved writes stay on the member brand', result: 'other brand untouched' });

  // Multi-brand: two memberships are refused instead of guessing.
  const multi = await addMember(prisma, brandId, 'MANAGER');
  await prisma.brandMember.create({ data: { brandId: other.brandId, userId: multi.userId, role: 'MANAGER', status: 'ACTIVE' } });
  const ambiguous = await settle(store.updateStoreProfile(multi.userId, { tagline: 'ambiguous' }));
  assert.equal(ambiguous.status, 400);
  cases.push({ id: 'D3-MULTI-BRAND', invariant: 'ambiguous membership is refused', result: '400' });
}

async function concurrencyScenarios(prisma, otherPrisma, cases) {
  // Revocation racing a delegated write over separate connections. After the
  // revocation commits, no later write may succeed.
  const { brandId } = await createBrand(prisma);
  const rounds = [];
  for (let round = 0; round < 12; round += 1) {
    const actor = await addMember(prisma, brandId, 'MANAGER');
    const write = settle(storeFor(prisma).updateStoreProfile(actor.userId, { tagline: `round ${round}` }));
    const revoke = otherPrisma.brandMember.update({ where: { id: actor.memberId }, data: { status: 'REMOVED' } });
    const [writeResult] = await Promise.all([write, revoke]);
    const after = await settle(storeFor(prisma).updateStoreProfile(actor.userId, { tagline: `after ${round}` }));
    assert.equal(after.ok, false, 'a write after the revocation committed must be refused');
    rounds.push(writeResult.ok ? 'write-before-revoke' : `refused-${writeResult.status}`);
  }
  cases.push({
    id: 'D6-REVOKE-RACE',
    invariant: 'once revocation commits, the next write is refused; an in-flight write may land first (check-then-write, documented residual window)',
    result: rounds.reduce((acc, r) => ({ ...acc, [r]: (acc[r] ?? 0) + 1 }), {}),
  });
}

const KEPT_WHILE_OWNER_SUSPENDED = ['orders.read', 'orders.update', 'messages.read', 'messages.reply'];
const FROZEN_WHILE_OWNER_SUSPENDED = ['brand.profile.update', 'catalog.write', 'catalog.read', 'settings.update', 'brand.staff.manage', 'payouts.read'];

async function suspendedOwnerScenarios(prisma, cases) {
  // Owner decision DD-1 (2 December): while the legal owner is admin-suspended or
  // not ACTIVE, every delegate (co-owners included) keeps only order and message
  // work. An automatic login-lockout suspension does not restrict staff.
  const store = storeFor(prisma);
  const permissions = new BrandPermissionService(prisma);
  const access = new BrandAccessService(prisma, permissions);
  const { ownerId, brandId } = await createBrand(prisma);
  const manager = await addMember(prisma, brandId, 'MANAGER');
  const support = await addMember(prisma, brandId, 'SUPPORT_AGENT');
  const coOwner = await addMember(prisma, brandId, 'OWNER');
  const tagline = async () => (await prisma.brand.findUniqueOrThrow({ where: { id: brandId } })).tagline;
  const setOwner = (data) => prisma.user.update({ where: { id: ownerId }, data });
  const sqlAllows = async (userId, code) => (await permissions.getPermittedBrandIds(userId, [brandId], code)).has(brandId);
  const listAllows = async (userId, code) => (await permissions.getBrandIdsWithPermission(userId, code)).includes(brandId);

  const assertRestricted = async (label) => {
    const before = await tagline();
    const edit = await settle(store.updateStoreProfile(manager.userId, { tagline: `during ${label}` }));
    assert.equal(edit.ok, false, `${label}: MANAGER profile edit must be refused`);
    assert.equal(edit.status, 403);
    assert.equal(await tagline(), before);
    for (const actor of [manager, coOwner]) {
      for (const code of KEPT_WHILE_OWNER_SUSPENDED) {
        assert.equal(await permissions.hasPermission(actor.userId, brandId, code), true, `${label}: ${code} kept`);
        assert.equal(await sqlAllows(actor.userId, code), true, `${label}: SQL ${code} kept`);
        assert.equal(await listAllows(actor.userId, code), true, `${label}: list ${code} kept`);
      }
      for (const code of FROZEN_WHILE_OWNER_SUSPENDED) {
        assert.equal(await permissions.hasPermission(actor.userId, brandId, code), false, `${label}: ${code} frozen`);
        assert.equal(await sqlAllows(actor.userId, code), false, `${label}: SQL ${code} frozen`);
        assert.equal(await listAllows(actor.userId, code), false, `${label}: list ${code} frozen`);
      }
    }
    // Restriction narrows, never grants: SUPPORT_AGENT never had orders.update.
    assert.equal(await permissions.hasPermission(support.userId, brandId, 'orders.read'), true);
    assert.equal(await permissions.hasPermission(support.userId, brandId, 'orders.update'), false);
    // Co-owner loses owner-only powers too.
    assert.equal(await access.isBrandOwner(coOwner.userId, brandId), false, `${label}: co-owner ownership suspended`);
    assert.equal((await settle(access.assertBrandOwnerAndResolve(coOwner.userId, brandId))).status, 403);
    assert.equal((await settle(access.assertCanManageStaffWithPermission(coOwner.userId, brandId))).status, 403);
    assert.equal((await settle(permissions.getMemberPermissions(coOwner.userId, brandId, manager.memberId))).status, 403);
  };

  await setOwner({ status: 'SUSPENDED', adminSuspendedAt: new Date(), adminSuspendedReason: 'Brand suspended by admin' });
  await assertRestricted('admin suspension');
  cases.push({
    id: 'D8-01-ADMIN-SUSPENDED',
    invariant: 'admin-suspended owner: delegates and co-owners keep only orders.read/update and messages.read/reply (service, SQL and list paths)',
    result: 'profile edit 403 with no change; kept codes allowed; frozen codes refused; co-owner owner powers 403',
  });

  await setOwner({ status: 'DEACTIVATED', adminSuspendedAt: null, adminSuspendedReason: null });
  await assertRestricted('deactivated owner');
  cases.push({ id: 'D8-01-DEACTIVATED', invariant: 'owner not ACTIVE for another reason restricts delegates the same way', result: 'restricted' });

  const { LOGIN_LOCKOUT_SUSPENSION_REASON } = require('../src/auth/helper/login-lockout.constants');
  await setOwner({ status: 'SUSPENDED', adminSuspendedAt: new Date(), adminSuspendedReason: LOGIN_LOCKOUT_SUSPENSION_REASON });
  const lockoutEdit = await settle(store.updateStoreProfile(manager.userId, { tagline: 'during lockout' }));
  assert.equal(lockoutEdit.ok, true, lockoutEdit.message);
  assert.equal(await tagline(), 'during lockout');
  for (const code of FROZEN_WHILE_OWNER_SUSPENDED.filter((code) => code !== 'brand.staff.manage' && code !== 'payouts.read'))
    assert.equal(await sqlAllows(manager.userId, code), true, `lockout: SQL ${code} unaffected`);
  assert.equal(await access.isBrandOwner(coOwner.userId, brandId), true);
  assert.equal(await permissions.hasPermission(coOwner.userId, brandId, 'payouts.read'), true);
  cases.push({ id: 'D8-01-LOGIN-LOCKOUT', invariant: 'an automatic login-lockout suspension does not restrict staff (a stranger could trigger it)', result: 'MANAGER edit succeeded; co-owner keeps owner powers' });

  await setOwner({ status: 'ACTIVE', adminSuspendedAt: null, adminSuspendedReason: null });
  const restored = await settle(store.updateStoreProfile(manager.userId, { tagline: 'after reactivation' }));
  assert.equal(restored.ok, true, restored.message);
  assert.equal(await sqlAllows(manager.userId, 'catalog.write'), true);
  assert.equal(await access.isBrandOwner(coOwner.userId, brandId), true);
  cases.push({ id: 'D8-01-REACTIVATED', invariant: 'reactivating the owner restores delegated permissions immediately', result: 'restored' });
}

async function migrate(testUrl, database) {
  const code = await new Promise((resolve, reject) => {
    let diagnostics = '';
    const child = spawn(process.execPath, ['node_modules/prisma/build/index.js', 'migrate', 'deploy'], {
      cwd: path.resolve(__dirname, '..'),
      env: { ...process.env, DATABASE_URL: testUrl, THREADLY_PRISMA_SKIP_SEED: 'true' },
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    for (const stream of [child.stdout, child.stderr])
      stream.on('data', (chunk) => { diagnostics = (diagnostics + chunk.toString()).slice(-16000); });
    child.once('error', reject);
    child.once('close', (exit) => {
      if (exit !== 0)
        console.error(`Migration for ${database} exited ${exit}:\n` +
          diagnostics.replace(/postgres(?:ql)?:\/\/\S+/g, '[database-url-redacted]'));
      resolve(exit);
    });
  });
  assert.equal(code, 0, 'fresh schema migration must pass');
}

async function main() {
  const source = new URL(process.env.DATABASE_URL || '');
  assert(['localhost', '127.0.0.1', '[::1]'].includes(source.hostname), 'Loopback database required');
  const database = `aru_cycle_d_${randomUUID().replaceAll('-', '')}`;
  const adminUrl = new URL(source);
  adminUrl.pathname = '/postgres';
  const testUrl = new URL(source);
  testUrl.pathname = `/${database}`;
  testUrl.searchParams.set('options', '-c timezone=UTC');
  const admin = new Client({ connectionString: adminUrl.toString() });
  const evidence = {
    checkedAt: new Date().toISOString(),
    database: 'ephemeral aru_cycle_d_<uuid> on loopback PostgreSQL, dropped afterwards',
    passed: false,
    cleanupPassed: false,
    cases: [],
  };
  let prisma;
  let otherPrisma;
  let created = false;
  await admin.connect();
  try {
    evidence.postgresVersion = (await admin.query('SHOW server_version')).rows[0].server_version;
    await admin.query(`CREATE DATABASE "${database}"`);
    created = true;
    await migrate(testUrl.toString(), database);
    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: testUrl.toString() }) });
    otherPrisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: testUrl.toString() }) });
    const [{ name }] = await prisma.$queryRaw`SELECT current_database() AS name`;
    assert.match(name, /^aru_cycle_d_[a-f0-9]{32}$/);
    await delegationScenarios(prisma, evidence.cases);
    await concurrencyScenarios(prisma, otherPrisma, evidence.cases);
    await suspendedOwnerScenarios(prisma, evidence.cases);
    evidence.passed = true;
  } catch (error) {
    evidence.error = String(error?.stack ?? error).replace(/postgres(?:ql)?:\/\/\S+/g, '[database-url-redacted]');
    process.exitCode = 1;
  } finally {
    await prisma?.$disconnect().catch(() => {});
    await otherPrisma?.$disconnect().catch(() => {});
    if (created) {
      await admin.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`)
        .catch(() => admin.query(`DROP DATABASE IF EXISTS "${database}"`));
      const left = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [database]);
      evidence.cleanupPassed = left.rowCount === 0;
    }
    await admin.end();
    const out = argValue('--out');
    if (out) await fs.writeFile(out, `${JSON.stringify(evidence, null, 2)}\n`);
    console.log(JSON.stringify(evidence, null, 2));
    if (!evidence.cleanupPassed) process.exitCode = 1;
  }
}

main();
