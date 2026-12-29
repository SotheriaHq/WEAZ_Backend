require('ts-node/register/transpile-only');
require('tsconfig-paths/register');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { Client } = require('pg');
const { PrismaClient } = require('@prisma/client');
const { PrismaPg } = require('@prisma/adapter-pg');
const { UserProfileService } = require('../src/users/user-profile.service');

async function main() {
  const source = new URL(process.env.RUNWAY_GUIDE_TEST_URL);
  assert.equal(process.env.GITHUB_ACTIONS, 'true');
  assert.equal(source.hostname, 'localhost');
  assert.equal(source.pathname, '/postgres');
  assert.equal(source.password, 'ci-disposable-only');
  const database = 'wiez_runway_guide_test_' + randomUUID().replaceAll('-', '');
  assert(/^wiez_runway_guide_test_[a-f0-9]{32}$/.test(database));
  const testUrl = new URL(source); testUrl.pathname = '/' + database;
  const admin = new Client({ connectionString: source.href });
  const clients = []; let created = false;
  await admin.connect();
  try {
    await admin.query('CREATE DATABASE "' + database + '"'); created = true;
    const db = new Client({ connectionString: testUrl.href }); await db.connect();
    try {
      await db.query('CREATE TABLE "User" ("_id" uuid PRIMARY KEY, "updatedAt" timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP)');
      const a = randomUUID(), b = randomUUID();
      await db.query('INSERT INTO "User" ("_id") VALUES ($1), ($2)', [a,b]);
      await db.query(fs.readFileSync(path.join(__dirname,'../prisma/migrations/20261229104500_runway_guide_seen/migration.sql'),'utf8'));
      for (let i = 0; i < 2; i++) clients.push(new PrismaClient({ adapter: new PrismaPg({ connectionString: testUrl.href }) }));
      const services = clients.map(prisma => new UserProfileService(prisma, {}));
      assert.deepEqual(await services[0].getRunwayGuide(a), { seen:false });
      assert.deepEqual(await services[1].getRunwayGuide(a), { seen:false });
      const claims = await Promise.all(services.map(service => service.markRunwayGuide(a)));
      assert.equal(claims.filter(claim => claim.claimed).length, 1);
      assert(claims.every(claim => claim.seen));
      assert.deepEqual(await services[1].getRunwayGuide(a), { seen:true });
      assert.deepEqual(await services[0].markRunwayGuide(a), { seen:true, claimed:false });
      assert.deepEqual(await services[1].getRunwayGuide(b), { seen:false });
      assert.deepEqual(await services[1].markRunwayGuide(b), { seen:true, claimed:true });
      assert.deepEqual(await services[0].markRunwayGuide(b), { seen:true, claimed:false });
      await assert.rejects(services[0].getRunwayGuide(randomUUID()), /Account not found/);
      console.log('PASS atomic cross-device Runway guide claim, actor isolation, migration default and no reset');
    } finally { await db.end(); }
  } finally {
    for (const client of clients) await client.$disconnect();
    if (created) await admin.query('DROP DATABASE "' + database + '"');
    await admin.end();
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
