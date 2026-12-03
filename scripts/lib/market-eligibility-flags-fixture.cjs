// Applies the real WP17 stored-eligibility migration to a hand-built fixture
// database, so fixture products carry marketEligibleBase/marketCoverReady
// exactly as production does. Triggers attach only to tables the fixture has.
// A fixture that lacks the tables or columns a rule reads can never have run
// that rule before; there the rule is a constant false so Product writes still
// succeed.
const fs = require('node:fs');
const path = require('node:path');

const MIGRATION = path.resolve(
  __dirname,
  '../../prisma/migrations/20261129090000_product_market_eligibility_flags/migration.sql',
);
const HOLDS_MIGRATION = path.resolve(
  __dirname,
  '../../prisma/migrations/20261201120000_market_flag_withdrawal_holds/migration.sql',
);
const OWNER_STANDING_MIGRATION = path.resolve(
  __dirname,
  '../../prisma/migrations/20261203090000_market_eligibility_owner_standing/migration.sql',
);
const BASE_TABLES =['Brand', 'User', 'StoreCollection', 'StoreCollectionProduct'];
const MEDIA_TABLES = ['ProductMedia', 'FileUpload', 'FileVariant'];
const PRODUCT_COLUMNS = [
  'isActive', 'publicationStatus', 'deletedAt', 'archivedAt', 'price', 'totalStock',
  'customOrderEnabled', 'thumbnail', 'images', 'brandId',
];

/** Top-level statements; dollar-quoted bodies may contain semicolons. */
function statements(sql) {
  const out = [];
  let current = '';
  let quoted = false;
  for (const line of sql.replace(/\r\n/g, '\n').split('\n')) {
    if (!quoted && /^\s*--/.test(line)) continue;
    current += line + '\n';
    if ((line.match(/\$\$/g) || []).length % 2 === 1) quoted = !quoted;
    if (!quoted && /;\s*$/.test(line)) {
      out.push(current.trim());
      current = '';
    }
  }
  if (current.trim()) out.push(current.trim());
  return out;
}

/**
 * @param {(sql: string) => Promise<Array<Record<string, unknown>>>} query
 *   runs one statement and resolves to its rows
 */
async function installMarketEligibilityFlags(query) {
  const tables = new Set(
    (await query(`SELECT table_name AS name FROM information_schema.tables WHERE table_schema = current_schema()`))
      .map((row) => row.name),
  );
  const columns = new Set(
    (await query(`SELECT column_name AS name FROM information_schema.columns
      WHERE table_schema = current_schema() AND table_name = 'Product'`)).map((row) => row.name),
  );
  const productReady = PRODUCT_COLUMNS.every((column) => columns.has(column));
  const base = productReady && BASE_TABLES.every((table) => tables.has(table));
  const media = productReady && MEDIA_TABLES.every((table) => tables.has(table));
  const constant = (name) =>
    `CREATE FUNCTION ${name}(p "Product") RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT false $$`;
  // OD-E1 reads the owner's suspension reason; older hand-built fixtures
  // predate the column (production has always had it).
  const userColumns = new Set(
    (await query(`SELECT column_name AS name FROM information_schema.columns
      WHERE table_schema = current_schema() AND table_name = 'User'`)).map((row) => row.name),
  );
  if (tables.has('User') && !userColumns.has('adminSuspendedReason')) {
    await query('ALTER TABLE "User" ADD COLUMN "adminSuspendedReason" text');
  }
  await query('SET check_function_bodies = off');
  try {
    for (const statement of statements(fs.readFileSync(MIGRATION, 'utf8'))) {
      // ANALYZE names tables a fixture may not have; fixtures are freshly built.
      if (/^(BEGIN|COMMIT|SET LOCAL|ANALYZE)\b/i.test(statement)) continue;
      // Fixtures generated from schema.prisma already have the columns.
      if (/^ALTER TABLE "Product"/i.test(statement) && columns.has('marketEligibleBase')) continue;
      const trigger = statement.match(/^CREATE TRIGGER[\s\S]*?\bON\s+"([A-Za-z]+)"/i);
      if (trigger && !tables.has(trigger[1])) continue;
      if (/^CREATE FUNCTION aru_market_product_base_eligible\b/i.test(statement) && !base) {
        await query(constant('aru_market_product_base_eligible'));
        continue;
      }
      if (/^CREATE FUNCTION aru_market_product_cover_ready\b/i.test(statement) && !media) {
        await query(constant('aru_market_product_cover_ready'));
        continue;
      }
      if (/^CREATE FUNCTION aru_market_product_flags\b/i.test(statement) && !productReady) {
        await query(`CREATE FUNCTION aru_market_product_flags() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN
            NEW."marketEligibleBase" := aru_market_product_base_eligible(NEW);
            NEW."marketCoverReady" := aru_market_product_cover_ready(NEW);
            RETURN NEW;
          END $$`);
        continue;
      }
      if (/^CREATE TRIGGER trg_product_market_flags\b/i.test(statement) && !productReady) {
        await query(`CREATE TRIGGER trg_product_market_flags BEFORE INSERT OR UPDATE ON "Product"
          FOR EACH ROW EXECUTE FUNCTION aru_market_product_flags()`);
        continue;
      }
      try {
        await query(statement);
      } catch (error) {
        // A trigger on a fixture table without the watched column cannot fire.
        if (!(trigger && error && error.code === '42703')) throw error;
      }
    }
    // WP01/WP17 withdrawal holds: the table readers anti-join and the refresh
    // and repair functions that maintain it, exactly as production runs them.
    for (const statement of statements(fs.readFileSync(HOLDS_MIGRATION, 'utf8'))) {
      if (/^(BEGIN|COMMIT|SET LOCAL)\b/i.test(statement)) continue;
      await query(statement);
    }
    // OD-E1 owner standing: the real rule, its user trigger and the backfill.
    // A fixture without the base tables keeps its constant-false rule.
    if (base && userColumns.has('status')) {
      for (const statement of statements(fs.readFileSync(OWNER_STANDING_MIGRATION, 'utf8'))) {
        if (/^(BEGIN|COMMIT|SET LOCAL)\b/i.test(statement)) continue;
        await query(statement);
      }
    }
  } finally {
    await query('RESET check_function_bodies');
  }
}

/**
 * Bulk fixture seeding in one statement grows never-analyzed tables while the
 * flag rules run with plans made when those tables were empty, so every call
 * scans them in full. Production writes arrive row by row against analyzed
 * tables. Seed with the flag triggers paused, then analyze and repair until no
 * row differs, which leaves exactly the flags the triggers would have written.
 */
async function seedWithoutMarketFlagTriggers(query, seed) {
  const triggers = await query(`SELECT tgrelid::regclass::text AS rel, tgname AS name FROM pg_trigger
    WHERE NOT tgisinternal AND tgname LIKE 'trg\\_%market\\_flags%'`);
  for (const t of triggers) await query(`ALTER TABLE ${t.rel} DISABLE TRIGGER "${t.name}"`);
  try {
    await seed();
  } finally {
    for (const t of triggers) await query(`ALTER TABLE ${t.rel} ENABLE TRIGGER "${t.name}"`);
  }
  await query('ANALYZE');
  while (Number((await query('SELECT aru_market_repair_product_flags(5000) AS n'))[0].n) > 0);
  // As in the migration: plan statistics must see the repaired flags.
  await query('ANALYZE "Product"');
}

module.exports = {
  installMarketEligibilityFlags,
  seedWithoutMarketFlagTriggers,
  MIGRATION,
  HOLDS_MIGRATION,
  OWNER_STANDING_MIGRATION,
  statements,
};
