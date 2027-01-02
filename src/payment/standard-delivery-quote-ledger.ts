import { ConflictException } from '@nestjs/common';
import { CheckoutSessionStatus, Prisma } from '@prisma/client';
import { acceptStandardCheckoutRecoveryQuote } from './standard-capture-recovery-delivery';
import type { AcceptedPilotSellerTerms } from './standard-delivery-pilot';
import type { bindSellerRatedStandardRecovery } from './seller-rated-standard-recovery';

type Rated = NonNullable<ReturnType<typeof bindSellerRatedStandardRecovery>>;
type QuoteReader = Pick<Prisma.TransactionClient, 'standardDeliveryCheckoutQuote'>;
export const deliveryRequote = () => new ConflictException({
  code: 'STANDARD_DELIVERY_REQUOTE_REQUIRED',
  message: 'Delivery terms changed or expired. Review a fresh checkout quote before paying.',
});

function serialized(value: unknown): Prisma.InputJsonValue {
  return JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;
}

export async function saveStandardDeliveryQuote(db: QuoteReader, addressId: string, rated: Rated) {
  const { offer, windows } = rated;
  if (!addressId || !offer.terms.buyerId) throw deliveryRequote();
  await db.standardDeliveryCheckoutQuote.create({ data: {
    id: offer.quoteId, buyerId: offer.terms.buyerId, addressId, offer: serialized(offer),
    windows: serialized(windows), expiresAt: new Date(offer.expiresAt),
  } });
}

export async function acceptDurableStandardDeliveryQuote(
  tx: Prisma.TransactionClient,
  input: { buyerId: string; addressId: string; sessionId: string; quoteId: string; now: Date },
  current: Rated,
) {
  const { buyerId, quoteId, addressId, sessionId, now } = input;
  const session = await tx.checkoutSession.findFirst({ where: {
    id: sessionId, buyerId, status: { in: [CheckoutSessionStatus.PENDING_PAYMENT, CheckoutSessionStatus.PAYMENT_PROCESSING] },
  }, select: { id: true } });
  if (!session) throw deliveryRequote();
  const stored = await tx.standardDeliveryCheckoutQuote.findFirst({ where: {
    id: quoteId, buyerId, addressId, acceptedAt: null, checkoutSessionId: null, expiresAt: { gt: now },
  } });
  if (!stored || !stored.offer || Array.isArray(stored.offer) || typeof stored.offer !== 'object' ||
      current.offer.terms.buyerId !== buyerId) throw deliveryRequote();
  const issued = stored.offer as unknown as Rated['offer'];
  const accepted = acceptStandardCheckoutRecoveryQuote(issued, {
    buyerId, quoteId, acceptedAt: now, presentedTerms: current.offer.terms,
  });
  if (!accepted || !Array.isArray(stored.windows) || stored.windows.length !== current.windows.length ||
      current.windows.some(window => !stored.windows || !Array.isArray(stored.windows) ||
        !stored.windows.some(previous => previous && typeof previous === 'object' && !Array.isArray(previous) &&
          previous.sellerId === window.sellerId && previous.checkoutDate === window.checkoutDate &&
          previous.earliestDispatchDate === window.earliestDispatchDate &&
          previous.latestDispatchDate === window.latestDispatchDate &&
          previous.earliestDate === window.earliestDate && previous.latestDate === window.latestDate &&
          previous.rateMinor === window.rateMinor && previous.termsVersion === window.termsVersion))) {
    throw deliveryRequote();
  }

  const changed = await tx.standardDeliveryCheckoutQuote.updateMany({ where: {
    id: quoteId, buyerId, addressId, acceptedAt: null, checkoutSessionId: null, expiresAt: { gt: now },
  }, data: { acceptedAt: now, checkoutSessionId: sessionId } });
  if (changed.count !== 1) throw deliveryRequote();
  return accepted;
}

export type OrderDeliveryPromise = {
  version: 1; sellerId: string; methodId: string; currency: string; rateMinor: number;
  calendar: 'CALENDAR_DAYS'; timeZone: string; checkoutDate: string;
  dispatchEarliestDate: string; dispatchLatestDate: string;
  deliveryEarliestDate: string; deliveryLatestDate: string;
};

export function allocateAcceptedStandardDelivery(
  windows: readonly OrderDeliveryPromise[],
  sellerIds: readonly string[],
  currency: string,
  shippingMinor: number,
  customLineCount: number,
) {
  const sellers = new Set(sellerIds);
  if (customLineCount !== 0 || sellers.size === 0 || windows.length !== sellers.size ||
      !Number.isSafeInteger(shippingMinor) || shippingMinor < 0) return null;
  const bySeller = new Map<string, OrderDeliveryPromise>();
  let total = 0;
  for (const promise of windows) {
    if (!sellers.has(promise.sellerId) || bySeller.has(promise.sellerId) || promise.currency !== currency ||
        !Number.isSafeInteger(promise.rateMinor) || promise.rateMinor < 0) return null;
    total += promise.rateMinor;
    bySeller.set(promise.sellerId, promise);
  }
  return Number.isSafeInteger(total) && total === shippingMinor ? bySeller : null;
}

export async function retireCompletedStandardDeliveryQuote(
  tx: Prisma.TransactionClient, checkoutSessionId: string, recoveryDecisionId?: string, requiredSellerTerms?: AcceptedPilotSellerTerms,
) {
  if (requiredSellerTerms && requiredSellerTerms.cancellationWindow !== '24h') return;
  const where = { id: checkoutSessionId, status: CheckoutSessionStatus.COMPLETED } as const;
  const ordinaryOrderSelect = { brandId: true, deliveryPromise: true } as const;
  // Ordinary delivery retirement must not depend on the 24h pilot-only migration
  // fields. An exact 24h placement must always prove its persisted snapshot.
  const completed = requiredSellerTerms
    ? await tx.checkoutSession.findFirst({ where, select: { id: true, buyerId: true,
        orders: { select: { ...ordinaryOrderSelect, cancellationWindow: true, acceptedStandardSellerTerms: true } } } })
    : await tx.checkoutSession.findFirst({ where, select: { id: true, buyerId: true,
        orders: { select: ordinaryOrderSelect } } });
  if (!completed?.orders.length) return;
  if (requiredSellerTerms) {
    const order=completed.orders.find(entry=>entry.brandId===requiredSellerTerms.sellerId);
    if (!order || !('cancellationWindow' in order) || !('acceptedStandardSellerTerms' in order)) return;
    const saved=order.acceptedStandardSellerTerms;
    if (order.cancellationWindow!==requiredSellerTerms.cancellationWindow || !saved ||
      typeof saved!=='object' || Array.isArray(saved) || Object.keys(saved).length!==Object.keys(requiredSellerTerms).length ||
      Object.entries(requiredSellerTerms).some(([key,value])=>saved[key]!==value)) return;
  }
  const quote = await tx.standardDeliveryCheckoutQuote.findFirst({ where: {
    checkoutSessionId, buyerId: completed.buyerId, acceptedAt: { not: null },
  }, select: { id: true, windows: true } });
  if (!quote) return;
  const revision = recoveryDecisionId ? await tx.standardDeliveryRecoveryDecision.findFirst({ where: {
    id: recoveryDecisionId, checkoutSessionId, buyerId: completed.buyerId, originalQuoteId: quote.id,
    choice: 'ACCEPT_UPDATED_TERMS',
  }, select: { currentWindows: true } }) : null;
  if (recoveryDecisionId && !revision) return;
  const windows = revision?.currentWindows ?? quote.windows;
  if (!Array.isArray(windows) || !windows.length || windows.length !== completed.orders.length) return;
  const persisted = new Set<string>();
  for (const order of completed.orders) {
    if (!order.deliveryPromise || typeof order.deliveryPromise !== 'object' ||
        Array.isArray(order.deliveryPromise) || persisted.has(order.brandId)) return;
    const promise = order.deliveryPromise;
    const matches = windows.some(window =>
      window && typeof window === 'object' && !Array.isArray(window) &&
      window.sellerId === order.brandId && promise.sellerId === window.sellerId &&
      promise.version === 1 && promise.methodId === window.methodId &&
      promise.currency === window.currency && promise.calendar === window.calendar &&
      promise.timeZone === window.timeZone && promise.checkoutDate === window.checkoutDate &&
      promise.dispatchEarliestDate === window.earliestDispatchDate &&
      promise.dispatchLatestDate === window.latestDispatchDate &&
      promise.deliveryEarliestDate === window.earliestDate &&
      promise.deliveryLatestDate === window.latestDate && promise.rateMinor === window.rateMinor);
    if (!matches) return;
    persisted.add(order.brandId);
  }
  return tx.standardDeliveryCheckoutQuote.deleteMany({ where: {
    id: quote.id, checkoutSessionId, buyerId: completed.buyerId, acceptedAt: { not: null },
  } });
}

export async function readAcceptedStandardDeliveryAllocation(
  tx: Prisma.TransactionClient,
  context: { quoteId: string; checkoutSessionId: string; buyerId: string; sellerIds: string[];
    currency: string; shippingMinor: number; customLineCount: number; recoveryDecisionId?: string; paymentAttemptId?: string },
) {
  const quote = await tx.standardDeliveryCheckoutQuote.findFirst({ where: {
    id: context.quoteId, checkoutSessionId: context.checkoutSessionId,
    buyerId: context.buyerId, acceptedAt: { not: null },
  }, select: { windows: true } });
  if (!quote) return null;
  const revision = context.recoveryDecisionId && context.paymentAttemptId
    ? await tx.standardDeliveryRecoveryDecision.findFirst({ where: {
      id: context.recoveryDecisionId, paymentAttemptId: context.paymentAttemptId,
      checkoutSessionId: context.checkoutSessionId, buyerId: context.buyerId,
      originalQuoteId: context.quoteId, currency: context.currency, choice: 'ACCEPT_UPDATED_TERMS',
    }, select: { currentWindows: true } }) : null;
  if (context.recoveryDecisionId && !revision) return null;
  const windows = revision?.currentWindows ?? quote.windows;
  if (!Array.isArray(windows)) return null;
  const promises: OrderDeliveryPromise[] = [];
  for (const raw of windows) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) ||
        typeof raw.sellerId !== 'string' || typeof raw.methodId !== 'string' ||
        raw.currency !== context.currency || raw.calendar !== 'CALENDAR_DAYS' ||
        typeof raw.timeZone !== 'string' || typeof raw.checkoutDate !== 'string' ||
        typeof raw.earliestDispatchDate !== 'string' || typeof raw.latestDispatchDate !== 'string' ||
        typeof raw.earliestDate !== 'string' || typeof raw.latestDate !== 'string' ||
        typeof raw.rateMinor !== 'number') return null;
    promises.push({
      version: 1, sellerId: raw.sellerId, methodId: raw.methodId,
      currency: raw.currency, rateMinor: raw.rateMinor, calendar: raw.calendar,
      timeZone: raw.timeZone, checkoutDate: raw.checkoutDate,
      dispatchEarliestDate: raw.earliestDispatchDate, dispatchLatestDate: raw.latestDispatchDate,
      deliveryEarliestDate: raw.earliestDate, deliveryLatestDate: raw.latestDate,
    });
  }
  return allocateAcceptedStandardDelivery(promises, context.sellerIds, context.currency,
    context.shippingMinor, context.customLineCount);
}
