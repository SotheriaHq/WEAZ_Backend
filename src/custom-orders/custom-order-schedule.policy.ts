import { CustomOrderStatus } from '@prisma/client';

export const SCHEDULE_POLICY = {
  dueSoonDays: 2,
} as const;

export type OrderScheduleState =
  | 'NOT_STARTED'
  | 'ON_TRACK'
  | 'DUE_SOON'
  | 'OVERDUE'
  /** Reached the shopper; the production clock is no longer the question. */
  | 'DELIVERED'
  /** Finished, cancelled or refunded — nothing left to count. */
  | 'CLOSED';

export interface OrderSchedule {
  expectedProductionAt: Date | null;
  expectedDeliveryAt: Date | null;
  estimated: boolean;
  productionEstimated: boolean;
  deliveryEstimated: boolean;
  state: OrderScheduleState;
  daysRemaining: number | null;
  daysOverdue: number;
  extensionDaysGranted: number;
}

const DAY_MS = 24 * 60 * 60 * 1000;

const PRE_ACCEPTANCE_STATUSES: ReadonlySet<CustomOrderStatus> = new Set([
  CustomOrderStatus.DRAFT,
  CustomOrderStatus.PENDING_PAYMENT,
  CustomOrderStatus.PENDING_BRAND_ACCEPTANCE,
  // Paid queue placement is not an active production commitment.
  CustomOrderStatus.QUEUED,
]);

const TERMINAL_STATUSES: ReadonlySet<CustomOrderStatus> = new Set([
  CustomOrderStatus.COMPLETED,
  CustomOrderStatus.CLOSED,
  CustomOrderStatus.REJECTED_BY_BRAND,
  CustomOrderStatus.CANCELLED_BY_BUYER_PRE_ACCEPTANCE,
  CustomOrderStatus.REFUND_IN_PROGRESS,
]);

const DELIVERED_STATUSES: ReadonlySet<CustomOrderStatus> = new Set([
  CustomOrderStatus.DELIVERED_PENDING_BUYER_CONFIRMATION,
]);

function addDays(from: Date, days: number): Date {
  return new Date(from.getTime() + days * DAY_MS);
}

function daysBetween(from: Date, to: Date): number {
  return Math.ceil((to.getTime() - from.getTime()) / DAY_MS);
}

export interface ResolveOrderScheduleParams {
  status: CustomOrderStatus;
  promisedProductionAt?: Date | null;
  promisedDeliveryAt?: Date | null;
  acceptedAt?: Date | null;
  measurementConfirmedAt?: Date | null;
  createdAt: Date;
  productionLeadDaysSnapshot?: number | null;
  deliveryMaxDaysSnapshot?: number | null;
  totalExtensionDaysGranted?: number | null;
  deliveredAt?: Date | null;
  now?: Date;
}

export function resolveOrderSchedule(
  params: ResolveOrderScheduleParams,
): OrderSchedule {
  const now = params.now ?? new Date();
  const extensionDaysGranted = Math.max(
    0,
    params.totalExtensionDaysGranted ?? 0,
  );

  const empty = (state: OrderScheduleState): OrderSchedule => ({
    expectedProductionAt: null,
    expectedDeliveryAt: null,
    estimated: false,
    productionEstimated: false,
    deliveryEstimated: false,
    state,
    daysRemaining: null,
    daysOverdue: 0,
    extensionDaysGranted,
  });

  if (TERMINAL_STATUSES.has(params.status)) return empty('CLOSED');
  if (PRE_ACCEPTANCE_STATUSES.has(params.status)) return empty('NOT_STARTED');

  const startedAt =
    params.acceptedAt ?? params.measurementConfirmedAt ?? params.createdAt;

  const productionLeadDays = params.productionLeadDaysSnapshot ?? null;
  const deliveryMaxDays = params.deliveryMaxDaysSnapshot ?? null;

  let expectedProductionAt = params.promisedProductionAt ?? null;
  let expectedDeliveryAt = params.promisedDeliveryAt ?? null;
  let productionEstimated = false;
  let deliveryEstimated = false;

  if (!expectedProductionAt && productionLeadDays != null) {
    expectedProductionAt = addDays(
      startedAt,
      productionLeadDays + extensionDaysGranted,
    );
    productionEstimated = true;
  }

  if (!expectedDeliveryAt && deliveryMaxDays != null) {
    const productionBase =
      expectedProductionAt ??
      (productionLeadDays != null
        ? addDays(startedAt, productionLeadDays + extensionDaysGranted)
        : null);
    if (productionBase) {
      expectedDeliveryAt = addDays(productionBase, deliveryMaxDays);
      deliveryEstimated = true;
    }
  }

  if (DELIVERED_STATUSES.has(params.status) || params.deliveredAt) {
    return {
      expectedProductionAt,
      expectedDeliveryAt,
      estimated: deliveryEstimated,
      productionEstimated,
      deliveryEstimated,
      state: 'DELIVERED',
      daysRemaining: null,
      daysOverdue: 0,
      extensionDaysGranted,
    };
  }

  const productionDone =
    params.status === CustomOrderStatus.READY_FOR_DISPATCH ||
    params.status === CustomOrderStatus.IN_TRANSIT;
  const useDelivery = productionDone && expectedDeliveryAt != null;
  const governing = useDelivery
    ? expectedDeliveryAt
    : (expectedProductionAt ?? expectedDeliveryAt);
  const governingEstimated = useDelivery
    ? deliveryEstimated
    : expectedProductionAt != null
      ? productionEstimated
      : deliveryEstimated;

  if (!governing) {
    return {
      expectedProductionAt,
      expectedDeliveryAt,
      estimated: false,
      productionEstimated,
      deliveryEstimated,
      state: 'ON_TRACK',
      daysRemaining: null,
      daysOverdue: 0,
      extensionDaysGranted,
    };
  }

  const daysRemaining = daysBetween(now, governing);

  if (now.getTime() > governing.getTime()) {
    return {
      expectedProductionAt,
      expectedDeliveryAt,
      estimated: governingEstimated,
      productionEstimated,
      deliveryEstimated,
      state: 'OVERDUE',
      daysRemaining,
      daysOverdue: Math.max(1, Math.abs(daysRemaining)),
      extensionDaysGranted,
    };
  }

  return {
    expectedProductionAt,
    expectedDeliveryAt,
    estimated: governingEstimated,
    productionEstimated,
    deliveryEstimated,
    state: daysRemaining <= SCHEDULE_POLICY.dueSoonDays ? 'DUE_SOON' : 'ON_TRACK',
    daysRemaining,
    daysOverdue: 0,
    extensionDaysGranted,
  };
}

export function resolveDeliveryCountdown(
  schedule: OrderSchedule,
  now = new Date(),
): Pick<OrderSchedule, 'state' | 'daysRemaining' | 'daysOverdue'> {
  if (schedule.state === 'CLOSED' || schedule.state === 'DELIVERED' || schedule.state === 'NOT_STARTED') {
    return { state: schedule.state, daysRemaining: null, daysOverdue: 0 };
  }
  if (!schedule.expectedDeliveryAt) return { state: 'NOT_STARTED', daysRemaining: null, daysOverdue: 0 };
  const daysRemaining = daysBetween(now, schedule.expectedDeliveryAt);
  if (now.getTime() > schedule.expectedDeliveryAt.getTime()) {
    return { state: 'OVERDUE', daysRemaining, daysOverdue: Math.max(1, Math.abs(daysRemaining)) };
  }
  return {
    state: daysRemaining <= SCHEDULE_POLICY.dueSoonDays ? 'DUE_SOON' : 'ON_TRACK',
    daysRemaining,
    daysOverdue: 0,
  };
}

export function serializeOrderSchedule(schedule: OrderSchedule, now = new Date()) {
  return {
    expectedProductionAt: schedule.expectedProductionAt?.toISOString() ?? null,
    expectedDeliveryAt: schedule.expectedDeliveryAt?.toISOString() ?? null,
    estimated: schedule.estimated,
    productionEstimated: schedule.productionEstimated,
    deliveryEstimated: schedule.deliveryEstimated,
    state: schedule.state,
    daysRemaining: schedule.daysRemaining,
    daysOverdue: schedule.daysOverdue,
    extensionDaysGranted: schedule.extensionDaysGranted,
    deliveryCountdown: resolveDeliveryCountdown(schedule, now),
  };
}
