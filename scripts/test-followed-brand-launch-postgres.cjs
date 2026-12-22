const assert = require('node:assert/strict');
const { readFile } = require('node:fs/promises');
const { randomUUID } = require('node:crypto');
const { Client } = require('pg');
require('ts-node').register({ transpileOnly: true });
const { dispatchFollowedBrandLaunches, canDeliverFollowedBrandLaunch } = require('../src/notifications/followed-brand-launch');

async function main() {
  const host = new URL(process.env.DATABASE_URL || '');
  assert(['localhost', '127.0.0.1', '[::1]'].includes(host.hostname), 'Loopback PostgreSQL only');
  const name = 'wiez_launch_' + randomUUID().replaceAll('-', '');
  const root = new URL(host); root.pathname = '/postgres';
  const target = new URL(host); target.pathname = '/' + name;
  const admin = new Client({ connectionString: String(root) });
  const db = new Client({ connectionString: String(target) });
  let created = false, connected = false;
  await admin.connect();
  try {
    await admin.query('CREATE DATABASE "' + name + '"'); created = true;
    await db.connect(); connected = true;
    await db.query(`
      CREATE TYPE "NotificationType" AS ENUM ('PRODUCT_UPLOAD');
      CREATE TABLE "User" ("_id" uuid PRIMARY KEY, status text NOT NULL DEFAULT 'ACTIVE',
        type text NOT NULL DEFAULT 'REGULAR', "adminSuspendedReason" text, "notificationSettings" jsonb);
      CREATE TABLE "Brand" ("_id" uuid PRIMARY KEY, "ownerId" uuid NOT NULL, name text NOT NULL,
        "verificationStatus" text NOT NULL DEFAULT 'APPROVED', "isStoreOpen" boolean NOT NULL DEFAULT true);
      CREATE TABLE "Product" ("_id" uuid PRIMARY KEY, "brandId" uuid NOT NULL, name text NOT NULL DEFAULT 'Synthetic Product',
        "publicationStatus" text NOT NULL DEFAULT 'DRAFT', "isActive" boolean NOT NULL DEFAULT false, "deletedAt" timestamp,
        "archivedAt" timestamp, "publishAt" timestamp, "firstPublishedAt" timestamp, thumbnail text DEFAULT 'https://example.invalid/img',
        images text[] NOT NULL DEFAULT '{}', "marketEligibleBase" boolean NOT NULL DEFAULT true);
      CREATE TABLE market_product_flag_holds ("productId" uuid);
      CREATE TABLE "Collection" ("_id" uuid PRIMARY KEY, "ownerId" uuid NOT NULL, title text NOT NULL DEFAULT 'Synthetic Design',
        status text NOT NULL DEFAULT 'DRAFT', domain text NOT NULL DEFAULT 'DESIGN', visibility text NOT NULL DEFAULT 'PUBLIC',
        "deletedAt" timestamp, "archivedFromStatus" text, "coverMediaId" uuid);
      CREATE TABLE "CollectionMedia" ("_id" uuid PRIMARY KEY, "collectionId" uuid, "fileUploadId" uuid);
      CREATE TABLE "FileUpload" ("_id" uuid PRIMARY KEY, "processingStatus" text NOT NULL DEFAULT 'READY',
        "originalDeletedAt" timestamp, "s3Url" text NOT NULL DEFAULT 'https://example.invalid/img');
      CREATE TABLE "PatchConnection" ("_id" uuid PRIMARY KEY, "targetId" uuid, "requesterId" uuid,
        status text NOT NULL DEFAULT 'ACCEPTED', mode text NOT NULL DEFAULT 'USER_TO_BRAND',
        "createdAt" timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP);
    `);
    const [owner, brand, accepted, optedOut, unpatched, pending, legacy, noBrandConsent, product, design, privateDesign, underReview, file, scheduled] =
      Array.from({ length: 14 }, () => randomUUID());
    for (const user of [owner, accepted, optedOut, unpatched, pending]) {
      const on = user !== optedOut;
      await db.query('INSERT INTO "User" ("_id","notificationSettings") VALUES ($1,$2)', [user, { collections: { followedBrandLaunches: on } }]);
    }
    await db.query('INSERT INTO "Brand" ("_id","ownerId",name) VALUES ($1,$2,$3)', [brand, owner, 'Fixture Brand']);
    await db.query('INSERT INTO "Product" ("_id","brandId","publicationStatus","isActive") VALUES ($1,$2,\'PUBLISHED\',true)', [legacy, brand]);
    const migration = await readFile(new URL('../prisma/migrations/20261229120700_add_brand_launch_notification_opt_in/migration.sql', 'file://' + __filename), 'utf8');
    await db.query(migration);
    for (const [user, status] of [[accepted,'ACCEPTED'],[optedOut,'ACCEPTED'],[pending,'PENDING']]) {
      await db.query('INSERT INTO "PatchConnection" ("_id","targetId","requesterId",status) VALUES ($1,$2,$3,$4)', [randomUUID(), owner, user, status]);
    }
    await db.query('INSERT INTO "Product" ("_id","brandId","publicationStatus","isActive") VALUES ($1,$2,\'PUBLISHED\',true)', [noBrandConsent, brand]);
    await db.query('UPDATE "Brand" SET "followerLaunchNotificationsEnabled"=true WHERE "_id"=$1', [brand]);
    await db.query('INSERT INTO "Product" ("_id","brandId","publicationStatus","isActive") VALUES ($1,$2,\'PUBLISHED\',true)', [product, brand]);
    await db.query('INSERT INTO "Product" ("_id","brandId","publicationStatus","publishAt") VALUES ($1,$2,\'PUBLISHED\',CURRENT_TIMESTAMP + INTERVAL \'2 hours\')', [scheduled, brand]);
    await db.query('INSERT INTO "Collection" ("_id","ownerId",status,visibility) VALUES ($1,$4,\'IN_REVIEW\',\'PUBLIC\'),($2,$4,\'PUBLISHED\',\'PRIVATE\'),($3,$4,\'IN_REVIEW\',\'PUBLIC\')', [design, privateDesign, underReview, owner]);
    await db.query('INSERT INTO "FileUpload" ("_id") VALUES ($1)', [file]);
    for (const id of [design, privateDesign, underReview]) {
      await db.query('INSERT INTO "CollectionMedia" VALUES ($1,$2,$3)', [randomUUID(), id, file]);
    }
    await db.query('UPDATE "Collection" SET status=\'PUBLISHED\' WHERE "_id"=$1', [design]);
    const adapter = {
      $queryRaw: async (sql) => (await db.query(sql.text, sql.values)).rows,
      $executeRaw: async (sql) => (await db.query(sql.text, sql.values)).rowCount,
    };
    const sent = [];
    const notifications = { createEvents: async (events) => {
      const results = [];
      for (const event of events) {
        const allowed = await canDeliverFollowedBrandLaunch(adapter, event.recipientId, event.opts.payload);
        if (allowed) sent.push(event);
        results.push({ status: 'fulfilled', value: allowed ? event : null });
      }
      return results;
    } };
    await dispatchFollowedBrandLaunches(adapter, notifications, new Date(), { kind: 'DESIGN', entityId: underReview });
    assert.equal(sent.length, 0);
    await dispatchFollowedBrandLaunches(adapter, notifications, new Date(), { kind: 'DESIGN', entityId: design });
    assert.deepEqual(sent.map(e => e.opts.payload.targetUrl), [`/designs/${design}`]);
    await dispatchFollowedBrandLaunches(adapter, notifications);
    await dispatchFollowedBrandLaunches(adapter, notifications);
    assert.deepEqual(sent.map(e => e.recipientId), [accepted, accepted]);
    assert.deepEqual(sent.map(e => e.opts.payload.targetUrl).sort(), [`/designs/${design}`, `/products/${product}`].sort());
    await db.query('UPDATE "Product" SET "publishAt"=CURRENT_TIMESTAMP - INTERVAL \'1 minute\',"isActive"=true WHERE "_id"=$1', [scheduled]);
    await dispatchFollowedBrandLaunches(adapter, notifications);
    assert.equal(sent[2].opts.payload.targetUrl, `/products/${scheduled}`);
    const delayed = sent[0];
    await db.query('UPDATE "PatchConnection" SET status=\'REJECTED\' WHERE "requesterId"=$1', [accepted]);
    assert.equal(await canDeliverFollowedBrandLaunch(adapter, accepted, delayed.opts.payload), false);
    await db.query('UPDATE "PatchConnection" SET status=\'ACCEPTED\' WHERE "requesterId"=$1', [accepted]);
    await db.query('UPDATE "Brand" SET "followerLaunchNotificationsEnabled"=false WHERE "_id"=$1', [brand]);
    assert.equal(await canDeliverFollowedBrandLaunch(adapter, accepted, delayed.opts.payload), false);
    console.log('PASS disposable launch: Product and reviewed Design, scheduled activation, private/review/history exclusions, dual opt-in, live unpatch/seller opt-out, exact IDs and no duplicate');
  } finally {
    if (connected) await db.end();
    if (created) await admin.query('DROP DATABASE "' + name + '"');
    await admin.end();
  }
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
