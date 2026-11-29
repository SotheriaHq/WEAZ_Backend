import { Prisma } from '@prisma/client';

/**
 * WP12 "Popular in your state" (D-06, owner-approved). Per-state product
 * intent built only from shoppers who opted in, confirmed 18+, are active and
 * declared a state. A state is kept only while at least 20 different shoppers
 * there took part in the last 28 days, so its numbers never describe one
 * person; below the floor every row of that state is deleted. Brand owners'
 * and staff activity on their own items is not counted (Privacy Policy §3.4).
 */
export const MARKET_REGIONAL_REBUILT_KEY = 'market.regional.rebuilt.v1';
export const MARKET_REGIONAL_WINDOW_DAYS = 28;
export const MARKET_REGIONAL_HALF_LIFE_DAYS = 7;
/** Distinct engaged shoppers a state needs before it is built or served. */
export const MARKET_REGIONAL_FLOOR_VIEWERS = 20;
/** Distinct shoppers a product needs inside a state before it is served. */
export const MARKET_REGIONAL_MIN_PRODUCT_ACTORS = 3;
export const MARKET_REGIONAL_MAX_PRODUCTS_PER_STATE = 500;
/** The whole table is rebuilt at most this often (no extra schedule). */
export const MARKET_REGIONAL_REBUILD_MINUTES = 60;
/** Rows older than this are never served (a stopped rebuild goes quiet). */
export const MARKET_REGIONAL_FRESH_HOURS = 6;
export const MARKET_REGIONAL_WEIGHTS = Object.freeze({
  open: 1,
  wishlist: 3,
  cart: 5,
  purchase: 10,
});

/** The stored, comparable form of a declared state. */
export function marketRegionalStateKeySql(column: Prisma.Sql): Prisma.Sql {
  return Prisma.sql`left(lower(btrim(${column})),64)`;
}

export function marketRegionalDue(
  lastRebuilt: string | null | undefined,
  now: Date,
): boolean {
  const at = lastRebuilt ? Date.parse(lastRebuilt) : NaN;
  return (
    !Number.isFinite(at) ||
    now.getTime() - at >= MARKET_REGIONAL_REBUILD_MINUTES * 60_000
  );
}

/**
 * One statement rebuilds every state: upserts the kept rows and deletes every
 * other row, including whole states that fell below the floor. The upsert and
 * the delete touch disjoint rows.
 */
export function marketRegionalRefreshSql(): Prisma.Sql {
  const w = MARKET_REGIONAL_WEIGHTS;
  const now = Prisma.sql`statement_timestamp()`;
  const since = Prisma.sql`${now}-make_interval(days=>${MARKET_REGIONAL_WINDOW_DAYS})`;
  const state = marketRegionalStateKeySql(Prisma.sql`profile.state`);
  // The shared coverage shape (wiez_market_coverage_valid): both stored
  // metrics are complete over the 28-day window ending now.
  const iso = (at: Prisma.Sql) =>
    Prisma.sql`to_char((${at}) AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
  const evidence = Prisma.sql`jsonb_build_object('completeness','COMPLETE','reason','SOURCE_COMPLETE',
    'requiredWindowStart',${iso(since)},'requiredWindowEnd',${iso(now)},
    'observedFrom',${iso(since)},'observedThrough',${iso(now)})`;
  return Prisma.sql`WITH shoppers AS (
    SELECT profile."userId",${state} AS state
    FROM "UserProfile" profile
    JOIN "User" shopper ON shopper."_id"=profile."userId" AND shopper.status='ACTIVE' AND shopper."deactivatedAt" IS NULL
    WHERE profile."marketRegionalOptIn" AND profile."marketAdultConfirmedAt" IS NOT NULL
      AND profile.state IS NOT NULL AND btrim(profile.state)<>''
  ),
  opened AS (
    -- One open per product per day, so refreshing a page does not count twice.
    SELECT viewed."userId",viewed.product,max(viewed."createdAt") AS at
    FROM (SELECT s."userId",CASE WHEN s."targetId" ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        THEN s."targetId"::uuid END AS product,s."createdAt"
      FROM shoppers sh JOIN user_feed_signals s ON s."userId"=sh."userId" AND s."targetType"='PRODUCT'
        AND s."signalType" IN ('OPEN','PRODUCT_VIEW') AND s."createdAt">${since} AND s."createdAt"<=${now}) viewed
    WHERE viewed.product IS NOT NULL
    GROUP BY viewed."userId",viewed.product,date_trunc('day',viewed."createdAt")
  ),
  events AS (
    SELECT o."userId",o.product AS "productId",${w.open}::float8 AS weight,o.at FROM opened o
    UNION ALL
    SELECT item."userId",item."productId",${w.wishlist}::float8,item."createdAt"
      FROM shoppers sh JOIN "WishlistItem" item ON item."userId"=sh."userId" AND item."createdAt">${since} AND item."createdAt"<=${now}
    UNION ALL
    SELECT item."userId",item."productId",${w.cart}::float8,item."createdAt"
      FROM shoppers sh JOIN "CartItem" item ON item."userId"=sh."userId" AND item."createdAt">${since} AND item."createdAt"<=${now}
    UNION ALL
    SELECT paid."buyerId",item."productId",${w.purchase}::float8,paid."paidAt"
      FROM shoppers sh JOIN "Order" paid ON paid."buyerId"=sh."userId" AND paid."paymentStatus"='PAID'
        AND paid."paidAt">${since} AND paid."paidAt"<=${now}
      JOIN "OrderItem" item ON item."orderId"=paid."_id"
  ),
  counted AS (
    -- Activity on a brand's own items by its owner or staff is left out.
    SELECT sh.state,ev."userId",ev."productId",
      ev.weight*power(2::float8,-(extract(epoch FROM ${now}-ev.at)/86400.0)/${MARKET_REGIONAL_HALF_LIFE_DAYS}::float8) AS w
    FROM events ev
    JOIN shoppers sh ON sh."userId"=ev."userId"
    JOIN "Product" p ON p."_id"=ev."productId"
    JOIN "Brand" brand ON brand."_id"=p."brandId"
    WHERE brand."ownerId"<>ev."userId"
      AND NOT EXISTS(SELECT 1 FROM "BrandMember" member WHERE member."brandId"=brand."_id" AND member."userId"=ev."userId")
  ),
  states AS (
    SELECT state,count(DISTINCT "userId")::int AS viewers FROM counted
    GROUP BY state HAVING count(DISTINCT "userId")>=${MARKET_REGIONAL_FLOOR_VIEWERS}
  ),
  scores AS (
    SELECT c.state,c."productId",sum(c.w) AS intent,count(DISTINCT c."userId")::int AS actors
    FROM counted c JOIN states s ON s.state=c.state
    GROUP BY c.state,c."productId"
  ),
  kept AS (
    SELECT * FROM (SELECT sc.*,row_number() OVER (PARTITION BY sc.state ORDER BY sc.intent DESC,sc."productId") AS rank
      FROM scores sc) ranked
    WHERE rank<=${MARKET_REGIONAL_MAX_PRODUCTS_PER_STATE}
  ),
  upserted AS (
    INSERT INTO market_item_features_regional ("productId",state,"intent28d","actors28d",coverage,"computedAt","updatedAt")
    SELECT k."productId",k.state,k.intent,k.actors,
      jsonb_build_object('actors28d',${evidence},'intent28d',${evidence}),
      ${now},${now}
    FROM kept k JOIN states s ON s.state=k.state
    ON CONFLICT ("productId",state) DO UPDATE SET "intent28d"=excluded."intent28d","actors28d"=excluded."actors28d",
      coverage=excluded.coverage,"computedAt"=excluded."computedAt","updatedAt"=excluded."updatedAt"
    RETURNING 1
  ),
  removed AS (
    DELETE FROM market_item_features_regional regional
    WHERE NOT EXISTS(SELECT 1 FROM kept k WHERE k.state=regional.state AND k."productId"=regional."productId")
    RETURNING 1
  )
  SELECT (SELECT count(*) FROM upserted)::int AS written,(SELECT count(*) FROM removed)::int AS removed,
    (SELECT count(*) FROM states)::int AS states`;
}
