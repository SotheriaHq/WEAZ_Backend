import { ForbiddenException } from '@nestjs/common';
import { SubscriptionCheckoutCommands } from './subscription-checkout-command';
import {
  assertSubscriptionPaymentAdmitted,
  SUBSCRIPTION_PAYMENTS_PAUSED_REFUSAL,
  SUBSCRIPTION_TEST_ACCOUNT_REFUSAL,
} from './subscription-payment-gate';

jest.mock('./subscription-authorization.crypto', () => ({
  decryptSubscriptionAuthorization: (text: string) => text,
  encryptSubscriptionAuthorization: (text: string) => text,
}));
jest.mock('./subscription-invoice-query', () => ({
  loadSubscriptionVerificationInvoice: jest.fn(),
}));
jest.mock('./subscription-quotes', () => ({
  subscriptionDatabaseNow: jest.fn(async () => new Date()),
}));

import { loadSubscriptionVerificationInvoice } from './subscription-invoice-query';

const merchant = 'fixture-merchant';
const owner = 'owner-not-on-list';
const reference = 'wzsub-fixture';
const sitEnvironment = {
  PAYSTACK_DEPLOYMENT: 'sit',
  PAYSTACK_MERCHANT_ID: merchant,
  PAYSTACK_SECRET_KEY: `sk_test_${'a'.repeat(32)}`,
  PAYSTACK_EXECUTION_SUSPENDED: 'false',
  PAYSTACK_INITIALIZE_ENABLED: 'true',
  PAYSTACK_SANDBOX_ACTOR_IDS: 'someone-else',
};

describe('subscription payment gate', () => {
  const initialEnvironment = process.env;
  const origin = { paystackMerchantId: merchant, paystackEnvironment: 'test' };
  beforeEach(() => {
    process.env = { ...initialEnvironment, ...sitEnvironment };
  });
  afterEach(() => {
    process.env = initialEnvironment;
  });

  it('refuses a brand owner who is not on the test list before anything is created', () => {
    let error: unknown;
    try {
      assertSubscriptionPaymentAdmitted(origin, owner, false);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(ForbiddenException);
    expect((error as ForbiddenException).getResponse()).toEqual({
      code: 'PAYSTACK_SANDBOX_SUBJECT_NOT_ALLOWED',
      message: SUBSCRIPTION_TEST_ACCOUNT_REFUSAL.message,
    });
    expect(SUBSCRIPTION_TEST_ACCOUNT_REFUSAL.message).toContain(
      'limited to approved test accounts',
    );
  });

  it('admits an owner on the test list when payments are enabled', () => {
    process.env.PAYSTACK_SANDBOX_ACTOR_IDS = `someone-else, ${owner.toUpperCase()}`;
    expect(() =>
      assertSubscriptionPaymentAdmitted(origin, owner, false),
    ).not.toThrow();
  });

  it('says payments are paused when execution is suspended or the origin is stale', () => {
    process.env.PAYSTACK_SANDBOX_ACTOR_IDS = owner;
    expect(() =>
      assertSubscriptionPaymentAdmitted(origin, owner, true),
    ).toThrow(SUBSCRIPTION_PAYMENTS_PAUSED_REFUSAL.message);
    process.env.PAYSTACK_EXECUTION_SUSPENDED = 'true';
    expect(() =>
      assertSubscriptionPaymentAdmitted(origin, owner, false),
    ).toThrow(SUBSCRIPTION_PAYMENTS_PAUSED_REFUSAL.message);
    process.env.PAYSTACK_EXECUTION_SUSPENDED = 'false';
    expect(() =>
      assertSubscriptionPaymentAdmitted(
        { paystackMerchantId: 'old-merchant', paystackEnvironment: 'test' },
        owner,
        false,
      ),
    ).toThrow(SUBSCRIPTION_PAYMENTS_PAUSED_REFUSAL.message);
  });
});

describe('SubscriptionCheckoutCommands pre-dispatch refusal', () => {
  const initialEnvironment = process.env;
  let prisma: any;
  let provider: any;
  let verify: jest.Mock;
  let command: any;
  let invoice: any;

  const commands = () =>
    new SubscriptionCheckoutCommands(prisma, provider, verify, jest.fn());

  beforeEach(() => {
    process.env = { ...initialEnvironment, ...sitEnvironment };
    command = {
      id: '00000000-0000-4000-8000-000000000001',
      invoiceId: 'invoice-one',
      reference,
      state: 'READY',
      dispatchedAt: null,
      commandCiphertext: '',
    };
    command.commandCiphertext = JSON.stringify({
      version: 1,
      invoiceId: 'invoice-one',
      brandId: 'brand-one',
      actorId: owner,
      amountKobo: 3_000_000,
      currency: 'NGN',
      reference,
      email: 'owner@example.com',
      callbackUrl: null,
      savedCardId: null,
      authorizationCode: null,
      savedCardVersion: null,
      priorReferences: [reference],
      submittedReferences: [],
    });
    invoice = {
      id: 'invoice-one',
      status: 'HOSTED_INITIALIZING',
      amount: 30000,
      currency: 'NGN',
      hostedReference: reference,
      authorizationUrl: null,
      providerAccessCode: null,
      periodStart: new Date('2026-12-26T00:00:00Z'),
      periodEnd: new Date(Date.now() + 86_400_000),
      paystackMerchantId: merchant,
      paystackEnvironment: 'test',
      subscription: { brandId: 'brand-one', providerCustomerEmail: null },
    };
    (loadSubscriptionVerificationInvoice as jest.Mock).mockResolvedValue(
      invoice,
    );
    verify = jest.fn().mockResolvedValue('NOT_FOUND');
    provider = { initialize: jest.fn(), charge: jest.fn() };
    prisma = {
      $transaction: jest.fn((work) => work(prisma)),
      $executeRaw: jest.fn().mockResolvedValue(1),
      $queryRaw: jest.fn().mockResolvedValue([{ allowed: true }]),
      brandSubscriptionCheckoutCommand: {
        findUniqueOrThrow: jest.fn(async () => ({ ...command, invoice })),
        updateMany: jest.fn(async ({ data }) => {
          Object.assign(command, data);
          return { count: 1 };
        }),
      },
      brandSubscriptionInvoice: {
        updateMany: jest.fn(async ({ data }) => {
          Object.assign(invoice, data);
          return { count: 1 };
        }),
      },
    };
  });
  afterEach(() => {
    process.env = initialEnvironment;
  });

  it('closes a never-dispatched payment with the reason instead of leaving it uncertain', async () => {
    const result = await commands().execute(command.id);

    expect(provider.initialize).not.toHaveBeenCalled();
    expect(command.state).toBe('FAILED');
    expect(command.lastError).toBe(SUBSCRIPTION_TEST_ACCOUNT_REFUSAL.message);
    expect(command.nextAttemptAt).toBeNull();
    expect(invoice.status).toBe('FAILED');
    expect(invoice.nextAttemptAt).toBeNull();
    expect(invoice.lastError).toBe(SUBSCRIPTION_TEST_ACCOUNT_REFUSAL.message);
    expect(result).toMatchObject({ commandState: 'FAILED', status: 'FAILED' });
    expect(
      prisma.$executeRaw.mock.calls.some(([sql]: any[]) =>
        String(sql?.sql ?? sql).includes("SET state = 'DISPATCHED'"),
      ),
    ).toBe(false);
  });

  it('keeps the uncertain path for a provider failure after dispatch', async () => {
    process.env.PAYSTACK_SANDBOX_ACTOR_IDS = owner;
    provider.initialize.mockImplementation(async () => {
      command.dispatchedAt = new Date();
      throw new Error('provider timeout');
    });

    await commands().execute(command.id);

    expect(provider.initialize).toHaveBeenCalledTimes(1);
    expect(command.state).toBe('WAITING');
    expect(command.lastError).toContain('Payment response is uncertain');
    expect(invoice.status).toBe('ACTION_REQUIRED');
  });
});
