const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { Client, Pool } = require('pg');
require('dotenv').config({ quiet: true });
require('ts-node').register({ transpileOnly: true });
require('tsconfig-paths/register');
const { PrismaClient } = require('@prisma/client');
const { PrismaPg } = require('@prisma/adapter-pg');
const { MonitoringService } = require('../src/monitoring/monitoring.service');

const results = [];
const pass = (name) => {
  results.push(name);
  console.log('PASS ' + name);
};

async function expectAppendOnlyRejection(client, sql, params = []) {
  await assert.rejects(client.query(sql, params), (error) => {
    assert.equal(error.code, '42501');
    assert.match(error.message, /ADMIN_AUDIT_LOG_APPEND_ONLY/);
    return true;
  });
}

async function proveAuditLogAppendOnly(url) {
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    const actor = randomUUID();
    const id = randomUUID();
    const { rows: actions } = await client.query(
      `SELECT unnest(enum_range(NULL::"AdminAuditAction"))::text AS action LIMIT 1`,
    );
    await client.query(
      `INSERT INTO "AdminAuditLog" ("_id","actorUserId",action,"targetType","targetId",metadata) VALUES ($1,$2::uuid,$3::"AdminAuditAction",'User',$4::text,'{}'::jsonb)`,
      [id, actor, actions[0].action, actor],
    );
    pass('audit rows can still be inserted');

    await expectAppendOnlyRejection(client, `UPDATE "AdminAuditLog" SET "targetId" = 'tampered' WHERE "_id" = $1`, [id]);
    await expectAppendOnlyRejection(client, `DELETE FROM "AdminAuditLog" WHERE "_id" = $1`, [id]);
    await expectAppendOnlyRejection(client, `TRUNCATE "AdminAuditLog"`);
    const { rows: intact } = await client.query(`SELECT "targetId" FROM "AdminAuditLog" WHERE "_id" = $1`, [id]);
    assert.equal(intact.length, 1);
    assert.equal(intact[0].targetId, actor);
    pass('ordinary UPDATE, DELETE and TRUNCATE of audit rows are refused and the row is unchanged');

    await client.query('BEGIN');
    await client.query(`SET LOCAL aru.audit_log_maintenance = 'on'`);
    await client.query(`DELETE FROM "AdminAuditLog" WHERE "_id" = $1`, [id]);
    await client.query('ROLLBACK');
    const { rows: afterRollback } = await client.query(`SELECT 1 FROM "AdminAuditLog" WHERE "_id" = $1`, [id]);
    assert.equal(afterRollback.length, 1);
    await expectAppendOnlyRejection(client, `DELETE FROM "AdminAuditLog" WHERE "_id" = $1`, [id]);
    pass('the explicit maintenance setting is transaction-scoped and does not leak to later statements');
  } finally {
    await client.end();
  }
}

async function drain(services) {
  for (const service of services) {
    await service.flushPendingPersistenceForTests();
    service.flushCoalescedForTests();
    await service.flushPendingPersistenceForTests();
  }
}

async function proveAlertIngestion(prisma) {
  const api = new MonitoringService(prisma);
  const worker = new MonitoringService(prisma);
  const event = 'cycle_kl_flood_' + randomUUID().slice(0, 8);
  await Promise.all(
    Array.from({ length: 1000 }, (_, index) =>
      Promise.resolve().then(() =>
        (index % 2 ? api : worker).emitAlert({
          category: 'SECURITY',
          severity: 'warning',
          event,
          message: 'synthetic flood',
          metadata: { authorization: 'Bearer synthetic-secret', status: 401 },
        }),
      ),
    ),
  );
  await drain([api, worker]);
  const rows = await prisma.operationalAlert.findMany({ where: { event } });
  assert.equal(rows.length, 1, 'one persisted row for one dedupe key across two processes');
  assert.equal(rows[0].occurrenceCount, 1000, 'exact occurrence count after coalescing');
  assert(!JSON.stringify(rows[0].metadata).includes('synthetic-secret'));
  pass('1,000 concurrent identical alerts from two processes become one row with an exact count and redacted metadata');

  const critical = 'cycle_kl_critical_' + randomUUID().slice(0, 8);
  await Promise.all(
    Array.from({ length: 20 }, (_, index) =>
      Promise.resolve().then(() =>
        (index % 2 ? api : worker).emitAlert({
          category: 'PAYMENT',
          severity: 'critical',
          event: critical,
          message: 'synthetic critical',
          entityType: 'PaymentAttempt',
          entityId: 'synthetic',
        }),
      ),
    ),
  );
  await drain([api, worker]);
  const criticalRows = await prisma.operationalAlert.findMany({ where: { event: critical } });
  assert.equal(criticalRows.length, 1);
  assert.equal(criticalRows[0].occurrenceCount, 20);
  pass('20 concurrent critical alerts are never coalesced away; the one row counts every occurrence');

  const spread = 'cycle_kl_spread_' + randomUUID().slice(0, 8);
  for (let index = 0; index < 300; index += 1) {
    (index % 2 ? api : worker).emitAlert({
      category: 'SECURITY',
      severity: 'warning',
      event: spread,
      message: 'synthetic distinct',
      entityType: 'User',
      entityId: randomUUID(),
    });
  }
  await drain([api, worker]);
  const spreadRows = await prisma.operationalAlert.findMany({ where: { event: spread } });
  const spreadTotal = spreadRows.reduce((sum, row) => sum + row.occurrenceCount, 0);
  assert.equal(spreadTotal, 300, 'no occurrence lost');
  assert(spreadRows.length <= 201, `row growth bounded (got ${spreadRows.length})`);
  assert.equal(spreadRows.filter((row) => row.entityType === 'AlertOverflow').length, 1);
  pass(`300 distinct-entity alerts are bounded to ${spreadRows.length} rows with one overflow summary and an exact total`);

  api.onModuleDestroy();
  worker.onModuleDestroy();
}

async function main() {
  const source = new URL(process.env.DATABASE_URL || '');
  assert(['localhost', '127.0.0.1', '[::1]'].includes(source.hostname), 'Requires a local database connection');
  const database = 'aru_cycle_kl_test_' + randomUUID().replaceAll('-', '');
  assert(/^aru_cycle_kl_test_[a-f0-9]{32}$/.test(database));
  const adminUrl = new URL(source);
  adminUrl.pathname = '/postgres';
  adminUrl.search = '';
  const testUrl = new URL(source);
  testUrl.pathname = '/' + database;
  testUrl.search = '';
  const admin = new Client({ connectionString: adminUrl.toString() });
  await admin.connect();
  let created = false;
  let prisma;
  try {
    await admin.query('CREATE DATABASE "' + database + '"');
    created = true;
    execFileSync('npx', ['prisma', 'migrate', 'deploy'], {
      env: { ...process.env, DATABASE_URL: testUrl.toString() },
      stdio: ['ignore', 'ignore', 'inherit'],
      shell: true,
    });
    pass('every migration including admin_audit_log_append_only applies to an empty database');

    await proveAuditLogAppendOnly(testUrl.toString());

    prisma = new PrismaClient({
      adapter: new PrismaPg(new Pool({ connectionString: testUrl.toString(), max: 8 }), { disposeExternalPool: true }),
    });
    await proveAlertIngestion(prisma);
    console.log(`Cycle K/L Postgres proof: ${results.length}/${results.length} PASS`);
  } finally {
    if (prisma) await prisma.$disconnect().catch(() => undefined);
    if (created) {
      await admin.query(
        'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()',
        [database],
      );
      await admin.query('DROP DATABASE IF EXISTS "' + database + '"');
    }
    await admin.end();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
