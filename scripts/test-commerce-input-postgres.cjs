// Use a dedicated session on loopback PostgreSQL. Every relation is temporary.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Client } = require('pg');
require('dotenv').config({ quiet: true });

async function verify() {
  const url = new URL(process.env.DATABASE_URL);
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))
    throw new Error('Local PostgreSQL is required');
  url.pathname = '/postgres';
  const db = new Client({
    connectionString: url.href,
    connectionTimeoutMillis: 5000,
  });
  const migration = (name) =>
    fs.readFileSync(
      path.join(__dirname, '../prisma/migrations', name, 'migration.sql'),
      'utf8',
    );
  await db.connect();
  try {
    await db.query('SET search_path = pg_temp');
    await db.query(
      'CREATE TEMP TABLE "CartItem" ("userId" uuid, "productId" uuid, "selectedSize" text, "selectedColor" text, quantity int NOT NULL)',
    );
    await db.query(
      'CREATE UNIQUE INDEX "CartItem_userId_productId_selectedSize_selectedColor_key" ON "CartItem" ("userId","productId","selectedSize","selectedColor")',
    );
    await db.query(migration('20261021125000_cart_selection_integrity'));
    await db.query(
      'CREATE TEMP TABLE "CheckoutSessionLine" (quantity int NOT NULL)',
    );
    await db.query('CREATE TEMP TABLE "OrderItem" (quantity int NOT NULL)');
    await db.query('INSERT INTO "OrderItem" VALUES (0)');
    await db.query(
      migration('20261201130000_positive_checkout_line_quantities'),
    );
    const validate = migration(
      '20261201130100_validate_positive_checkout_line_quantities',
    );
    await assert.rejects(db.query(validate), { code: '23514' });
    assert.equal(
      (await db.query('SELECT quantity FROM "OrderItem"')).rows[0].quantity,
      0,
    );
    await db.query('DELETE FROM "OrderItem"'); // Only the deliberately invalid fixture.
    await db.query(validate);
    for (const table of ['CartItem', 'CheckoutSessionLine', 'OrderItem']) {
      await db.query('INSERT INTO "' + table + '" (quantity) VALUES (1)');
      for (const value of [0, -1]) {
        await assert.rejects(
          db.query('UPDATE "' + table + '" SET quantity=$1', [value]),
          { code: '23514' },
        );
      }
      assert.equal(
        (await db.query('SELECT quantity FROM "' + table + '"')).rows[0]
          .quantity,
        1,
      );
    }
    await assert.rejects(db.query('UPDATE "CartItem" SET quantity=100'), {
      code: '23514',
    });
    await db.query('UPDATE "CartItem" SET quantity=99');
    console.log(
      'PASS: historical preflight and validation; three line constraints; cart maximum; rejected updates preserve existing rows',
    );
  } finally {
    await db.end();
  }
}
verify().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
