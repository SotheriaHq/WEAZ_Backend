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
      if (/^(BEGIN|COMMIT|SET LOCAL|ANALYZE)\b/i.test(statement)) continue;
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
        if (!(trigger && error && error.code === '42703')) throw error;
      }
    }
    for (const statement of statements(fs.readFileSync(HOLDS_MIGRATION, 'utf8'))) {
      if (/^(BEGIN|COMMIT|SET LOCAL)\b/i.test(statement)) continue;
      // Full current-schema fixtures already model this migration table. Only
      // install its trigger functions there; minimal fixtures still create it.
      if (/^CREATE TABLE market_product_flag_holds\b/i.test(statement) && tables.has('market_product_flag_holds')) continue;
      await query(statement);
    }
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
