const { Client } = require('pg');
const { backfillMarketProducts } = require('./lib/market-product-backfill.cjs');
require('dotenv').config({ quiet: true });

async function prepareMarketPriceCache(db) {
  const constraint = (
    await db.query(`SELECT convalidated FROM pg_constraint
      WHERE conrelid='public."Product"'::regclass
        AND conname='Product_market_price_cache_ready_check'`)
  ).rows[0];
  if (!constraint) throw new Error('Market price cache constraint missing');
  const indexes = (
    await db.query(`SELECT count(*)::int AS count FROM pg_index i
      JOIN pg_class c ON c.oid=i.indexrelid
      WHERE i.indrelid='public."Product"'::regclass
        AND i.indisvalid AND i.indisready
        AND c.relname=ANY($1::text[])`, [[
      'Product_market_effective_price_idx',
      'Product_market_effective_price_desc_idx',
      'Product_market_price_boundary_idx',
      'Product_market_price_computed_idx',
      'Product_market_price_change_idx',
    ]])
  ).rows[0];
  if (indexes?.count !== 5) throw new Error('Market price indexes missing or invalid');
  if (constraint.convalidated) return { written: 0, alreadyReady: true };
  const result = await backfillMarketProducts(db, { apply: true, batchSize: 500, maxBatches: 20 });
  if (!result.exhausted)
    throw new Error('Market price repair exceeded bounded deployment batch; resume explicit backfill before retrying');
  await db.query('BEGIN');
  try {
    await db.query("SET LOCAL lock_timeout='2s'; SET LOCAL statement_timeout='30s'");
    await db.query('ALTER TABLE public."Product" VALIDATE CONSTRAINT "Product_market_price_cache_ready_check"');
    await db.query('COMMIT');
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  }
  return { written: result.written, alreadyReady: false };
}

async function main() {
  if (process.argv.length !== 3 || process.argv[2] !== '--apply' || process.env.DEPLOY_BRANCH !== 'SIT')
    throw new Error('Market price deployment preparation requires explicit SIT deployment');
  const db = new Client({ connectionString: new URL(process.env.DATABASE_URL || '').toString() });
  await db.connect();
  try {
    console.log(JSON.stringify(await prepareMarketPriceCache(db)));
  } finally {
    await db.end();
  }
}
if (require.main === module) main().catch((error) => {
  console.error(error.code || error.message);
  process.exitCode = 1;
});
module.exports = { prepareMarketPriceCache };
