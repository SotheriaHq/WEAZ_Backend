import { Prisma } from '@prisma/client';
import { SHOPPER_CANCELLED_RELEASE } from './checkout-inventory-query';

export const STOCK_BALANCE_SAMPLE_LIMIT = 20;

export type StockBalanceCheckKey =
  | 'RESERVED_ON_DEAD_SESSION'
  | 'RESERVED_AFTER_HOLD_RELEASE'
  | 'RELEASED_ON_PAID_SESSION'
  | 'UNCOMMITTED_ON_COMPLETED_SESSION'
  | 'RESERVED_PAST_MAX_HOLD'
  | 'NEGATIVE_PRODUCT_STOCK'
  | 'NEGATIVE_VARIANT_STOCK';

export type StockBalanceCheck = {
  key: StockBalanceCheckKey;
  rows: number;
  units: number;
  sampleIds: string[];
};

export type CheckoutStockBalanceReport = {
  generatedAt: string;
  balanced: boolean;
  reservationUnitsByStatus: Record<string, number>;
  checks: StockBalanceCheck[];
};

type CheckRow = {
  id: string;
  units: number | bigint | null;
  total_rows: number | bigint;
  total_units: number | bigint | null;
};

const MAX_HOLD_HOURS = 24;

const CHECK_QUERIES: Array<{ key: StockBalanceCheckKey; sql: (limit: number) => Prisma.Sql }> = [
  {
    key: 'RESERVED_ON_DEAD_SESSION',
    sql: (limit) => Prisma.sql`
      SELECT r.id::text AS id, r.quantity AS units, COUNT(*) OVER () AS total_rows, SUM(r.quantity) OVER () AS total_units
      FROM "InventoryReservation" r JOIN "CheckoutSession" s ON s.id = r."checkoutSessionId"
      WHERE r.status = 'RESERVED' AND s.status IN ('FAILED', 'EXPIRED', 'CANCELLED')
      ORDER BY r."createdAt", r.id LIMIT ${limit}`,
  },
  {
    key: 'RESERVED_AFTER_HOLD_RELEASE',
    sql: (limit) => Prisma.sql`
      SELECT r.id::text AS id, r.quantity AS units, COUNT(*) OVER () AS total_rows, SUM(r.quantity) OVER () AS total_units
      FROM "InventoryReservation" r JOIN "PaymentAttempt" a ON a."checkoutSessionId" = r."checkoutSessionId"
      WHERE r.status = 'RESERVED' AND a."holdReleasedAt" IS NOT NULL
      ORDER BY r."createdAt", r.id LIMIT ${limit}`,
  },
  {
    key: 'RELEASED_ON_PAID_SESSION',
    sql: (limit) => Prisma.sql`
      SELECT r.id::text AS id, r.quantity AS units, COUNT(*) OVER () AS total_rows, SUM(r.quantity) OVER () AS total_units
      FROM "InventoryReservation" r JOIN "CheckoutSession" s ON s.id = r."checkoutSessionId"
      WHERE r.status IN ('RELEASED', 'EXPIRED') AND s.status IN ('PAID', 'COMPLETED')
        AND r."releaseReason" IS DISTINCT FROM ${SHOPPER_CANCELLED_RELEASE}
      ORDER BY r."createdAt", r.id LIMIT ${limit}`,
  },
  {
    key: 'UNCOMMITTED_ON_COMPLETED_SESSION',
    sql: (limit) => Prisma.sql`
      SELECT r.id::text AS id, r.quantity AS units, COUNT(*) OVER () AS total_rows, SUM(r.quantity) OVER () AS total_units
      FROM "InventoryReservation" r JOIN "CheckoutSession" s ON s.id = r."checkoutSessionId"
      WHERE r.status = 'RESERVED' AND s.status = 'COMPLETED'
      ORDER BY r."createdAt", r.id LIMIT ${limit}`,
  },
  {
    key: 'RESERVED_PAST_MAX_HOLD',
    sql: (limit) => Prisma.sql`
      SELECT r.id::text AS id, r.quantity AS units, COUNT(*) OVER () AS total_rows, SUM(r.quantity) OVER () AS total_units
      FROM "InventoryReservation" r
      WHERE r.status = 'RESERVED'
        AND r."createdAt" < (clock_timestamp() AT TIME ZONE 'UTC') - make_interval(hours => ${MAX_HOLD_HOURS}::int)
      ORDER BY r."createdAt", r.id LIMIT ${limit}`,
  },
  {
    key: 'NEGATIVE_PRODUCT_STOCK',
    sql: (limit) => Prisma.sql`
      SELECT p."_id"::text AS id, p."totalStock" AS units, COUNT(*) OVER () AS total_rows, SUM(p."totalStock") OVER () AS total_units
      FROM "Product" p WHERE p."totalStock" < 0
      ORDER BY p."_id" LIMIT ${limit}`,
  },
  {
    key: 'NEGATIVE_VARIANT_STOCK',
    sql: (limit) => Prisma.sql`
      SELECT v."_id"::text AS id, v.stock AS units, COUNT(*) OVER () AS total_rows, SUM(v.stock) OVER () AS total_units
      FROM "ProductVariant" v WHERE v.stock < 0
      ORDER BY v."_id" LIMIT ${limit}`,
  },
];

function toNumber(value: number | bigint | null | undefined): number {
  if (value === null || value === undefined) return 0;
  return Number(value);
}

export function summarizeStockCheck(
  key: StockBalanceCheckKey,
  rows: CheckRow[],
): StockBalanceCheck {
  return {
    key,
    rows: toNumber(rows[0]?.total_rows),
    units: toNumber(rows[0]?.total_units),
    sampleIds: rows.map((row) => row.id),
  };
}

export async function readCheckoutStockBalance(
  db: Pick<Prisma.TransactionClient, '$queryRaw'>,
  now: Date = new Date(),
  sampleLimit = STOCK_BALANCE_SAMPLE_LIMIT,
): Promise<CheckoutStockBalanceReport> {
  const limit = Math.max(1, Math.min(Math.trunc(sampleLimit), 100));
  const statusRows = await db.$queryRaw<
    Array<{ status: string; units: number | bigint | null }>
  >`SELECT status::text AS status, SUM(quantity) AS units FROM "InventoryReservation" GROUP BY status`;
  const checks: StockBalanceCheck[] = [];
  for (const check of CHECK_QUERIES) {
    const rows = await db.$queryRaw<CheckRow[]>(check.sql(limit));
    checks.push(summarizeStockCheck(check.key, rows));
  }
  return {
    generatedAt: now.toISOString(),
    balanced: checks.every((check) => check.rows === 0),
    reservationUnitsByStatus: Object.fromEntries(
      statusRows.map((row) => [row.status, toNumber(row.units)]),
    ),
    checks,
  };
}
