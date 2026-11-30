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
      CREATE TABLE market_section_exposure ("sectionKey" varchar(80),"productId" uuid,epoch timestamptz(3),slot int);
      CREATE TABLE user_feed_signals ("_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),"userId" uuid,
        "targetType" text,"targetId" varchar(128),"signalType" text,"createdAt" timestamp(3));
      CREATE TABLE market_feature_epochs (id uuid PRIMARY KEY,status text,"epochStart" timestamptz(3));
      CREATE TABLE market_item_feature_snapshots ("epochId" uuid,"productId" uuid,purchasable boolean,
        "decayedPopularity" float8,"trendEligible" boolean,"trendScore" float8,"savesCount" int,"units28d" int);
    `);
    const ids = Array.from({ length: 8 }, () => randomUUID());
    const [rising1, rising2, rising3, rising4, cooling1, cooling2, cooling3, cooling4] = ids;
    const t0 = new Date('2026-11-20T06:00:00.000Z');
    const at = (hours) => new Date(t0.getTime() + hours * 3_600_000);
    const signal = (productId, type, hours, targetType = 'PRODUCT') =>
      db.query(`INSERT INTO user_feed_signals("userId","targetType","targetId","signalType","createdAt") VALUES ($1,$2,$3,$4,$5)`,
        [randomUUID(), targetType, productId, type, at(hours)]);

    // Served: fresh-drops shows a cooling item first, then a rising one.
    const served = [cooling1, rising1, cooling2, rising2];
    for (const [slot, productId] of served.entries())
      await db.query(`INSERT INTO market_section_exposure VALUES ('fresh-drops',$1,$2,$3)`, [productId, t0, slot]);
    // Outside the window: ignored.
    await db.query(`INSERT INTO market_section_exposure VALUES ('fresh-drops',$1,$2,0)`, [cooling3, at(24 * 10)]);

    // Feature epoch: popularity favours the cooling items, trend favours the rising ones.
    const epoch = randomUUID();
    await db.query(`INSERT INTO market_feature_epochs VALUES ($1,'READY',$2)`, [epoch, t0]);
    await db.query(`INSERT INTO market_feature_epochs VALUES ($1,'BUILDING',$2)`, [randomUUID(), t0]);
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

    await check('reports aggregates only, with exposure concentration', async () => {
      assert.equal(report.served.productsShown, 4);
      assert.equal(report.served.exposureGini, gini([1, 1, 1, 1]));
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
