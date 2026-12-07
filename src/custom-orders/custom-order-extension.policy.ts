import { BadRequestException } from '@nestjs/common';
import { CustomOrderStatus } from '@prisma/client';

export function isExtensionTargetPending(
  status: CustomOrderStatus,
  targetType: string,
): boolean {
  const production =
    status === CustomOrderStatus.ACCEPTED ||
    status === CustomOrderStatus.IN_PRODUCTION;
  return targetType === 'DELIVERY'
    ? production ||
        status === CustomOrderStatus.READY_FOR_DISPATCH ||
        status === CustomOrderStatus.IN_TRANSIT
    : production;
}

export const EXTENSION_POLICY = {
  maxApprovedExtensions: 2,
  maxDaysPerRequest: 3,
  maxTotalDays: 6,
  buyerResponseWindowMs: 24 * 60 * 60 * 1000,
  brandDeadlineWarningHours: [24, 12] as const,
} as const;

export type ExtensionBudgetState = {
  approvedExtensionCount: number;
  totalExtensionDaysGranted: number;
  remainingExtensions: number;
  remainingDays: number;
  maxRequestableDays: number;
  exhausted: boolean;
};

type BudgetSource = {
  approvedExtensionCount?: number | null;
  totalExtensionDaysGranted?: number | null;
};

const asCount = (value: number | null | undefined) => {
  const parsed = Number(value ?? 0);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 0;
};

export function readExtensionBudget(order: BudgetSource): ExtensionBudgetState {
  const approvedExtensionCount = asCount(order.approvedExtensionCount);
  const totalExtensionDaysGranted = asCount(order.totalExtensionDaysGranted);
  const remainingExtensions = Math.max(
    0,
    EXTENSION_POLICY.maxApprovedExtensions - approvedExtensionCount,
  );
  const remainingDays = Math.max(
    0,
    EXTENSION_POLICY.maxTotalDays - totalExtensionDaysGranted,
  );
  const maxRequestableDays =
    remainingExtensions > 0
      ? Math.min(EXTENSION_POLICY.maxDaysPerRequest, remainingDays)
      : 0;

  return {
    approvedExtensionCount,
    totalExtensionDaysGranted,
    remainingExtensions,
    remainingDays,
    maxRequestableDays,
    exhausted: maxRequestableDays <= 0,
  };
}

export function isRushOrder(order: {
  rushSelected?: boolean | null;
  rushFeeSnapshot?: unknown;
}): boolean {
  if (order.rushSelected === true) return true;
  const fee = Number(order.rushFeeSnapshot ?? 0);
  return Number.isFinite(fee) && fee > 0;
}

export const OUTSTANDING_EXTENSION_STATUSES = ['OPEN', 'COUNTERED'] as const;

export type ExtensionRequestLike = {
  id: string;
  buyerResponseStatus: string;
  appliedExtraDays?: number | null;
  requestedExtraDays?: number | null;
};

export function findOutstandingRequest<T extends ExtensionRequestLike>(
  requests: readonly T[],
): T | null {
  return (
    requests.find((request) =>
      (OUTSTANDING_EXTENSION_STATUSES as readonly string[]).includes(
        request.buyerResponseStatus,
      ),
    ) ?? null
  );
}

export function assertExtensionRequestAllowed(params: {
  order: BudgetSource & {
    rushSelected?: boolean | null;
    rushFeeSnapshot?: unknown;
  };
  requests: readonly ExtensionRequestLike[];
  requestedExtraDays: number;
}): { budget: ExtensionBudgetState; sequence: number } {
  const { order, requests, requestedExtraDays } = params;

  if (isRushOrder(order)) {
    throw new BadRequestException('CUSTOM_ORDER_EXTENSION_BLOCKED_BY_RUSH_FEE');
  }

  if (findOutstandingRequest(requests)) {
    throw new BadRequestException('CUSTOM_ORDER_EXTENSION_ALREADY_OUTSTANDING');
  }

  const budget = readExtensionBudget(order);
  if (budget.remainingExtensions <= 0) {
    throw new BadRequestException('CUSTOM_ORDER_EXTENSION_LIMIT_REACHED');
  }
  if (budget.remainingDays <= 0) {
    throw new BadRequestException(
      'CUSTOM_ORDER_EXTENSION_DAY_BUDGET_EXHAUSTED',
    );
  }
  if (requestedExtraDays > budget.maxRequestableDays) {
    throw new BadRequestException(
      'CUSTOM_ORDER_EXTENSION_EXCEEDS_REMAINING_DAYS',
    );
  }

  return {
    budget,
    sequence: budget.approvedExtensionCount + 1,
  };
}

export function assertExtensionGrantAllowed(params: {
  order: BudgetSource & {
    rushSelected?: boolean | null;
    rushFeeSnapshot?: unknown;
  };
  days: number;
}): void {
  const { order, days } = params;

  if (isRushOrder(order)) {
    throw new BadRequestException('CUSTOM_ORDER_EXTENSION_BLOCKED_BY_RUSH_FEE');
  }
  if (!Number.isFinite(days) || days < 1) {
    throw new BadRequestException('CUSTOM_ORDER_EXTENSION_INVALID_DAYS');
  }

  const budget = readExtensionBudget(order);
  if (budget.remainingExtensions <= 0) {
    throw new BadRequestException('CUSTOM_ORDER_EXTENSION_LIMIT_REACHED');
  }
  if (days > EXTENSION_POLICY.maxDaysPerRequest) {
    throw new BadRequestException(
      'CUSTOM_ORDER_EXTENSION_EXCEEDS_PER_REQUEST_LIMIT',
    );
  }
  if (days > budget.remainingDays) {
    throw new BadRequestException(
      'CUSTOM_ORDER_EXTENSION_EXCEEDS_REMAINING_DAYS',
    );
  }
}

export function resolveRespondByAt(params: {
  now: Date;
  dueAt?: Date | null;
}): Date {
  const { now, dueAt } = params;
  const window = new Date(
    now.getTime() + EXTENSION_POLICY.buyerResponseWindowMs,
  );
  if (!dueAt) return window;
  const floor = new Date(now.getTime() + 60 * 60 * 1000);
  const earliest = dueAt.getTime() < window.getTime() ? dueAt : window;
  return earliest.getTime() < floor.getTime() ? floor : earliest;
}

export function resolveExtensionTargetDate(
  order: {
    promisedProductionAt?: Date | null;
    promisedDeliveryAt?: Date | null;
  },
  targetType: string,
): Date | null {
  if (targetType === 'DELIVERY') return order.promisedDeliveryAt ?? null;
  return order.promisedProductionAt ?? order.promisedDeliveryAt ?? null;
}
