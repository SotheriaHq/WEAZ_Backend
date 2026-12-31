const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const {
  marketSnapshotPageSql,
} = require('../../src/market/catalog/market-snapshot-order.sql');


// Keep the representative scale probe isolated from the original tiny oracle
// and its plan assertion, including the tiny tables' physical layout/statistics.
async function assertRepresentativeSnapshotOrder({ db, now, coverage }) {
  const schema = 'market_snapshot_scale_fixture';
  const limit = 7;
  const products = 20_000;
  // A tied score group has ten rows. Four pages' worth allows a complete
  // boundary tie, page results, and spare lookups (not a wall-clock SLA).
  const maxVisited = limit * 4;
  // At most 28 candidate/product lookups, with a conservative allowance of
  // 16 buffer accesses per candidate plus 64 for fixed index/epoch overhead.
  const maxBuffers = maxVisited * 16 + 64;
  const epochIds = Array.from({ length: 4 }, (_, n) =>
    `fab0000${n}-1000-4000-8000-000000000000`,
  );
  const originalSearchPath = (await db.query('SHOW search_path')).rows[0].search_path;
  await db.query('CREATE SCHEMA ' + schema);
  try {
    await db.query(`
      CREATE TABLE ${schema}.market_feature_epochs
        (LIKE public.market_feature_epochs INCLUDING ALL);
      CREATE TABLE ${schema}.market_item_feature_snapshots
        (LIKE public.market_item_feature_snapshots INCLUDING ALL);
      ALTER TABLE ${schema}.market_item_feature_snapshots
        ADD FOREIGN KEY ("epochId") REFERENCES ${schema}.market_feature_epochs(id),
        ADD FOREIGN KEY ("productId") REFERENCES public."Product"("_id") ON DELETE CASCADE;
      SET search_path TO ${schema}, public
    `);
    for (const [n, epochId] of epochIds.entries()) {
      const offset = n * 20 * 60_000;
      const source = new Date(now.getTime() - offset);
      const end = new Date(now.getTime() + 60 * 60_000);
      const shifted = Object.fromEntries(
        Object.entries(coverage).map(([name, evidence]) => [
          name,
          Object.fromEntries(
            Object.entries(evidence).map(([field, value]) => [
              field,
              /^(requiredWindowStart|requiredWindowEnd|observedFrom|observedThrough)$/.test(field)
                ? new Date(new Date(value).getTime() - offset).toISOString()
                : value,
            ]),
          ),
        ]),
      );
      await db.query(
        `INSERT INTO market_feature_epochs VALUES ($1,'READY',$2,$3,$2,$2,1,1)`,
        [epochId, source, end],
      );
      await db.query(
        `INSERT INTO market_item_feature_snapshots
        SELECT $1,"_id",1,1,$2,$2,$3::jsonb,
          (floor((n-1)/10)+$4*10000)::float8,n%3=0,
          CASE WHEN n%3=0 THEN (n%7)::float8-3 ELSE NULL END,6,(n%8)::int,(n%11)::int
        FROM (SELECT "_id",row_number() OVER(ORDER BY "_id") n
          FROM public."Product" ORDER BY "_id" LIMIT 20000) p`,
        [epochId, source, JSON.stringify(shifted), n],
      );
    }
    await db.query(
      'ANALYZE public."Product", market_feature_epochs, market_item_feature_snapshots',
    );
    const epochId = epochIds[0];
    const oracle = (
      await db.query(
        `SELECT "productId" AS id,"decayedPopularity" AS score
          FROM market_item_feature_snapshots WHERE "epochId"=$1
          ORDER BY "decayedPopularity" DESC,"productId" ASC`,
        [epochId],
      )
    ).rows;
    assert.equal(oracle.length, products);
    const counts = (
      await db.query(
        'SELECT "epochId", count(*)::int AS count FROM market_item_feature_snapshots GROUP BY "epochId"',
      )
    ).rows;
    assert.equal(counts.length, epochIds.length);
    assert(counts.every(({ count }) => count === products));

    const failures = [];
    for (const [profile, offset] of [
      ['first-high-coverage', 0],
      ['near-start-tied-continuation', limit],
      ['deep-99%-tied-continuation', Math.floor(products * 0.99) + 3],
    ]) {
      const after = offset ? [oracle[offset - 1].score, oracle[offset - 1].id] : undefined;
      const sql = marketSnapshotPageSql({
        epochId, sort: 'popular', filters: {}, now, limit,
        ...(after ? { after } : {}),
      });
      const rows = (await db.query(sql.text, sql.values)).rows;
      assert.deepEqual(rows, oracle.slice(offset, offset + limit), profile + ': exact ordered page');
      assert.equal(new Set(rows.map(({ id }) => id)).size, limit);
      const plan = (
        await db.query('EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) ' + sql.text, sql.values)
      ).rows[0]['QUERY PLAN'][0].Plan;
      const nodes = [];
      const visit = (node) => {
        nodes.push(node);
        for (const child of node.Plans || []) visit(child);
      };
      visit(plan);
      const snapshots = nodes.filter((node) => node['Relation Name'] === 'market_item_feature_snapshots');
      const productLookups = nodes.filter((node) => node['Relation Name'] === 'Product');
      const examined = (node) =>
        (node['Actual Loops'] || 0) *
        ((node['Actual Rows'] || 0) + (node['Rows Removed by Filter'] || 0) +
          (node['Rows Removed by Index Recheck'] || 0));
      const snapshotVisited = snapshots.reduce((sum, node) => sum + examined(node), 0);
      const productLoops = productLookups.reduce((sum, node) => sum + (node['Actual Loops'] || 0), 0);
      const buffers = ['Shared Hit Blocks','Shared Read Blocks','Local Hit Blocks','Local Read Blocks',
        'Temp Read Blocks','Temp Written Blocks'].reduce((sum, field) => sum + (plan[field] || 0), 0);
      const ordered = snapshots.length === 1 && snapshots.every((node) =>
        ['Index Scan', 'Index Only Scan'].includes(node['Node Type']) &&
        node['Scan Direction'] === 'Forward' &&
        node['Index Name']?.includes('decayedPopularity') &&
        node['Index Cond']?.includes('epochId'));
      const strictBound = snapshots.some((node) => node['Index Cond']?.includes('epochId') &&
        node['Index Cond']?.includes('decayedPopularity'));
      const correlated = productLookups.length === 1 && productLookups.every((node) =>
        node['Index Name'] === 'Product_pkey' && node['Index Cond']?.includes('productId'));
      const fullSort = nodes.some((node) => node['Node Type'] === 'Sort');
      console.log(JSON.stringify({
        fixtureOnly: true, stage: 'representative-frozen-score', profile,
        productsPerEpoch: products, retainedEpochs: epochIds.length, offset,
        snapshotVisited, productLoops, buffers, ordered, strictBound, correlated, fullSort,
        maxVisited, maxBuffers,
        nodes: nodes.slice(0,32).map((node) => ({
          type: node['Node Type'], relation: node['Relation Name'], index: node['Index Name'],
          direction: node['Scan Direction'], indexCond: node['Index Cond']?.slice(0,512),
          planRows: node['Plan Rows'], actualRows: node['Actual Rows'], actualLoops: node['Actual Loops'],
          rowsRemoved: node['Rows Removed by Filter'],
          sharedHit: node['Shared Hit Blocks'], sharedRead: node['Shared Read Blocks'],
        })),
      }));
      if (!ordered || !correlated || fullSort || snapshotVisited > maxVisited ||
        productLoops > maxVisited || buffers > maxBuffers || (profile.startsWith('deep') && !strictBound)) {
        failures.push(profile);
      }
    }
    // Sparse coverage must not be mistaken for a short final page. These
    // eligible results include a tied continuation and a tail at the end of
    // the 20k active epoch, while other retained epochs remain fully covered.
    const sparse = [0, 1, 8, 9, 10, 100, 19000, 19999].map((n) => oracle[n]);
    await db.query(
      `UPDATE market_item_feature_snapshots SET coverage='{}'::jsonb
        WHERE "epochId"=$1 AND NOT ("productId"=ANY($2::uuid[]))`,
      [epochId, sparse.map(({ id }) => id)],
    );
    const readSparse = async (after, countOnly = false) => {
      const sql = marketSnapshotPageSql({
        epochId, sort: 'popular', filters: {}, now, limit: 3,
        ...(after ? { after } : {}), ...(countOnly ? { countOnly } : {}),
      });
      return (await db.query(sql.text, sql.values)).rows;
    };
    const actualSparse = [];
    let cursor;
    for (let page = 0; page < 4; page++) {
      const rows = await readSparse(cursor);
      assert.deepEqual(rows, sparse.slice(page * 3, page * 3 + 3),
        'Sparse page must continue through uncovered candidates with exact ties');
      actualSparse.push(...rows);
      if (!rows.length) break;
      const last = rows[rows.length - 1];
      cursor = [last.score, last.id];
    }
    assert.deepEqual(actualSparse, sparse);
    assert.deepEqual(await readSparse(undefined, true), [{ count: '8' }]);
    await db.query(
      `UPDATE market_item_feature_snapshots SET coverage='{}'::jsonb WHERE "epochId"=$1`,
      [epochId],
    );
    assert.deepEqual(await readSparse(), [], 'Zero eligible candidates must return no rows');
    assert.deepEqual(await readSparse(undefined, true), [{ count: '0' }]);
    console.log('PASS representative sparse/tied continuation, exhaustion, zero and exact count');
    assert.deepEqual(failures, [], 'Representative frozen-score plan must remain bounded and ordered');
  } finally {
    await db.query("SELECT set_config('search_path',$1,false)", [originalSearchPath]);
    await db.query(`DROP TABLE IF EXISTS ${schema}.market_item_feature_snapshots;
      DROP TABLE IF EXISTS ${schema}.market_feature_epochs;
      DROP SCHEMA ${schema}`);
  }
}

module.exports = async function assertSnapshotOrder({ db, query, now }) {
  await db.query(`
    CREATE TABLE market_feature_epochs (
      id uuid PRIMARY KEY,status text,"epochStart" timestamptz,"acceptUntil" timestamptz,
      "readyAt" timestamptz,"sourceAsOf" timestamptz,"featureSchemaVersion" int,"policyVersion" int);
    CREATE TABLE market_item_feature_snapshots (
      "epochId" uuid REFERENCES market_feature_epochs,"productId" uuid REFERENCES "Product" ON DELETE CASCADE,
      "sourceFeatureSchemaVersion" int,"sourcePolicyVersion" int,"sourceAsOf" timestamptz,
      "sourceComputedAt" timestamptz,coverage jsonb,"decayedPopularity" float8,"trendEligible" boolean,
      "trendScore" float8,"actors7d" int,"units28d" int,"savesCount" int,
      PRIMARY KEY("epochId","productId"));
    CREATE INDEX ON market_item_feature_snapshots ("epochId","decayedPopularity" DESC,"productId");
    CREATE INDEX ON market_item_feature_snapshots ("epochId","savesCount" DESC,"productId");
    CREATE INDEX ON market_item_feature_snapshots ("epochId","units28d" DESC,"productId");
    CREATE INDEX ON market_item_feature_snapshots ("epochId","trendEligible" DESC,"trendScore" DESC,"decayedPopularity" DESC,"productId");
  `);
  const epochId = randomUUID();
  const end = new Date(now.getTime() + 3600000);
  await db.query(
    `INSERT INTO market_feature_epochs VALUES ($1,'READY',$2,$3,$2,$2,1,1)`,
    [epochId, now, end],
  );
  const metric = (days) => ({
    completeness: 'COMPLETE',
    reason: 'SOURCE_COMPLETE',
    requiredWindowStart: new Date(
      now.getTime() - days * 86400000,
    ).toISOString(),
    requiredWindowEnd: now.toISOString(),
    observedFrom: new Date(now.getTime() - days * 86400000).toISOString(),
    observedThrough: now.toISOString(),
  });
  const coverage = {
    decayedPopularity: metric(28),
    units28d: metric(28),
    savesCount: metric(0),
    actors7d: metric(7),
    trendScore: metric(28),
  };
  await db.query(
    `INSERT INTO market_item_feature_snapshots
    SELECT $1,"_id",1,1,$2,$2,$3::jsonb,(n%5)::float8,n%3=0,
      CASE WHEN n%3=0 THEN (n%7)::float8-3 ELSE NULL END,6,(n%8)::int,(n%11)::int
    FROM (SELECT "_id",row_number() OVER(ORDER BY "_id") n FROM "Product" ORDER BY "_id" LIMIT 200) p`,
    [epochId, now, JSON.stringify(coverage)],
  );
  const read = (sort, after, clock = now) =>
    (async () => {
      const sql = marketSnapshotPageSql({
        epochId,
        sort,
        filters: {},
        now: clock,
        limit: 7,
        ...(after ? { after } : {}),
      });
      try {
        return await query(sql);
      } catch (error) {
        const plan = (
          await db.query('EXPLAIN (FORMAT JSON) ' + sql.text, sql.values)
        ).rows[0]['QUERY PLAN'][0];
        console.error(
          JSON.stringify({
            fixtureOnly: true,
            stage: 'frozen-score',
            sort,
            plan,
          }),
        );
        throw error;
      }
    })();
  const key = (sort, row) =>
    sort === 'trending'
      ? [row.trendEligible ? 1 : 0, row.trendScore, row.score, row.id]
      : [row.score, row.id];
  let checks = 0;
  const orders = {
    popular: '"decayedPopularity" DESC,"productId" ASC',
    trending:
      '"trendEligible" DESC,CASE WHEN "trendEligible" THEN "trendScore" END DESC NULLS LAST,"decayedPopularity" DESC,"productId" ASC',
    best_selling: '"units28d" DESC,"productId" ASC',
    most_saved: '"savesCount" DESC,"productId" ASC',
  };
  for (const [sort, order] of Object.entries(orders)) {
    const oracle = (
      await db.query(
        `SELECT "productId" AS id FROM market_item_feature_snapshots WHERE "epochId"=$1 ORDER BY ${order}`,
        [epochId],
      )
    ).rows.map((row) => row.id);
    const ids = [];
    let after;
    while (true) {
      const rows = await read(sort, after);
      if (!rows.length) break;
      ids.push(...rows.map((row) => row.id));
      after = key(sort, rows[rows.length - 1]);
      assert(
        ids.length <= 200,
        'Frozen keyset must terminate without duplicates',
      );
    }
    assert.deepEqual(
      ids,
      oracle,
      sort + ': complete keyset must match full SQL oracle',
    );
    assert.equal(new Set(ids).size, ids.length);
    checks++;
  }
  await assertRepresentativeSnapshotOrder({ db, now, coverage });
  // The disposable fixture has just been populated. Collect real table statistics
  // before the plan assertion rather than depend on autovacuum timing or defaults.
  await db.query(
    'ANALYZE "Product", market_feature_epochs, market_item_feature_snapshots',
  );
  const paged = await read('popular');
  const planSql = marketSnapshotPageSql({
    epochId,
    sort: 'popular',
    filters: {},
    now,
    limit: 7,
    after: key('popular', paged[paged.length - 1]),
  });
  const plan = (
    await db.query(
      'EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) ' + planSql.text,
      planSql.values,
    )
  ).rows[0]['QUERY PLAN'][0];
  const nodes = [];
  const visit = (node) => {
    nodes.push(node);
    for (const child of node.Plans || []) visit(child);
  };
  visit(plan.Plan);
  assert(
    nodes.some(
      (node) =>
        node['Relation Name'] === 'Product' &&
        node['Index Name'] === 'Product_pkey' &&
        node['Index Cond']?.includes('productId'),
    ),
    'Live eligibility must use a correlated product primary-key lookup',
  );
  assert(
    !nodes.some(
      (node) =>
        node['Relation Name'] === 'Product' &&
        node['Index Name'] === 'Product_market_first_publication_idx',
    ),
    'Frozen-score pagination must not repeatedly traverse the newest-product index',
  );
  const scoreBoundInIndex = nodes.some(
    (node) =>
      node['Relation Name'] === 'market_item_feature_snapshots' &&
      node['Index Cond']?.includes('decayedPopularity'),
  );
  if (!scoreBoundInIndex) {
    console.error(
      JSON.stringify({
        fixtureOnly: true,
        stage: 'frozen-score-key-bound',
        nodes: nodes.slice(0, 32).map((node) => ({
          type: node['Node Type'],
          relation: node['Relation Name'],
          index: node['Index Name'],
          indexCond: node['Index Cond']?.slice(0, 512),
          filter: node.Filter?.slice(0, 512),
          planRows: node['Plan Rows'],
          actualRows: node['Actual Rows'],
          actualLoops: node['Actual Loops'],
        })),
      }),
    );
  }
  assert(
    scoreBoundInIndex,
    'Frozen-score key bound must participate in the score index',
  );
  checks++;
  const first = (await read('popular'))[0];
  await db.query(
    `UPDATE "Product" SET "publicationStatus"='DRAFT' WHERE "_id"=$1`,
    [first.id],
  );
  assert(
    !(await read('popular')).some((row) => row.id === first.id),
    'Frozen scores never override live publication',
  );
  checks++;
  await db.query(
    `UPDATE "Product" SET "publicationStatus"='PUBLISHED' WHERE "_id"=$1`,
    [first.id],
  );
  assert.equal((await read('popular'))[0].id, first.id);
  assert.equal(
    (await read('popular', undefined, end)).length,
    0,
    'Expired epoch must not be read',
  );
  checks++;
  await db.query(
    `UPDATE market_feature_epochs SET status='BUILDING' WHERE id=$1`,
    [epochId],
  );
  assert.equal(
    (await read('popular')).length,
    0,
    'Incomplete epoch must not be read',
  );
  checks++;
  await db.query(
    `UPDATE market_feature_epochs SET status='READY' WHERE id=$1`,
    [epochId],
  );
  await db.query(
    `UPDATE market_item_feature_snapshots SET coverage='{}' WHERE "productId"=$1`,
    [first.id],
  );
  assert(
    !(await read('popular')).some((row) => row.id === first.id),
    'Missing evidence is not zero',
  );
  checks++;
  await db.query(
    `UPDATE market_item_feature_snapshots SET coverage=$2,"sourcePolicyVersion"=2 WHERE "productId"=$1`,
    [first.id, JSON.stringify(coverage)],
  );
  assert(
    !(await read('popular')).some((row) => row.id === first.id),
    'Policy mismatch must not mix scores',
  );
  checks++;
  await db.query(
    `UPDATE market_item_feature_snapshots SET "sourcePolicyVersion"=1,coverage=jsonb_set(coverage,'{decayedPopularity,requiredWindowStart}',to_jsonb($2::text)) WHERE "productId"=$1`,
    [first.id, new Date(now.getTime() - 86400000).toISOString()],
  );
  assert(
    !(await read('popular')).some((row) => row.id === first.id),
    'One day of evidence cannot claim 28 days',
  );
  checks++;
  await db.query(
    'DROP TABLE market_item_feature_snapshots; DROP TABLE market_feature_epochs',
  );
  return checks;
};
