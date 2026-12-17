require('ts-node/register/transpile-only');
require('tsconfig-paths/register');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { performance } = require('node:perf_hooks');
const { Client } = require('pg');
const { PrismaPg } = require('@prisma/adapter-pg');
const { PrismaClient } = require('@prisma/client');
const { AdminSignupTrendService } = require('../src/admin/dashboard/admin-signup-trend.service');
const { AdminDashboardController } = require('../src/admin/dashboard/admin-dashboard.controller');

async function main() {
  const url = new URL(process.env.ADMIN_SIGNUP_TREND_TEST_URL);
  assert.equal(process.env.GITHUB_ACTIONS, 'true');
  assert.equal(url.hostname, 'localhost');
  assert.equal(url.pathname, '/postgres');
  assert.equal(url.password, 'ci-disposable-only');
  const db = 'signup_trend_test_' + crypto.randomBytes(8).toString('hex');
  const management = new Client({ connectionString: url.href });
  await management.connect();
  let created = false;
  let prisma;
  let sql;
  try {
    await management.query('CREATE DATABASE "' + db + '"');
    created = true;
    url.pathname = '/' + db;
    execFileSync(process.execPath, ['node_modules/prisma/build/index.js', 'migrate', 'deploy'], {
      env: { ...process.env, DATABASE_URL: url.href, THREADLY_PRISMA_SKIP_SEED: 'true' },
      stdio: 'inherit',
    });
    sql = new Client({ connectionString: url.href });
    await sql.connect();
    const column = await sql.query(`
      SELECT data_type, datetime_precision FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'User' AND column_name = 'createdAt'
    `);
    assert.deepEqual(column.rows, [{ data_type: 'timestamp without time zone', datetime_precision: 3 }]);
    console.log('Migrated User.createdAt is timestamp(3) without time zone');
    await sql.query(`
      INSERT INTO "User" ("_id", "username", "email", "role", "createdAt", "updatedAt")
      SELECT gen_random_uuid(), 'qa_trend_' || n, 'qa_trend_' || n || '@example.invalid',
        'User', date_trunc('day', now() AT TIME ZONE 'UTC') - interval '90 days'
        + (n % 88) * interval '1 day' + (n % 86400) * interval '1 second', now()
      FROM generate_series(1, 500000) AS g(n);
      INSERT INTO "User" ("_id", "username", "email", "role", "createdAt", "updatedAt")
      SELECT gen_random_uuid(), 'qa_bounds_' || key, 'qa_bounds_' || key || '@example.invalid',
        role::"Role", date_trunc('day', now() AT TIME ZONE 'UTC') + day_offset, now()
      FROM (VALUES (1, 'Admin', interval '-30 days'), (2, 'SuperAdmin', interval '-29 days'),
        (3, 'User', interval '-30 days -1 millisecond'), (4, 'User', interval '0 days')) AS fixture(key, role, day_offset);
    `);
    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: url.href }) });
    const service = new AdminSignupTrendService(prisma);
    const controller = new AdminDashboardController(undefined, service);
    const endpoint = () => controller.getSignupTrend();
    const measure = async () => {
      const samples = [];
      for (let i = 0; i < 6; i++) {
        const start = performance.now();
        await endpoint();
        if (i > 0) samples.push(performance.now() - start);
      }
      return samples.sort((a,b) => a-b)[2];
    };
    delete process.env.ADMIN_SIGNUP_TREND_ROLLUP;
    const raw = await endpoint();
    const rawMs = await measure();
    assert.equal(raw.source, 'raw');
    assert.equal(raw.timezone, 'UTC');
    assert.equal(raw.points.length, 30);
    assert.equal(raw.points[0].date, raw.startDate);
    const expected = await sql.query(`
      SELECT to_char("createdAt", 'YYYY-MM-DD') AS date, count(*)::int AS count
      FROM "User" WHERE "role" != 'SuperAdmin' AND "createdAt" >= $1::date
        AND "createdAt" < $2::date GROUP BY 1
    `, [raw.startDate, raw.endDateExclusive]);
    const counts = new Map(expected.rows.map(row => [row.date, row.count]));
    assert.equal(raw.points.at(-1).count, 0);
    for (const point of raw.points) assert.equal(point.count, counts.get(point.date) ?? 0);
    process.env.ADMIN_SIGNUP_TREND_ROLLUP = 'true';
    process.env.APP_ENV = 'sit';
    assert.equal((await endpoint()).source, 'raw');
    const refreshStart = performance.now();
    await Promise.all([service.refresh(), service.refresh()]);
    assert.equal((await sql.query('SELECT count(*)::int AS n FROM "AdminSignupTrendSnapshot"')).rows[0].n, 1);
    const refreshMs = performance.now() - refreshStart;
    const rolled = await endpoint();
    assert.equal(rolled.source, 'rollup');
    assert.deepEqual(rolled.points, raw.points);
    await service.refresh();
    assert.equal((await endpoint()).asOf, rolled.asOf);
    const rollupMs = await measure();
    process.env.APP_ENV = 'production';
    assert.equal((await endpoint()).source, 'raw');
    process.env.APP_ENV = 'sit';
    await sql.query(`UPDATE "AdminSignupTrendSnapshot" SET "endDateExclusive" =
      to_char("endDateExclusive"::date - 1, 'YYYY-MM-DD')`);
    assert.deepEqual((await endpoint()).points, raw.points);
    assert.equal((await endpoint()).source, 'raw');
    await service.refresh();
    assert.equal((await endpoint()).source, 'rollup');
    await sql.query(`UPDATE "AdminSignupTrendSnapshot"
      SET counts = jsonb_set(counts, '{0,date}', '"not-a-date"')`);
    assert.deepEqual((await endpoint()).points, raw.points);
    assert.equal((await endpoint()).source, 'raw');

    await sql.query(`
      UPDATE "AdminSignupTrendSnapshot" SET "asOf" = statement_timestamp() - interval '21 minutes';
      UPDATE "User" SET "role" = 'User' WHERE "username" = 'qa_bounds_2';
    `);
    const corrected = await endpoint();
    assert.equal(corrected.source, 'raw');
    assert.equal(corrected.points[1].count, raw.points[1].count + 1);
    await sql.query('ALTER TABLE "User" RENAME TO "UnavailableUser"');
    try {
      await service.refresh();
      const snap = await sql.query('SELECT count(*)::int AS n FROM "AdminSignupTrendSnapshot" WHERE "asOf" < statement_timestamp() - interval \'20 minutes\'');
      assert.equal(snap.rows[0].n, 1);
    } finally {
      await sql.query('ALTER TABLE "UnavailableUser" RENAME TO "User"');
    }
    await service.refresh();
    const retried = await endpoint();
    assert.equal(retried.source, 'rollup');
    assert.deepEqual(retried.points, corrected.points);
    console.log('500,004 synthetic rows; 5-call median: raw ' + rawMs.toFixed(1) +
      ' ms, rollup ' + rollupMs.toFixed(1) + ' ms, one refresh ' + refreshMs.toFixed(1) + ' ms');
  } finally {
    try {
      await prisma?.$disconnect();
    } finally {
      try {
        await sql?.end();
      } finally {
        try {
          if (created) {
            await management.query('DROP DATABASE "' + db + '" WITH (FORCE)');
            const remaining = await management.query('SELECT 1 FROM pg_database WHERE datname = $1', [db]);
            assert.equal(remaining.rowCount, 0);
            console.log('Verified disposable signup-trend database was removed');
          }
        } finally {
          await management.end();
        }
      }
    }
  }
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
