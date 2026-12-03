// Proves the WP17 stored eligibility flags against real PostgreSQL built from
// the full migration history. The oracle is the pre-WP17 live SQL rule, so
// every mutation of every source table must leave the stored flags equal to
// what readers used to compute row by row. Loopback only; the disposable
// database is dropped afterwards.
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { Client } = require('pg');
require('dotenv').config({ quiet: true, ...(process.env.DOTENV_PATH ? { path: process.env.DOTENV_PATH } : {}) });
require('ts-node').register({ transpileOnly: true });
require('tsconfig-paths/register');
const { Prisma } = require('@prisma/client');
const { eligibleProductSql, eligibleBrandSql } = require('../src/market/eligibility/market-eligibility');
const { LOGIN_LOCKOUT_SUSPENSION_REASON } = require('../src/auth/helper/login-lockout.constants');
const { marketRenderableCoverSql } = require('../src/market/catalog/market-filter.sql');

const TRIM =
  '\u0009\u000a\u000b\u000c\u000d                  　﻿';

// Pre-WP17 eligibleProductSql without the publishAt clause, verbatim, except
// the owner clause, which follows OD-E1 (3 December): ACTIVE, or SUSPENDED by
// the automatic login lockout.
const ORACLE_BASE = `p."isActive" = true
    AND p."publicationStatus" = 'PUBLISHED'
    AND p."deletedAt" IS NULL AND p."archivedAt" IS NULL
    AND p.price > 0
    AND (p."totalStock" > 0 OR p."customOrderEnabled" = true)
    AND (p.thumbnail IS NOT NULL OR cardinality(p.images) > 0)
    AND EXISTS (
      SELECT 1 FROM "Brand" eligibility_brand
      JOIN "User" eligibility_owner ON eligibility_owner."_id" = eligibility_brand."ownerId"
      WHERE eligibility_brand."_id" = p."brandId"
        AND eligibility_brand."isStoreOpen" = true
        AND (eligibility_owner.status = 'ACTIVE'
          OR (eligibility_owner.status = 'SUSPENDED'
            AND eligibility_owner."adminSuspendedReason" LIKE 'Automatic security suspension%'))
    )
    AND (
      NOT EXISTS (SELECT 1 FROM "StoreCollectionProduct" eligibility_link WHERE eligibility_link."productId" = p."_id")
      OR EXISTS (
        SELECT 1 FROM "StoreCollectionProduct" eligibility_link
        JOIN "StoreCollection" eligibility_collection ON eligibility_collection."_id" = eligibility_link."collectionId"
        WHERE eligibility_link."productId" = p."_id"
          AND eligibility_collection.status = 'PUBLISHED'
          AND eligibility_collection."isAvailableInStore" = true
          AND eligibility_collection."deletedAt" IS NULL
      )
    )`;
// Pre-WP17 marketRenderableCoverSql, verbatim, trim characters bound as $1.
const ORACLE_COVER = `EXISTS (
    SELECT 1 FROM (
      SELECT COALESCE(NULLIF(btrim(p.thumbnail,$1), ''), (
        SELECT btrim(cover_image.value,$1) FROM unnest(p.images) WITH ORDINALITY cover_image(value, position)
        WHERE length(btrim(cover_image.value,$1)) > 0 ORDER BY cover_image.position LIMIT 1
      )) AS url
    ) card_cover
    JOIN "ProductMedia" cover_media ON cover_media."productId" = p."_id"
    JOIN "FileUpload" cover_file ON cover_file."_id" = cover_media."fileUploadId"
    WHERE char_length(card_cover.url) <= 4096
      AND cover_media."reviewStatus" = 'APPROVED' AND cover_file."processingStatus" = 'READY'
      AND cover_file."originalDeletedAt" IS NULL
      AND cover_file."mimeType" IN ('image/jpeg','image/png','image/webp','image/avif','image/gif')
      AND (btrim(cover_file."s3Url",$1) = card_cover.url OR EXISTS (
        SELECT 1 FROM "FileVariant" cover_variant
        WHERE cover_variant."fileUploadId" = cover_file."_id"
          AND cover_variant."assetVersion" = cover_file."assetVersion"
          AND cover_variant."s3Url" = card_cover.url
      ))
  )`;

function migrate(url) {
  return new Promise((resolve, reject) => {
    let output = '';
    const child = spawn(process.execPath, ['node_modules/prisma/build/index.js', 'migrate', 'deploy'], {
      cwd: path.resolve(__dirname, '..'),
      windowsHide: true,
      env: { ...process.env, DATABASE_URL: url, THREADLY_PRISMA_SKIP_SEED: 'true' },
    });
    child.stdout.on('data', (chunk) => (output += chunk));
    child.stderr.on('data', (chunk) => (output += chunk));
    child.once('error', reject);
    child.once('close', (code) =>
      code === 0 ? resolve() : reject(new Error('migrate deploy failed\n' + output.slice(-2000))),
    );
  });
}

async function main() {
  const source = new URL(process.env.DATABASE_URL || '');
  assert(
    ['postgres:', 'postgresql:'].includes(source.protocol) &&
      ['localhost', '127.0.0.1', '[::1]'].includes(source.hostname),
    'Requires a loopback PostgreSQL connection',
  );
  const database = 'aru_market_flags_' + randomUUID().replaceAll('-', '');
  assert(/^aru_market_flags_[a-f0-9]{32}$/.test(database));
  const adminUrl = new URL(source);
  adminUrl.pathname = '/postgres';
  const testUrl = new URL(source);
  testUrl.pathname = '/' + database;
  const admin = new Client({ connectionString: adminUrl.toString() });
  let created = false;
  const clients = [];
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
    await migrate(testUrl.toString());
    const connect = async () => {
      const client = new Client({ connectionString: testUrl.toString() });
      await client.connect();
      clients.push(client);
      return client;
    };
    const db = await connect();
    const q = (text, values = []) => db.query(text, values);
    const now = new Date();

    const user = async (status = 'ACTIVE') => {
      const id = randomUUID();
      await q(`INSERT INTO "User"("_id",username,email,status,"updatedAt") VALUES ($1,$2,$3,$4,now())`,
        [id, 'u' + id.slice(0, 12), id + '@example.invalid', status]);
      return id;
    };
    const brand = async (ownerId) => {
      const id = randomUUID();
      await q(`INSERT INTO "Brand"("_id",name,"ownerId","isStoreOpen","updatedAt") VALUES ($1,$2,$3,true,now())`,
        [id, 'Brand ' + id.slice(0, 6), ownerId]);
      return id;
    };
    const file = async (ownerId, url) => {
      const id = randomUUID();
      await q(`INSERT INTO "FileUpload"("_id","userId","originalName","fileName","fileType","mimeType",size,"s3Key","s3Url","processingStatus","updatedAt")
        VALUES ($1,$2,'a.webp','a.webp','POST_IMAGE','image/webp',10,$4,$3,'READY',now())`, [id, ownerId, url, 'uploads/' + id]);
      return id;
    };
    const product = async (brandId, ownerId, { cover = true } = {}) => {
      const id = randomUUID();
      const url = 'products/' + id + '.webp';
      await q(`INSERT INTO "Product"("_id","brandId",name,price,"isActive","publicationStatus","totalStock",thumbnail,"updatedAt")
        VALUES ($1,$2,'Piece',15000,true,'PUBLISHED',5,$3,now())`, [id, brandId, '  ' + url + ' ']);
      let fileId = null;
      if (cover) {
        fileId = await file(ownerId, url);
        await q(`INSERT INTO "ProductMedia"("_id","productId","fileUploadId","brandId","createdById","viewSlot","updatedAt") VALUES (gen_random_uuid(),$1,$2,$3,$4,'FRONT',now())`,
          [id, fileId, brandId, ownerId]);
      }
      return { id, url, fileId };
    };

    // Stored flags equal the oracle for every product; readers equal the
    // pre-WP17 full rule (oracle plus the live publishAt clause).
    const parity = async (label) => {
      const reader = Prisma.sql`SELECT p."_id" AS id FROM "Product" p
        WHERE ${eligibleProductSql(now)} AND ${marketRenderableCoverSql('p')} ORDER BY 1`;
      const { rows } = await q(
        `SELECT p."_id" AS id, COALESCE((${ORACLE_BASE}), false) AS base, (${ORACLE_COVER}) AS cover,
           (p."publishAt" IS NULL OR p."publishAt" <= $2) AS live,
           p."marketEligibleBase" AS "storedBase", p."marketCoverReady" AS "storedCover"
         FROM "Product" p ORDER BY 1`, [TRIM, now]);
      for (const row of rows) {
        assert.equal(row.storedBase, row.base, `${label}: base flag for ${row.id}`);
        assert.equal(row.storedCover, row.cover, `${label}: cover flag for ${row.id}`);
      }
      const expected = rows.filter((r) => r.base && r.cover && r.live).map((r) => r.id);
      const actual = (await q(reader.text, reader.values)).rows.map((r) => r.id);
      assert.deepEqual(actual, expected, `${label}: reader set`);
      return rows;
    };
    const flags = async (id) =>
      (await q(`SELECT "marketEligibleBase" AS base,"marketCoverReady" AS cover FROM "Product" WHERE "_id"=$1`, [id])).rows[0];

    const owner = await user();
    const b = await brand(owner);
    const a = await product(b, owner);
    const bare = await product(b, owner, { cover: false });

    await check('a published product with an approved ready cover is flagged on insert', async () => {
      assert.deepEqual(await flags(a.id), { base: true, cover: true });
      assert.deepEqual(await flags(bare.id), { base: true, cover: false });
      await parity('insert');
    });

    await check('product writes recompute both flags', async () => {
      for (const [set, reset] of [
        [`"isActive"=false`, `"isActive"=true`],
        [`price=0`, `price=15000`],
        [`"totalStock"=0`, `"totalStock"=5`],
        [`"totalStock"=0,"customOrderEnabled"=true`, `"totalStock"=5,"customOrderEnabled"=false`],
        [`"deletedAt"=now()`, `"deletedAt"=NULL`],
        [`"archivedAt"=now()`, `"archivedAt"=NULL`],
        [`"publicationStatus"='DRAFT'`, `"publicationStatus"='PUBLISHED'`],
        [`thumbnail='other.webp'`, `thumbnail='${a.url}'`],
        [`thumbnail=NULL,images=ARRAY['  ','${a.url}']`, `thumbnail='${a.url}',images=ARRAY[]::text[]`],
      ]) {
        await q(`UPDATE "Product" SET ${set} WHERE "_id"=$1`, [a.id]);
        await parity(set);
        await q(`UPDATE "Product" SET ${reset} WHERE "_id"=$1`, [a.id]);
        await parity(reset);
      }
      assert.deepEqual(await flags(a.id), { base: true, cover: true });
    });

    await check('a direct write of a flag is replaced by the computed value', async () => {
      await q(`UPDATE "Product" SET "marketEligibleBase"=false,"marketCoverReady"=false WHERE "_id"=$1`, [a.id]);
      assert.deepEqual(await flags(a.id), { base: true, cover: true });
    });

    await check('brand and owner changes refresh every product of the brand', async () => {
      await q(`UPDATE "Brand" SET "isStoreOpen"=false WHERE "_id"=$1`, [b]);
      await parity('store closed');
      assert.equal((await flags(a.id)).base, false);
      await q(`UPDATE "Brand" SET "isStoreOpen"=true WHERE "_id"=$1`, [b]);
      await q(`UPDATE "User" SET status='SUSPENDED' WHERE "_id"=$1`, [owner]);
      await parity('owner suspended');
      assert.equal((await flags(a.id)).base, false);
      await q(`UPDATE "User" SET status='ACTIVE' WHERE "_id"=$1`, [owner]);
      const other = await user();
      await q(`UPDATE "User" SET status='SUSPENDED' WHERE "_id"=$1`, [other]);
      await q(`UPDATE "Brand" SET "ownerId"=$2 WHERE "_id"=$1`, [b, other]);
      await parity('owner changed to suspended user');
      await q(`UPDATE "Brand" SET "ownerId"=$2 WHERE "_id"=$1`, [b, owner]);
      await parity('owner restored');
      assert.equal((await flags(a.id)).base, true);
    });

    await check('OD-E1: a login lockout keeps the store listed; admin suspension and deactivation do not', async () => {
      const brandListed = async () => {
        const sql = Prisma.sql`SELECT b."_id" AS id FROM "Brand" b WHERE ${eligibleBrandSql()} AND b."_id" = ${b}::uuid`;
        return (await q(sql.text, sql.values)).rows.length === 1;
      };
      const setOwner = async (status, reason) =>
        q(`UPDATE "User" SET status=$2,"adminSuspendedReason"=$3 WHERE "_id"=$1`, [owner, status, reason]);
      await setOwner('SUSPENDED', LOGIN_LOCKOUT_SUSPENSION_REASON);
      await parity('owner locked out');
      assert.equal((await flags(a.id)).base, true, 'lockout keeps the product listed');
      assert.equal(await brandListed(), true, 'lockout keeps the brand listed');
      // Admin converts the lockout into a suspension: only the reason changes.
      await q(`UPDATE "User" SET "adminSuspendedReason"='Fraud review' WHERE "_id"=$1`, [owner]);
      await parity('lockout replaced by admin suspension');
      assert.equal((await flags(a.id)).base, false, 'reason-only change refreshes the flag');
      assert.equal(await brandListed(), false);
      await setOwner('SUSPENDED', 'Admin suspension: Automatic security suspension');
      await parity('prefixed admin reason');
      assert.equal((await flags(a.id)).base, false);
      await setOwner('SUSPENDED', LOGIN_LOCKOUT_SUSPENSION_REASON);
      assert.equal((await flags(a.id)).base, true);
      // Password reset lifts the lockout (Cycle C): listed throughout.
      await setOwner('ACTIVE', null);
      await parity('lockout lifted by reset');
      assert.equal((await flags(a.id)).base, true);
      await setOwner('DEACTIVATED', null);
      await parity('owner deactivated');
      assert.equal((await flags(a.id)).base, false);
      assert.equal(await brandListed(), false);
      await setOwner('ACTIVE', null);
      await parity('owner reactivated');
      assert.equal((await flags(a.id)).base, true);
      assert.equal(await brandListed(), true);
    });

    await check('collection links and collection state refresh linked products', async () => {
      const c = randomUUID();
      await q(`INSERT INTO "StoreCollection"("_id","ownerId",status,"isAvailableInStore","updatedAt") VALUES ($1,$2,'DRAFT',true,now())`, [c, owner]);
      const link = randomUUID();
      await q(`INSERT INTO "StoreCollectionProduct"("_id","collectionId","productId") VALUES ($1,$2,$3)`, [link, c, a.id]);
      await parity('linked to draft');
      assert.equal((await flags(a.id)).base, false);
      await q(`UPDATE "StoreCollection" SET status='PUBLISHED' WHERE "_id"=$1`, [c]);
      await parity('collection published');
      assert.equal((await flags(a.id)).base, true);
      await q(`UPDATE "StoreCollection" SET "isAvailableInStore"=false WHERE "_id"=$1`, [c]);
      await parity('collection hidden from store');
      await q(`UPDATE "StoreCollection" SET "isAvailableInStore"=true,"deletedAt"=now() WHERE "_id"=$1`, [c]);
      await parity('collection deleted');
      assert.equal((await flags(a.id)).base, false);
      const c2 = randomUUID();
      await q(`INSERT INTO "StoreCollection"("_id","ownerId",status,"isAvailableInStore","updatedAt") VALUES ($1,$2,'PUBLISHED',true,now())`, [c2, owner]);
      await q(`UPDATE "StoreCollectionProduct" SET "collectionId"=$2 WHERE "_id"=$1`, [link, c2]);
      await parity('link moved to a published collection');
      assert.equal((await flags(a.id)).base, true);
      await q(`UPDATE "StoreCollectionProduct" SET "collectionId"=$2 WHERE "_id"=$1`, [link, c]);
      await parity('link moved back');
      await q(`DELETE FROM "StoreCollectionProduct" WHERE "_id"=$1`, [link]);
      await parity('link deleted');
      assert.equal((await flags(a.id)).base, true);
    });

    await check('media, file and variant changes refresh the cover flag', async () => {
      const fileOf = `(SELECT "fileUploadId" FROM "ProductMedia" WHERE "productId"=$1)`;
      const steps = [
        [`UPDATE "ProductMedia" SET "reviewStatus"='PENDING' WHERE "productId"=$1`, false],
        [`UPDATE "ProductMedia" SET "reviewStatus"='APPROVED' WHERE "productId"=$1`, true],
        [`UPDATE "FileUpload" SET "processingStatus"='FAILED' WHERE "_id"=${fileOf}`, false],
        [`UPDATE "FileUpload" SET "processingStatus"='READY' WHERE "_id"=${fileOf}`, true],
        [`UPDATE "FileUpload" SET "originalDeletedAt"=now() WHERE "_id"=${fileOf}`, false],
        [`UPDATE "FileUpload" SET "originalDeletedAt"=NULL,"mimeType"='application/pdf' WHERE "_id"=${fileOf}`, false],
        [`UPDATE "FileUpload" SET "mimeType"='image/webp',"s3Url"='replaced/original.webp' WHERE "_id"=${fileOf}`, false],
      ];
      for (const [sql, expected] of steps) {
        await q(sql, [a.id]);
        await parity(sql);
        assert.equal((await flags(a.id)).cover, expected, sql);
      }
      // The card URL now matches only a current-version variant.
      const variant = randomUUID();
      await q(`INSERT INTO "FileVariant"("_id","fileUploadId","variantKind",format,width,height,"sizeBytes",quality,"s3Key","s3Url","assetVersion","updatedAt")
        VALUES ($1,$2,'CARD','WEBP',10,10,10,80,$4,$3,1,now())`, [variant, a.fileId, a.url, 'variants/' + variant]);
      await parity('variant inserted');
      assert.equal((await flags(a.id)).cover, true);
      await q(`UPDATE "FileUpload" SET "assetVersion"=2 WHERE "_id"=$1`, [a.fileId]);
      await parity('file version bumped past the variant');
      assert.equal((await flags(a.id)).cover, false);
      await q(`UPDATE "FileVariant" SET "assetVersion"=2 WHERE "_id"=$1`, [variant]);
      await parity('variant version caught up');
      assert.equal((await flags(a.id)).cover, true);
      await q(`DELETE FROM "FileVariant" WHERE "_id"=$1`, [variant]);
      await parity('variant deleted');
      assert.equal((await flags(a.id)).cover, false);
      await q(`UPDATE "FileUpload" SET "s3Url"=$2 WHERE "_id"=$1`, [a.fileId, a.url]);
      await parity('original URL restored');
      assert.equal((await flags(a.id)).cover, true);
      await q(`DELETE FROM "ProductMedia" WHERE "productId"=$1`, [a.id]);
      await parity('media removed');
      assert.equal((await flags(a.id)).cover, false);
      await q(`INSERT INTO "ProductMedia"("_id","productId","fileUploadId","brandId","createdById","viewSlot","updatedAt") VALUES (gen_random_uuid(),$1,$2,$3,$4,'FRONT',now())`,
        [a.id, a.fileId, b, owner]);
      await parity('media restored');
      assert.equal((await flags(a.id)).cover, true);
    });

    await check('publishAt stays a live clock check in readers', async () => {
      await q(`UPDATE "Product" SET "publishAt"=$2 WHERE "_id"=$1`, [a.id, new Date(now.getTime() + 3_600_000)]);
      assert.equal((await flags(a.id)).base, true);
      await parity('scheduled');
      await q(`UPDATE "Product" SET "publishAt"=NULL WHERE "_id"=$1`, [a.id]);
    });

    // What a shopper can see, through the production reader, independent of
    // whether the stored flag has caught up yet.
    const visible = async (id, client = db) => {
      const reader = Prisma.sql`SELECT 1 FROM "Product" p
        WHERE p."_id"=${id}::uuid AND ${eligibleProductSql(new Date())} AND ${marketRenderableCoverSql('p')}`;
      return (await client.query(reader.text, reader.values)).rowCount === 1;
    };
    const holds = async () =>
      Number((await q('SELECT count(*) FROM market_product_flag_holds')).rows[0].count);

    await check('a product write queued behind the store close never resurrects the product (EPQ)', async () => {
      const closer = await connect();
      const writer = await connect();
      await closer.query('BEGIN');
      await closer.query(`UPDATE "Brand" SET "isStoreOpen"=false WHERE "_id"=$1`, [b]);
      // The closer's trigger has locked and flipped the row; this write starts
      // with the pre-close snapshot and waits on that lock.
      const queued = writer.query(`UPDATE "Product" SET "totalStock"="totalStock"+1 WHERE "_id"=$1`, [a.id]);
      await new Promise((resolve) => setTimeout(resolve, 300));
      await closer.query('COMMIT');
      await queued;
      assert.equal((await flags(a.id)).base, false, 'the queued write recomputes against the committed close');
      assert.equal(await visible(a.id), false);
      await parity('after queued write');
      await q(`UPDATE "Brand" SET "isStoreOpen"=true WHERE "_id"=$1`, [b]);
      await q(`UPDATE "Product" SET "totalStock"=5 WHERE "_id"=$1`, [a.id]);
      await parity('store reopened after queued write');
    });

    await check('closing a store withdraws a product at once even while another transaction holds its row', async () => {
      assert.equal(await visible(a.id), true, 'visible before the close');
      const holder = await connect();
      await holder.query('BEGIN');
      await holder.query(`SELECT 1 FROM "Product" WHERE "_id"=$1 FOR UPDATE`, [a.id]);
      const started = Date.now();
      await q(`UPDATE "Brand" SET "isStoreOpen"=false WHERE "_id"=$1`, [b]);
      assert.ok(Date.now() - started < 3000, 'brand write must not wait on the product lock');
      assert.equal((await flags(a.id)).base, true, 'held row is skipped, not waited on');
      assert.equal((await flags(bare.id)).base, false, 'unheld rows refresh immediately');
      // Acceptance: the stale flag must never reach a shopper.
      assert.equal(await visible(a.id), false, 'withdrawn product is hidden while its flag is stale');
      assert.equal(await holds(), 1, 'exactly the skipped withdrawal is held');
      // The holder writes the row with its pre-close view and commits: still hidden.
      await holder.query(`UPDATE "Product" SET "totalStock"="totalStock"+1 WHERE "_id"=$1`, [a.id]);
      await holder.query('COMMIT');
      assert.equal(await visible(a.id), false, 'still hidden after the holder commits');
      const [{ repaired }] = (await q('SELECT aru_market_repair_product_flags(500) AS repaired')).rows;
      assert.ok(repaired <= 1, 'repair touches at most the one stale row');
      assert.equal(await holds(), 0, 'the sweep releases the hold once the flag is correct');
      assert.equal(await visible(a.id), false, 'repaired flag keeps it hidden');
      await parity('after repair');
      await q(`UPDATE "Brand" SET "isStoreOpen"=true WHERE "_id"=$1`, [b]);
      await parity('store reopened');
      assert.equal(await visible(a.id), true, 'reopened store shows it again');
      await q(`UPDATE "Product" SET "totalStock"=5 WHERE "_id"=$1`, [a.id]);
    });

    await check('rejecting the cover withdraws at once while the row is held', async () => {
      const holder = await connect();
      await holder.query('BEGIN');
      await holder.query(`SELECT 1 FROM "Product" WHERE "_id"=$1 FOR UPDATE`, [a.id]);
      await q(`UPDATE "ProductMedia" SET "reviewStatus"='REJECTED' WHERE "productId"=$1`, [a.id]);
      assert.equal((await flags(a.id)).cover, true, 'held row is skipped');
      assert.equal(await visible(a.id), false, 'rejected cover is hidden while the flag is stale');
      await holder.query('COMMIT');
      await q('SELECT aru_market_repair_product_flags(500)');
      assert.equal(await holds(), 0);
      await q(`UPDATE "ProductMedia" SET "reviewStatus"='APPROVED' WHERE "productId"=$1`, [a.id]);
      await parity('cover approved again');
      assert.equal(await visible(a.id), true);
    });

    await check('a product becoming eligible is never held', async () => {
      await q(`UPDATE "Brand" SET "isStoreOpen"=false WHERE "_id"=$1`, [b]);
      const holder = await connect();
      await holder.query('BEGIN');
      await holder.query(`SELECT 1 FROM "Product" WHERE "_id"=$1 FOR UPDATE`, [a.id]);
      await q(`UPDATE "Brand" SET "isStoreOpen"=true WHERE "_id"=$1`, [b]);
      assert.equal(await holds(), 0, 'only withdrawals are held');
      await holder.query('COMMIT');
      await q('SELECT aru_market_repair_product_flags(500)');
      await parity('reopen repaired');
    });

    await check('the sweep drops holds for deleted products', async () => {
      const gone = await product(b, owner);
      const holder = await connect();
      await holder.query('BEGIN');
      await holder.query(`SELECT 1 FROM "Product" WHERE "_id"=$1 FOR UPDATE`, [gone.id]);
      await q(`UPDATE "Brand" SET "isStoreOpen"=false WHERE "_id"=$1`, [b]);
      assert.equal(await holds(), 1);
      await holder.query(`DELETE FROM "ProductMedia" WHERE "productId"=$1`, [gone.id]);
      await holder.query(`DELETE FROM "Product" WHERE "_id"=$1`, [gone.id]);
      await holder.query('COMMIT');
      await q('SELECT aru_market_repair_product_flags(500)');
      assert.equal(await holds(), 0);
      await q(`UPDATE "Brand" SET "isStoreOpen"=true WHERE "_id"=$1`, [b]);
      await parity('after deleted-product hold');
    });

    await check('the bounded repair converges drift written behind the triggers', async () => {
      for (let i = 0; i < 5; i++) await product(b, owner);
      await q('ALTER TABLE "Product" DISABLE TRIGGER trg_product_market_flags');
      await q(`UPDATE "Product" SET "marketEligibleBase"=NOT "marketEligibleBase","marketCoverReady"=NOT "marketCoverReady"`);
      await q('ALTER TABLE "Product" ENABLE TRIGGER trg_product_market_flags');
      const total = Number((await q('SELECT count(*) FROM "Product"')).rows[0].count);
      assert.equal((await q('SELECT aru_market_repair_product_flags(3) AS r')).rows[0].r, 3);
      let rounds = 0;
      while ((await q('SELECT aru_market_repair_product_flags(3) AS r')).rows[0].r > 0) rounds++;
      assert.ok(rounds <= Math.ceil(total / 3));
      await parity('converged');
    });

    await check('the hold guard keeps the ordered partial-index plans and hides held rows', async () => {
      // 6,000 eligible rows; price and publication triggers fill their caches,
      // the flags are set directly (no cover rows needed), three are held.
      await q('ALTER TABLE "Product" DISABLE TRIGGER trg_product_market_flags');
      await q(`INSERT INTO "Product"("_id","brandId",name,price,"isActive","publicationStatus","totalStock",thumbnail,
          "marketEligibleBase","marketCoverReady","updatedAt")
        SELECT gen_random_uuid(),$1,'Bulk',1000+n,true,'PUBLISHED',5,'bulk.webp',true,true,now()
        FROM generate_series(1,6000) n`, [b]);
      await q('ALTER TABLE "Product" ENABLE TRIGGER trg_product_market_flags');
      const held = (await q(`INSERT INTO market_product_flag_holds("productId")
        SELECT "_id" FROM "Product" WHERE name='Bulk' ORDER BY "firstPublishedAt" DESC LIMIT 3 RETURNING "productId"`)).rows.map((r) => r.productId);
      await q('ANALYZE "Product"');
      await q('ANALYZE market_product_flag_holds');
      const at = new Date();
      for (const [label, order, index] of [
        ['newest', Prisma.sql`p."firstPublishedAt" DESC, p."_id" DESC`, 'Product_market_first_publication_idx'],
        ['price', Prisma.sql`p."effectivePrice", p."_id"`, 'Product_market_effective_price_idx'],
      ]) {
        const page = Prisma.sql`SELECT p."_id" AS id FROM "Product" p
          WHERE ${eligibleProductSql(at)} AND ${marketRenderableCoverSql('p')} ORDER BY ${order} LIMIT 20`;
        const [{ 'QUERY PLAN': [plan] }] = (await q('EXPLAIN (ANALYZE, FORMAT JSON) ' + page.text, page.values)).rows;
        const names = [];
        const nodes = [];
        (function visit(node) {
          nodes.push(node['Node Type']);
          if (node['Index Name']) names.push(node['Index Name']);
          for (const child of node.Plans || []) visit(child);
        })(plan.Plan);
        assert.ok(names.includes(index), `${label}: expected ${index}, got ${names.join(',')} (${nodes.join('>')})`);
        assert.ok(!nodes.includes('Sort'), `${label}: the page must stream from the index, not sort the catalogue`);
        const ids = (await q(page.text, page.values)).rows.map((r) => r.id);
        assert.equal(ids.length, 20);
        if (label === 'newest') for (const id of held) assert.ok(!ids.includes(id), 'held rows never appear');
        console.log(`   ${label}: ${index}, ${nodes.join('>')}, ${plan['Execution Time'].toFixed(2)} ms`);
      }
      await q('DELETE FROM market_product_flag_holds');
    });

    console.log(`\n${passed} checks passed`);
  } finally {
    for (const client of clients) await client.end().catch(() => {});
    if (created) await admin.query('DROP DATABASE "' + database + '" WITH (FORCE)');
    await admin.end();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
