import { Prisma } from '@prisma/client';

/**
 * WP11b taste profiles (R2 only). A profile is rebuilt from the last 30 days
 * of a shopper's own Market activity, never from anything before their latest
 * Market/All reset, and only while they are an active, 18+-confirmed shopper
 * who has not chosen "Don't personalise". Profiles expire after 90 days.
 */
export const MARKET_AFFINITY_WATERMARK_KEY = 'market.affinity.watermark.v1';
/** Signal rows read per run to find shoppers with new activity. */
export const MARKET_AFFINITY_SCAN_ROWS = 2_000;
/** Shoppers rebuilt per statement. */
export const MARKET_AFFINITY_BATCH_USERS = 250;
/** Profiles not rebuilt for this long are refreshed so decay stays current. */
export const MARKET_AFFINITY_STALE_DAYS = 7;
export const MARKET_AFFINITY_SOURCE_DAYS = 30;
export const MARKET_AFFINITY_RECENT_DAYS = 7;
export const MARKET_AFFINITY_HALF_LIFE_DAYS = 30;
export const MARKET_AFFINITY_PROFILE_DAYS = 90;
/** Signals newer than this may still be committing; the next run reads them. */
export const MARKET_AFFINITY_SETTLE_SECONDS = 120;
export const MARKET_AFFINITY_WEIGHTS = Object.freeze({
  open: 1,
  follow: 2,
  wishlist: 3,
  cart: 5,
  purchase: 10,
});

export interface MarketAffinityWatermark {
  readonly at: string;
  readonly id: string;
}
export interface MarketAffinityScanRow {
  readonly createdAt: Date;
  readonly id: string;
  readonly userId: string | null;
}
export interface MarketAffinityBatch {
  readonly userIds: readonly string[];
  /** Marker to commit with this batch; null leaves the marker where it is. */
  readonly watermark: MarketAffinityWatermark | null;
}

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

export function parseMarketAffinityWatermark(
  value: string | null | undefined,
): MarketAffinityWatermark | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(value) as Record<string, unknown>;
    if (
      parsed &&
      typeof parsed === 'object' &&
      typeof parsed.at === 'string' &&
      Number.isFinite(Date.parse(parsed.at)) &&
      typeof parsed.id === 'string' &&
      uuid.test(parsed.id)
    )
      return { at: new Date(parsed.at).toISOString(), id: parsed.id };
  } catch {
    // An unreadable marker restarts from the 30-day window.
  }
  return null;
}

/** Signals after the marker, oldest first, settled for two minutes. */
export function marketAffinityScanSql(
  watermark: MarketAffinityWatermark | null,
  limit = MARKET_AFFINITY_SCAN_ROWS,
): Prisma.Sql {
  const after = watermark
    ? Prisma.sql`("createdAt","_id")>(${watermark.at}::timestamptz,${watermark.id}::uuid)`
    : Prisma.sql`"createdAt">statement_timestamp()-make_interval(days=>${MARKET_AFFINITY_SOURCE_DAYS})`;
  return Prisma.sql`SELECT "createdAt","_id" AS id,"userId" FROM user_feed_signals
    WHERE ${after} AND "createdAt"<=statement_timestamp()-make_interval(secs=>${MARKET_AFFINITY_SETTLE_SECONDS})
    ORDER BY "createdAt","_id" LIMIT ${limit}`;
}

/** Profiles whose last build is older than a week, oldest first (uses the expiry index). */
export function marketAffinityStaleSql(
  limit = MARKET_AFFINITY_BATCH_USERS,
): Prisma.Sql {
  return Prisma.sql`SELECT "userId" FROM user_market_affinity
    WHERE "expiresAt"<statement_timestamp()+make_interval(days=>${MARKET_AFFINITY_PROFILE_DAYS - MARKET_AFFINITY_STALE_DAYS})
    ORDER BY "expiresAt","userId" LIMIT ${limit}`;
}

/**
 * Takes the profile rows first, in a statement of their own. Opt-out,
 * 18+ withdrawal and Market resets lock the same row, so once this returns
 * the build statement (a fresh READ COMMITTED snapshot) sees every change that
 * committed before it, and no new one can commit until the build does.
 */
export function marketAffinityLockSql(userIds: readonly string[]): Prisma.Sql {
  return Prisma.sql`SELECT 1 FROM "UserProfile" WHERE "userId"=ANY(${[...userIds]}::uuid[])
    ORDER BY "userId" FOR SHARE`;
}

/** Top-N vector, normalised so the strongest entry is 1, four decimals. */
function vectorSql(
  table: Prisma.Sql,
  column: Prisma.Sql,
  max: number,
): Prisma.Sql {
  return Prisma.sql`COALESCE((SELECT jsonb_agg(jsonb_build_object('id',ranked.id::text,'w',
      GREATEST(round((ranked.value/ranked.top)::numeric,4),0.0001)) ORDER BY ranked.value DESC,ranked.id)
    FROM (SELECT s.id,s.${column} AS value,max(s.${column}) OVER () AS top,
        row_number() OVER (ORDER BY s.${column} DESC,s.id) AS rank
      FROM ${table} s WHERE s."userId"=profiles."userId" AND s.${column}>0) ranked
    WHERE ranked.rank<=${max}),'[]'::jsonb)`;
}

/**
 * Rebuilds (or removes) the profiles of up to 250 shoppers in one statement.
 * Returns how many were written and how many were deleted.
 */
export function marketAffinityRefreshSql(
  userIds: readonly string[],
): Prisma.Sql {
  if (
    !userIds.length ||
    userIds.length > MARKET_AFFINITY_BATCH_USERS ||
    userIds.some((id) => !uuid.test(id))
  )
    throw new RangeError('Invalid affinity batch');
  const w = MARKET_AFFINITY_WEIGHTS;
  const now = Prisma.sql`statement_timestamp()`;
  const recentStart = Prisma.sql`GREATEST(${now}-make_interval(days=>${MARKET_AFFINITY_RECENT_DAYS}),e.since)`;
  const brands = Prisma.sql`brand_scores`;
  const categories = Prisma.sql`category_scores`;
  const score = Prisma.sql`score`;
  const recent = Prisma.sql`recent`;
  return Prisma.sql`WITH batch AS (SELECT DISTINCT unnest(${[...userIds]}::uuid[]) AS "userId"),
  eligible AS (
    SELECT b."userId",LEAST(GREATEST(${now}-make_interval(days=>${MARKET_AFFINITY_SOURCE_DAYS}),
      COALESCE((SELECT max(reset."resetAt") FROM personalization_resets reset
        WHERE reset."userId"=b."userId" AND reset."resetType" IN ('MARKET','ALL')),'-infinity'::timestamp)),${now}) AS since
    FROM batch b
    JOIN "User" shopper ON shopper."_id"=b."userId" AND shopper.status='ACTIVE' AND shopper."deactivatedAt" IS NULL
    JOIN "UserProfile" profile ON profile."userId"=b."userId" AND profile."marketPersonalization"
      AND profile."marketAdultConfirmedAt" IS NOT NULL
  ),
  opened AS (
    -- One open per product per day, so refreshing a page does not count twice.
    SELECT e."userId",viewed.product,max(viewed."createdAt") AS at
    FROM eligible e
    JOIN LATERAL (SELECT CASE WHEN s."targetId" ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        THEN s."targetId"::uuid END AS product,s."createdAt"
      FROM user_feed_signals s WHERE s."userId"=e."userId" AND s."targetType"='PRODUCT'
        AND s."signalType" IN ('OPEN','PRODUCT_VIEW') AND s."createdAt">e.since AND s."createdAt"<=${now}) viewed
      ON viewed.product IS NOT NULL
    GROUP BY e."userId",viewed.product,date_trunc('day',viewed."createdAt")
  ),
  events AS (
    SELECT o."userId",p."brandId",p."categoryId",${w.open}::float8 AS weight,o.at,false AS hard
      FROM opened o JOIN "Product" p ON p."_id"=o.product
    UNION ALL
    SELECT e."userId",p."brandId",p."categoryId",${w.wishlist}::float8,item."createdAt",true
      FROM eligible e JOIN "WishlistItem" item ON item."userId"=e."userId" AND item."createdAt">e.since AND item."createdAt"<=${now}
      JOIN "Product" p ON p."_id"=item."productId"
    UNION ALL
    SELECT e."userId",p."brandId",p."categoryId",${w.cart}::float8,item."createdAt",true
      FROM eligible e JOIN "CartItem" item ON item."userId"=e."userId" AND item."createdAt">e.since AND item."createdAt"<=${now}
      JOIN "Product" p ON p."_id"=item."productId"
    UNION ALL
    SELECT e."userId",p."brandId",p."categoryId",${w.purchase}::float8,paid."paidAt",true
      FROM eligible e JOIN "Order" paid ON paid."buyerId"=e."userId" AND paid."paymentStatus"='PAID'
        AND paid."paidAt">e.since AND paid."paidAt"<=${now}
      JOIN "OrderItem" item ON item."orderId"=paid."_id"
      JOIN "Product" p ON p."_id"=item."productId"
    UNION ALL
    SELECT e."userId",brand."_id",NULL::uuid,${w.follow}::float8,follow."createdAt",true
      FROM eligible e JOIN "Follow" follow ON follow."followerId"=e."userId" AND follow."createdAt">e.since AND follow."createdAt"<=${now}
      JOIN "Brand" brand ON brand."ownerId"=follow."followingId"
  ),
  weighted AS (
    SELECT ev."userId",ev."brandId",ev."categoryId",ev.hard,
      ev.weight*power(2::float8,-(extract(epoch FROM ${now}-ev.at)/86400.0)/${MARKET_AFFINITY_HALF_LIFE_DAYS}::float8) AS w,
      ev.at>${recentStart} AS recent
    FROM events ev JOIN eligible e ON e."userId"=ev."userId"
  ),
  brand_scores AS (
    SELECT "userId","brandId" AS id,sum(w) AS score,COALESCE(sum(w) FILTER (WHERE recent),0) AS recent
    FROM weighted WHERE "brandId" IS NOT NULL GROUP BY "userId","brandId"
  ),
  category_scores AS (
    SELECT "userId","categoryId" AS id,sum(w) AS score,COALESCE(sum(w) FILTER (WHERE recent),0) AS recent
    FROM weighted WHERE "categoryId" IS NOT NULL GROUP BY "userId","categoryId"
  ),
  profiles AS (
    SELECT e."userId",e.since,${recentStart} AS recent_since,
      count(*) FILTER (WHERE wt.hard)::int AS "hardActions",
      count(*) FILTER (WHERE NOT wt.hard AND wt.recent)::int AS "recentOpens",
      count(*) FILTER (WHERE wt.hard AND wt.recent)::int AS "recentHardActions"
    FROM eligible e JOIN weighted wt ON wt."userId"=e."userId"
    GROUP BY e."userId",e.since
  ),
  upserted AS (
    INSERT INTO user_market_affinity ("userId",brands,categories,dimensions,"recentBrands","recentCategories",
      "recentDimensions","priceBand",sizes,"hardActions","recentOpens","recentHardActions","sourceWindowStart",
      "sourceWindowEnd","sourceCompleteness","recentWindowStart","recentWindowEnd","recentCompleteness",
      "featureSchemaVersion","computedAt","expiresAt","updatedAt")
    SELECT profiles."userId",${vectorSql(brands, score, 20)},${vectorSql(categories, score, 10)},'[]'::jsonb,
      ${vectorSql(brands, recent, 20)},${vectorSql(categories, recent, 10)},'[]'::jsonb,
      NULL,'{}'::text[],profiles."hardActions",profiles."recentOpens",profiles."recentHardActions",
      profiles.since,${now},'PARTIAL',profiles.recent_since,${now},'PARTIAL',1,${now},
      ${now}+make_interval(days=>${MARKET_AFFINITY_PROFILE_DAYS}),${now}
    FROM profiles
    ON CONFLICT ("userId") DO UPDATE SET brands=excluded.brands,categories=excluded.categories,
      dimensions=excluded.dimensions,"recentBrands"=excluded."recentBrands",
      "recentCategories"=excluded."recentCategories","recentDimensions"=excluded."recentDimensions",
      "priceBand"=excluded."priceBand",sizes=excluded.sizes,"hardActions"=excluded."hardActions",
      "recentOpens"=excluded."recentOpens","recentHardActions"=excluded."recentHardActions",
      "sourceWindowStart"=excluded."sourceWindowStart","sourceWindowEnd"=excluded."sourceWindowEnd",
      "sourceCompleteness"=excluded."sourceCompleteness","recentWindowStart"=excluded."recentWindowStart",
      "recentWindowEnd"=excluded."recentWindowEnd","recentCompleteness"=excluded."recentCompleteness",
      "featureSchemaVersion"=excluded."featureSchemaVersion","computedAt"=excluded."computedAt",
      "expiresAt"=excluded."expiresAt","updatedAt"=excluded."updatedAt"
    RETURNING "userId"
  ),
  removed AS (
    -- Ineligible shoppers and those with nothing left in the window lose their profile.
    DELETE FROM user_market_affinity taste USING batch
    WHERE taste."userId"=batch."userId" AND NOT EXISTS(SELECT 1 FROM profiles WHERE profiles."userId"=batch."userId")
    RETURNING taste."userId"
  )
  SELECT (SELECT count(*) FROM upserted)::int AS written,(SELECT count(*) FROM removed)::int AS removed`;
}

/**
 * Orders shoppers by their first new signal and gives each batch the furthest
 * marker that only covers rows of shoppers already rebuilt, so a run cut short
 * by its deadline resumes without skipping anyone.
 */
export function planMarketAffinityBatches(
  rows: readonly MarketAffinityScanRow[],
  stale: readonly string[],
  batchSize = MARKET_AFFINITY_BATCH_USERS,
): MarketAffinityBatch[] {
  const firstIndex = new Map<string, number>();
  rows.forEach((row, index) => {
    if (row.userId && uuid.test(row.userId) && !firstIndex.has(row.userId))
      firstIndex.set(row.userId, index);
  });
  const ordered = [...firstIndex.keys()];
  const marker = (index: number): MarketAffinityWatermark | null =>
    index >= 0
      ? { at: rows[index].createdAt.toISOString(), id: rows[index].id }
      : null;
  const batches: MarketAffinityBatch[] = [];
  for (let start = 0; start < ordered.length; start += batchSize) {
    const next = ordered[start + batchSize];
    batches.push({
      userIds: ordered.slice(start, start + batchSize),
      watermark: marker(
        next === undefined ? rows.length - 1 : firstIndex.get(next)! - 1,
      ),
    });
  }
  // Rows from guests alone still move the marker forward.
  if (!ordered.length && rows.length)
    batches.push({ userIds: [], watermark: marker(rows.length - 1) });
  const seen = new Set(ordered);
  const extra = stale.filter((id) => uuid.test(id) && !seen.has(id));
  for (let start = 0; start < extra.length; start += batchSize)
    batches.push({
      userIds: extra.slice(start, start + batchSize),
      watermark: null,
    });
  return batches;
}
