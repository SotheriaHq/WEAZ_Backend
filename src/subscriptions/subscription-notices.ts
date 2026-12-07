import {
  FREE_PLAN_CAPACITY,
  SUBSCRIPTION_TIERS,
} from '../custom-orders/queue/subscription-queue.policy';


export type BillingNotice = { heading: string; message: string };

const DAY_MS = 86_400_000;

export const PLAN_ENDING_WINDOWS_DAYS = [7, 3, 1] as const;
export const RECOVERY_WINDOWS_DAYS = [3, 1] as const;
export const DOWNGRADE_WINDOWS_DAYS = [3, 1] as const;

export function planCopy(tierKey: string | null | undefined): {
  name: string;
  active: number | null;
  activeLabel: string;
  canUpgrade: boolean;
} {
  const index = SUBSCRIPTION_TIERS.findIndex((entry) => entry.key === tierKey);
  const tier = index === -1 ? undefined : SUBSCRIPTION_TIERS[index];
  if (!tier) {
    return {
      name: 'paid',
      active: null,
      activeLabel: 'more active orders',
      canUpgrade: false,
    };
  }
  return {
    name: tier.name,
    active: tier.maxActive,
    canUpgrade: index < SUBSCRIPTION_TIERS.length - 1,
    activeLabel:
      tier.maxActive === null
        ? 'unlimited active orders'
        : `${tier.maxActive} active custom orders at a time`,
  };
}

export function lagosDate(date: Date): string {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Africa/Lagos',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  }).format(date);
}

export function daysUntil(end: Date, now: Date): number {
  return Math.max(1, Math.ceil((end.getTime() - now.getTime()) / DAY_MS));
}

export function reminderWindow(
  daysLeft: number,
  windows: readonly number[],
): number | null {
  const sorted = [...windows].sort((a, b) => a - b);
  return sorted.find((window) => daysLeft <= window) ?? null;
}

const FREE_PLAN_LINE = `the free plan: ${FREE_PLAN_CAPACITY.maxActive} active custom order at a time. Orders already active continue, and orders waiting keep their place and move up one at a time`;

function whenLeft(daysLeft: number): string {
  return daysLeft <= 1 ? 'within a day' : `in ${daysLeft} days`;
}


export function renewalCancelledNotice(
  tierKey: string | null | undefined,
  periodEnd: Date,
): BillingNotice {
  const plan = planCopy(tierKey);
  return {
    heading: 'Subscription renewal cancelled',
    message: `Future renewals are cancelled. Your ${plan.name} plan stays in place until ${lagosDate(periodEnd)} (Lagos time); after that your brand moves to ${FREE_PLAN_LINE}. You can subscribe again in Billing & subscriptions once it ends${plan.canUpgrade ? ', or move to a bigger plan before then' : ''}.`,
  };
}

export function planEndingReminder(
  tierKey: string | null | undefined,
  periodEnd: Date,
  now: Date,
): BillingNotice {
  const plan = planCopy(tierKey);
  const daysLeft = daysUntil(periodEnd, now);
  return {
    heading: `Your ${plan.name} plan ends ${whenLeft(daysLeft)}`,
    message: `Your ${plan.name} plan ends on ${lagosDate(periodEnd)} (Lagos time) because renewal is cancelled. After that your brand moves to ${FREE_PLAN_LINE}. To get ${plan.activeLabel} back, subscribe again in Billing & subscriptions when it ends${plan.canUpgrade ? ', or move to a bigger plan now' : ''}.`,
  };
}

export function renewalFailedNotice(
  tierKey: string | null | undefined,
  recoveryUntil: Date,
): BillingNotice {
  const plan = planCopy(tierKey);
  return {
    heading: 'Your plan renewal didn’t go through',
    message: `Your ${plan.name} renewal didn’t go through, so until it is recovered your brand is on ${FREE_PLAN_LINE}. Recover the renewal by ${lagosDate(recoveryUntil)} (Lagos time) at your current price to get ${plan.activeLabel} back — check your card in Billing & subscriptions.`,
  };
}

export function recoveryReminder(
  tierKey: string | null | undefined,
  recoveryUntil: Date,
  now: Date,
): BillingNotice {
  const plan = planCopy(tierKey);
  const daysLeft = daysUntil(recoveryUntil, now);
  return {
    heading: `Recover your ${plan.name} plan ${whenLeft(daysLeft)}`,
    message: `Your ${plan.name} renewal still hasn’t gone through. Recover it by ${lagosDate(recoveryUntil)} (Lagos time) at your current price; after that a new subscription uses current pricing, and until then your brand stays on ${FREE_PLAN_LINE}. Update your card in Billing & subscriptions.`,
  };
}

export function planEndedNotice(
  tierKey: string | null | undefined,
): BillingNotice {
  const plan = planCopy(tierKey);
  return {
    heading: 'Your brand is now on the free plan',
    message: `Your ${plan.name} plan has ended, so your brand is now on ${FREE_PLAN_LINE}. Subscribe again in Billing & subscriptions to get ${plan.activeLabel} back.`,
  };
}

export function downgradeReminder(
  fromTierKey: string | null | undefined,
  toTierKey: string | null | undefined,
  changesAt: Date,
  now: Date,
): BillingNotice {
  const from = planCopy(fromTierKey);
  const to = planCopy(toTierKey);
  const daysLeft = daysUntil(changesAt, now);
  return {
    heading: `Your plan changes to ${to.name} ${whenLeft(daysLeft)}`,
    message: `On ${lagosDate(changesAt)} (Lagos time) your plan changes from ${from.name} to ${to.name}: ${to.activeLabel}. Orders already active continue, and extra waiting orders move up as seats free. Review your plan in Billing & subscriptions.`,
  };
}
