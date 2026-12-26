import { ForbiddenException } from '@nestjs/common';
import { LEGAL_VERSION } from '../legal/legal.constants';
import { SubscriptionsService } from './subscriptions.service';
import { SUBSCRIPTION_TEST_ACCOUNT_REFUSAL } from './subscription-payment-gate';

jest.mock('src/auth/access/billing-action-authority', () => ({
  requireBillingAction: jest.fn(() => ({ serverState: 'approved' })),
}));
jest.mock('src/auth/access/transactional-enforcement', () => ({
  withSecurityTransaction: jest.fn((prisma: any, work: any) =>
    prisma.$transaction(work),
  ),
  assertMandatoryAdaptiveScope: jest.fn(),
}));
jest.mock('./subscription-authorization.crypto', () => ({
  subscriptionAuthorizationStorageReady: () => true,
  encryptSubscriptionAuthorization: (text: string) => text,
  decryptSubscriptionAuthorization: (text: string) => text,
}));
jest.mock('./subscription-quotes', () => ({
  ...jest.requireActual('./subscription-quotes'),
  subscriptionDatabaseNow: jest.fn(async () => new Date()),
  subscriptionQuoteApprovalState: jest.fn(async () => 'approved'),
  consumeSubscriptionQuote: jest.fn(),
  loadHeldSubscriptionQuote: jest.fn(async () => ({
    record: { id: 'quote-one' },
    billing: {
      kind: 'INITIAL',
      amountNgn: 30000,
      targetMonthlyPriceNgn: 30000,
      effectiveAt: new Date(),
      periodEnd: new Date(Date.now() + 30 * 86_400_000),
      current: null,
    },
  })),
}));

import { consumeSubscriptionQuote } from './subscription-quotes';

describe('SubscriptionsService checkout on the test site', () => {
  const initialEnvironment = process.env;
  let prisma: any;
  let paystack: any;
  let service: SubscriptionsService;

  beforeEach(() => {
    process.env = {
      ...initialEnvironment,
      PAYSTACK_DEPLOYMENT: 'sit',
      PAYSTACK_MERCHANT_ID: 'fixture-merchant',
      PAYSTACK_SECRET_KEY: `sk_test_${'a'.repeat(32)}`,
      PAYSTACK_EXECUTION_SUSPENDED: 'false',
      PAYSTACK_INITIALIZE_ENABLED: 'true',
      PAYSTACK_SANDBOX_ACTOR_IDS: 'someone-else',
    };
    prisma = {
      $transaction: jest.fn((work) => work(prisma)),
      $executeRaw: jest.fn(),
      brand: {
        findUnique: jest
          .fn()
          .mockResolvedValue({ verificationStatus: 'APPROVED' }),
      },
      user: {
        findUnique: jest.fn().mockResolvedValue({ email: 'owner@example.com' }),
      },
      brandSubscription: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn(async ({ data }) => ({ id: 'sub-new', ...data })),
      },
      brandSubscriptionInvoice: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn(async ({ data }) => ({ id: 'invoice-new', ...data })),
      },
      brandSubscriptionCheckoutCommand: {
        create: jest.fn(),
        findFirst: jest.fn(),
      },
      subscriptionTier: {
        findUniqueOrThrow: jest
          .fn()
          .mockResolvedValue({ key: 'ARU', monthlyPriceNgn: 30000 }),
      },
    };
    paystack = { initialize: jest.fn(), charge: jest.fn(), verify: jest.fn() };
    service = new SubscriptionsService(
      prisma,
      {
        assertBrandOwnerAndResolve: jest
          .fn()
          .mockResolvedValue({ brandId: 'brand-one' }),
      } as any,
      { recordAcceptedDocuments: jest.fn() } as any,
      paystack,
    );
  });
  afterEach(() => {
    process.env = initialEnvironment;
  });

  it('refuses an owner outside the test list before any payment is admitted', async () => {
    const attempt = service.checkout('owner-not-on-list', 'brand-one', {
      tierKey: 'ARU',
      quoteId: 'quote-one',
      expectedAmountNgn: 30000,
      recurringConsent: true,
      legalVersion: LEGAL_VERSION,
    } as any);

    await expect(attempt).rejects.toBeInstanceOf(ForbiddenException);
    await attempt.catch((error: ForbiddenException) =>
      expect(error.getResponse()).toEqual({
        code: 'PAYSTACK_SANDBOX_SUBJECT_NOT_ALLOWED',
        message: SUBSCRIPTION_TEST_ACCOUNT_REFUSAL.message,
      }),
    );
    expect(
      prisma.brandSubscriptionCheckoutCommand.create,
    ).not.toHaveBeenCalled();
    expect(consumeSubscriptionQuote).not.toHaveBeenCalled();
    expect(paystack.initialize).not.toHaveBeenCalled();
  });
});
