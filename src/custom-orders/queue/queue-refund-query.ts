import {
  CustomOrder,
  CustomOrderQueueRefund,
  PaymentAttempt,
  Prisma,
} from '@prisma/client';

type Capture = Pick<
  PaymentAttempt,
  | 'id'
  | 'reference'
  | 'provider'
  | 'providerMode'
  | 'paystackMerchantId'
  | 'paystackEnvironment'
  | 'providerTransactionId'
  | 'amount'
  | 'currency'
  | 'settlementAmount'
  | 'settlementCurrency'
  | 'status'
  | 'requestSnapshot'
  | 'responseSnapshot'
>;
type Order = Pick<
  CustomOrder,
  'id' | 'buyerId' | 'brandId' | 'lane' | 'cancelledAt'
>;
export type QueueRefundContext = CustomOrderQueueRefund & {
  leaseToken: string | null;
  paymentAttempt: Capture;
  customOrder: Order;
};
type Gateway = 'PAYSTACK' | 'FLUTTERWAVE';
type Lookup =
  | { id: string }
  | { gateway: Gateway; providerRefundId: string }
  | { gateway: Gateway; paymentReference: string };

export async function loadQueueRefundContexts(
  tx: Prisma.TransactionClient,
  lookup: Lookup,
  merchant?: string | null,
): Promise<QueueRefundContext[]> {
  const predicate =
    'id' in lookup
      ? Prisma.sql`r.id = ${lookup.id}::uuid`
      : 'providerRefundId' in lookup
        ? Prisma.sql`r."providerRefundId" = ${lookup.providerRefundId} AND p.provider = ${lookup.gateway}`
        : Prisma.sql`p.reference = ${lookup.paymentReference} AND p.provider = ${lookup.gateway} AND r.status = 'PROCESSING' AND r."providerRefundId" IS NOT NULL`;
  const rows = await tx.$queryRaw<
    Array<
      CustomOrderQueueRefund & {
        leaseToken: string | null;
        captureReference: string;
        captureProvider: string;
        captureMode: string;
        paystackMerchantId: string | null;
        paystackEnvironment: string | null;
        captureTransactionId: string | null;
        captureAmount: Prisma.Decimal;
        captureCurrency: string;
        captureSettlementAmount: Prisma.Decimal | null;
        captureSettlementCurrency: string;
        captureStatus: string;
        captureRequestSnapshot: Prisma.JsonValue;
        captureResponseSnapshot: Prisma.JsonValue;
        orderBuyerId: string;
        orderBrandId: string;
        orderLane: CustomOrder['lane'];
        orderCancelledAt: Date | null;
      }
    >
  >(Prisma.sql`
    SELECT r.*, p.reference AS "captureReference", p.provider AS "captureProvider",
      p."paystackMerchantId", p."paystackEnvironment", p."providerMode" AS "captureMode", p."providerTransactionId" AS "captureTransactionId",
      p.amount AS "captureAmount", p.currency AS "captureCurrency",
      p."settlementAmount" AS "captureSettlementAmount", p."settlementCurrency" AS "captureSettlementCurrency",
      p.status AS "captureStatus", p."requestSnapshot" AS "captureRequestSnapshot",
      p."responseSnapshot" AS "captureResponseSnapshot", o."buyerId" AS "orderBuyerId",
      o."brandId" AS "orderBrandId", o.lane AS "orderLane", o."cancelledAt" AS "orderCancelledAt"
    FROM "CustomOrderQueueRefund" r
    JOIN "PaymentAttempt" p ON p.id = r."paymentAttemptId"
    JOIN "CustomOrder" o ON o.id = r."customOrderId"
    WHERE ${predicate} ${merchant ? Prisma.sql`AND p."paystackMerchantId"=${merchant} AND p."paystackEnvironment"='test'` : Prisma.empty} ORDER BY r."createdAt", r.id
    LIMIT ${'paymentReference' in lookup ? 20 : 1}
  `);
  return rows.map((row) => {
    const {
      captureReference,
      captureProvider,
      captureMode,
      paystackMerchantId, paystackEnvironment,
      captureTransactionId,
      captureAmount,
      captureCurrency,
      captureSettlementAmount,
      captureSettlementCurrency,
      captureStatus,
      captureRequestSnapshot,
      captureResponseSnapshot,
      orderBuyerId,
      orderBrandId,
      orderLane,
      orderCancelledAt,
      ...refund
    } = row;
    return {
      ...refund,
      paymentAttempt: {
        id: refund.paymentAttemptId,
        reference: captureReference,
        provider: captureProvider,
        providerMode: captureMode,
        paystackMerchantId, paystackEnvironment,
        providerTransactionId: captureTransactionId,
        amount: captureAmount,
        currency: captureCurrency,
        settlementAmount: captureSettlementAmount,
        settlementCurrency: captureSettlementCurrency,
        status: captureStatus,
        requestSnapshot: captureRequestSnapshot,
        responseSnapshot: captureResponseSnapshot,
      },
      customOrder: {
        id: refund.customOrderId,
        buyerId: orderBuyerId,
        brandId: orderBrandId,
        lane: orderLane,
        cancelledAt: orderCancelledAt,
      },
    };
  });
}
