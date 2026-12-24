import { Prisma } from '@prisma/client';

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

export type BrandPosition = {
  currency: string;
  released: Prisma.Decimal;
  reserved: Prisma.Decimal;
  paidOut: Prisma.Decimal;
  manualNetDebit: Prisma.Decimal;
  position: Prisma.Decimal;
};

export async function loadBrandPosition(
  tx: PositionClient,
  brandId: string,
  currency: string,
): Promise<BrandPosition> {
  const [row] = await tx.$queryRaw<
    Array<{
      released: Prisma.Decimal;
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
      (SELECT COALESCE(SUM(p.amount), 0) FROM "Payout" p
        WHERE p."brandId" = ${brandId}::uuid AND p.currency = ${currency}
          AND p.status::text IN (${Prisma.join([...RESERVED_PAYOUT_STATUSES])})) AS reserved,
      (SELECT COALESCE(SUM(p.amount), 0) FROM "Payout" p
        WHERE p."brandId" = ${brandId}::uuid AND p.currency = ${currency} AND p.status = 'PAID') AS "paidOut",
      (SELECT COALESCE(SUM(CASE
          WHEN a.type = 'MANUAL_CREDIT' THEN -a.amount
          WHEN a.type IN ('MANUAL_DEBIT', 'CHARGEBACK', 'REFUND_FEE_REIMBURSEMENT') THEN a.amount
          ELSE 0 END), 0)
        FROM "BrandBalanceAdjustment" a
        WHERE a."brandId" = ${brandId}::uuid AND a.currency = ${currency} AND a.status <> 'WAIVED') AS "manualNetDebit"
  `);
  const released = new Prisma.Decimal(row?.released ?? 0);
  const reserved = new Prisma.Decimal(row?.reserved ?? 0);
  const paidOut = new Prisma.Decimal(row?.paidOut ?? 0);
  const manualNetDebit = new Prisma.Decimal(row?.manualNetDebit ?? 0);
  return {
    currency,
    released,
    reserved,
    paidOut,
    manualNetDebit,
    position: released.minus(reserved).minus(paidOut).minus(manualNetDebit),
  };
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
