import { ForbiddenException } from '@nestjs/common';
import {
  paystackExecutionEnabled,
  paystackMerchant,
  sandboxActorAllowed,
  type PaystackOrigin,
} from 'src/common/utils/paystack-secret';

export type SubscriptionPaymentRefusal = {
  code: string;
  message: string;
};

export const SUBSCRIPTION_TEST_ACCOUNT_REFUSAL: SubscriptionPaymentRefusal = {
  code: 'PAYSTACK_SANDBOX_SUBJECT_NOT_ALLOWED',
  message:
    'Payments on this test site are limited to approved test accounts, and this account is not approved yet. No payment was started and nothing was charged.',
};

export const SUBSCRIPTION_PAYMENTS_PAUSED_REFUSAL: SubscriptionPaymentRefusal =
  {
    code: 'SUBSCRIPTION_PAYMENTS_PAUSED',
    message:
      'Subscription payments are paused on this site right now. No payment was started and nothing was charged.',
  };

/**
 * The same gates the checkout command applies before it sends anything to
 * Paystack, answered as a reason instead of a thrown error so the request can
 * be refused up front and a command that never dispatched can close cleanly.
 */
export function subscriptionPaymentRefusal(
  origin: PaystackOrigin,
  actorId: string | null | undefined,
  savedCard: boolean,
): SubscriptionPaymentRefusal | null {
  if (!sandboxActorAllowed(actorId)) return SUBSCRIPTION_TEST_ACCOUNT_REFUSAL;
  try {
    if (
      !paystackExecutionEnabled('INITIALIZE') ||
      (savedCard && !paystackExecutionEnabled('SAVED_CHARGE')) ||
      origin.paystackEnvironment !== 'test' ||
      origin.paystackMerchantId !== paystackMerchant()
    )
      return SUBSCRIPTION_PAYMENTS_PAUSED_REFUSAL;
  } catch {
    return SUBSCRIPTION_PAYMENTS_PAUSED_REFUSAL;
  }
  return null;
}

export function assertSubscriptionPaymentAdmitted(
  origin: PaystackOrigin,
  actorId: string | null | undefined,
  savedCard: boolean,
): void {
  const refusal = subscriptionPaymentRefusal(origin, actorId, savedCard);
  if (refusal) throw new ForbiddenException({ ...refusal });
}
