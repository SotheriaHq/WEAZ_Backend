const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { Client, Pool } = require('pg');
require('dotenv').config({ quiet: true });
require('ts-node').register({ transpileOnly: true });
require('tsconfig-paths/register');
const { PrismaClient } = require('@prisma/client');
const { PrismaPg } = require('@prisma/adapter-pg');
const {
  clampCustomOrderProductionToStoreLeadTime,
} = require('../src/custom-order-configurations/custom-order-lead-time-clamp');

const results = [];
const pass = (name) => {
  results.push(name);
  console.log('PASS ' + name);
};

async function seed(prisma) {
  const ownerId = randomUUID();
  const brandId = randomUUID();
  await prisma.user.create({
    data: { id: ownerId, username: 'clamp_' + ownerId.slice(0, 8), email: `clamp-${ownerId}@example.test` },
  });
  await prisma.brand.create({ data: { id: brandId, name: 'Clamp Proof Brand', ownerId } });
  const basis = await prisma.customFabricRuleBasis.create({ data: { label: 'Clamp basis', brandId } });
  const make = async (productionLeadDays, rushProductionLeadDays) => {
    const configuration = await prisma.customOrderConfiguration.create({
      data: {
        brandId,
        sourceType: 'DESIGN',
        sourceId: randomUUID(),
        title: `Design ${productionLeadDays}`,
        fabricRuleBasisId: basis.id,
        baseProductionCharge: '10000',
        fabricCostPerYard: '2000',
        rushEnabled: rushProductionLeadDays != null,
        rushFee: rushProductionLeadDays != null ? '1000' : null,
        rushProductionLeadDays,
        productionLeadDays,
        deliveryMinDays: 2,
        deliveryMaxDays: 5,
        deliveryScope: 'NATIONWIDE',
        revisionPolicy: 'One revision',
        returnPolicy: 'No returns',
        defectPolicy: 'Repair',
        fabricSourcingMode: 'BRAND_SOURCED',
      },
    });
    await prisma.customOrderConfigurationVersion.create({
      data: {
        configurationId: configuration.id,
        version: 1,
        createdById: ownerId,
        snapshotJson: { productionLeadDays, rushProductionLeadDays, title: configuration.title },
      },
    });
    return configuration.id;
  };
  const seven = await make(7, 3);
  const three = await make(3, null);
  const five = await make(5, 3);
  return { ownerId, brandId, seven, three, five };
}

async function prove(prisma) {
  const ids = await seed(prisma);
  const rules = { customOrderSettings: { customOrdersEnabled: true, leadTime: '1-2' } };

  const clamped = await prisma.$transaction((tx) =>
    clampCustomOrderProductionToStoreLeadTime(tx, { brandId: ids.brandId, shippingRules: rules, actorId: ids.ownerId }),
  );
  assert.deepEqual(clamped.map((row) => row.id).sort(), [ids.seven, ids.three, ids.five].sort());
  const rows = await prisma.customOrderConfiguration.findMany({
    where: { brandId: ids.brandId },
    select: { id: true, productionLeadDays: true, rushProductionLeadDays: true, currentVersion: true },
  });
  for (const row of rows) {
    assert.equal(row.productionLeadDays, 2);
    assert.equal(row.currentVersion, 2);
    if (row.rushProductionLeadDays != null) assert.equal(row.rushProductionLeadDays, 1);
  }
  pass('every configuration above 2 days is lowered to 2 and rush stays shorter (1 day)');

  const latest = await prisma.customOrderConfigurationVersion.findFirst({
    where: { configurationId: ids.seven },
    orderBy: { version: 'desc' },
  });
  assert.equal(latest.version, 2);
  assert.equal(latest.createdById, ids.ownerId);
  assert.deepEqual(latest.snapshotJson, { productionLeadDays: 2, rushProductionLeadDays: 1, title: 'Design 7' });
  const original = await prisma.customOrderConfigurationVersion.findFirst({
    where: { configurationId: ids.seven, version: 1 },
  });
  assert.equal(original.snapshotJson.productionLeadDays, 7);
  pass('a new version snapshot carries the clamped days; the original version stays unchanged for existing orders');

  const again = await prisma.$transaction((tx) =>
    clampCustomOrderProductionToStoreLeadTime(tx, { brandId: ids.brandId, shippingRules: rules, actorId: ids.ownerId }),
  );
  assert.deepEqual(again, []);
  assert.equal(await prisma.customOrderConfigurationVersion.count({ where: { configurationId: ids.seven } }), 2);
  pass('a second save with the same lead time changes nothing');

  const second = await seed(prisma);
  await assert.rejects(
    prisma.$transaction(async (tx) => {
      await clampCustomOrderProductionToStoreLeadTime(tx, {
        brandId: second.brandId,
        shippingRules: { customOrderSettings: { leadTime: '2-4' } },
        actorId: second.ownerId,
      });
      throw new Error('policy write failed');
    }),
    /policy write failed/,
  );
  const untouched = await prisma.customOrderConfiguration.findUnique({ where: { id: second.seven } });
  assert.equal(untouched.productionLeadDays, 7);
  assert.equal(untouched.currentVersion, 1);
  pass('a failed policy save rolls the clamp back');

  const raised = await prisma.$transaction((tx) =>
    clampCustomOrderProductionToStoreLeadTime(tx, {
      brandId: second.brandId,
      shippingRules: { customOrderSettings: { leadTime: '4-7' } },
      actorId: second.ownerId,
    }),
  );
  assert.deepEqual(raised, []);
  pass('raising the lead time never changes existing designs');
}

async function main() {
  const source = new URL(process.env.DATABASE_URL || '');
  assert(['localhost', '127.0.0.1', '[::1]'].includes(source.hostname), 'Requires a local database connection');
  const database = 'aru_lead_clamp_test_' + randomUUID().replaceAll('-', '');
  assert(/^aru_lead_clamp_test_[a-f0-9]{32}$/.test(database));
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
    prisma = new PrismaClient({
      adapter: new PrismaPg(new Pool({ connectionString: testUrl.toString(), max: 4 }), { disposeExternalPool: true }),
    });
    await prove(prisma);
    console.log(`Lead-time clamp Postgres proof: ${results.length}/${results.length} PASS`);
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
