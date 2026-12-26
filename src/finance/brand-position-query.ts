import { Prisma } from '@prisma/client';
import { ACTIVE_DISPUTE_STATUSES } from 'src/custom-orders/custom-order-dispute-resolution.policy';

type PositionClient = Pick<Prisma.TransactionClient, '$queryRaw'>;

export const BRAND_SETTLEMENT_CURRENCY = 'NGN';

export const RESERVED_PAYOUT_STATUSES = [
  'PENDING_APPROVAL',
  'APPROVED',
  'PROCESSING',
  'ON_HOLD',
  'RECONCILIATION_REVIEW',
  'FAILED',
] as const;

/**
 * A released custom-order allocation that is still waiting for payout is held
 * back from the brand's withdrawable balance while its order has an active
 * dispute, unless an administrator released the hold for that exact dispute.
 * Allocations already paid out are history and never count as frozen.
 */
export function disputeFrozenAllocationSql(allocationAlias: string) {
  const a = Prisma.raw(`"${allocationAlias}"`);
  return Prisma.sql`(${a}.status = 'PAYOUT_ELIGIBLE' AND EXISTS (
      SELECT 1 FROM "CustomOrderDispute" d
      WHERE d."customOrderId" = ${a}."customOrderId"
        AND d.status::text IN (${Prisma.join([...ACTIVE_DISPUTE_STATUSES])})
        AND NOT EXISTS (
          SELECT 1 FROM "CustomOrderDisputeFundsRelease" r
          WHERE r."disputeId" = d.id AND r."revokedAt" IS NULL)))`;
}

export type BrandPosition = {
  currency: string;
  /** Every released amount the ledger owes the brand, frozen or not. */
  released: Prisma.Decimal;
  /** Released amount the brand may withdraw now. */
  withdrawable: Prisma.Decimal;
  /** Released amount held back while a dispute on its order is open. */
  frozenForDispute: Prisma.Decimal;
  reserved: Prisma.Decimal;
  paidOut: Prisma.Decimal;
  manualNetDebit: Prisma.Decimal;
  /** Withdrawable balance: excludes money frozen for a dispute. */
  position: Prisma.Decimal;
  /** What the ledger owes the brand, frozen money included. Debt uses this. */
  ledgerPosition: Prisma.Decimal;
};

export async function loadBrandPosition(
  tx: PositionClient,
  brandId: string,
  currency: string,
): Promise<BrandPosition> {
  const [row] = await tx.$queryRaw<
    Array<{
      released: Prisma.Decimal;
      frozenForDispute: Prisma.Decimal | null;
      reserved: Prisma.Decimal;
      paidOut: Prisma.Decimal;
      manualNetDebit: Prisma.Decimal;
    }>
  >(Prisma.sql`
    SELECT
      (SELECT COALESCE(SUM(
          CASE WHEN h."firstReleasedAt" IS NOT NULL THEN h."firstReleaseNetAmount" ELSE 0 END +
          CASE WHEN h."secondReleasedAt" IS NOT NULL THEN h."secondReleaseNetAmount" ELSE 0 END), 0)
        FROM "EscrowHold" h
        WHERE h."brandId" = ${brandId}::uuid AND h.currency = ${currency}
          AND h.status NOT IN ('REFUNDED', 'REFUND_PENDING') AND h."refundedAt" IS NULL)
      + (SELECT COALESCE(SUM(a."netBrandAmount"), 0)
        FROM "CustomOrderLedgerAllocation" a JOIN "CustomOrder" c ON c.id = a."customOrderId"
        WHERE c."brandId" = ${brandId}::uuid AND a.currency = ${currency}
          AND a.status IN ('PAYOUT_ELIGIBLE', 'PAID_OUT')) AS released,
      (SELECT COALESCE(SUM(a."netBrandAmount"), 0)
        FROM "CustomOrderLedgerAllocation" a JOIN "CustomOrder" c ON c.id = a."customOrderId"
        WHERE c."brandId" = ${brandId}::uuid AND a.currency = ${currency}
          AND ${disputeFrozenAllocationSql('a')}) AS "frozenForDispute",
      (SELECT COALESCE(SUM(p.amount), 0) FROM "Payout" p
        WHERE p."brandId" = ${brandId}::uuid AND p.currency = ${currency}
          AND p.status::text IN (${Prisma.join([...RESERVED_PAYOUT_STATUSES])})) AS reserved,
      (SELECT COALESCE(SUM(p.amount), 0) FROM "Payout" p
        WHERE p."brandId" = ${brandId}::uuid AND p.currency = ${currency} AND p.status = 'PAID') AS "paidOut",
      (SELECT COALESCE(SUM(CASE
          WHEN a.type = 'MANUAL_CREDIT' THEN -a.amount
          WHEN a.type IN ('MANUAL_DEBIT', 'CHARGEBACK') THEN a.amount
          ELSE 0 END), 0)
        FROM "BrandBalanceAdjustment" a
        WHERE a."brandId" = ${brandId}::uuid AND a.currency = ${currency} AND a.status <> 'WAIVED') AS "manualNetDebit"
  `);
  const released = new Prisma.Decimal(row?.released ?? 0);
  const frozenForDispute = new Prisma.Decimal(row?.frozenForDispute ?? 0);
  const withdrawable = released.minus(frozenForDispute);
  const reserved = new Prisma.Decimal(row?.reserved ?? 0);
  const paidOut = new Prisma.Decimal(row?.paidOut ?? 0);
  const manualNetDebit = new Prisma.Decimal(row?.manualNetDebit ?? 0);
  const ledgerPosition = released
    .minus(reserved)
    .minus(paidOut)
    .minus(manualNetDebit);
  return {
    currency,
    released,
    withdrawable,
    frozenForDispute,
    reserved,
    paidOut,
    manualNetDebit,
    position: ledgerPosition.minus(frozenForDispute),
    ledgerPosition,
  };
}

/** Frozen-for-dispute totals per custom order (admin views). */
export async function loadDisputeFrozenByOrder(
  tx: PositionClient,
  customOrderIds: string[],
) {
  if (!customOrderIds.length) return new Map<string, Prisma.Decimal>();
  const rows = await tx.$queryRaw<
    Array<{ customOrderId: string; amount: Prisma.Decimal }>
  >(Prisma.sql`
    SELECT a."customOrderId", COALESCE(SUM(a."netBrandAmount"), 0) AS amount
    FROM "CustomOrderLedgerAllocation" a
    WHERE a."customOrderId" = ANY(${customOrderIds}::uuid[])
      AND ${disputeFrozenAllocationSql('a')}
    GROUP BY a."customOrderId"
  `);
  return new Map(
    rows.map((row) => [row.customOrderId, new Prisma.Decimal(row.amount ?? 0)]),
  );
}

/** Platform-wide money frozen out of brand balances by open disputes. */
export async function loadDisputeFrozenTotal(
  tx: PositionClient,
  currency: string = BRAND_SETTLEMENT_CURRENCY,
) {
  const [row] = await tx.$queryRaw<Array<{ amount: Prisma.Decimal | null }>>(
    Prisma.sql`
      SELECT COALESCE(SUM(a."netBrandAmount"), 0) AS amount
      FROM "CustomOrderLedgerAllocation" a
      WHERE a.currency = ${currency} AND ${disputeFrozenAllocationSql('a')}
    `,
  );
  return new Prisma.Decimal(row?.amount ?? 0);
}

export async function loadOtherCurrencyEarnings(
  tx: PositionClient,
  brandId: string,
  settlementCurrency: string,
) {
  return tx.$queryRaw<Array<{ currency: string; amount: Prisma.Decimal }>>(Prisma.sql`
    SELECT a.currency, SUM(a."netBrandAmount") AS amount
    FROM "CustomOrderLedgerAllocation" a JOIN "CustomOrder" c ON c.id = a."customOrderId"
    WHERE c."brandId" = ${brandId}::uuid AND a.currency <> ${settlementCurrency}
      AND a.status IN ('PAYOUT_ELIGIBLE', 'PAID_OUT')
    GROUP BY a.currency ORDER BY a.currency
  `);
}
