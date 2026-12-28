const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { Client } = require('pg');
const {
  Prisma,
  PrismaClient,
  CollectionStatus,
  CollectionVisibility,
  CollectionDomain,
  AccessState,
  UserStatus,
} = require('@prisma/client');
const { PrismaPg } = require('@prisma/adapter-pg');
require('dotenv').config({ quiet: true });
require('ts-node').register({ transpileOnly: true });
const {
  eligibleProductWhere,
  eligibleProductSql,
  eligibleStoreCollectionWhere,
  eligibleStoreCollectionSql,
  isEligibleProduct,
  PRODUCT_ELIGIBILITY_FIELDS,
  PRODUCT_ELIGIBILITY_BRAND_FIELDS,
} = require('../src/market/eligibility/market-eligibility');
const { installMarketEligibilityFlags } = require('./lib/market-eligibility-flags-fixture.cjs');

async function main() {
  const source = new URL(process.env.DATABASE_URL || '');
  assert(
    ['localhost', '127.0.0.1', '[::1]'].includes(source.hostname),
    'Requires a loopback PostgreSQL connection',
  );
  const database =
    'wiez_market_eligibility_' + randomUUID().replaceAll('-', '');
  assert(/^wiez_market_eligibility_[a-f0-9]{32}$/.test(database));
  const adminUrl = new URL(source);
  adminUrl.pathname = '/postgres';
  const testUrl = new URL(source);
  testUrl.pathname = '/' + database;
  const admin = new Client({ connectionString: adminUrl.toString() });
  const db = new Client({ connectionString: testUrl.toString() });
  let created = false,
    connected = false,
    prisma;
  const now = new Date('2026-11-14T12:00:00Z');
  await admin.connect();
  try {
    await admin.query('CREATE DATABASE "' + database + '"');
    created = true;
    await db.connect();
    connected = true;
    for (const [name, values] of Object.entries({
      CollectionStatus,
      CollectionVisibility,
      CollectionDomain,
      AccessState,
      UserStatus,
    })) {
      await db.query(
        'CREATE TYPE "' +
          name +
          '" AS ENUM (' +
          Object.values(values)
            .map((value) => "'" + value + "'")
            .join(',') +
          ')',
      );
    }
    await db.query(`
      CREATE TABLE "User" ("_id" uuid PRIMARY KEY, status "UserStatus" NOT NULL, "adminSuspendedReason" text);
      CREATE TABLE "Brand" ("_id" uuid PRIMARY KEY, "ownerId" uuid NOT NULL REFERENCES "User", "isStoreOpen" boolean NOT NULL);
      CREATE TABLE "Product" (
        "_id" uuid PRIMARY KEY, "brandId" uuid NOT NULL REFERENCES "Brand",
        "isActive" boolean NOT NULL, "publicationStatus" "CollectionStatus" NOT NULL,
        "deletedAt" timestamp, "archivedAt" timestamp, "publishAt" timestamp,
        price numeric(10,2) NOT NULL, thumbnail text, images text[] NOT NULL,
        "totalStock" integer NOT NULL, "customOrderEnabled" boolean NOT NULL
      );
      CREATE TABLE "StoreCollection" (
        "_id" uuid PRIMARY KEY, "ownerId" uuid NOT NULL REFERENCES "User",
        status "CollectionStatus" NOT NULL, visibility "CollectionVisibility" NOT NULL DEFAULT 'PUBLIC',
        "isAvailableInStore" boolean NOT NULL, "deletedAt" timestamp
      );
      CREATE TABLE "StoreCollectionProduct" (
        "_id" uuid PRIMARY KEY, "collectionId" uuid NOT NULL REFERENCES "StoreCollection",
        "productId" uuid NOT NULL REFERENCES "Product", "orderIndex" integer NOT NULL DEFAULT 0
      );
    `);
    await installMarketEligibilityFlags((sql) => db.query(sql).then((result) => result.rows));
    prisma = new PrismaClient({
      adapter: new PrismaPg({ connectionString: testUrl.toString() }),
    });
    const expected = new Set();
    const expectedCollections = new Set();
    const ids = [];
    let seed = 20261114;
    const random = (n) => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed % n;
    };
    for (let i = 0; i < 240; i++) {
      const id = randomUUID(),
        owner = randomUUID(),
        brand = randomUUID();
      ids.push(id);
      const failures = i < 20 ? i : random(16);
      const row = {
        active: failures !== 1,
        status: [
          'PUBLISHED',
          'DRAFT',
          'IN_REVIEW',
          'CHANGES_REQUESTED',
          'REJECTED',
          'ARCHIVED',
        ][failures >= 2 && failures <= 6 ? failures - 1 : 0],
        deleted: failures === 7 ? now : null,
        archived: failures === 8 ? now : null,
        scheduled:
          failures === 9
            ? new Date(now.getTime() + 1)
            : i % 3 === 0
              ? now
              : null,
        open: failures !== 10,
        ownerStatus: failures === 11 || failures === 19 ? 'SUSPENDED' : 'ACTIVE',
        ownerReason:
          failures === 19
            ? 'Automatic security suspension: too many failed login attempts'
            : null,
        stock: failures === 12 || i % 5 === 0 ? 0 : 2,
        custom: failures !== 12 && i % 5 === 0,
        price: failures === 13 ? 0 : 10000,
        thumbnail: null,
        images: failures === 14 ? [] : ['https://media.example/card.webp'],
        hiddenCollection: failures === 15,
      };
      if (failures === 16) {
        row.thumbnail = 'https://media.example/thumb.webp';
        row.images = [];
      }
      await db.query('INSERT INTO "User" VALUES ($1,$2,$3)', [
        owner,
        row.ownerStatus,
        row.ownerReason,
      ]);
      await db.query('INSERT INTO "Brand" VALUES ($1,$2,$3)', [
        brand,
        owner,
        row.open,
      ]);
      await db.query(
        'INSERT INTO "Product" VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)',
        [
          id,
          brand,
          row.active,
          row.status,
          row.deleted?.toISOString() ?? null,
          row.archived?.toISOString() ?? null,
          row.scheduled?.toISOString() ?? null,
          row.price,
          row.thumbnail,
          row.images,
          row.stock,
          row.custom,
        ],
      );
      if (row.hiddenCollection || failures === 17 || failures === 18) {
        const c = randomUUID();
        const visibility = failures === 17 ? 'PRIVATE' : 'PUBLIC';
        if (!row.hiddenCollection && visibility === 'PUBLIC')
          expectedCollections.add(c);
        await db.query(
          'INSERT INTO "StoreCollection" ("_id","ownerId",status,visibility,"isAvailableInStore") VALUES ($1,$2,$3,$4,true)',
          [c, owner, row.hiddenCollection ? 'DRAFT' : 'PUBLISHED', visibility],
        );
        await db.query(
          'INSERT INTO "StoreCollectionProduct" ("_id","collectionId","productId") VALUES ($1,$2,$3)',
          [randomUUID(), c, id],
        );
        if (failures === 18) {
          const draft = randomUUID();
          await db.query(
            'INSERT INTO "StoreCollection" ("_id","ownerId",status,"isAvailableInStore") VALUES ($1,$2,\'DRAFT\',true)',
            [draft, owner],
          );
          await db.query(
            'INSERT INTO "StoreCollectionProduct" ("_id","collectionId","productId") VALUES ($1,$2,$3)',
            [randomUUID(), draft, id],
          );
        }
      }
      if (failures === 0 || failures >= 16) expected.add(id);
    }
    const select = {
      id: true,
      ...PRODUCT_ELIGIBILITY_FIELDS,
      brand: { select: PRODUCT_ELIGIBILITY_BRAND_FIELDS },
    };
    const allRows = await prisma.product.findMany({ select });
    const prismaRows = await prisma.product.findMany({
      where: eligibleProductWhere(now),
      select: { id: true },
    });
    const fragment = eligibleProductSql(now);
    const sqlRows = await prisma.$queryRaw(
      Prisma.sql`SELECT p."_id" AS id FROM "Product" p WHERE ${fragment}`,
    );
    const sorted = (rows) => rows.map((r) => r.id).sort();
    const wanted = [...expected].sort();
    assert.deepEqual(
      sorted(prismaRows),
      wanted,
      'Prisma must match fixture truth',
    );
    assert.deepEqual(
      sorted(sqlRows),
      wanted,
      'Actual parameterized SQL must match fixture truth',
    );
    assert.deepEqual(
      sorted(allRows.filter((row) => isEligibleProduct(row, now))),
      wanted,
      'Hydrated gate must match fixture truth',
    );
    console.log(
      'PASS 240 deterministic rows: actual Prisma, PostgreSQL SQL and hydrated gate agree with fixture truth',
    );
    assert.equal(
      await prisma.product.count({
        where: eligibleProductWhere(now, [{ price: { gte: 0, lte: 0 } }]),
      }),
      0,
      'Caller price bounds cannot remove the positive-price rule',
    );
    const collectionSql = eligibleStoreCollectionSql(now);
    const collectionSqlRows = await prisma.$queryRaw(
      Prisma.sql`SELECT sc."_id" AS id FROM "StoreCollection" sc WHERE ${collectionSql}`,
    );
    const collectionPrismaRows = await prisma.storeCollection.findMany({
      where: eligibleStoreCollectionWhere(now),
      select: { id: true },
    });
    assert.deepEqual(
      sorted(collectionSqlRows),
      [...expectedCollections].sort(),
    );
    assert.deepEqual(
      sorted(collectionPrismaRows),
      [...expectedCollections].sort(),
    );
    console.log(
      'PASS collection SQL/Prisma policies agree and caller zero-price bounds cannot override eligibility',
    );
    // Actual SEO routes against the same disposable PostgreSQL rows.
    // The fixture models only selected read columns and uses real Prisma for
    // products and storefront collections; unrelated design/brand inventory is empty.
    const priorWebAppUrl = process.env.WEB_APP_URL;
    process.env.WEB_APP_URL = 'https://aru.example';
    require('tsconfig-paths/register');
    const { resolveCanonicalRedirect } = require('../src/seo/seo-canonical-redirect');
    const { SeoService } = require('../src/seo/seo.service');
    await db.query(`
      ALTER TABLE "User" ADD COLUMN username text NOT NULL DEFAULT 'fixture-seller';
      ALTER TABLE "Brand" ADD COLUMN name text NOT NULL DEFAULT 'Fixture seller';
      ALTER TABLE "Product"
        ADD COLUMN slug text, ADD COLUMN name text NOT NULL DEFAULT 'Fixture product',
        ADD COLUMN description text, ADD COLUMN "metaTitle" text, ADD COLUMN "metaDescription" text,
        ADD COLUMN "salePrice" numeric(10,2), ADD COLUMN "saleStartAt" timestamp, ADD COLUMN "saleEndAt" timestamp,
        ADD COLUMN currency text NOT NULL DEFAULT 'NGN', ADD COLUMN sku text,
        ADD COLUMN "avgRating" double precision NOT NULL DEFAULT 0,
        ADD COLUMN "totalReviews" integer NOT NULL DEFAULT 0,
        ADD COLUMN "updatedAt" timestamp NOT NULL DEFAULT now();
      UPDATE "Product" SET slug='fixture-' || "_id"::text;
      ALTER TABLE "StoreCollection"
        ADD COLUMN title text NOT NULL DEFAULT 'Fixture collection',
        ADD COLUMN description text,
        ADD COLUMN "updatedAt" timestamp NOT NULL DEFAULT now();
    `);
    // Existing fixture's scheduled-at timestamp is relative to the fixed parity
    // clock; put only its disposable future case clearly ahead of real time.
    await db.query('UPDATE "Product" SET "publishAt"=now()+interval \'1 day\' WHERE "_id"=$1', [ids[9]]);
    const service = new SeoService({
      product: prisma.product,
      user: { findMany: async () => [] },
      collection: { findMany: async () => [], findFirst: async () => null },
      storeCollection: prisma.storeCollection,
    }, {}, {});
    const productPath = id => '/products/' + id;
    const slugPath = id => '/p/fixture-' + id;
    const positive = ids[0];
    assert((await resolveCanonicalRedirect(prisma, productPath(positive))).location.endsWith(slugPath(positive)));
    assert.equal((await service.resolvePageMeta(productPath(positive))).httpStatus, 200);
    assert.equal((await service.resolvePageMeta(slugPath(positive))).httpStatus, 200);
    // Draft/private-ineligible membership, sunset/revocation, owner suspended,
    // future, archived, deleted, no cover, and zero-stock standard product.
    const negatives = [1,2,3,4,5,6,7,8,9,10,11,12,13,14,15].map(i=>ids[i]);
    for (const id of negatives) {
      assert.equal(await resolveCanonicalRedirect(prisma, productPath(id)), null);
      assert.equal((await service.resolvePageMeta(productPath(id))).httpStatus, 404);
      assert.equal((await service.resolvePageMeta(slugPath(id))).httpStatus, 404);
    }
    const env = { APP_ENV: process.env.APP_ENV, SEO_INDEXING_ENABLED: process.env.SEO_INDEXING_ENABLED };
    try {
      process.env.APP_ENV = 'production';
      process.env.SEO_INDEXING_ENABLED = 'true';
      const xml = await service.buildSitemapXml();
      const collectionRows = await prisma.storeCollection.findMany({ select: { id: true } });
      for (const { id } of collectionRows) {
        const collectionPath = '/collections/' + id;
        const metadata = await service.resolvePageMeta(collectionPath);
        if (expectedCollections.has(id)) {
          assert.equal(metadata.httpStatus, 200);
          assert.equal(metadata.title, 'Fixture collection | ARU');
          assert(xml.includes(collectionPath));
        } else {
          assert.equal(metadata.httpStatus, 404);
          assert.equal(metadata.title, 'Not Found | ARU');
          assert(!xml.includes(collectionPath));
        }
      }
      assert(xml.includes(slugPath(positive)));
      for (const id of negatives) assert(!xml.includes(id));
      // Product still eligible when the published, store-available collection
      // itself is private; this is canonical StoreService behaviour.
      assert(xml.includes(slugPath(ids[17])));
      await db.query('UPDATE "Product" SET slug=$1 WHERE "_id"=$2', [' invalid alias ', positive]);
      assert.equal(await resolveCanonicalRedirect(prisma, productPath(positive)), null);
      assert.equal((await service.resolvePageMeta(productPath(positive))).httpStatus, 200);
      const updated = await service.buildSitemapXml();
      assert(updated.includes(productPath(positive)));
      assert(!updated.includes('invalid%20alias'));
    } finally {
      for (const [key,value] of Object.entries(env)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
    if (priorWebAppUrl === undefined) delete process.env.WEB_APP_URL;
    else process.env.WEB_APP_URL = priorWebAppUrl;
    console.log('PASS SEO public UUID/slug/metadata/sitemap share current canonical eligibility with unusable aliases kept as UUIDs');

    const previouslyEligible = wanted[0];
    await db.query(
      'UPDATE "Product" SET "publicationStatus"=\'DRAFT\' WHERE "_id"=$1',
      [previouslyEligible],
    );
    const current = await prisma.product.findMany({
      where: eligibleProductWhere(now, [{ id: previouslyEligible }]),
      select,
    });
    assert.equal(current.length, 0, 'A cached/curated ID must be revalidated');
    const fresh = await prisma.product.findUnique({
      where: { id: previouslyEligible },
      select,
    });
    assert.equal(isEligibleProduct(fresh, now), false);
    console.log(
      'PASS previously cached/curated product becomes ineligible immediately after unpublishing',
    );
    // Use the actual collection-list service predicate against disposable
    // Prisma/PostgreSQL rows. Select only synthetic IDs, not the wide response
    // projection (which is covered by the service's unit tests).
    const { CollectionsService } = require('../src/collections/collections.service');
    await db.query(`
      CREATE TABLE "Collection" (
        "_id" uuid PRIMARY KEY, "ownerId" uuid NOT NULL REFERENCES "User",
        domain "CollectionDomain" NOT NULL, status "CollectionStatus" NOT NULL,
        visibility "CollectionVisibility" NOT NULL, "deletedAt" timestamp
      );
      CREATE TABLE "CollectionAccess" (
        "_id" uuid PRIMARY KEY, "collectionId" uuid NOT NULL REFERENCES "Collection",
        "viewerId" uuid NOT NULL REFERENCES "User", state "AccessState" NOT NULL
      );
    `);
    const fixtureOwner = randomUUID(), viewer = randomUUID(), otherViewer = randomUUID();
    for (const id of [fixtureOwner, viewer, otherViewer]) {
      await db.query('INSERT INTO "User" ("_id", status) VALUES ($1, $2)', [id, 'ACTIVE']);
    }
    const collection = async (visibility, status = 'PUBLISHED', deletedAt = null,
      ownerId = fixtureOwner, domain = 'DESIGN') => {
      const id = randomUUID();
      await db.query('INSERT INTO "Collection" VALUES ($1,$2,$3,$4,$5,$6)',
        [id, ownerId, domain, status, visibility, deletedAt]);
      return id;
    };
    const access = async (collectionId, viewerId, state) => {
      await db.query('INSERT INTO "CollectionAccess" VALUES ($1,$2,$3,$4)',
        [randomUUID(), collectionId, viewerId, state]);
    };
    const publicDesign = await collection('PUBLIC');
    const intended = await collection('PRIVATE');
    const unrelated = await collection('PRIVATE');
    const unshared = await collection('PRIVATE');
    const pending = await collection('PRIVATE');
    const revoked = await collection('PRIVATE');
    await access(intended, viewer, 'APPROVED');
    await access(unrelated, otherViewer, 'APPROVED');
    await access(pending, viewer, 'PENDING');
    await access(revoked, viewer, 'REVOKED');
    await collection('PUBLIC', 'DRAFT');
    const draft = await collection('PRIVATE', 'DRAFT');
    await access(draft, viewer, 'APPROVED');
    const deleted = await collection('PRIVATE', 'PUBLISHED', now);
    await access(deleted, viewer, 'APPROVED');
    await collection('PUBLIC', 'PUBLISHED', null, otherViewer);
    await collection('PUBLIC', 'PUBLISHED', null, fixtureOwner, 'STORE');

    let selectedIds;
    const collectionService = new CollectionsService(
      {
        user: prisma.user,
        collection: {
          findMany: async ({ where }) => {
            const rows = await prisma.collection.findMany({ where, select: { id: true } });
            selectedIds = rows.map(({ id }) => id).sort();
            return [];
          },
        },
      },
      {}, {}, {
        getBatchAuthorizedDisplayUrls: async () => new Map(),
      }, {},
    );
    const expectList = async (requester, visibility, expected) => {
      selectedIds = undefined;
      await collectionService.getUserCollections(fixtureOwner, requester, {
        visibility, scope: 'design',
      });
      assert.deepEqual(selectedIds, [...expected].sort());
    };
    const privateFeature = process.env.FEATURE_PRIVATE_COLLECTIONS;
    try {
      process.env.FEATURE_PRIVATE_COLLECTIONS = 'true';
      for (const visibility of [undefined, 'public', 'private', 'all', 'invalid']) {
        await expectList(undefined, visibility, [publicDesign]);
      }
      await expectList(viewer, 'private', [intended]);
      await expectList(viewer, 'all', [publicDesign, intended]);
      await expectList(viewer, 'invalid', [publicDesign]);
      await expectList(otherViewer, 'all', [publicDesign, unrelated]);
      await expectList(fixtureOwner, 'private', [intended, unrelated, unshared, pending, revoked]);
      process.env.FEATURE_PRIVATE_COLLECTIONS = 'false';
      await expectList(viewer, 'all', [publicDesign]);
    } finally {
      if (privateFeature === undefined) delete process.env.FEATURE_PRIVATE_COLLECTIONS;
      else process.env.FEATURE_PRIVATE_COLLECTIONS = privateFeature;
    }
    console.log('PASS real disposable collection visibility: guest private/all/invalid, exact approved viewer, unrelated viewer, pending/revoked, draft/deleted/domain/owner boundaries');

    assert.throws(() => eligibleProductSql(now, 'p;DROP TABLE "Product"'));
    assert.equal(
      (await db.query('SELECT COUNT(*)::int AS n FROM "Product"')).rows[0].n,
      ids.length,
    );
    console.log(
      'PASS hostile identifier is rejected and no application database was used',
    );
  } finally {
    if (prisma) await prisma.$disconnect();
    if (connected) await db.end();
    if (created) await admin.query('DROP DATABASE "' + database + '"');
    await admin.end();
    console.log('Disposable eligibility database removed');
  }
}
main().catch((error) => {
  console.error(error.name + ': ' + error.message);
  process.exitCode = 1;
});
