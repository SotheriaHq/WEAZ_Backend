import { BadRequestException, ForbiddenException } from '@nestjs/common';
import {
  CustomOrderDisputeResolution,
  CustomOrderDisputeStatus,
  CustomOrderIssueType,
  CustomOrderStatus,
  CustomOrderProgressStage,
  DisputeConsentParty,
} from '@prisma/client';

import type { Prisma } from '@prisma/client';
import { addBusinessDays } from '../common/business-days';
import { EXTENSION_POLICY } from './custom-order-extension.policy';

export function statusAfterPartialRefund(order: { status: CustomOrderStatus; lane: string | null; deliveredAt: Date | null; currentProgressStage: CustomOrderProgressStage | null }): CustomOrderStatus {
  if (!['DISPUTED', 'DELIVERY_ISSUE_REPORTED'].includes(order.status)) return order.status;
  if (order.lane === 'IN_DELIVERY') return order.deliveredAt ? CustomOrderStatus.DELIVERED_PENDING_BUYER_CONFIRMATION : CustomOrderStatus.IN_TRANSIT;
  if (order.lane === 'ACTIVE') {
    if (order.currentProgressStage === 'READY_FOR_DELIVERY') return CustomOrderStatus.READY_FOR_DISPATCH;
    return order.currentProgressStage && !['ORDER_PLACED', 'ORDER_RECEIVED'].includes(order.currentProgressStage) ? CustomOrderStatus.IN_PRODUCTION : CustomOrderStatus.ACCEPTED;
  }
  throw new BadRequestException('CUSTOM_ORDER_FULFILMENT_STAGE_REQUIRES_RECONCILIATION');
}

export const DISPUTE_CLAIM_POLICY = {
  claimWithinHours: 5,
  escalationRepeatHours: 4,
  consentWithinHours: 48,
  staleClaimHours: 48,
  brandRespondWithinHours: 24,
} as const;

export const ACTIVE_DISPUTE_STATUSES: ReadonlySet<CustomOrderDisputeStatus> =
  new Set([
    CustomOrderDisputeStatus.OPEN,
    CustomOrderDisputeStatus.BRAND_RESPONDED,
    CustomOrderDisputeStatus.ADMIN_REVIEW,
    CustomOrderDisputeStatus.AWAITING_PARTY_CONSENT,
  ]);

const DELAY_CLASS: ReadonlySet<CustomOrderIssueType> = new Set([
  CustomOrderIssueType.UNREASONABLE_DELAY,
  CustomOrderIssueType.NON_DELIVERY,
]);

const CONSENT_REQUIRED: Partial<
  Record<CustomOrderDisputeResolution, DisputeConsentParty>
> = {
  [CustomOrderDisputeResolution.MEDIATED_EXTENSION]: DisputeConsentParty.BUYER,
  [CustomOrderDisputeResolution.REMAKE]: DisputeConsentParty.BOTH,
};

export function consentPartyFor(
  resolution: CustomOrderDisputeResolution,
): DisputeConsentParty | null {
  return CONSENT_REQUIRED[resolution] ?? null;
}

export const MONEY_MOVING_RESOLUTIONS: ReadonlySet<CustomOrderDisputeResolution> =
  new Set([
    CustomOrderDisputeResolution.FULL_REFUND,
    CustomOrderDisputeResolution.PARTIAL_REFUND,
    CustomOrderDisputeResolution.CANCEL_AND_REFUND,
  ]);

export interface ResolutionOption {
  resolution: CustomOrderDisputeResolution;
  label: string;
  consentFrom: DisputeConsentParty | null;
  movesMoney: boolean;
  blockedReason?: string;
}

export interface ResolutionContext {
  reasonType: CustomOrderIssueType;
  approvedExtensionCount: number;
  totalExtensionDaysGranted: number;
  isRushOrder: boolean;
  hasBeenDelivered: boolean;
}

export function resolutionOptionsFor(
  context: ResolutionContext,
): ResolutionOption[] {
  const options: ResolutionOption[] = [];
  const isDelay = DELAY_CLASS.has(context.reasonType);

  const describe = (
    resolution: CustomOrderDisputeResolution,
    label: string,
    blockedReason?: string,
  ): ResolutionOption => ({
    resolution,
    label,
    consentFrom: consentPartyFor(resolution),
    movesMoney: MONEY_MOVING_RESOLUTIONS.has(resolution),
    ...(blockedReason ? { blockedReason } : {}),
  });

  if (isDelay) {
    let blocked: string | undefined;
    if (context.isRushOrder) {
      blocked =
        'This shopper paid a rush fee. Rush orders are never extended, including by agreement.';
    } else if (context.hasBeenDelivered) {
      blocked = 'The order has already been delivered, so more time resolves nothing.';
    } else if (
      context.approvedExtensionCount >= EXTENSION_POLICY.maxApprovedExtensions
    ) {
      blocked = `This order has already used its ${EXTENSION_POLICY.maxApprovedExtensions} approved extensions.`;
    } else if (
      context.totalExtensionDaysGranted >= EXTENSION_POLICY.maxTotalDays
    ) {
      blocked = `This order has used all ${EXTENSION_POLICY.maxTotalDays} days of extension it is allowed.`;
    }
    options.push(
      describe(
        CustomOrderDisputeResolution.MEDIATED_EXTENSION,
        'Shopper agrees to more time',
        blocked,
      ),
    );
  }

  options.push(
    describe(CustomOrderDisputeResolution.CANCEL_AND_REFUND, 'Cancel the order and refund in full'),
    describe(CustomOrderDisputeResolution.PARTIAL_REFUND, 'Compensate the shopper, order continues'),
  );

  if (!isDelay) {
    options.push(describe(CustomOrderDisputeResolution.REMAKE, 'Brand remakes the piece'));
  }

  options.push(
    describe(
      CustomOrderDisputeResolution.UPHOLD_BRAND,
      isDelay ? 'Delay was reasonable — order continues' : 'No fault found — order continues',
    ),
    describe(CustomOrderDisputeResolution.NO_ACTION, 'Close with no action'),
  );

  return options;
}

export function remainingExtensionDays(context: ResolutionContext): number {
  return Math.max(
    0,
    Math.min(
      EXTENSION_POLICY.maxDaysPerRequest,
      EXTENSION_POLICY.maxTotalDays - context.totalExtensionDaysGranted,
    ),
  );
}

export function assertResolutionAllowed(params: {
  resolution: CustomOrderDisputeResolution;
  context: ResolutionContext;
  extraDays?: number | null;
  refundAmount?: number | null;
}): void {
  const option = resolutionOptionsFor(params.context).find(
    (entry) => entry.resolution === params.resolution,
  );
  if (!option) {
    throw new BadRequestException('CUSTOM_ORDER_DISPUTE_RESOLUTION_NOT_AVAILABLE');
  }
  if (option.blockedReason) {
    throw new BadRequestException({
      code: 'CUSTOM_ORDER_DISPUTE_RESOLUTION_BLOCKED',
      message: option.blockedReason,
    });
  }

  if (params.resolution === CustomOrderDisputeResolution.MEDIATED_EXTENSION) {
    const days = params.extraDays ?? 0;
    if (!Number.isInteger(days) || days <= 0) {
      throw new BadRequestException('CUSTOM_ORDER_EXTENSION_INVALID_DAYS');
    }
    const allowance = remainingExtensionDays(params.context);
    if (days > allowance) {
      throw new BadRequestException({
        code: 'CUSTOM_ORDER_EXTENSION_EXCEEDS_REMAINING_DAYS',
        message: `At most ${allowance} more day(s) can be agreed on this order.`,
      });
    }
  }

  if (params.resolution === CustomOrderDisputeResolution.PARTIAL_REFUND) {
    const amount = params.refundAmount ?? 0;
    if (!(amount > 0)) {
      throw new BadRequestException('CUSTOM_ORDER_DISPUTE_REFUND_AMOUNT_REQUIRED');
    }
  }
}


export interface DisputeOwnershipState {
  status: CustomOrderDisputeStatus;
  claimedByAdminId: string | null;
  handoverToAdminId: string | null;
  handoverRequestedAt: Date | null;
}

export function assertClaimAllowed(
  dispute: DisputeOwnershipState,
  adminId: string,
): void {
  if (!ACTIVE_DISPUTE_STATUSES.has(dispute.status)) {
    throw new BadRequestException('CUSTOM_ORDER_DISPUTE_NOT_ACTIVE');
  }
  if (dispute.claimedByAdminId === adminId) {
    throw new BadRequestException('CUSTOM_ORDER_DISPUTE_ALREADY_YOURS');
  }
  if (dispute.claimedByAdminId) {
    throw new ForbiddenException('CUSTOM_ORDER_DISPUTE_CLAIMED_BY_ANOTHER_ADMIN');
  }
}

export function assertHandoverRequestAllowed(
  dispute: DisputeOwnershipState,
  adminId: string,
  successorAdminId: string,
): void {
  if (dispute.claimedByAdminId !== adminId) {
    throw new ForbiddenException('CUSTOM_ORDER_DISPUTE_NOT_YOURS');
  }
  if (successorAdminId === adminId) {
    throw new BadRequestException('CUSTOM_ORDER_DISPUTE_HANDOVER_TO_SELF');
  }
  if (dispute.handoverRequestedAt && !dispute.handoverToAdminId) {
    throw new BadRequestException('CUSTOM_ORDER_DISPUTE_HANDOVER_ALREADY_PENDING');
  }
  if (!ACTIVE_DISPUTE_STATUSES.has(dispute.status)) {
    throw new BadRequestException('CUSTOM_ORDER_DISPUTE_NOT_ACTIVE');
  }
}

export function assertHandoverDecisionAllowed(
  dispute: DisputeOwnershipState,
  approverAdminId: string,
): void {
  if (!dispute.handoverRequestedAt || !dispute.handoverToAdminId) {
    throw new BadRequestException('CUSTOM_ORDER_DISPUTE_NO_PENDING_HANDOVER');
  }
  if (dispute.claimedByAdminId === approverAdminId) {
    throw new ForbiddenException('CUSTOM_ORDER_DISPUTE_HANDOVER_SELF_APPROVAL');
  }
}

export function assertOwnedBy(
  dispute: DisputeOwnershipState,
  adminId: string,
): void {
  if (!dispute.claimedByAdminId) {
    throw new BadRequestException('CUSTOM_ORDER_DISPUTE_UNCLAIMED');
  }
  if (dispute.claimedByAdminId !== adminId) {
    throw new ForbiddenException('CUSTOM_ORDER_DISPUTE_NOT_YOURS');
  }
}

export function resolveClaimDueAt(openedAt: Date): Date {
  return new Date(
    openedAt.getTime() + DISPUTE_CLAIM_POLICY.claimWithinHours * 60 * 60 * 1000,
  );
}

/**
 * Once an admin claims a dispute, ARU decides it within this many business
 * days (Monday to Friday, Africa/Lagos). After that the dispute is overdue.
 */
export const DISPUTE_DECISION_POLICY = {
  decideWithinBusinessDays: 7,
} as const;

export function resolveDecisionDueAt(claimedAt: Date): Date {
  return addBusinessDays(
    claimedAt,
    DISPUTE_DECISION_POLICY.decideWithinBusinessDays,
  );
}

/**
 * The decision due date of a dispute: the stored date, set at the first
 * claim, or for disputes claimed before it was stored, 7 business days from
 * the claim time. Unclaimed disputes have none. A dispute that is still
 * active after the due date is overdue.
 */
export function disputeDecisionDeadline(
  dispute: {
    status: CustomOrderDisputeStatus | string;
    claimedByAdminId?: string | null;
    claimedAt?: Date | null;
    decisionDueAt?: Date | null;
  },
  now: Date,
): { decisionDueAt: Date | null; decisionOverdue: boolean } {
  const decisionDueAt =
    dispute.decisionDueAt ??
    (dispute.claimedByAdminId && dispute.claimedAt
      ? resolveDecisionDueAt(dispute.claimedAt)
      : null);
  const decisionOverdue =
    decisionDueAt !== null &&
    ACTIVE_DISPUTE_STATUSES.has(dispute.status as CustomOrderDisputeStatus) &&
    decisionDueAt.getTime() < now.getTime();
  return { decisionDueAt, decisionOverdue };
}

/**
 * Exact inverse of the existing Lagos decision deadline for legacy rows.
 * Weekend claim days can map to the same business due day; a single backwards
 * business-day cutoff would misclassify times on those days. Lagos has UTC+1
 * and no DST. Each local calendar day's due offset is constant, so intersect
 * that day's half-open claim interval with the strict due < now boundary.
 */
export function legacyDecisionOverdueClaimRanges(now: Date): Array<{ gte?: Date; lt: Date }> {
  const dayMs = 24 * 60 * 60 * 1000;
  const lagosOffsetMs = 60 * 60 * 1000;
  const currentDay = Math.floor((now.getTime() + lagosOffsetMs) / dayMs) * dayMs - lagosOffsetMs;
  // Seven business days always fit inside this conservative calendar span.
  const horizon = 7 * Math.ceil(DISPUTE_DECISION_POLICY.decideWithinBusinessDays / 5) + 2;
  const firstDay = currentDay - horizon * dayMs;
  const ranges: Array<{ gte?: Date; lt: Date }> = [{ lt: new Date(firstDay) }];
  for (let start = firstDay; start <= currentDay; start += dayMs) {
    const dueOffset = resolveDecisionDueAt(new Date(start)).getTime() - start;
    const end = Math.min(start + dayMs, now.getTime() - dueOffset);
    if (end > start) {
      ranges.push({ gte: new Date(start), lt: new Date(end) });
    }
  }
  return ranges;
}

/** One authoritative predicate for the overdue list, its total and SLA count. */
export function disputeOverdueWhere(now: Date): Prisma.CustomOrderDisputeWhereInput {
  return {
    status: { in: [...ACTIVE_DISPUTE_STATUSES] },
    OR: [
      { claimedByAdminId: null, claimDueAt: { lt: now } },
      { claimedByAdminId: { not: null }, decisionDueAt: { lt: now } },
      {
        claimedByAdminId: { not: null },
        decisionDueAt: null,
        OR: legacyDecisionOverdueClaimRanges(now).map(claimedAt => ({ claimedAt })),
      },
    ],
  };
}

export function resolveBrandRespondByAt(openedAt: Date): Date {
  return new Date(
    openedAt.getTime() +
      DISPUTE_CLAIM_POLICY.brandRespondWithinHours * 60 * 60 * 1000,
  );
}

export function resolveConsentDueAt(proposedAt: Date): Date {
  return new Date(
    proposedAt.getTime() +
      DISPUTE_CLAIM_POLICY.consentWithinHours * 60 * 60 * 1000,
  );
}

export function evaluateConsent(params: {
  consentBy: DisputeConsentParty;
  buyerConsentAt: Date | null;
  buyerDeclinedAt: Date | null;
  brandConsentAt: Date | null;
  brandDeclinedAt: Date | null;
}): 'ACCEPTED' | 'DECLINED' | 'PENDING' {
  const { consentBy } = params;
  const buyerNeeded =
    consentBy === DisputeConsentParty.BUYER || consentBy === DisputeConsentParty.BOTH;
  const brandNeeded =
    consentBy === DisputeConsentParty.BRAND || consentBy === DisputeConsentParty.BOTH;

  if (buyerNeeded && params.buyerDeclinedAt) return 'DECLINED';
  if (brandNeeded && params.brandDeclinedAt) return 'DECLINED';

  const buyerSettled = !buyerNeeded || Boolean(params.buyerConsentAt);
  const brandSettled = !brandNeeded || Boolean(params.brandConsentAt);

  return buyerSettled && brandSettled ? 'ACCEPTED' : 'PENDING';
}
