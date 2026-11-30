import { Prisma } from '@prisma/client';
import { MARKET_EVAL_GAINS, MARKET_EVAL_SIGNALS } from './market-eval';

/**
 * WP13 offline replay reads (Testing §4.1). Read-only, aggregate rows keyed by
 * product id only; no user or session identifier leaves these queries.
 *
 * - Served lists: what each section actually showed, in slot order.
 * - Candidate lists: what a snapshot policy would have ranked at that epoch.
 * - Outcomes: the best graded signal per product inside the horizon after the
 *   list was built.
 */

/** Snapshot policies a candidate ranking can be built from (closed set). */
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

/** One row per served product: the list it was in, its slot and its gain. */
export function marketEvalServedSql(
  start: Date,
  end: Date,
  horizonHours: number,
): Prisma.Sql {
  assertWindow(start, end, horizonHours);
  return Prisma.sql`SELECT e."sectionKey" AS "sectionKey", e.epoch AS epoch, e."productId"::text AS "productId", e.slot,
      COALESCE((SELECT max(${gainSql}) FROM user_feed_signals f
        WHERE ${signalFilter} AND f."targetId"=e."productId"::text
          AND f."createdAt">=e.epoch AND f."createdAt"<e.epoch + make_interval(hours => ${horizonHours}::int)), 0)::int AS gain
    FROM market_section_exposure e
    WHERE e.epoch>=${ts(start)} AND e.epoch<${ts(end)}
    ORDER BY e."sectionKey", e.epoch, e.slot, e."productId"`;
}

/** READY feature epochs whose window starts inside the replay window. */
export function marketEvalEpochsSql(start: Date, end: Date): Prisma.Sql {
  return Prisma.sql`SELECT id, "epochStart" FROM market_feature_epochs
    WHERE status='READY' AND "epochStart">=${ts(start)} AND "epochStart"<${ts(end)}
    ORDER BY "epochStart", id`;
}

/** The candidate top-n for one epoch under one policy. */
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

/** Best gain per product inside the horizon after an epoch starts. */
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
