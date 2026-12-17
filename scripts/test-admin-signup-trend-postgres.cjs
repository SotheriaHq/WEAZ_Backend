require('ts-node/register/transpile-only');
require('tsconfig-paths/register');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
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
    sql = new Client({ connectionString: url.href });
    await sql.connect();
    await sql.query(`
      CREATE TYPE "Role" AS ENUM ('SuperAdmin', 'Admin', 'User');
      CREATE TABLE "User" ("id" bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        "role" "Role" NOT NULL, "createdAt" timestamp(3) NOT NULL);
      INSERT INTO "User" ("role", "createdAt")
      SELECT 'User', date_trunc('day', now() AT TIME ZONE 'UTC') - interval '90 days'
        + (n % 88) * interval '1 day' + (n % 86400) * interval '1 second'
      FROM generate_series(1, 500000) AS g(n);
      INSERT INTO "User" ("role", "createdAt")
      SELECT role::"Role", date_trunc('day', now() AT TIME ZONE 'UTC') + day_offset
      FROM (VALUES ('Admin', interval '-30 days'), ('SuperAdmin', interval '-29 days'),
        ('User', interval '-30 days -1 millisecond'), ('User', interval '0 days')) AS fixture(role, day_offset);
    `);
    await sql.query(fs.readFileSync('prisma/migrations/20261229120000_admin_signup_trend_snapshot/migration.sql', 'utf8'));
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
    assert.equal((await endpoint()).source, 'raw');
    const refreshStart = performance.now();
    await service.refresh();
    const refreshMs = performance.now() - refreshStart;
    const rolled = await endpoint();
    assert.equal(rolled.source, 'rollup');
    assert.deepEqual(rolled.points, raw.points);
    await service.refresh();
    assert.equal((await endpoint()).asOf, rolled.asOf);
    const rollupMs = await measure();
    await sql.query(`
      UPDATE "AdminSignupTrendSnapshot" SET "asOf" = statement_timestamp() - interval '21 minutes';
      UPDATE "User" SET "role" = 'User' WHERE "role" = 'SuperAdmin';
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
