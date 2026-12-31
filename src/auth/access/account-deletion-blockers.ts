import {
  CustomOrderStatus,
  DisputeStatus,
  OrderStatus,
  PaymentStatus,
  Prisma,
} from '@prisma/client';
import {
  BRAND_SETTLEMENT_CURRENCY,
  RESERVED_PAYOUT_STATUSES,
  loadBrandPosition,
} from 'src/finance/brand-position-query';

/** The Account and Data Deletion Policy, section 3, in the order a person reads them. */
export type AccountDeletionBlockerCode =
  | 'OPEN_ORDERS'
  | 'BRAND_OPEN_ORDERS'
  | 'OPEN_DISPUTES'
  | 'REFUNDS_IN_PROGRESS'
  | 'PAYOUT_IN_PROGRESS'
  | 'MONEY_ON_HOLD'
  | 'BALANCE_TO_PAY_OUT';

export type AccountDeletionBlocker = {
  code: AccountDeletionBlockerCode;
  count: number;
  message: string;
};

/** A shopper has this long after delivery to report a problem. */
export const INSPECTION_WINDOW_HOURS = 72;
/** The smallest payout a brand can ask for. A smaller balance can't be paid out, so it doesn't block. */
const MINIMUM_PAYOUT = 5000;
const SHOWN = 3;

/** Custom orders with nothing left to do. An unpaid one holds no money and no promise. */
const CLOSED_CUSTOM: CustomOrderStatus[] = [
  CustomOrderStatus.DRAFT,
  CustomOrderStatus.PENDING_PAYMENT,
  CustomOrderStatus.COMPLETED,
  CustomOrderStatus.REJECTED_BY_BRAND,
  CustomOrderStatus.CANCELLED_BY_BUYER_PRE_ACCEPTANCE,
  CustomOrderStatus.CLOSED,
];

type Client = Pick<
  Prisma.TransactionClient,
  | '$queryRaw'
  | 'order'
  | 'customOrder'
  | 'customOrderDispute'
  | 'sizingDispute'
  | 'payout'
  | 'escrowHold'
  | 'standardOrderRefund'
  | 'customOrderQueueRefund'
>;
type Party = { buyerId: string } | { brandId: string };

const code = (id: string, custom = false) =>
  `#${custom ? 'CO-' : ''}${id.slice(0, 8).toUpperCase()}`;
const named = (codes: string[]) =>
  codes.length > SHOWN
    ? `${codes.slice(0, SHOWN).join(', ')} and ${codes.length - SHOWN} more`
    : codes.join(', ');

async function openOrders(
  tx: Client,
  party: Party,
  now: Date,
): Promise<string[]> {
  const stillInspecting = new Date(
    now.getTime() - INSPECTION_WINDOW_HOURS * 3_600_000,
  );
  const [standard, custom] = await Promise.all([
    tx.order.findMany({
      where: {
        ...party,
        paymentStatus: PaymentStatus.PAID,
        OR: [
          {
            status: {
              in: [
                OrderStatus.PENDING,
                OrderStatus.PROCESSING,
                OrderStatus.SHIPPED,
              ],
            },
          },
          {
            status: OrderStatus.DELIVERED,
            deliveredAt: { gt: stillInspecting },
          },
        ],
      },
      select: { id: true },
      orderBy: { createdAt: 'asc' },
    }),
    tx.customOrder.findMany({
      // Disputes, delivery issues and refunds have their own lines below.
      where: {
        ...party,
        status: {
          notIn: [
            ...CLOSED_CUSTOM,
            CustomOrderStatus.DISPUTED,
            CustomOrderStatus.DELIVERY_ISSUE_REPORTED,
            CustomOrderStatus.REFUND_IN_PROGRESS,
          ],
        },
      },
      select: { id: true },
      orderBy: { createdAt: 'asc' },
    }),
  ]);
  return [
    ...standard.map(({ id }) => code(id)),
    ...custom.map(({ id }) => code(id, true)),
  ];
}

/** Only actual order-party cases block deletion; unrelated Admin reports do not. */
async function reportedOrderDisputes(
  tx: Client,
  userId: string,
  brandId: string | null,
): Promise<Array<{ orderId: string; custom: boolean }>> {
  return tx.$queryRaw<Array<{ orderId: string; custom: boolean }>>`
    /* account_deletion_dispute */
    SELECT o."_id" AS "orderId", FALSE AS custom
    FROM "Dispute" d JOIN "Order" o ON o."_id" = d."targetId"
    WHERE upper(btrim(d."targetType")) = 'ORDER'
      AND d.status IN ('OPEN', 'ASSIGNED', 'IN_PROGRESS', 'REOPENED')
      AND (o."buyerId" = ${userId}::uuid OR o."brandId" = ${brandId}::uuid)
    UNION ALL
    SELECT o.id AS "orderId", TRUE AS custom
    FROM "Dispute" d JOIN "CustomOrder" o ON o.id = d."targetId"
    WHERE upper(btrim(d."targetType")) = 'CUSTOM_ORDER'
      AND d.status IN ('OPEN', 'ASSIGNED', 'IN_PROGRESS', 'REOPENED')
      AND (o."buyerId" = ${userId}::uuid OR o."brandId" = ${brandId}::uuid)
    ORDER BY custom, "orderId"`;
}

/**
 * What has to be settled before this account may be deleted. Empty when
 * nothing is open. Reads only, inside the caller's transaction.
 */
export async function findAccountDeletionBlockers(
  tx: Client,
  account: { userId: string; brandId: string | null },
  now = new Date(),
): Promise<AccountDeletionBlocker[]> {
  const { userId, brandId } = account;
  const either: Party[] = [
    { buyerId: userId },
    ...(brandId ? [{ brandId }] : []),
  ];
  const [asShopper, asBrand, disputed, sizing, reported, standardRefunds, customRefunds] =
    await Promise.all([
      openOrders(tx, { buyerId: userId }, now),
      brandId ? openOrders(tx, { brandId }, now) : [],
      tx.customOrder.findMany({
        where: {
          AND: [
            { OR: either },
            {
              OR: [
                {
                  status: {
                    in: [
                      CustomOrderStatus.DISPUTED,
                      CustomOrderStatus.DELIVERY_ISSUE_REPORTED,
                    ],
                  },
                },
                {
                  disputes: {
                    some: { status: { notIn: ['RESOLVED', 'CLOSED'] } },
                  },
                },
              ],
            },
          ],
        },
        select: { id: true },
        orderBy: { createdAt: 'asc' },
      }),
      tx.sizingDispute.findMany({
        where: { status: { in: [DisputeStatus.OPEN, DisputeStatus.IN_PROGRESS] },
          orderItem: { order: { OR: either } } },
        select: { orderItem: { select: { orderId: true } } },
        orderBy: { createdAt: 'asc' },
      }),
      reportedOrderDisputes(tx, userId, brandId),
      tx.standardOrderRefund.findMany({
        where: { status: { not: 'SETTLED' }, order: { OR: either } },
        select: { orderId: true },
      }),
      tx.customOrderQueueRefund.findMany({
        where: { status: { not: 'SETTLED' }, customOrder: { OR: either } },
        select: { customOrderId: true },
      }),
    ]);

  const found: AccountDeletionBlocker[] = [];
  const add = (
    blocker: AccountDeletionBlockerCode,
    codes: string[],
    one: string,
    many: string,
  ) => {
    const unique = [...new Set(codes)];
    if (unique.length)
      found.push({
        code: blocker,
        count: unique.length,
        message: `${unique.length === 1 ? one : `${unique.length} ${many}`} (${named(unique)})`,
      });
  };
  add(
    'OPEN_ORDERS',
    asShopper,
    'an order you placed is still open',
    'orders you placed are still open',
  );
  add(
    'BRAND_OPEN_ORDERS',
    asBrand,
    'your brand still has an open order',
    'orders at your brand are still open',
  );
  add(
    'OPEN_DISPUTES',
    [
      ...sizing.map(({ orderItem }) => code(orderItem.orderId)),
      ...reported.map(({ orderId, custom }) => code(orderId, custom)),
      ...disputed.map(({ id }) => code(id, true)),
    ],
    'a dispute or delivery issue is still open',
    'disputes or delivery issues are still open',
  );
  add(
    'REFUNDS_IN_PROGRESS',
    [
      ...standardRefunds.map(({ orderId }) => code(orderId)),
      ...customRefunds.map(({ customOrderId }) => code(customOrderId, true)),
    ],
    'a refund is still on its way',
    'refunds are still on their way',
  );
  if (!brandId) return found;

  const [payouts, holds, position] = await Promise.all([
    tx.payout.count({
      where: { brandId, status: { in: [...RESERVED_PAYOUT_STATUSES] } },
    }),
    tx.escrowHold.count({
      where: {
        brandId,
        status: { in: ['HELD', 'PARTIALLY_RELEASED', 'FROZEN'] },
      },
    }),
    loadBrandPosition(tx, brandId, BRAND_SETTLEMENT_CURRENCY),
  ]);
  if (payouts)
    found.push({
      code: 'PAYOUT_IN_PROGRESS',
      count: payouts,
      message: 'a payout to your bank is not finished',
    });
  if (holds)
    found.push({
      code: 'MONEY_ON_HOLD',
      count: holds,
      message: 'money from your sales has not been released yet',
    });
  const balance = position.position.toNumber();
  if (balance >= MINIMUM_PAYOUT) {
    found.push({
      code: 'BALANCE_TO_PAY_OUT',
      count: 1,
      message: `your brand has ₦${balance.toLocaleString('en-NG', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} to pay out`,
    });
  }
  return found;
}

/** One sentence a person can act on, for clients that show only the message. */
export const describeAccountDeletionBlockers = (
  blockers: AccountDeletionBlocker[],
): string =>
  `Your account can’t be deleted yet: ${blockers.map(({ message }) => message).join('; ')}. Once this is settled, try again, or contact ARU support for help.`;
