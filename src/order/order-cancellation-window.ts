import { OrderStatus, PaymentStatus } from '@prisma/client';

export const ORDER_CANCELLATION_WINDOWS = ['none', '1h', '6h', '24h'] as const;
export type OrderCancellationWindow =
  (typeof ORDER_CANCELLATION_WINDOWS)[number];

const HOURS: Record<OrderCancellationWindow, number> = {
  none: 0,
  '1h': 1,
  '6h': 6,
  '24h': 24,
};

/** Statuses in which nothing has been handed to a carrier yet. */
export const SHOPPER_CANCELLABLE_STATUSES: OrderStatus[] = [
  OrderStatus.PENDING,
  OrderStatus.PROCESSING,
];

const asRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

/** Anything a brand hasn't saved, or that isn't a known choice, means no cancellation. */
export const normalizeCancellationWindow = (
  value: unknown,
): OrderCancellationWindow =>
  ORDER_CANCELLATION_WINDOWS.find((window) => window === value) ?? 'none';

/** Reads the brand's own choice from its saved store policies. */
export const readCancellationWindow = (
  shippingRules: unknown,
): OrderCancellationWindow =>
  normalizeCancellationWindow(
    asRecord(asRecord(shippingRules).orderSettings).orderCancellationWindow,
  );

/**
 * Until when the shopper can cancel a ready-made order for a full refund, or
 * null when they can't. The window runs from the moment the order was placed
 * and uses the choice stored on the order, so a later policy change by the
 * brand never moves it.
 */
export const cancellableUntil = (
  order: {
    status: OrderStatus | string;
    paymentStatus: PaymentStatus | string;
    cancellationWindow?: string | null;
    createdAt: Date;
  },
  now: Date = new Date(),
): Date | null => {
  const hours = HOURS[normalizeCancellationWindow(order.cancellationWindow)];
  if (
    !hours ||
    order.paymentStatus !== PaymentStatus.PAID ||
    !SHOPPER_CANCELLABLE_STATUSES.some((status) => status === order.status)
  ) {
    return null;
  }
  const until = new Date(order.createdAt.getTime() + hours * 60 * 60 * 1000);
  return until > now ? until : null;
};
