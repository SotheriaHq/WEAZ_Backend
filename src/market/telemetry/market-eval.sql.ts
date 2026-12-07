import { Prisma } from '@prisma/client';
import { MARKET_EVAL_GAINS, MARKET_EVAL_SIGNALS } from './market-eval';


export const MARKET_EVAL_POLICIES = {
  popular: Prisma.sql`s."decayedPopularity" DESC NULLS LAST`,
  trending: Prisma.sql`s."trendEligible" DESC, s."trendScore" DESC NULLS LAST, s."decayedPopularity" DESC NULLS LAST`,
  most_saved: Prisma.sql`s."savesCount" DESC NULLS LAST`,
  best_selling: Prisma.sql`s."units28d" DESC NULLS LAST`,
} as const;
export type MarketEvalPolicy = keyof typeof MARKET_EVAL_POLICIES;

const gainSql = Prisma.sql`CASE f."signalType"::text ${Prisma.join(
  MARKET_EVAL_SIGNALS.map(
    (signal) =>
      Prisma.sql`WHEN ${signal} THEN ${MARKET_EVAL_GAINS[signal]}::int`,
  ),
  ' ',
)} ELSE 0 END`;
const signalFilter = Prisma.sql`f."targetType"='PRODUCT' AND f."signalType"::text IN (${Prisma.join(MARKET_EVAL_SIGNALS)})`;
const ts = (at: Date) => Prisma.sql`${at.toISOString()}::timestamptz`;

function assertWindow(start: Date, end: Date, horizonHours: number): void {
  if (!(start.getTime() < end.getTime()))
    throw new RangeError('Replay window must end after it starts');
  if (!Number.isInteger(horizonHours) || horizonHours < 1 || horizonHours > 336)
    throw new RangeError('Horizon must be 1 to 336 hours');
}

const EPOCH_HOURS = 6;

export function marketEvalServedSql(
  start: Date,
  end: Date,
  horizonHours: number,
): Prisma.Sql {
  assertWindow(start, end, horizonHours);
  const horizon = Prisma.sql`make_interval(hours => ${horizonHours}::int)`;
  const until = Prisma.sql`${ts(end)} + make_interval(hours => ${EPOCH_HOURS + horizonHours}::int)`;
  const outcomeStart = Prisma.sql`GREATEST(e.epoch, COALESCE(fe."sourceAsOf", e.epoch))`;
  return Prisma.sql`WITH attributed AS MATERIALIZED (
      SELECT f."targetId" AS "productId", f."sectionKey", f."createdAt"::timestamptz AS at, ${gainSql} AS gain
      FROM user_feed_signals f
      WHERE ${signalFilter} AND f."sectionKey" IS NOT NULL
        AND f."createdAt">=${ts(start)} AND f."createdAt"<${until}
      UNION ALL
      SELECT c."productId"::text, c."sourceSection", c."createdAt"::timestamptz, ${MARKET_EVAL_GAINS.ADD_TO_CART}::int
      FROM "CartItem" c
      WHERE c."sourceSection" IS NOT NULL AND c."createdAt">=${ts(start)} AND c."createdAt"<${until}
      UNION ALL
      SELECT o."productId"::text, o."sourceSection", o."createdAt"::timestamptz, ${MARKET_EVAL_GAINS.PURCHASE}::int
      FROM "OrderItem" o
      WHERE o."sourceSection" IS NOT NULL AND o."createdAt">=${ts(start)} AND o."createdAt"<${until}
    )
    SELECT e."sectionKey" AS "sectionKey", e.epoch AS epoch, e."productId"::text AS "productId", e.slot,
      COALESCE(max(a.gain), 0)::int AS gain
    FROM market_section_exposure e
    LEFT JOIN market_feature_epochs fe ON fe.id=e."epochId"
    LEFT JOIN attributed a ON a."productId"=e."productId"::text AND a."sectionKey"=e."sectionKey"
      AND a.at>=${outcomeStart} AND a.at<${outcomeStart} + ${horizon}
    WHERE e.epoch>=${ts(start)} AND e.epoch<${ts(end)}
    GROUP BY e."sectionKey", e.epoch, e."productId", e.slot
    ORDER BY e."sectionKey", e.epoch, e.slot, e."productId"`;
}

export function marketEvalEpochsSql(start: Date, end: Date): Prisma.Sql {
  return Prisma.sql`SELECT id, "epochStart", "sourceAsOf" FROM market_feature_epochs
    WHERE status='READY' AND "epochStart">=${ts(start)} AND "epochStart"<${ts(end)}
    ORDER BY "epochStart", id`;
}

export function marketEvalCohortSql(start: Date, end: Date): Prisma.Sql {
  return Prisma.sql`SELECT DISTINCT s."productId"::text AS "productId"
    FROM market_item_feature_snapshots s JOIN market_feature_epochs e ON e.id=s."epochId"
    WHERE e.status='READY' AND e."epochStart">=${ts(start)} AND e."epochStart"<${ts(end)} AND s.purchasable`;
}

export function marketEvalCandidateSql(
  epochId: string,
  policy: MarketEvalPolicy,
  limit: number,
): Prisma.Sql {
  if (!Object.prototype.hasOwnProperty.call(MARKET_EVAL_POLICIES, policy))
    throw new RangeError('Unknown replay policy');
  if (!Number.isInteger(limit) || limit < 1 || limit > 200)
    throw new RangeError('Limit must be 1 to 200');
  return Prisma.sql`SELECT s."productId"::text AS "productId" FROM market_item_feature_snapshots s
    WHERE s."epochId"=${epochId}::uuid AND s.purchasable
    ORDER BY ${MARKET_EVAL_POLICIES[policy]}, s."productId" LIMIT ${limit}`;
}

export function marketEvalOutcomesSql(
  from: Date,
  horizonHours: number,
): Prisma.Sql {
  assertWindow(from, new Date(from.getTime() + 1), horizonHours);
  return Prisma.sql`SELECT f."targetId" AS "productId", max(${gainSql})::int AS gain
    FROM user_feed_signals f
    WHERE ${signalFilter} AND f."createdAt">=${ts(from)}
      AND f."createdAt"<${ts(from)} + make_interval(hours => ${horizonHours}::int)
    GROUP BY f."targetId"`;
}
