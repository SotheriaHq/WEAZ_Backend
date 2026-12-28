import { CustomOrderDisputeStatus, Prisma } from '@prisma/client';

import { ACTIVE_DISPUTE_STATUSES } from './custom-order-dispute-resolution.policy';

/**
 * A custom order that had an issue or a dispute keeps its measurements and
 * contact details for 5 years after the last dispute or issue on it closed.
 * Orders without either follow `measurementRetentionUntil` (180 days).
 */
export const DISPUTED_ORDER_RETENTION_YEARS = 5;

export function disputedOrderRetentionCutoff(now: Date): Date {
  const cutoff = new Date(now.getTime());
  cutoff.setUTCFullYear(
    cutoff.getUTCFullYear() - DISPUTED_ORDER_RETENTION_YEARS,
  );
  return cutoff;
}

/**
 * When a dispute closed: its `resolvedAt`, or its last update when a closed
 * dispute has no `resolvedAt`. An issue has no close time of its own, as
 * every issue opens or joins a dispute, so its last update counts.
 */
export function customOrderCaseClosedAt(order: {
  disputes?: Array<{
    status: CustomOrderDisputeStatus | string;
    resolvedAt?: Date | null;
    updatedAt: Date;
  }>;
  issues?: Array<{ updatedAt: Date }>;
}): { open: boolean; closedAt: Date | null } {
  let latest: number | null = null;
  for (const dispute of order.disputes ?? []) {
    if (
      ACTIVE_DISPUTE_STATUSES.has(dispute.status as CustomOrderDisputeStatus)
    ) {
      return { open: true, closedAt: null };
    }
    const at = (dispute.resolvedAt ?? dispute.updatedAt).getTime();
    latest = latest === null ? at : Math.max(latest, at);
  }
  for (const issue of order.issues ?? []) {
    const at = issue.updatedAt.getTime();
    latest = latest === null ? at : Math.max(latest, at);
  }
  return { open: false, closedAt: latest === null ? null : new Date(latest) };
}

/**
 * Whether the dispute and issue history of an order still keeps it from
 * being wiped. Orders with no dispute or issue are never held here.
 */
export function isHeldByDisputeRetention(
  order: Parameters<typeof customOrderCaseClosedAt>[0],
  now: Date,
): boolean {
  const { open, closedAt } = customOrderCaseClosedAt(order);
  if (open) return true;
  if (!closedAt) return false;
  return closedAt.getTime() > disputedOrderRetentionCutoff(now).getTime();
}

/**
 * The database filter for the same rule: no active dispute, and every
 * dispute and issue closed on or before the 5-year cutoff.
 */
export function disputeRetentionWhere(
  now: Date,
): Pick<Prisma.CustomOrderWhereInput, 'issues' | 'disputes'> {
  const cutoff = disputedOrderRetentionCutoff(now);
  return {
    issues: { none: { updatedAt: { gt: cutoff } } },
    disputes: {
      none: {
        OR: [
          { status: { in: [...ACTIVE_DISPUTE_STATUSES] } },
          { resolvedAt: { gt: cutoff } },
          { resolvedAt: null, updatedAt: { gt: cutoff } },
        ],
      },
    },
  };
}
