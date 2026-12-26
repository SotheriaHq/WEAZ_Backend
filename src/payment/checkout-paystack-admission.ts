import { ForbiddenException, ServiceUnavailableException } from '@nestjs/common';
import { isPaystackSandbox, paystackMerchant, sandboxActorAllowed } from 'src/common/utils/paystack-secret';

export type CheckoutPaystackDenial =
  | 'DEPLOYMENT_NOT_SANDBOX'
  | 'EXECUTION_SUSPENDED'
  | 'INITIALIZE_DISABLED'
  | 'MERCHANT_UNAVAILABLE'
  | 'SAVED_CHARGE_DISABLED'
  | 'ACTOR_NOT_ADMITTED';

/** Admission only; no session, reservation, provider request or credential output. */
export function checkoutPaystackAdmissionDenial(
  buyerId: string,
  usesSavedCard: boolean,
  env: NodeJS.ProcessEnv = process.env,
): CheckoutPaystackDenial | null {
  if (!isPaystackSandbox(env)) return 'DEPLOYMENT_NOT_SANDBOX';
  if (env.PAYSTACK_EXECUTION_SUSPENDED !== 'false') return 'EXECUTION_SUSPENDED';
  if (env.PAYSTACK_INITIALIZE_ENABLED !== 'true') return 'INITIALIZE_DISABLED';
  try {
    paystackMerchant(env);
  } catch {
    return 'MERCHANT_UNAVAILABLE';
  }
  if (usesSavedCard && env.PAYSTACK_SAVED_CHARGE_ENABLED !== 'true') return 'SAVED_CHARGE_DISABLED';
  if (!sandboxActorAllowed(buyerId, env)) return 'ACTOR_NOT_ADMITTED';
  return null;
}

/** Keep operator-only reason separate from the stable shopper response. */
export function enforceCheckoutPaystackAdmission(
  buyerId: string,
  usesSavedCard: boolean,
  onDenied: (reason: CheckoutPaystackDenial) => void,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const denial = checkoutPaystackAdmissionDenial(buyerId, usesSavedCard, env);
  if (!denial) return;
  onDenied(denial);
  if (denial === 'ACTOR_NOT_ADMITTED') {
    throw new ForbiddenException({
      code: 'CHECKOUT_TEST_ACCOUNT_NOT_ALLOWED',
      message: 'This test account is not enabled for payment. Check Payment History and contact support before retrying.',
    });
  }
  throw new ServiceUnavailableException({
    code: 'CHECKOUT_PAYMENT_UNAVAILABLE',
    message: 'Secure card payment is temporarily unavailable. Check Payment History before retrying.',
  });
}
