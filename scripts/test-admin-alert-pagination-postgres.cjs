'use strict';
require('reflect-metadata');
require('ts-node/register/transpile-only');
require('tsconfig-paths/register');

const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { Client } = require('pg');
const { PrismaClient, Role } = require('@prisma/client');
const { PrismaPg } = require('@prisma/adapter-pg');
const { Reflector } = require('@nestjs/core');
const { GUARDS_METADATA } = require('@nestjs/common/constants');
const { JwtAuthGuard } = require('../src/auth/guard/jwt-auth.guard');
const { RolesGuard } = require('../src/auth/guard/role.guard');
const { AdminPermissionGuard } = require('../src/admin/guards/admin-permission.guard');
const { ADMIN_PERMISSIONS } = require('../src/admin/constants/permissions');
const { AdminAlertsService } = require('../src/admin/alerts/admin-alerts.service');
const { AdminAlertsController } = require('../src/admin/alerts/admin-alerts.controller');

const id = (n) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const scope = 'OP01-pagination-equal-timestamp-fixture';
const time = new Date('2026-06-01T12:00:00.000Z');
const base = (n, overrides = {}) => ({
  id: id(n),
  category: 'AUTH',
  severity: 'INFO',
  event: 'OP01_PAGINATION_SYNTHETIC',
  title: 'Synthetic alert',
  message: 'Synthetic decoy alert',
  status: 'OPEN',
  entityType: 'SyntheticAlert',
  entityId: 'OP01-fixture',
  correlationId: scope,
  metadata: { safeCount: n },
  dedupeKey: 'OP01-pagination-' + n,
  firstSeenAt: time,
  lastSeenAt: time,
  createdAt: time,
  ...overrides,
});

async function main() {
  const url = new URL(process.env.ADMIN_ALERT_PAGINATION_TEST_URL);
  assert.equal(process.env.GITHUB_ACTIONS, 'true', 'Only the disposable CI database is allowed');
  assert.equal(url.protocol, 'postgresql:');
  assert.equal(url.hostname, 'localhost');
  assert.equal(url.pathname, '/postgres');
  assert.equal(url.username, 'postgres');
  assert.equal(url.password, 'ci-disposable-only');
  assert.equal(url.search, '');
  assert.equal(url.hash, '');
  const database = 'wiez_admin_alert_pagination_' + randomBytes(16).toString('hex');
  assert.match(database, /^wiez_admin_alert_pagination_[a-f0-9]{32}$/);
  const management = new Client({ connectionString: url.href });
  let created = false;
  let prisma;
  const originalFetch = global.fetch;
  let providerCalls = 0;
  await management.connect();
  try {
    await management.query('CREATE DATABASE "' + database + '"');
    created = true;
    url.pathname = '/' + database;
    execFileSync(process.execPath, ['node_modules/prisma/build/index.js', 'migrate', 'deploy'], {
      env: { ...process.env, DATABASE_URL: url.href, THREADLY_PRISMA_SKIP_SEED: 'true' },
      stdio: 'inherit',
    });
    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: url.href }) });
    const [current] = await prisma.$queryRaw`SELECT current_database() AS name`;
    assert.equal(current.name, database);
    global.fetch = async () => { providerCalls++; assert.fail('Network/provider calls are forbidden in the alert fixture'); };

    // Exactly 117 rows tie on both existing sort fields. The 51 matched rows
    // are interleaved among 66 unrelated rows, not a contiguous ID range.
    const matching = new Set(Array.from({ length: 51 }, (_, i) => (i + 1) * 2));
    const fixture = Array.from({ length: 117 }, (_, i) => {
      const n = i + 1;
      return base(n, matching.has(n) ? {
        category: 'PAYMENT',
        severity: 'CRITICAL',
        status: 'OPEN',
        message: 'Scoped target alert',
      } : {
        category: n % 3 === 0 ? 'PAYMENT' : 'AUTH',
        severity: n % 3 === 0 ? 'WARNING' : 'CRITICAL',
        status: n % 3 === 0 ? 'OPEN' : 'RESOLVED',
      });
    });
    // Separate precedence rows prove the new tie-break is tertiary only.
    const precedenceScope = 'OP01-pagination-date-precedence-fixture';
    const later = new Date('2026-06-02T12:00:00.000Z');
    fixture.push(
      base(201, { correlationId: precedenceScope, lastSeenAt: later, createdAt: time }),
      base(202, { correlationId: precedenceScope, lastSeenAt: time, createdAt: later }),
      base(203, { correlationId: precedenceScope, lastSeenAt: later, createdAt: later }),
    );
    // Insert in a deterministic interleaved physical order, not ID sort order.
    await prisma.operationalAlert.createMany({
      data: fixture.filter((_, i) => i % 2 === 0).concat(fixture.filter((_, i) => i % 2 !== 0).reverse()),
    });
    const before = await prisma.operationalAlert.findMany({ orderBy: { id: 'asc' } });
    assert.equal(before.length, 120);
    let auditCalls = 0;
    const service = new AdminAlertsService(prisma, {
      logInTransaction: async () => { auditCalls++; assert.fail('List must not audit or mutate alerts'); },
    });
    const controller = new AdminAlertsController(service);

    // Exercise the actual role and permission guards against the real
    // controller metadata with in-memory synthetic principals. JWT guard
    // registration is verified; no real authentication/session/role write.
    assert.deepEqual(Reflect.getMetadata(GUARDS_METADATA, AdminAlertsController), [
      JwtAuthGuard, RolesGuard, AdminPermissionGuard,
    ]);
    const roles = new RolesGuard(new Reflector());
    const permission = new AdminPermissionGuard(new Reflector());
    const readAdmin = { role: Role.Admin, permissions: [ADMIN_PERMISSIONS.ALERTS_READ] };
    const ctx = (user, method = 'list') => ({
      getHandler: () => AdminAlertsController.prototype[method],
      getClass: () => AdminAlertsController,
      switchToHttp: () => ({ getRequest: () => ({ user, method: 'GET', url: '/admin/alerts' }) }),
    });
    assert.equal(roles.canActivate(ctx(readAdmin)), true);
    assert.equal(permission.canActivate(ctx(readAdmin)), true);
    assert.equal(roles.canActivate(ctx({ role: Role.User })), false);
    assert.throws(() => permission.canActivate(ctx({ role: Role.Admin, permissions: [] })), /Insufficient admin permissions/);
    assert.throws(() => permission.canActivate(ctx(readAdmin, 'acknowledge')), /Insufficient admin permissions/);
    assert.equal(permission.canActivate(ctx({ role: Role.SuperAdmin })), true);

    const list = (q = {}) => controller.list(
      q.cursor, String(q.limit ?? 50), q.category, q.severity, q.status,
      q.from, q.to, q.search, q.entityType, q.entityId, q.correlationId,
    );
    const ids = (page) => page.items.map((row) => row.id);
    const expected = Array.from({ length: 117 }, (_, i) => id(117 - i));
    const first = await list({ correlationId: scope });
    const second = await list({ correlationId: scope, cursor: first.nextCursor });
    const third = await list({ correlationId: scope, cursor: second.nextCursor });
    assert.deepEqual([first.items.length, second.items.length, third.items.length], [50, 50, 17]);
    assert.equal(first.nextCursor, expected[49]);
    assert.equal(second.nextCursor, expected[99]);
    assert.equal(third.nextCursor, null);
    const observed = [...ids(first), ...ids(second), ...ids(third)];
    assert.deepEqual(observed, expected);
    assert.equal(new Set(observed).size, 117);

    const filtered = {
      correlationId: scope, category: 'PAYMENT', severity: 'CRITICAL', status: 'OPEN',
      from: '2026-06-01T12:00:00.000Z', to: '2026-06-01T12:00:00.000Z',
      search: 'target', entityType: 'SyntheticAlert', entityId: 'OP01-fixture',
    };
    const expectedFiltered = [...matching].sort((a, b) => b - a).map(id);
    const matchedFirst = await list(filtered);
    const matchedSecond = await list({ ...filtered, cursor: matchedFirst.nextCursor });
    assert.deepEqual([matchedFirst.items.length, matchedSecond.items.length], [50, 1]);
    assert.equal(matchedFirst.nextCursor, expectedFiltered[49]);
    assert.equal(matchedSecond.nextCursor, null);
    const observedFiltered = [...ids(matchedFirst), ...ids(matchedSecond)];
    assert.deepEqual(observedFiltered, expectedFiltered);
    assert.equal(new Set(observedFiltered).size, 51);
    assert.ok([...matchedFirst.items, ...matchedSecond.items].every((row) =>
      row.category === 'PAYMENT' && row.severity === 'CRITICAL' && row.status === 'OPEN' && row.correlationId === scope));

    const stale = await list({ ...filtered, cursor: id(999) });
    assert.deepEqual(stale, { items: [], nextCursor: null });
    const firstReplay = await list({ correlationId: scope });
    assert.deepEqual(ids(firstReplay), expected.slice(0, 50));
    const precedence = await list({ correlationId: precedenceScope });
    assert.deepEqual(ids(precedence), [id(203), id(201), id(202)]);
    await assert.rejects(list({ severity: 'NOT_A_SEVERITY' }), /Unsupported alert severity/);
    assert.deepEqual(await prisma.operationalAlert.findMany({ orderBy: { id: 'asc' } }), before);
    assert.equal(auditCalls, 0);
    assert.equal(providerCalls, 0);
    console.log('PASS admin alert pagination: 117 equal-time rows 50+50+17, 51 filtered 50+1, exact ID order, zero duplicates/missing, stale cursor empty, timestamp precedence, permissions and zero mutations/provider calls');
  } finally {
    global.fetch = originalFetch;
    try {
      await prisma?.$disconnect();
    } finally {
      try {
        if (created) {
          assert.match(database, /^wiez_admin_alert_pagination_[a-f0-9]{32}$/);
          await management.query('DROP DATABASE "' + database + '" WITH (FORCE)');
          const remaining = await management.query('SELECT 1 FROM pg_database WHERE datname = $1', [database]);
          assert.equal(remaining.rowCount, 0);
          console.log('Verified disposable alert database was removed');
        }
      } finally {
        await management.end();
      }
    }
  }
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
