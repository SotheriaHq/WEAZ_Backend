// WP13 offline replay (Testing §4.1). Scores what Market sections served, and
// what each snapshot policy would have ranked, against what people later did.
// Read-only, aggregates only, loopback PostgreSQL only: run it against a local
// restore or fixture, never an application database over the network.
//
//   node scripts/market-eval/replay.cjs --from 2026-11-01 --to 2026-11-29 [--k 8] [--horizon 72]
const assert = require('node:assert/strict');
const { Client } = require('pg');
require('dotenv').config({ quiet: true, ...(process.env.DOTENV_PATH ? { path: process.env.DOTENV_PATH } : {}) });
require('ts-node').register({ transpileOnly: true });
const { evaluateMarketLists, gini } = require('../../src/market/telemetry/market-eval');
const {
  MARKET_EVAL_POLICIES,
  marketEvalServedSql,
  marketEvalEpochsSql,
  marketEvalCohortSql,
  marketEvalCandidateSql,
  marketEvalOutcomesSql,
} = require('../../src/market/telemetry/market-eval.sql');

function args(argv) {
  const out = { k: 8, horizon: 72 };
  for (let i = 0; i < argv.length; i += 2) {
    const [key, value] = [argv[i], argv[i + 1]];
    if (key === '--from') out.from = new Date(value);
    else if (key === '--to') out.to = new Date(value);
    else if (key === '--k') out.k = Number(value);
    else if (key === '--horizon') out.horizon = Number(value);
    else throw new Error('Unknown argument ' + key);
  }
  assert(out.from && !Number.isNaN(out.from.getTime()), '--from must be a date');
  assert(out.to && !Number.isNaN(out.to.getTime()), '--to must be a date');
  return out;
}

const run = (db, sql) => db.query(sql.text, sql.values).then((r) => r.rows);

/** Pure assembly, exported for the proof. */
async function replay(db, { from, to, k, horizon }) {
  const served = await run(db, marketEvalServedSql(from, to, horizon));
  const lists = new Map();
  for (const row of served) {
    const key = row.sectionKey + '@' + new Date(row.epoch).toISOString();
    if (!lists.has(key)) lists.set(key, { key, section: row.sectionKey, ranked: [], relevance: new Map() });
    const list = lists.get(key);
    list.ranked.push(row.productId);
    if (row.gain > 0) list.relevance.set(row.productId, row.gain);
  }
  const bySection = {};
  for (const list of lists.values()) (bySection[list.section] ||= []).push(list);
  const sections = Object.fromEntries(
    Object.entries(bySection)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([section, sectionLists]) => [section, evaluateMarketLists(sectionLists, k)]),
  );
  const exposuresByProduct = new Map();
  for (const row of served) exposuresByProduct.set(row.productId, (exposuresByProduct.get(row.productId) || 0) + 1);
  // Concentration over every eligible product, shown or not (zeros count).
  const exposureCounts = new Map(exposuresByProduct);
  for (const { productId } of await run(db, marketEvalCohortSql(from, to)))
    if (!exposureCounts.has(productId)) exposureCounts.set(productId, 0);

  const candidates = {};
  const epochs = await run(db, marketEvalEpochsSql(from, to));
  for (const policy of Object.keys(MARKET_EVAL_POLICIES)) {
    const policyLists = [];
    for (const epoch of epochs) {
      const ranked = (await run(db, marketEvalCandidateSql(epoch.id, policy, k))).map((r) => r.productId);
      // Outcomes begin when the features stopped reading signals, not at the
      // epoch start: earlier signals already shaped this ranking.
      const outcomes = await run(db, marketEvalOutcomesSql(new Date(epoch.sourceAsOf ?? epoch.epochStart), horizon));
      const relevance = new Map(outcomes.filter((o) => o.gain > 0).map((o) => [o.productId, o.gain]));
      policyLists.push({ key: policy + '@' + epoch.id, ranked, relevance });
    }
    candidates[policy] = evaluateMarketLists(policyLists, k);
  }
  return {
    window: { from: from.toISOString(), to: to.toISOString(), k, horizonHours: horizon },
    served: {
      lists: lists.size,
      productsShown: exposuresByProduct.size,
      eligibleProducts: exposureCounts.size,
      exposureGini: gini([...exposureCounts.values()]),
      sections,
    },
    epochs: epochs.length,
    candidates,
  };
}

async function main() {
  const options = args(process.argv.slice(2));
  const source = new URL(process.env.DATABASE_URL || '');
  assert(
    ['postgres:', 'postgresql:'].includes(source.protocol) &&
      ['localhost', '127.0.0.1', '[::1]'].includes(source.hostname),
    'Replay runs only against a loopback PostgreSQL',
  );
  const db = new Client({ connectionString: source.toString() });
  await db.connect();
  try {
    await db.query("SET default_transaction_read_only = on; SET statement_timeout = '60s'");
    console.log(JSON.stringify(await replay(db, options), null, 2));
  } finally {
    await db.end();
  }
}

if (require.main === module)
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });

module.exports = { replay };
