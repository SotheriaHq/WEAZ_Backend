import { ForbiddenException, ServiceUnavailableException } from '@nestjs/common';
import { checkoutPaystackAdmissionDenial, enforceCheckoutPaystackAdmission } from './checkout-paystack-admission';

const env = {
  PAYSTACK_DEPLOYMENT: 'sit',
  PAYSTACK_EXECUTION_SUSPENDED: 'false',
  PAYSTACK_INITIALIZE_ENABLED: 'true',
  PAYSTACK_SAVED_CHARGE_ENABLED: 'true',
  PAYSTACK_MERCHANT_ID: 'fixture-merchant',
  PAYSTACK_SECRET_KEY: ['sk', 'test', 'a'.repeat(40)].join('_'),
  PAYSTACK_SANDBOX_ACTOR_IDS: 'fixture-buyer',
};

describe('Paystack checkout admission', () => {
  it.each([
    [{ PAYSTACK_DEPLOYMENT: 'production' }, 'DEPLOYMENT_NOT_SANDBOX'],
    [{ PAYSTACK_EXECUTION_SUSPENDED: undefined }, 'EXECUTION_SUSPENDED'],
    [{ PAYSTACK_INITIALIZE_ENABLED: 'false' }, 'INITIALIZE_DISABLED'],
    [{ PAYSTACK_MERCHANT_ID: undefined }, 'MERCHANT_UNAVAILABLE'],
    [{ PAYSTACK_SECRET_KEY: undefined }, 'MERCHANT_UNAVAILABLE'],
    [{ PAYSTACK_SAVED_CHARGE_ENABLED: 'false' }, 'SAVED_CHARGE_DISABLED'],
    [{ PAYSTACK_SANDBOX_ACTOR_IDS: 'another-buyer' }, 'ACTOR_NOT_ADMITTED'],
  ])('fails closed with a stable public error and sanitized reason: %s', (patch, reason) => {
    const onDenied = jest.fn();
    expect(checkoutPaystackAdmissionDenial('fixture-buyer', true, { ...env, ...patch })).toBe(reason);
    try {
      enforceCheckoutPaystackAdmission('fixture-buyer', true, onDenied, { ...env, ...patch });
      throw new Error('expected denial');
    } catch (error) {
      const actorDenied = reason === 'ACTOR_NOT_ADMITTED';
      expect(error).toBeInstanceOf(actorDenied ? ForbiddenException : ServiceUnavailableException);
      expect((error as ServiceUnavailableException).getResponse()).toEqual(actorDenied ? {
        code: 'CHECKOUT_TEST_ACCOUNT_NOT_ALLOWED',
        message: 'This test account is not enabled for payment. Check Payment History and contact support before retrying.',
      } : {
        code: 'CHECKOUT_PAYMENT_UNAVAILABLE',
        message: 'Secure card payment is temporarily unavailable. Check Payment History before retrying.',
      });
    }
    expect(onDenied).toHaveBeenCalledWith(reason);
  });

  it('allows exact admitted hosted checkout without enabling saved-card payment', () => {
    const onDenied = jest.fn();
    const hostedOnly = { ...env, PAYSTACK_SAVED_CHARGE_ENABLED: 'false' };
    expect(checkoutPaystackAdmissionDenial('fixture-buyer', false, hostedOnly)).toBeNull();
    expect(() => enforceCheckoutPaystackAdmission('fixture-buyer', false, onDenied, hostedOnly)).not.toThrow();
    expect(onDenied).not.toHaveBeenCalled();
  });
});
