import { BadRequestException } from '@nestjs/common';
import { CustomOrderIssueType, CustomOrderStatus } from '@prisma/client';
import { ACTIVE_DISPUTE_STATUSES } from './custom-order-dispute-resolution.policy';

export const DISPUTE_POLICY = {
  productionGraceHours: 24,
  deliveryGraceHours: 0,
  reDisputeCooldownHours: 48,
} as const;

export const DELAY_CLASS_ISSUE_TYPES: ReadonlySet<CustomOrderIssueType> = new Set([
  CustomOrderIssueType.UNREASONABLE_DELAY,
  CustomOrderIssueType.NON_DELIVERY,
]);

export function isDelayClassIssue(issueType: CustomOrderIssueType): boolean {
  return DELAY_CLASS_ISSUE_TYPES.has(issueType);
}

const PRE_DELIVERY_STATUSES: ReadonlySet<CustomOrderStatus> = new Set([
  CustomOrderStatus.ACCEPTED,
  CustomOrderStatus.IN_PRODUCTION,
  CustomOrderStatus.READY_FOR_DISPATCH,
  CustomOrderStatus.IN_TRANSIT,
]);

export type DelayEligibility = {
  eligible: boolean;
  basis: 'PRODUCTION' | 'DELIVERY' | null;
  availableAt: Date | null;
  reason:
    | 'ELIGIBLE'
    | 'NOT_LATE_YET'
    | 'WITHIN_GRACE'
    | 'NO_PROMISE_RECORDED'
    | 'NOT_A_LIVE_ORDER'
    | 'ALREADY_DISPUTED';
};

const hoursToMs = (hours: number) => hours * 60 * 60 * 1000;

export function resolveDelayEligibility(params: {
  status: CustomOrderStatus;
  promisedProductionAt?: Date | null;
  promisedDeliveryAt?: Date | null;
  currentProgressStage?: string | null;
  hasOpenDispute: boolean;
  now?: Date;
}): DelayEligibility {
  const now = params.now ?? new Date();

  if (params.hasOpenDispute) {
    return { eligible: false, basis: null, availableAt: null, reason: 'ALREADY_DISPUTED' };
  }
  if (!PRE_DELIVERY_STATUSES.has(params.status)) {
    return { eligible: false, basis: null, availableAt: null, reason: 'NOT_A_LIVE_ORDER' };
  }

  const deliveryDue = params.promisedDeliveryAt
    ? new Date(
        params.promisedDeliveryAt.getTime() +
          hoursToMs(DISPUTE_POLICY.deliveryGraceHours),
      )
    : null;
  if (deliveryDue && now.getTime() >= deliveryDue.getTime()) {
    return { eligible: true, basis: 'DELIVERY', availableAt: null, reason: 'ELIGIBLE' };
  }

  const productionDue = params.promisedProductionAt
    ? new Date(
        params.promisedProductionAt.getTime() +
          hoursToMs(DISPUTE_POLICY.productionGraceHours),
      )
    : null;
  if (productionDue) {
    const productionDone =
      params.status === CustomOrderStatus.READY_FOR_DISPATCH ||
      params.status === CustomOrderStatus.IN_TRANSIT;
    if (!productionDone && now.getTime() >= productionDue.getTime()) {
      return { eligible: true, basis: 'PRODUCTION', availableAt: null, reason: 'ELIGIBLE' };
    }
    if (!productionDone && params.promisedProductionAt && now >= params.promisedProductionAt) {
      return {
        eligible: false,
        basis: 'PRODUCTION',
        availableAt: productionDue,
        reason: 'WITHIN_GRACE',
      };
    }
  }

  if (!deliveryDue && !productionDue) {
    return {
      eligible: false,
      basis: null,
      availableAt: null,
      reason: 'NO_PROMISE_RECORDED',
    };
  }

  return {
    eligible: false,
    basis: null,
    availableAt: deliveryDue ?? productionDue,
    reason: 'NOT_LATE_YET',
  };
}

export function assertDisputeEvidence(params: {
  issueType: CustomOrderIssueType;
  photoCount: number;
}): void {
  if (isDelayClassIssue(params.issueType)) return;
  if (params.photoCount === 0) {
    throw new BadRequestException('Dispute evidence must include at least one photo');
  }
}

export const DISPUTE_RESPONSE_CANNOT_MOVE_DATES = true as const;

export const OPEN_DISPUTE_STATUSES = Object.freeze([...ACTIVE_DISPUTE_STATUSES]);
