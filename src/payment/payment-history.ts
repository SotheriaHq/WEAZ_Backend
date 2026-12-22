import { BadRequestException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';

const paymentHistorySelect = {
  id: true, reference: true, provider: true, subjectType: true, status: true,
  amount: true, currency: true, createdAt: true, updatedAt: true, orderIds: true,
  customOrderId: true, finalizationCompensationStatus: true, responseSnapshot: true,
  checkoutSession: { select: { status: true, lines: { select: { orderId: true, customOrderId: true } } } },
  lateCaptureRecovery: { select: { status: true } },
} satisfies Prisma.PaymentAttemptSelect;

type HistoryRow = Prisma.PaymentAttemptGetPayload<{ select: typeof paymentHistorySelect }>;

export function presentPaymentHistory(row: HistoryRow) {
  const orderIds = new Set(row.orderIds);
  if (row.customOrderId) orderIds.add(row.customOrderId);
  for (const line of row.checkoutSession?.lines ?? []) {
    if (line.orderId) orderIds.add(line.orderId);
    if (line.customOrderId) orderIds.add(line.customOrderId);
  }
  const orderReady = row.status === 'PAID' && orderIds.size > 0 &&
    (row.subjectType !== 'UNIFIED_CHECKOUT' || row.checkoutSession?.status === 'COMPLETED');
  const recovery = row.lateCaptureRecovery?.status;
  const snapshot: Prisma.JsonObject = row.responseSnapshot && typeof row.responseSnapshot === 'object' && !Array.isArray(row.responseSnapshot) ? row.responseSnapshot : {};
  const evidence = snapshot.providerEvidenceReview;
  const evidenceReview = snapshot.recoveryAction === 'PAYMENT_UNDER_REVIEW' || (evidence && typeof evidence === 'object' && !Array.isArray(evidence) && (evidence.outcome === 'DISCREPANCY' || evidence.outcome === 'INCOMPLETE'));
  const state = recovery === 'REFUNDED' ? 'REFUNDED'
    : (recovery && recovery !== 'RECONCILED_PAID') || evidenceReview ? 'REVIEW'
    : orderReady ? 'ORDER_READY'
    : row.status === 'PAID' && ['ESCALATED', 'REFUND_REVIEW'].includes(row.finalizationCompensationStatus ?? '') ? 'REVIEW'
    : row.status === 'PAID' ? 'CAPTURED_AWAITING_ORDER'
    : row.status === 'FAILED' ? 'FAILED'
    : row.status === 'CANCELLED' ? 'CANCELLED'
    : row.status === 'EXPIRED' ? 'EXPIRED'
    : row.status === 'REQUIRES_ACTION' ? 'ACTION_REQUIRED'
    : 'CHECKING';
  return {
    reference: row.reference, gateway: row.provider, subjectType: row.subjectType,
    status: row.status, state, amount: Number(row.amount), currency: row.currency,
    createdAt: row.createdAt.toISOString(), updatedAt: row.updatedAt.toISOString(),
    orderCount: orderReady ? orderIds.size : 0,
  };
}

export async function listBuyerPaymentHistory(
  prisma: Pick<PrismaService, 'paymentAttempt'>,
  buyerId: string,
  cursor?: string,
  requestedLimit?: string,
) {
  if (!buyerId) throw new NotFoundException('Payment history unavailable');
  const limit = requestedLimit === undefined ? 20 : Number(requestedLimit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw new BadRequestException('Limit must be between 1 and 50');
  if (cursor) {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(cursor) ||
      !await prisma.paymentAttempt.findFirst({ where: { id: cursor, buyerId }, select: { id: true } }))
      throw new NotFoundException('Payment history page unavailable');
  }
  const rows = await prisma.paymentAttempt.findMany({
    where: { buyerId },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    take: limit + 1,
    select: paymentHistorySelect,
  });
  const page = rows.slice(0, limit);
  return { items: page.map(presentPaymentHistory), nextCursor: rows.length > limit ? page[page.length - 1].id : null };
}

export async function getBuyerPaymentHistoryItem(
  prisma: Pick<PrismaService, 'paymentAttempt'>, buyerId: string, reference: string,
) {
  if (!buyerId || !reference) throw new NotFoundException('Payment attempt not found');
  const row = await prisma.paymentAttempt.findFirst({ where: { buyerId, reference }, select: paymentHistorySelect });
  if (!row) throw new NotFoundException('Payment attempt not found');
  return presentPaymentHistory(row);
}
