// WP14 performance verification (Performance §7). Builds the representative
// dataset in a disposable loopback database from the real migrations, times
// the feature jobs, then drives each Market read statement with concurrent
// virtual users and reports p50/p95 against the SLO table.
//
// Scope: database statements only, exactly as the services build them. HTTP,
// Nest and JSON serialisation sit on top and are not measured here; an
// operation passes only if its database p95 alone fits inside the endpoint SLO.
//
//   node scripts/load-market/run.cjs
//   env: LOAD_PRODUCTS=10000 LOAD_USERS=20000 LOAD_EVENTS=1000000
//        LOAD_VUS=20 LOAD_SECONDS=20 LOAD_REPORT_ONLY=1 (never fail)
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { Client, Pool } = require('pg');
const { Prisma, PrismaClient } = require('@prisma/client');
const { PrismaPg } = require('@prisma/adapter-pg');
require('dotenv').config({ quiet: true, ...(process.env.DOTENV_PATH ? { path: process.env.DOTENV_PATH } : {}) });
require('ts-node').register({ transpileOnly: true });
const { withUtcDatabaseUrl } = require('../../src/prisma/database-connection');
const { MarketIntelligenceService } = require('../../src/market/intelligence/market-intelligence.service');
const { marketNewestPageSql } = require('../../src/market/catalog/market-newest-order.sql');
const { marketPricePageSql } = require('../../src/market/catalog/market-price-order.sql');
const { marketSnapshotPageSql } = require('../../src/market/catalog/market-snapshot-order.sql');
const { marketFacetQueries, marketFacetStatementSql } = require('../../src/market/catalog/market-facets.sql');
const { pipelineBatchSourcesSql } = require('../../src/market/pipeline/market-pipeline.database.sql');
const { pipelineRequestKey, publicPipelineBatchKey, sharePublicPipelineBatch } = require('../../src/market/pipeline/market-pipeline.database');
const { createMarketPlanNames, marketPlan } = require('../../src/market/catalog/market-read-plans');
const { seedCatalogue } = require('../lib/search-quality-fixture.cjs');
const { seedWithoutMarketFlagTriggers } = require('../lib/market-eligibility-flags-fixture.cjs');

const int = (name, fallback) => {
  const value = Number(process.env[name] ?? fallback);
  assert(Number.isSafeInteger(value) && value > 0, name + ' must be a positive integer');
  return value;
};
const PRODUCTS = int('LOAD_PRODUCTS', 10_000);
const USERS = int('LOAD_USERS', 20_000);
const EVENTS = int('LOAD_EVENTS', 1_000_000);
const VUS = int('LOAD_VUS', 20);
const SECONDS = int('LOAD_SECONDS', 20);

/** Endpoint p95 ceilings in ms (Performance §7); the DB share must fit inside. */
const SLO = {
  catalog_newest: 250,
  catalog_price: 250,
  catalog_popular: 250,
  catalog_filtered: 250,
  catalog_count: 250,
  facets_miss: 300,
  home_sources_miss: 600,
  signal_ingest: 100,
};

function percentile(sorted, p) {
  if (!sorted.length) return null;
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}

// Statements marked with marketPlan() are named prepared statements in
// production (market-read-prisma.service.ts), so their plans are reused per
// connection. Sending them unnamed would re-plan every call and measure a path
// production never takes.
const planNames = createMarketPlanNames();
const send = (pool, sql) => {
  const name = planNames({ sql: sql.text });
  return pool.query(name ? { name, text: sql.text, values: sql.values } : { text: sql.text, values: sql.values });
};

async function measure(pool, name, build, exec = (sql) => send(pool, sql)) {
  const cold = performance.now();
  const first = build();
  await exec(first);
  const coldMs = performance.now() - cold;
  const samples = [];
  let errors = 0;
  let lastError;
  const stopAt = performance.now() + SECONDS * 1000;
  await Promise.all(
    Array.from({ length: VUS }, async () => {
      while (performance.now() < stopAt) {
        const sql = build();
        const started = performance.now();
        try {
          await exec(sql);
          samples.push(performance.now() - started);
        } catch (error) {
          errors++;
          lastError = error.code || error.message;
        }
      }
    }),
  );
  samples.sort((a, b) => a - b);
  const round = (n) => (n === null ? null : Math.round(n * 10) / 10);
  const row = {
    op: name,
    coldMs: round(coldMs),
    p50: round(percentile(samples, 50)),
    p95: round(percentile(samples, 95)),
    requests: samples.length,
    rps: Math.round(samples.length / SECONDS),
    errors,
    ...(lastError ? { lastError } : {}),
    sloP95: SLO[name],
  };
  row.pass = errors === 0 && row.p95 !== null && row.p95 <= SLO[name];
  console.log(JSON.stringify(row));
  return row;
}

async function timed(label, fn) {
  const started = Date.now();
  const result = await fn();
  const ms = Date.now() - started;
  console.log(`JOB ${label} ${ms} ms ${JSON.stringify(result?.status ?? null)}`);
  return { ms, result };
}

async function main() {
  const source = new URL(process.env.DATABASE_URL || '');
  assert(
    ['postgres:', 'postgresql:'].includes(source.protocol) &&
      ['localhost', '127.0.0.1', '[::1]'].includes(source.hostname),
    'Load runs only against a loopback PostgreSQL',
  );
  const name = 'aru_market_load_' + randomUUID().replaceAll('-', '');
  assert(/^aru_market_load_[a-f0-9]{32}$/.test(name));
  const adminUrl = new URL(source);
  adminUrl.pathname = '/postgres';
  const target = new URL(source);
  target.pathname = '/' + name;
  const admin = new Client({ connectionString: adminUrl.toString() });
  const db = new Client({ connectionString: target.toString() });
  let created = false;
  let connected = false;
  let prisma;
  let pool;
  await admin.connect();
  try {
    await admin.query('CREATE DATABASE "' + name + '"');
    created = true;
    const migrated = spawnSync(
      process.execPath,
      [path.join(__dirname, '../../node_modules/prisma/build/index.js'), 'migrate', 'deploy'],
      {
        cwd: path.join(__dirname, '../..'),
        env: { ...process.env, DATABASE_URL: target.toString(), THREADLY_PRISMA_SKIP_SEED: 'true' },
        encoding: 'utf8',
        windowsHide: true,
        timeout: 600_000,
        maxBuffer: 16 * 1024 * 1024,
      },
    );
    assert.equal(migrated.status, 0, 'Disposable migration deploy failed');
    await db.connect();
    connected = true;
    await db.query("SET statement_timeout='600s'; SET timezone='UTC'");
    const query = (sql) => db.query(sql).then((r) => r.rows);

    const seedStarted = Date.now();
    await seedWithoutMarketFlagTriggers(query, () => seedCatalogue(db, PRODUCTS));
    await db.query(
      `INSERT INTO "User" ("_id",username,email,status,"updatedAt")
       SELECT gen_random_uuid(),'load'||g,'load'||g||'@fixture.invalid','ACTIVE',now()
       FROM generate_series(1,$1::int) g`,
      [USERS],
    );
    // Power-law product popularity over 28 days; outcome mix follows a funnel.
    // Users and products are numbered once and joined by a random number:
    // subscripting a 20k-element array detoasts the whole array on every row.
    await db.query(`CREATE TEMP TABLE load_users AS SELECT row_number() OVER (ORDER BY "_id")::int AS n, "_id" FROM "User";
      CREATE TEMP TABLE load_products AS SELECT row_number() OVER (ORDER BY "_id")::int AS n, "_id"
        FROM "Product" WHERE "marketEligibleBase";
      CREATE UNIQUE INDEX ON load_users (n); CREATE UNIQUE INDEX ON load_products (n);
      ANALYZE load_users; ANALYZE load_products;`);
    const [{ u: userCount, p: productCount }] = await query(
      'SELECT (SELECT count(*) FROM load_users)::int AS u, (SELECT count(*) FROM load_products)::int AS p',
    );
    assert(userCount > 0 && productCount > 0, 'load fixture needs users and eligible products');
    const chunk = 100_000;
    for (let done = 0; done < EVENTS; done += chunk) {
      await db.query(
        `INSERT INTO user_feed_signals ("_id","userId","targetType","targetId","signalType","createdAt")
         SELECT gen_random_uuid(), lu."_id", 'PRODUCT', lp."_id"::text,
                (CASE WHEN g.r<0.55 THEN 'ITEM_IMPRESSION' WHEN g.r<0.85 THEN 'OPEN' WHEN g.r<0.93 THEN 'ITEM_CLICK'
                      WHEN g.r<0.97 THEN 'SAVE' WHEN g.r<0.99 THEN 'ADD_TO_CART' ELSE 'WISHLIST' END)::"MarketSignalType",
                g.t
         FROM (SELECT 1+floor(random()*$2::int)::int AS ui,
                      1+floor(power(random(),3)*$3::int)::int AS pi,
                      random() AS r, now() - random()*interval '28 days' AS t
               FROM generate_series(1,$1::int)) g
         JOIN load_users lu ON lu.n = g.ui
         JOIN load_products lp ON lp.n = g.pi`,
        [Math.min(chunk, EVENTS - done), userCount, productCount],
      );
    }
    await db.query('ANALYZE');
    const [counts] = await query(`SELECT
      (SELECT count(*) FROM "Product" WHERE "marketEligibleBase" AND "marketCoverReady")::int AS eligible,
      (SELECT count(*) FROM "Brand")::int AS brands,
      (SELECT count(*) FROM "User")::int AS users,
      (SELECT count(*) FROM user_feed_signals)::int AS events`);
    console.log(`SETUP ${JSON.stringify(counts)} in ${Date.now() - seedStarted} ms`);

    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: withUtcDatabaseUrl(target.toString()) }) });
    const intelligence = new MarketIntelligenceService(prisma);
    const jobs = {
      featuresCold: (await timed('features.refresh (cold)', () => intelligence.refreshFeatures())).ms,
      featuresWarm: (await timed('features.refresh (warm)', () => intelligence.refreshFeatures())).ms,
      publish: (await timed('snapshot.publish', () => intelligence.publishSnapshot())).ms,
      sweep: (await timed('prices.sweep + flag repair', () => intelligence.sweepPrices())).ms,
    };
    const [epoch] = await query(`SELECT id FROM market_feature_epochs WHERE status='READY' ORDER BY "epochStart" DESC LIMIT 1`);
    assert(epoch, 'A READY feature epoch exists');

    pool = new Pool({ connectionString: withUtcDatabaseUrl(target.toString()), max: VUS });
    // Production market reads run with jit=off (marketReadSetupSql).
    pool.on('connect', (client) => client.query("SET statement_timeout='30s'; SET jit=off"));
    const now = new Date();
    const [{ brand }] = await query(`SELECT "brandId"::text AS brand FROM "Product" WHERE "marketEligibleBase" GROUP BY 1 ORDER BY count(*) DESC LIMIT 1`);
    const filtered = { price: { min: 5000, max: 80000 }, brandIds: [brand] };
    const sources = [
      { kind: 'catalog', sort: 'newest', firstPublishedAfter: null },
      { kind: 'catalog', sort: 'popular', firstPublishedAfter: null },
      { kind: 'catalog', sort: 'trending', firstPublishedAfter: null },
      { kind: 'low_stock', threshold: 3 },
      { kind: 'curated', placementKey: 'STYLE_PICKS' },
      { kind: 'from_runway' },
      { kind: 'looks', minEligibleProducts: 2, minEligibleRatio: 0.7 },
      { kind: 'new_designers', maxAgeDays: 180, minEligibleProducts: 3 },
    ].map((sourceSpec, index) => {
      const request = {
        source: sourceSpec,
        sectionKey: 'load-' + index,
        fixedFilterLayers: [{}],
        filters: {},
        asOf: now,
        // Production requests popular/trending only with a READY epoch
        // (pipelineUnavailableReason), so the measured batch carries it too.
        epoch: { id: epoch.id },
        limit: 61,
        suppressionMode: 'public_pool',
        signal: new AbortController().signal,
      };
      return { key: pipelineRequestKey(request), request };
    });
    const userIds = (await query(`SELECT "_id"::text AS id FROM "User" LIMIT 500`)).map((r) => r.id);
    const productIds = (await query(`SELECT "_id"::text AS id FROM "Product" WHERE "marketEligibleBase" LIMIT 500`)).map((r) => r.id);
    const pick = (list) => list[Math.floor(Math.random() * list.length)];

    const results = [];
    const run = async (op, build, exec) => results.push(await measure(pool, op, build, exec));
    await run('catalog_newest', () => marketNewestPageSql({ filters: {}, now, limit: 25 }));
    await run('catalog_price', () => marketPricePageSql({ filters: {}, now, dirty: [], sort: 'price_asc', limit: 25 }));
    await run('catalog_popular', () => marketSnapshotPageSql({ epochId: epoch.id, sort: 'popular', filters: {}, now, limit: 25 }));
    await run('catalog_filtered', () => marketNewestPageSql({ filters: filtered, now, limit: 25 }));
    await run('catalog_count', () =>
      marketSnapshotPageSql({ epochId: epoch.id, sort: 'popular', filters: {}, now, limit: 25, countOnly: true }));
    // Same statement shape as MarketFacetsService: each facet query is
    // aggregated into one row per group before the UNION ALL.
    await run('facets_miss', () =>
      marketFacetStatementSql(
        { now },
        marketFacetQueries({ filters: {}, now }).map(
          (query, index) =>
            Prisma.sql`SELECT ${index}::int AS "group",COALESCE(jsonb_agg(to_jsonb(facet_row)),'[]'::jsonb) AS rows FROM (${query}) facet_row`,
        ),
      ));
    // Unfiltered home sources are marked 'page-sources' exactly as
    // market-pipeline.database.ts does, so they reuse a prepared plan.
    // Concurrent cold misses share one statement through the same stampede
    // guard captureMarketPipelinePage uses for public-pool HOME batches.
    const homeKey = publicPipelineBatchKey(sources);
    await run('home_sources_miss', () => marketPlan('page-sources', pipelineBatchSourcesSql(sources, {})),
      (sql) => sharePublicPipelineBatch(homeKey, () => send(pool, sql).then((result) => result.rows)));
    await run('signal_ingest', () => {
      const user = pick(userIds);
      const values = [];
      const rows = Array.from({ length: 20 }, (_, i) => {
        values.push(user, pick(productIds));
        return `(gen_random_uuid(),$${2 * i + 1}::uuid,'PRODUCT',$${2 * i + 2},'ITEM_IMPRESSION',now())`;
      });
      return {
        text: `INSERT INTO user_feed_signals ("_id","userId","targetType","targetId","signalType","createdAt") VALUES ${rows.join(',')}`,
        values,
      };
    });

    const jobPass = jobs.featuresCold <= 60_000 && jobs.featuresWarm <= 60_000;
    const failed = results.filter((r) => !r.pass).map((r) => r.op);
    console.log(
      '\nSUMMARY ' + JSON.stringify({ dataset: counts, vus: VUS, secondsPerOp: SECONDS, jobs, jobPass, failed }),
    );
    if ((failed.length || !jobPass) && process.env.LOAD_REPORT_ONLY !== '1') process.exitCode = 1;
  } finally {
    try {
      if (pool) await pool.end();
      if (prisma) await prisma.$disconnect();
      if (connected) await db.end();
    } finally {
      if (created && process.env.LOAD_KEEP_DB === '1') {
        // For profiling a query against the fixture; drop it by hand afterwards.
        console.log(`KEPT disposable database ${name}`);
      } else if (created) {
        assert.equal(target.pathname, '/' + name);
        await admin.query('DROP DATABASE "' + name + '" WITH (FORCE)');
        console.log('CLEANUP disposable database dropped');
      }
      await admin.end();
    }
  }
}

main().catch((error) => {
  console.error(error.name + ': ' + String(error.message).replace(/postgres(?:ql)?:\/\/\S+/g, '[redacted]'));
  console.error(String(error.stack ?? '').split('\n').filter((l) => /^\s+at /.test(l)).slice(0, 6).join('\n'));
  process.exitCode = 1;
});
