// Proves the WP13 offline replay against real PostgreSQL: served-list scoring,
// candidate-policy scoring, the outcome horizon, and aggregate-only output.
// Minimal hand-built tables (the snapshot-fixture pattern) in a new loopback
// database that is dropped afterwards.
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { Client } = require('pg');
require('dotenv').config({ quiet: true, ...(process.env.DOTENV_PATH ? { path: process.env.DOTENV_PATH } : {}) });
require('ts-node').register({ transpileOnly: true });
const { replay } = require('./market-eval/replay.cjs');
const { ndcgAtK, precisionAtK, gini } = require('../src/market/telemetry/market-eval');

async function main() {
  const source = new URL(process.env.DATABASE_URL || '');
  assert(
    ['postgres:', 'postgresql:'].includes(source.protocol) &&
      ['localhost', '127.0.0.1', '[::1]'].includes(source.hostname),
    'Requires a loopback PostgreSQL connection',
  );
  const database = 'aru_market_eval_' + randomUUID().replaceAll('-', '');
  assert(/^aru_market_eval_[a-f0-9]{32}$/.test(database));
  const adminUrl = new URL(source);
  adminUrl.pathname = '/postgres';
  const testUrl = new URL(source);
  testUrl.pathname = '/' + database;
  const admin = new Client({ connectionString: adminUrl.toString() });
  let created = false;
  let db;
  let passed = 0;
  const check = async (name, fn) => {
    await fn();
    passed += 1;
    console.log('ok -', name);
  };
  await admin.connect();
  try {
    await admin.query('CREATE DATABASE "' + database + '"');
    created = true;
    db = new Client({ connectionString: testUrl.toString() });
    await db.connect();
    await db.query(`
      CREATE TABLE market_section_exposure ("sectionKey" varchar(80),"productId" uuid,epoch timestamptz(3),"epochId" uuid,slot int);
      CREATE TABLE user_feed_signals ("_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),"userId" uuid,
        "targetType" text,"targetId" varchar(128),"signalType" text,"sectionKey" varchar(80),"createdAt" timestamp(3));
      CREATE TABLE market_feature_epochs (id uuid PRIMARY KEY,status text,"epochStart" timestamptz(3),"sourceAsOf" timestamptz(3));
      CREATE TABLE "CartItem" ("productId" uuid,"sourceSection" varchar(80),"createdAt" timestamp(3));
      CREATE TABLE "OrderItem" ("productId" uuid,"sourceSection" varchar(80),"createdAt" timestamp(3));
      CREATE TABLE market_item_feature_snapshots ("epochId" uuid,"productId" uuid,purchasable boolean,
        "decayedPopularity" float8,"trendEligible" boolean,"trendScore" float8,"savesCount" int,"units28d" int);
    `);
    const ids = Array.from({ length: 8 }, () => randomUUID());
    const [rising1, rising2, rising3, rising4, cooling1, cooling2, cooling3, cooling4] = ids;
    const t0 = new Date('2026-11-20T06:00:00.000Z');
    const at = (hours) => new Date(t0.getTime() + hours * 3_600_000);
    const signal = (productId, type, hours, targetType = 'PRODUCT', sectionKey = 'fresh-drops') =>
      db.query(`INSERT INTO user_feed_signals("userId","targetType","targetId","signalType","sectionKey","createdAt") VALUES ($1,$2,$3,$4,$5,$6)`,
        [randomUUID(), targetType, productId, type, sectionKey, at(hours)]);
    const expose = (sectionKey, productId, epochAt, slot, epochId = null) =>
      db.query(`INSERT INTO market_section_exposure("sectionKey","productId",epoch,"epochId",slot) VALUES ($1,$2,$3,$4,$5)`,
        [sectionKey, productId, epochAt, epochId, slot]);

    // Feature epoch: popularity favours the cooling items, trend favours the rising ones.
    const epoch = randomUUID();
    await db.query(`INSERT INTO market_feature_epochs VALUES ($1,'READY',$2,$2)`, [epoch, t0]);
    await db.query(`INSERT INTO market_feature_epochs VALUES ($1,'BUILDING',$2,$2)`, [randomUUID(), t0]);

    // Served: fresh-drops shows a cooling item first, then a rising one.
    const served = [cooling1, rising1, cooling2, rising2];
    for (const [slot, productId] of served.entries()) await expose('fresh-drops', productId, t0, slot, epoch);
    // Outside the window: ignored.
    await expose('fresh-drops', cooling3, at(24 * 10), 0);
    for (const [index, productId] of [rising1, rising2, rising3, rising4].entries())
      await db.query(`INSERT INTO market_item_feature_snapshots VALUES ($1,$2,true,$3,true,$4,1,0)`, [epoch, productId, 10 + index, 90 - index]);
    for (const [index, productId] of [cooling1, cooling2, cooling3, cooling4].entries())
      await db.query(`INSERT INTO market_item_feature_snapshots VALUES ($1,$2,true,$3,false,NULL,5,9)`, [epoch, productId, 500 - index]);

    // Outcomes inside the 72h horizon land on rising items.
    await signal(rising1, 'PURCHASE', 2);
    await signal(rising2, 'ADD_TO_CART', 3);
    await signal(rising3, 'OPEN', 5);
    await signal(rising4, 'WISHLIST', 6);
    await signal(rising1, 'OPEN', 1);
    // Ignored: before the list, after the horizon, non-product target, non-outcome type.
    await signal(cooling1, 'PURCHASE', -1);
    await signal(cooling2, 'PURCHASE', 80);
    await signal(cooling3, 'PURCHASE', 4, 'BRAND');
    await signal(cooling4, 'HIDE', 4);

    const report = await replay(db, { from: at(-1), to: at(24), k: 4, horizon: 72 });

    await check('served lists are scored in slot order against outcomes inside the horizon', async () => {
      const relevance = new Map([[rising1, 4], [rising2, 3]]);
      const section = report.served.sections['fresh-drops'];
      assert.equal(report.served.lists, 1);
      assert.equal(section.judged, 1);
      assert.ok(Math.abs(section.ndcgAtK - ndcgAtK(served, relevance, 4)) < 1e-12);
      assert.equal(section.precisionAtK, precisionAtK(served, relevance, 4));
      assert.equal(section.precisionAtK, 0.5);
    });

    await check('a candidate policy that ranks what people acted on scores higher', async () => {
      assert.equal(report.epochs, 1, 'only READY epochs in the window');
      assert.equal(report.candidates.trending.precisionAtK, 1);
      assert.equal(report.candidates.popular.precisionAtK, 0);
      assert.ok(report.candidates.trending.ndcgAtK > 0.99);
      assert.equal(report.candidates.popular.ndcgAtK, 0);
    });

    await check('signals before the list, after the horizon, off-product or non-outcome are ignored', async () => {
      // Had any counted, the popular policy (cooling items) would score above zero.
      assert.equal(report.candidates.most_saved.precisionAtK, 0);
      assert.equal(report.candidates.best_selling.precisionAtK, 0);
    });

    // Leakage window, 20 days on: the snapshot read signals up to t1+3h.
    const t1 = at(24 * 20);
    const hoursAfter = (base, hours) => new Date(base.getTime() + hours * 3_600_000);
    const [leak1, leak2, unshown] = [randomUUID(), randomUUID(), randomUUID()];
    const epoch2 = randomUUID();
    await db.query(`INSERT INTO market_feature_epochs VALUES ($1,'READY',$2,$3)`, [epoch2, t1, hoursAfter(t1, 3)]);
    await db.query(`INSERT INTO market_item_feature_snapshots VALUES ($1,$2,true,1,true,90,0,0)`, [epoch2, leak1]);
    await db.query(`INSERT INTO market_item_feature_snapshots VALUES ($1,$2,true,1,true,80,0,0)`, [epoch2, leak2]);
    await db.query(`INSERT INTO market_item_feature_snapshots VALUES ($1,$2,true,1,true,10,0,0)`, [epoch2, unshown]);
    await expose('leak-test', leak1, t1, 0, epoch2);
    await expose('leak-test', leak2, t1, 1, epoch2);
    const leakSignal = (productId, type, hours) =>
      db.query(`INSERT INTO user_feed_signals("userId","targetType","targetId","signalType","sectionKey","createdAt") VALUES ($1,'PRODUCT',$2,$3,'leak-test',$4)`,
        [randomUUID(), productId, type, hoursAfter(t1, hours)]);
    await leakSignal(leak1, 'PURCHASE', 1); // already inside the features: must not count
    await leakSignal(leak2, 'OPEN', 4); // after sourceAsOf: counts
    const leak = await replay(db, { from: hoursAfter(t1, -1), to: hoursAfter(t1, 24), k: 2, horizon: 72 });

    await check('outcomes start at the snapshot sourceAsOf: signals that fed the ranking never score it', async () => {
      const relevance = new Map([[leak2, 1]]);
      const section = leak.served.sections['leak-test'];
      assert.equal(section.precisionAtK, precisionAtK([leak1, leak2], relevance, 2));
      assert.equal(section.precisionAtK, 0.5, 'the pre-sourceAsOf purchase is excluded');
      assert.equal(leak.candidates.trending.precisionAtK, 0.5, 'candidate outcomes start at sourceAsOf too');
    });

    await check('exposure concentration counts eligible products that were never shown', async () => {
      assert.equal(leak.served.eligibleProducts, 3);
      // Shown [1, 1] plus the unshown eligible product [0]: 1/3, not 0.
      assert.ok(Math.abs(leak.served.exposureGini - gini([1, 1, 0])) < 1e-12);
      assert.ok(Math.abs(leak.served.exposureGini - 1 / 3) < 1e-12);
    });

    // Attribution window, 30 days on, no snapshot: outcomes credit a served
    // list only when attributed to that section.
    const t2 = at(24 * 30);
    const [x1, x2, x3, x4] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    for (const [slot, productId] of [x1, x2, x3, x4].entries()) await expose('attr', productId, t2, slot);
    const attrSignal = (productId, sectionKey, hours) =>
      db.query(`INSERT INTO user_feed_signals("userId","targetType","targetId","signalType","sectionKey","createdAt") VALUES ($1,'PRODUCT',$2,'PURCHASE',$3,$4)`,
        [randomUUID(), productId, sectionKey, hoursAfter(t2, hours)]);
    await attrSignal(x1, 'other-rail', 1); // another shopper, another rail
    await attrSignal(x4, null, 1); // no section context at all
    await db.query(`INSERT INTO "OrderItem" VALUES ($1,'attr',$2)`, [x2, hoursAfter(t2, 2)]);
    await db.query(`INSERT INTO "CartItem" VALUES ($1,'attr',$2)`, [x3, hoursAfter(t2, 2)]);
    await db.query(`INSERT INTO "CartItem" VALUES ($1,'other-rail',$2)`, [x1, hoursAfter(t2, 2)]);
    const attr = await replay(db, { from: hoursAfter(t2, -1), to: hoursAfter(t2, 24), k: 4, horizon: 72 });

    await check('served lists credit only outcomes attributed to their own section', async () => {
      const relevance = new Map([[x2, 4], [x3, 3]]);
      const section = attr.served.sections.attr;
      assert.equal(section.precisionAtK, 0.5, 'wrong-rail and section-less purchases earn nothing');
      assert.ok(Math.abs(section.ndcgAtK - ndcgAtK([x1, x2, x3, x4], relevance, 4)) < 1e-12);
    });

    await check('reports aggregates only, with exposure concentration', async () => {
      assert.equal(report.served.productsShown, 4);
      // Shown [1, 1, 1, 1] plus the 4 snapshot products never shown.
      assert.equal(report.served.eligibleProducts, 8);
      assert.equal(report.served.exposureGini, gini([1, 1, 1, 1, 0, 0, 0, 0]));
      const text = JSON.stringify(report);
      for (const id of ids) assert.ok(!text.includes(id), 'no product id in the report');
      assert.ok(!/userId|anonymousSessionId/.test(text));
    });

    await check('rejects an unbounded horizon and unknown policies', async () => {
      const { marketEvalServedSql, marketEvalCandidateSql } = require('../src/market/telemetry/market-eval.sql');
      assert.throws(() => marketEvalServedSql(at(0), at(1), 0), RangeError);
      assert.throws(() => marketEvalServedSql(at(1), at(0), 24), RangeError);
      assert.throws(() => marketEvalCandidateSql(epoch, 'random; DROP TABLE x', 4), RangeError);
    });

    console.log(`\n${passed} checks passed`);
  } finally {
    if (db) await db.end();
    if (created) await admin.query('DROP DATABASE "' + database + '" WITH (FORCE)');
    await admin.end();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
