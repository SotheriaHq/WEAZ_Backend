import { captureStandardCheckoutSelectionV1, firstReleasedCaptureMismatch } from './released-capture-fulfillment-evidence';
import { BadRequestException, ConflictException } from '@nestjs/common';
import {
  CheckoutSessionStatus,
  CustomOrderLedgerAllocationStatus,
  CustomOrderLedgerAllocationType,
  CustomOrderStatus,
  EscrowHoldStatus,
  InventoryReservationStatus,
  PaymentMethod,
  PaymentSubjectType,
  Prisma,
} from '@prisma/client';
import { createHmac } from 'crypto';
import { PaymentService } from './payment.service';
import { validateSync } from 'class-validator';
import { UnifiedCheckoutQuoteDto } from './payment.types';
import { CUSTOM_QUEUE_DISCLOSURE_VERSION, resolveStoredQueueDisclosureVersion } from './custom-queue-disclosure';

describe('PaymentService', () => {
  let originalPaymentsMode: string | undefined;
  let originalPaystackSecretKey: string | undefined;
  let originalNodeEnv: string | undefined;
  let originalRedisUrl: string | undefined;
  let originalRedisHost: string | undefined;
  let originalRedisPort: string | undefined;
  let originalFrontendPublicCheckoutCallbackUrl: string | undefined;
  let originalWebAppUrl: string | undefined;
  let originalWebAppUseHttps: string | undefined;
  let originalPaystackCustomCardEntryEnabled: string | undefined;
  let originalPaystackCardholderNameMatchMode: string | undefined;
  let service: PaymentService;

  const initialEnvironment = process.env;
  const testSecret = 'sk_test_' + 'a'.repeat(40);
  const origin = { paystackMerchantId: 'fixture', paystackEnvironment: 'test' };
  beforeEach(() => {
    process.env = { ...initialEnvironment, PAYSTACK_DEPLOYMENT: 'test', PAYSTACK_MERCHANT_ID: 'fixture',
      PAYSTACK_SECRET_KEY: testSecret, PAYSTACK_INITIALIZE_ENABLED: 'true', PAYSTACK_SAVED_CHARGE_ENABLED: 'true',
      PAYSTACK_EXECUTION_SUSPENDED: 'false', PAYSTACK_WEBHOOK_IP_ALLOWLIST: '127.0.0.1',
      PAYSTACK_LEGACY_WEBHOOK_UNTIL: new Date(Date.now() + 60_000).toISOString() };

    originalPaymentsMode = process.env.PAYMENTS_MODE;
    originalPaystackSecretKey = process.env.PAYSTACK_SECRET_KEY;
    originalNodeEnv = process.env.NODE_ENV;
    originalRedisUrl = process.env.REDIS_URL;
    originalRedisHost = process.env.REDIS_HOST;
    originalRedisPort = process.env.REDIS_PORT;
    originalFrontendPublicCheckoutCallbackUrl =
      process.env.FRONTEND_PUBLIC_CHECKOUT_CALLBACK_URL;
    originalWebAppUrl = process.env.WEB_APP_URL;
    originalWebAppUseHttps = process.env.WEB_APP_USE_HTTPS;
    originalPaystackCustomCardEntryEnabled =
      process.env.PAYSTACK_CUSTOM_CARD_ENTRY_ENABLED;
    originalPaystackCardholderNameMatchMode =
      process.env.PAYSTACK_CARDHOLDER_NAME_MATCH_MODE;
    process.env.PAYMENTS_MODE = 'live';
    process.env.PAYSTACK_CUSTOM_CARD_ENTRY_ENABLED = 'true';
    process.env.PAYSTACK_CARDHOLDER_NAME_MATCH_MODE = 'soft';
    service = new PaymentService(
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );
  });

  afterAll(() => { process.env = initialEnvironment; });

  afterEach(() => {
    jest.restoreAllMocks();

    if (originalPaymentsMode === undefined) delete process.env.PAYMENTS_MODE;
    else process.env.PAYMENTS_MODE = originalPaymentsMode;

    if (originalPaystackSecretKey === undefined)
      delete process.env.PAYSTACK_SECRET_KEY;
    else process.env.PAYSTACK_SECRET_KEY = originalPaystackSecretKey;

    if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = originalNodeEnv;

    if (originalRedisUrl === undefined) delete process.env.REDIS_URL;
    else process.env.REDIS_URL = originalRedisUrl;

    if (originalRedisHost === undefined) delete process.env.REDIS_HOST;
    else process.env.REDIS_HOST = originalRedisHost;

    if (originalRedisPort === undefined) delete process.env.REDIS_PORT;
    else process.env.REDIS_PORT = originalRedisPort;

    if (originalFrontendPublicCheckoutCallbackUrl === undefined) {
      delete process.env.FRONTEND_PUBLIC_CHECKOUT_CALLBACK_URL;
    } else {
      process.env.FRONTEND_PUBLIC_CHECKOUT_CALLBACK_URL =
        originalFrontendPublicCheckoutCallbackUrl;
    }

    if (originalWebAppUrl === undefined) delete process.env.WEB_APP_URL;
    else process.env.WEB_APP_URL = originalWebAppUrl;

    if (originalWebAppUseHttps === undefined)
      delete process.env.WEB_APP_USE_HTTPS;
    else process.env.WEB_APP_USE_HTTPS = originalWebAppUseHttps;

    if (originalPaystackCustomCardEntryEnabled === undefined) {
      delete process.env.PAYSTACK_CUSTOM_CARD_ENTRY_ENABLED;
    } else {
      process.env.PAYSTACK_CUSTOM_CARD_ENTRY_ENABLED =
        originalPaystackCustomCardEntryEnabled;
    }

    if (originalPaystackCardholderNameMatchMode === undefined) {
      delete process.env.PAYSTACK_CARDHOLDER_NAME_MATCH_MODE;
    } else {
      process.env.PAYSTACK_CARDHOLDER_NAME_MATCH_MODE =
        originalPaystackCardholderNameMatchMode;
    }
  });

  it('accepts new-card Paystack payloads for gateway use and sanitizes stored snapshots', () => {
    const paymentData = {
      email: 'buyer@example.com',
      phone: '08030000000',
      consentAccepted: true,
      billingSameAsShipping: true,
      billingAddress: {
        firstName: 'Test',
        lastName: 'User',
        street: '10 Broad Street',
        city: 'Lagos',
        state: 'Lagos',
        country: 'Nigeria',
      },
      channel: 'CARD',
      newCardDraft: {
        cardHolderName: 'Test User',
        cardNumber: '4084 0840 8408 4081',
        expiry: '12/99',
        cvv: '408',
      },
    };

    expect(
      service.preparePaymentGatewayRequest(PaymentMethod.PAYSTACK, paymentData),
    ).toMatchObject({
      channel: 'CARD',
      newCardDraft: {
        cardHolderName: 'Test User',
        cardNumber: '4084 0840 8408 4081',
        expiry: '12/99',
        cvv: '408',
      },
    });

    expect(
      service.preparePaymentRequest(PaymentMethod.PAYSTACK, paymentData),
    ).toEqual(
      expect.objectContaining({
        email: 'buyer@example.com',
        phone: '+2348030000000',
        channel: 'CARD',
        saveNewCard: false,
        newCardDraft: {
          cardHolderName: 'Test User',
          expiry: '12/99',
          last4: '4081',
          maskedCardNumber: '************4081',
        },
      }),
    );
  });

  it('reconciles paid unified checkout attempts that still need finalization', async () => {
    const prisma = {
      paymentAttempt: {
        findMany: jest.fn().mockResolvedValue([
          { reference: 'TH-UC-1', buyerId: 'buyer_1' },
          { reference: 'TH-UC-2', buyerId: null },
        ]),
      },
    } as any;

    const target = new PaymentService(
      prisma,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );
    const finalizeSpy = jest
      .spyOn(target as any, 'finalizeUnifiedCheckoutAttempt')
      .mockResolvedValue({} as any);

    await expect(
      target.reconcilePaidUnifiedCheckoutFinalization(10),
    ).resolves.toEqual({
      scanned: 2,
      finalized: 2,
      failed: [],
    });

    expect(prisma.paymentAttempt.findMany).toHaveBeenCalledTimes(1);
    expect(finalizeSpy).toHaveBeenNthCalledWith(1, 'TH-UC-1', 'buyer_1');
    expect(finalizeSpy).toHaveBeenNthCalledWith(2, 'TH-UC-2', '');
  });

  it('accepts hosted card checkout when neither a saved card nor a local new-card draft is provided', () => {
    expect(
      service.preparePaymentRequest(PaymentMethod.PAYSTACK, {
        email: 'buyer@example.com',
        phone: '08030000000',
        consentAccepted: true,
        billingSameAsShipping: true,
        channel: 'CARD',
        useSavedCard: false,
        savedCardId: null,
        savedCardDisplay: null,
        newCardDraft: null,
      }),
    ).toEqual(
      expect.objectContaining({
        channel: 'CARD',
        useSavedCard: false,
        saveNewCard: false,
        newCardDraft: null,
      }),
    );
  });

  it('requires explicit new card save consent in the stored payment request', () => {
    const data = { email:'buyer@example.com', phone:'08030000000', consentAccepted:true, billingSameAsShipping:true, channel:'CARD', useSavedCard:false, saveNewCard:true };
    expect(service.preparePaymentRequest(PaymentMethod.PAYSTACK,data)).toMatchObject({saveNewCard:false,saveNewCardConsent:false});
    expect(service.preparePaymentRequest(PaymentMethod.PAYSTACK,{...data,saveNewCardConsent:true})).toMatchObject({saveNewCard:true,saveNewCardConsent:true});
    expect(service.preparePaymentRequest(PaymentMethod.PAYSTACK,{...data,saveNewCardConsent:true,useSavedCard:true,savedCardId:'00000000-0000-4000-8000-000000000001'})).toMatchObject({saveNewCard:false,saveNewCardConsent:false});
  });

  it('fails closed for Flutterwave initialization in live mode', async () => {
    await expect(
      (service as any).initFlutterwave(
        'TH-FLW-1',
        {
          channel: 'CARD',
          email: 'buyer@example.com',
        },
        15000,
        'NGN',
        'https://localhost:3000/bag/payment-return',
      ),
    ).rejects.toThrow('Flutterwave live checkout is not enabled');
  });

  it('fails production startup when checkout callback URL is not HTTPS', () => {
    process.env.NODE_ENV = 'production';
    process.env.REDIS_URL = 'redis://127.0.0.1:6379/0';
    process.env.PAYSTACK_SECRET_KEY = testSecret;
    process.env.FRONTEND_PUBLIC_CHECKOUT_CALLBACK_URL =
      'http://checkout.weaz.com/bag/payment-return';

    expect(() => service.onModuleInit()).toThrow(
      'Checkout callback URL must use HTTPS in production',
    );
  });

  it('fails production startup when checkout callback URL points to loopback host', () => {
    process.env.NODE_ENV = 'production';
    process.env.REDIS_URL = 'redis://127.0.0.1:6379/0';
    process.env.PAYSTACK_SECRET_KEY = testSecret;
    process.env.FRONTEND_PUBLIC_CHECKOUT_CALLBACK_URL =
      'https://localhost:3000/bag/payment-return';

    expect(() => service.onModuleInit()).toThrow(
      'Checkout callback URL cannot point to loopback/private network hosts in production.',
    );
  });

  it('rejects raw Paystack card payloads when custom in-screen entry is disabled', () => {
    process.env.PAYSTACK_CUSTOM_CARD_ENTRY_ENABLED = 'false';

    expect(() =>
      service.preparePaymentGatewayRequest(PaymentMethod.PAYSTACK, {
        email: 'buyer@example.com',
        phone: '08030000000',
        consentAccepted: true,
        billingSameAsShipping: true,
        channel: 'CARD',
        newCardDraft: {
          cardHolderName: 'Test User',
          cardNumber: '4084 0840 8408 4081',
          expiry: '12/99',
          cvv: '408',
        },
      }),
    ).toThrow(BadRequestException);
  });

  it('rejects soft-mode cardholder names when there is no billing-name overlap', () => {
    process.env.PAYSTACK_CARDHOLDER_NAME_MATCH_MODE = 'soft';

    expect(() =>
      service.preparePaymentGatewayRequest(PaymentMethod.PAYSTACK, {
        email: 'buyer@example.com',
        phone: '08030000000',
        consentAccepted: true,
        billingSameAsShipping: true,
        billingAddress: {
          firstName: 'Test',
          lastName: 'User',
          street: '10 Broad Street',
          city: 'Lagos',
          state: 'Lagos',
          country: 'Nigeria',
        },
        channel: 'CARD',
        newCardDraft: {
          cardHolderName: 'Another Person',
          cardNumber: '4084 0840 8408 4081',
          expiry: '12/99',
          cvv: '408',
        },
      }),
    ).toThrow(
      'Card holder name must closely match the billing name for this order',
    );
  });

  it('fails closed before provider initialization when validation session is not VALIDATED', async () => {
    const getStoredSessionSpy = jest
      .spyOn(service as any, 'getStoredCardValidationSession')
      .mockResolvedValue({
        sessionId: 'session-used-1',
        status: 'EXPIRED',
        gateway: 'PAYSTACK',
        channel: 'CARD',
        useSavedCard: false,
        savedPaymentMethodId: null,
        savedCardId: null,
        email: 'buyer@example.com',
        validatedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
        cardSummary: {
          source: 'new',
          brand: null,
          bank: null,
          last4: '4081',
          expMonth: '12',
          expYear: '99',
          holderName: 'Test User',
        },
        paymentMethod: PaymentMethod.PAYSTACK,
        paymentDataFingerprint: 'fingerprint',
        storage: 'canonical',
      });

    await expect(
      service.resolveCardValidationSessionForInitialize({
        paymentMethod: PaymentMethod.PAYSTACK,
        validationSessionId: 'session-used-1',
        userId: 'buyer_1',
        gatewayPaymentData: {
          channel: 'CARD',
          email: 'buyer@example.com',
          useSavedCard: false,
          newCardDraft: {
            cardHolderName: 'Test User',
            cardNumber: '4084 0840 8408 4081',
            expiry: '12/99',
            cvv: '408',
          },
        },
        sanitizedPaymentData: {
          channel: 'CARD',
          email: 'buyer@example.com',
          useSavedCard: false,
          newCardDraft: {
            cardHolderName: 'Test User',
            expiry: '12/99',
            last4: '4081',
            maskedCardNumber: '************4081',
          },
        },
      }),
    ).rejects.toThrow(
      'Card validation session is no longer usable. Validate your payment details again.',
    );

    expect(getStoredSessionSpy).toHaveBeenCalledWith(
      'session-used-1',
      'buyer_1',
    );
  });

  it('does not require a validation session before initializing hosted new-card checkout', async () => {
    await expect(
      service.resolveCardValidationSessionForInitialize({
        paymentMethod: PaymentMethod.PAYSTACK,
        validationSessionId: undefined,
        userId: 'buyer_1',
        gatewayPaymentData: {
          channel: 'CARD',
          email: 'buyer@example.com',
          useSavedCard: false,
          newCardDraft: null,
        },
        sanitizedPaymentData: {
          channel: 'CARD',
          email: 'buyer@example.com',
          useSavedCard: false,
          newCardDraft: null,
        },
      }),
    ).resolves.toBeNull();
  });

  it('initializes Paystack with an inline popup action and local HTTPS callback parity', async () => {
    process.env.PAYSTACK_SECRET_KEY = testSecret;
    delete process.env.FRONTEND_PUBLIC_CHECKOUT_CALLBACK_URL;
    delete process.env.WEB_APP_URL;
    process.env.WEB_APP_USE_HTTPS = 'true';

    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      json: async () => ({
        status: true,
        message: 'Authorization URL created',
        data: {
          reference: 'TH-REF-1',
          access_code: 'ACCESS-CODE-1',
          authorization_url: 'https://checkout.paystack.com/example',
        },
      }),
    } as Response);

    const callbackBaseUrl = service['resolveCallbackBaseUrl']();
    const result = await service['initPaystack'](
      'TH-REF-1',
      {
        email: 'buyer@example.com',
        phone: '08030000000',
        channel: 'CARD',
      },
      5000,
      'NGN',
      callbackBaseUrl,
    );

    expect(callbackBaseUrl).toBe('https://localhost:3000/bag/payment-return');
    expect(fetchSpy).toHaveBeenCalledWith(
      'https://api.paystack.co/transaction/initialize',
      expect.objectContaining({
        body: expect.stringContaining(
          '"callback_url":"https://localhost:3000/bag/payment-return"',
        ),
      }),
    );
    expect(result.providerAccessCode).toBe('ACCESS-CODE-1');
    expect(result.nextAction?.type).toBe('INLINE_POPUP');
  });

  it('charges a saved card through charge_authorization, never the custom-flow /charge endpoint', async () => {
    process.env.PAYSTACK_SECRET_KEY = testSecret;

    jest
      .spyOn(service as any, 'resolveSavedPaystackAuthorization')
      .mockResolvedValue({
        authorizationCode: 'AUTH_saved_1',
        authorizationEmail: 'authorizing@example.com',
      });

    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      json: async () => ({
        status: true,
        message: 'Charge attempted',
        data: {
          reference: 'TH-SAVED-1',
          status: 'success',
          gateway_response: 'Approved',
        },
      }),
    } as Response);

    const result = await service['initPaystack'](
      'TH-SAVED-1',
      {
        email: 'typed-at-checkout@example.com',
        phone: '08030000000',
        channel: 'CARD',
        useSavedCard: true,
        savedCardId: 'saved-card-1',
      },
      5000,
      'NGN',
      'https://checkout.wiez.test/bag/payment-return',
      { buyerId: 'buyer-1' } as any,
    );

    const [requestUrl, requestInit] = fetchSpy.mock.calls[0] as [
      string,
      RequestInit,
    ];
    expect(requestUrl).toBe(
      'https://api.paystack.co/transaction/charge_authorization',
    );
    expect(String(requestInit.body)).toContain(
      '"authorization_code":"AUTH_saved_1"',
    );

    expect(String(requestInit.body)).toContain(
      '"email":"authorizing@example.com"',
    );
    expect(String(requestInit.body)).not.toContain(
      'typed-at-checkout@example.com',
    );

    expect(result.status).toBe('PROCESSING');
    expect(result.authorizationUrl).toBeUndefined();
    expect(result.providerAccessCode).toBeUndefined();
    expect(result.nextAction?.type).toBe('PENDING_CONFIRMATION');
  });

  it('maps a declined saved-card charge to FAILED rather than a payment window', async () => {
    process.env.PAYSTACK_SECRET_KEY = testSecret;

    jest
      .spyOn(service as any, 'resolveSavedPaystackAuthorization')
      .mockResolvedValue({
        authorizationCode: 'AUTH_saved_2',
        authorizationEmail: 'authorizing@example.com',
      });

    jest.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      json: async () => ({
        status: true,
        message: 'Charge attempted',
        data: {
          reference: 'TH-SAVED-2',
          status: 'failed',
          gateway_response: 'Insufficient funds',
        },
      }),
    } as Response);

    const result = await service['initPaystack'](
      'TH-SAVED-2',
      {
        email: 'buyer@example.com',
        phone: '08030000000',
        channel: 'CARD',
        useSavedCard: true,
        savedCardId: 'saved-card-2',
      },
      5000,
      'NGN',
      'https://checkout.wiez.test/bag/payment-return',
      { buyerId: 'buyer-1' } as any,
    );

    expect(result.status).toBe('FAILED');
    expect(result.authorizationUrl).toBeUndefined();
    expect(result.nextAction).toBeUndefined();
    expect(result.responseSnapshot?.providerMessage).toBe('Insufficient funds');
  });

  it('rejects Paystack initialize responses that do not return an inline access code', async () => {
    process.env.PAYSTACK_SECRET_KEY = testSecret;
    process.env.FRONTEND_PUBLIC_CHECKOUT_CALLBACK_URL =
      'https://checkout.wiez.test/bag/payment-return';

    jest.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      json: async () => ({
        status: true,
        message: 'Authorization URL created',
        data: {
          reference: 'TH-REF-2',
          authorization_url: 'https://checkout.paystack.com/example',
        },
      }),
    } as Response);

    await expect(
      service['initPaystack'](
        'TH-REF-2',
        {
          email: 'buyer@example.com',
          phone: '08030000000',
          channel: 'CARD',
        },
        7500,
        'NGN',
        service['resolveCallbackBaseUrl'](),
      ),
    ).rejects.toThrow(
      'Paystack did not return an inline access code. ARU only supports in-app secure checkout and will not route buyers out of the product.',
    );
  });

  it('replays the same unified checkout attempt for an existing idempotent checkout session', async () => {
    const redis = {
      set: jest.fn().mockResolvedValue('OK'),
      eval: jest.fn().mockResolvedValue(1),
    };
    const prisma = {
      checkoutSession: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'checkout-session-1',
          summaryJson: {
            items: [{ name: 'ARU Tee', quantity: 1, price: 12000 }],
            subtotal: 12000,
            shippingCost: 2500,
            discount: 0,
            grandTotal: 14500,
            shippingName: 'Ada Okafor',
            shippingCity: 'Lagos',
            shippingState: 'Lagos',
          },
          blockedLinesJson: { items: [] },
          paymentAttempt: {
            id: 'attempt-1',
            reference: 'TH-UC-existing',
            correlationId: 'corr-existing',
            ...origin, provider: 'PAYSTACK',
            status: 'REQUIRES_ACTION',
            currency: 'NGN',
            settlementCurrency: 'NGN',
            settlementAmount: 14500,
            exchangeRateSnapshotId: 'fx-1',
            channel: 'CARD',
            callbackUrl: 'https://wiez.test/bag/payment-return',
            providerAccessCode: 'access-1',
            authorizationUrl: 'https://checkout.paystack.com/example',
            bankAccount: null,
            nextAction: { type: 'INLINE_POPUP' },
            expiresAt: new Date(Date.now() + 10 * 60 * 1000),
            amount: 14500,
          },
        }),
      },
    } as any;

    const target = new PaymentService(
      prisma,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {
        getRedisClient: jest.fn().mockResolvedValue(redis),
      } as any,
    );

    const checkoutDto: Parameters<PaymentService["initializeUnifiedCheckout"]>[0] = {
          customerName: 'Ada Okafor',
          shippingAddress: {
            firstName: 'Ada',
            lastName: 'Okafor',
            street: '1 Allen Avenue',
            city: 'Lagos',
            state: 'Lagos',
            country: 'Nigeria',
            phone: '08030000000',
          },
          contactInfo: { phone: '08030000000' },
          paymentMethod: PaymentMethod.PAYSTACK,
          email: 'ada@example.com',
          idempotencyKey: 'idem-checkout-1',
          paymentData: {
            phone: '08030000000',
            consentAccepted: true,
            billingSameAsShipping: true,
            channel: 'CARD',
            useSavedCard: false,
            newCardDraft: null,
            savedCardId: null,
            savedCardDisplay: null,
          },
    };
    const settle=jest.spyOn(target as any,'settleAttemptBeforeReplacement').mockRejectedValue(new Error('unexpected recovery provider verification'));
    const initializeGateway=jest.spyOn(target as any,'initializeGateway').mockRejectedValue(new Error('unexpected recovery provider initialization'));
    const mutateStatus=jest.spyOn(target as any,'applyAttemptStatus').mockRejectedValue(new Error('unexpected recovery status mutation'));
    const replay=await target.initializeUnifiedCheckout(checkoutDto,'buyer_1','corr-existing');
    expect(replay).toMatchObject({
      paymentAttemptId: 'attempt-1',
      reference: 'TH-UC-existing',
      checkoutSessionId: 'checkout-session-1',
      status: 'REQUIRES_ACTION',
      reused:true,
      nextAction:{type:'PENDING_CONFIRMATION'},
    });

    expect(replay).not.toHaveProperty('providerAccessCode');
    expect(replay).not.toHaveProperty('authorizationUrl');
    expect(replay).not.toHaveProperty('bankAccount');
    const admitted=await prisma.checkoutSession.findFirst.mock.results[0].value;
    admitted.paymentAttempt.expiresAt=new Date(Date.now()-1000);
    const expiredReplay=await target.initializeUnifiedCheckout(checkoutDto,'buyer_1','corr-expired-recovery');
    expect(expiredReplay).toMatchObject({reference:'TH-UC-existing',reused:true,status:'REQUIRES_ACTION',nextAction:{type:'PENDING_CONFIRMATION'}});
    expect(expiredReplay).not.toHaveProperty('authorizationUrl');
    expect(settle).not.toHaveBeenCalled();
    expect(initializeGateway).not.toHaveBeenCalled();
    expect(mutateStatus).not.toHaveBeenCalled();

    expect(prisma.checkoutSession.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          buyerId: 'buyer_1',
          idempotencyKey: 'idem-checkout-1',
        },
      }),
    );
  });

  it('persists a local unified attempt before provider initialization and releases it on provider failure', async () => {
    const checkoutSession = {
      id: 'checkout-session-pending-1',
      summaryJson: {
        items: [{ name: 'ARU Tee', quantity: 1, price: 12000 }],
        subtotal: 12000,
        shippingCost: 2500,
        discount: 0,
        grandTotal: 14500,
        shippingName: 'Ada Okafor',
        shippingCity: 'Lagos',
        shippingState: 'Lagos',
      },
      blockedLinesJson: { items: [] },
    };
    const createdAttempt = {
      id: 'attempt-pending-1',
      reference: 'TH-UC-pending-1',
      buyerId: 'buyer_1',
      ...origin, provider: 'PAYSTACK',
      providerMode: 'live',
      status: 'PROCESSING',
      currency: 'NGN',
      settlementCurrency: 'NGN',
      settlementAmount: 14500,
      amount: 14500,
      exchangeRateSnapshotId: 'fx-1',
      checkoutSessionId: checkoutSession.id,
      callbackUrl: 'https://wiez.test/bag/payment-return',
      bankAccount: null,
      nextAction: null,
      expiresAt: new Date(Date.now() + 30 * 60 * 1000),
    };
    const lockedProduct = {
      id: 'product-1',
      totalStock: 0,
      sizeStock: null,
      trackInventory: false,
      allowBackorders: true,
      deletedAt: null as Date | null,
      archivedAt: null,
      isActive: true,
      publishAt: null,
      standardCheckoutEnabled: true,
    };
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([]),
      product: {
        findMany: jest.fn().mockResolvedValue([lockedProduct]),
      },
      checkoutSession: {
        create: jest.fn().mockResolvedValue(checkoutSession),
      },
      checkoutSessionLine: {
        create: jest.fn().mockResolvedValue({ id: 'checkout-line-1' }),
      },
      paymentAttempt: {
        create: jest.fn().mockResolvedValue(createdAttempt),
      },
      paymentAttemptCheckoutIntentLink: {
        createMany: jest.fn(),
      },
      customOrderCheckoutSession: {
        updateMany: jest.fn(),
      },
      paymentEvent: {
        create: jest.fn().mockResolvedValue({}),
      },
    };
    const prisma = {
      checkoutSession: {
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn().mockResolvedValue(null),
      },
      $transaction: jest.fn((callback) => callback(tx)),
    } as any;
    const fxRateService = {
      quoteAndPersist: jest.fn().mockResolvedValue({
        snapshot: { id: 'fx-1' },
        convertedAmount: 14500,
      }),
      getBaseCurrency: jest.fn().mockReturnValue('NGN'),
    };
    const target = new PaymentService(
      prisma,
      fxRateService as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );

    jest
      .spyOn(target as any, 'withUnifiedCheckoutInitializationLock')
      .mockImplementation((_userId, _correlationId, callback: any) =>
        callback(),
      );
    jest
      .spyOn(target as any, 'loadUnifiedStandardLineDrafts')
      .mockResolvedValue([
        {
          cartItemId: 'cart-line-1',
          brandId: 'brand-1',
          productId: 'product-1',
          productName: 'ARU Tee',
          thumbnail: null,
          quantity: 1,
          selectedSize: null,
          selectedColor: null,
          currency: 'NGN',
          unitPrice: 12000,
          lineTotal: 12000,
          sizingMode: 'STANDARD',
          requiredMeasurementKeys: [],
          sizeFitData: null,
          sizeRecommendationSnapshot: null,
          variantId: null,
          reserveInventory: false,
          sourceProduct: {
            id: 'product-1',
            trackInventory: false,
            allowBackorders: true,
            totalStock: 0,
            sizeStock: null,
            sizes: [],
          },
        },
      ]);
    jest
      .spyOn(target as any, 'loadUnifiedCustomLineDrafts')
      .mockResolvedValue({ lines: [], blocked: [] });
    jest
      .spyOn(target as any, 'resolveCardValidationSessionForInitialize')
      .mockResolvedValue(null);
    jest
      .spyOn(target as any, 'consumeCardValidationSessionForInitialize')
      .mockResolvedValue(undefined);
    jest
      .spyOn(target as any, 'reserveUnifiedStandardLineInventory')
      .mockResolvedValue(undefined);
    jest
      .spyOn(target as any, 'resolveShippingCostForState')
      .mockReturnValue(2500);
    jest
      .spyOn(target as any, 'resolveCallbackBaseUrl')
      .mockReturnValue('https://wiez.test/bag/payment-return');
    jest.spyOn(target as any, 'preparePaymentGatewayRequest').mockReturnValue({
      email: 'ada@example.com',
      phone: '08030000000',
      channel: 'CARD',
    });
    jest.spyOn(target as any, 'preparePaymentRequest').mockReturnValue({
      email: 'ada@example.com',
      phone: '08030000000',
      channel: 'CARD',
    });
    const initializeGatewaySpy = jest
      .spyOn(target as any, 'initializeGateway')
      .mockRejectedValue(new Error('provider timeout'));
    const applyAttemptStatusSpy = jest
      .spyOn(target as any, 'applyAttemptStatus')
      .mockResolvedValue({ ...createdAttempt, status: 'FAILED' });

    await expect(
      target.initializeUnifiedCheckout(
        {
          customerName: 'Ada Okafor',
          shippingAddress: {
            firstName: 'Ada',
            lastName: 'Okafor',
            street: '1 Allen Avenue',
            city: 'Lagos',
            state: 'Lagos',
            country: 'Nigeria',
            phone: '08030000000',
          },
          contactInfo: { phone: '08030000000' },
          paymentMethod: PaymentMethod.PAYSTACK,
          email: 'ada@example.com',
          idempotencyKey: 'idem-provider-fail',
          paymentData: {
            phone: '08030000000',
            channel: 'CARD',
          },
        },
        'buyer_1',
        'corr-provider-fail',
      ),
    ).rejects.toThrow('Unable to initialize payment. Please retry checkout.');

    expect(tx.paymentAttempt.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          reference: expect.stringMatching(/^TH-UC-/),
          status: 'PROCESSING',
          ...origin, provider: 'PAYSTACK',
        }),
      }),
    );
    expect(tx.paymentAttempt.create.mock.invocationCallOrder[0]).toBeLessThan(
      initializeGatewaySpy.mock.invocationCallOrder[0],
    );
    const attemptedReference = initializeGatewaySpy.mock.calls[0][1];
    expect(applyAttemptStatusSpy).toHaveBeenCalledWith(
      attemptedReference,
      'buyer_1',
      'FAILED',
      'initialize',
      expect.objectContaining({
        correlationId: 'corr-provider-fail',
        responseSnapshotPatch: expect.objectContaining({
          gatewayInitializationStatus: 'FAILED',
        }),
      }),
    );

    tx.product.findMany.mockResolvedValue([
      { ...lockedProduct, deletedAt: new Date() },
    ]);
    tx.paymentAttempt.create.mockClear();
    initializeGatewaySpy.mockClear();
    await expect(
      target.initializeUnifiedCheckout(
        {
          customerName: 'Ada Okafor',
          shippingAddress: {
            firstName: 'Ada',
            lastName: 'Okafor',
            street: '1 Allen Avenue',
            city: 'Lagos',
            state: 'Lagos',
            country: 'Nigeria',
            phone: '08030000000',
          },
          contactInfo: { phone: '08030000000' },
          paymentMethod: PaymentMethod.PAYSTACK,
          email: 'ada@example.com',
          idempotencyKey: 'idem-product-removed',
          paymentData: { phone: '08030000000', channel: 'CARD' },
        },
        'buyer_1',
        'corr-product-removed',
      ),
    ).rejects.toThrow('Product is no longer available: ARU Tee');
    expect(tx.paymentAttempt.create).not.toHaveBeenCalled();
    expect(initializeGatewaySpy).not.toHaveBeenCalled();
  });

  it('rejects unified checkout when a required measurement snapshot is missing', async () => {
    const prisma = {
      checkoutSession: {
        findFirst: jest.fn().mockResolvedValue(null),
      },
      $transaction: jest.fn(),
    } as any;
    const target = new PaymentService(
      prisma,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );

    jest
      .spyOn(target as any, 'withUnifiedCheckoutInitializationLock')
      .mockImplementation((_userId, _correlationId, callback: any) =>
        callback(),
      );
    jest
      .spyOn(target as any, 'loadUnifiedStandardLineDrafts')
      .mockResolvedValue([
        {
          cartItemId: 'cart-line-1',
          brandId: 'brand-1',
          productId: 'product-1',
          productName: 'Tailored Agbada',
          thumbnail: null,
          quantity: 1,
          selectedSize: null,
          selectedColor: null,
          currency: 'NGN',
          unitPrice: 32000,
          lineTotal: 32000,
          sizingMode: 'RTW_PLUS_FITTINGS',
          requiredMeasurementKeys: ['chest', 'sleeve'],
          sizeFitData: {
            measurements: {
              chest: { value: 104, unit: 'CM', source: 'saved_profile' },
            },
            measurementSnapshot: {
              requiredMeasurementKeys: ['chest', 'sleeve'],
              capturedAt: new Date().toISOString(),
            },
          },
          sizeRecommendationSnapshot: null,
          variantId: null,
          reserveInventory: false,
          sourceProduct: {
            id: 'product-1',
            trackInventory: false,
            allowBackorders: true,
            totalStock: 0,
            sizeStock: null,
            sizes: [],
          },
        },
      ]);
    jest
      .spyOn(target as any, 'loadUnifiedCustomLineDrafts')
      .mockResolvedValue({ lines: [], blocked: [] });

    await expect(
      target.initializeUnifiedCheckout(
        {
          customerName: 'Ada Okafor',
          shippingAddress: {
            firstName: 'Ada',
            lastName: 'Okafor',
            street: '1 Allen Avenue',
            city: 'Lagos',
            state: 'Lagos',
            country: 'Nigeria',
            phone: '08030000000',
          },
          contactInfo: { phone: '08030000000' },
          paymentMethod: PaymentMethod.PAYSTACK,
          email: 'ada@example.com',
          idempotencyKey: 'idem-missing-measurement',
          paymentData: {
            phone: '08030000000',
            consentAccepted: true,
            billingSameAsShipping: true,
            channel: 'CARD',
          },
        },
        'buyer_1',
        'corr-missing-measurement',
      ),
    ).rejects.toThrow(
      'Required measurement snapshot is missing for Tailored Agbada: sleeve',
    );

    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('rejects concurrent unified checkout initialization while the buyer lock is held', async () => {
    const target = new PaymentService(
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {
        getRedisClient: jest.fn().mockResolvedValue({
          set: jest.fn().mockResolvedValue(null),
          eval: jest.fn(),
        }),
      } as any,
    );

    await expect(
      (target as any).withUnifiedCheckoutInitializationLock(
        'buyer_1',
        'corr-lock',
        async () => 'ok',
      ),
    ).rejects.toThrow(
      'A checkout initialization is already in progress for this account. Please retry in a few seconds.',
    );
  });

  it('finalizes a webhook-first paid unified checkout when frontend verification arrives later', async () => {
    const prisma = {
      paymentAttempt: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'attempt-paid-webhook-1',
          buyerId: 'buyer_1',
          subjectType: 'UNIFIED_CHECKOUT',
          status: 'PAID',
          reference: 'TH-UC-paid-webhook-1',
          currency: 'NGN',
          settlementCurrency: 'NGN',
          settlementAmount: 14500,
          amount: 14500,
          exchangeRateSnapshotId: 'fx-1',
          confirmedAt: new Date('2026-04-17T09:00:00.000Z'),
          channel: 'CARD',
          failureMessage: null,
          checkoutSessionId: 'checkout-session-paid-webhook-1',
          providerMode: 'live',
        }),
      },
    } as any;

    const target = new PaymentService(
      prisma,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );
    const finalizeSpy = jest
      .spyOn(target as any, 'finalizeUnifiedCheckoutAttempt')
      .mockResolvedValue({
        checkoutSessionId: 'checkout-session-paid-webhook-1',
        orderIds: ['order-1'],
        customOrderIds: ['custom-order-1'],
        summary: {
          currency: 'NGN',
          items: [{ name: 'ARU Tee', quantity: 1, price: 12000 }],
          subtotal: 12000,
          shippingCost: 2500,
          discount: 0,
          grandTotal: 14500,
          shippingName: 'Ada Okafor',
          shippingCity: 'Lagos',
          shippingState: 'Lagos',
        },
      });

    await expect(
      target.verifyPayment(
        { reference: 'TH-UC-paid-webhook-1', gateway: 'PAYSTACK' },
        'buyer_1',
      ),
    ).resolves.toEqual(
      expect.objectContaining({
        success: true,
        status: 'PAID',
        reference: 'TH-UC-paid-webhook-1',
        orderIds: ['order-1'],
        customOrderIds: ['custom-order-1'],
        checkoutSessionId: 'checkout-session-paid-webhook-1',
      }),
    );

    expect(finalizeSpy).toHaveBeenCalledWith('TH-UC-paid-webhook-1', 'buyer_1');
  });

  it('falls back to inline webhook processing when queue enqueue fails', async () => {
    const target = new PaymentService(
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {
        enqueuePaymentWebhook: jest
          .fn()
          .mockRejectedValue(new Error('queue unavailable')),
      } as any,
    );

    jest.spyOn(target as any, 'recordWebhookReceipt').mockResolvedValue({
      receiptId: 'receipt-queue-fallback',
      gateway: 'PAYSTACK',
      reference: 'TH-UC-queue-fallback',
      providerEventKey: 'paystack:charge.success:TH-UC-queue-fallback',
      attemptId: 'attempt-queue-fallback',
      correlationId: 'corr-queue-fallback',
      processedAt: null,
    });
    const processSpy = jest
      .spyOn(target as any, 'processWebhookReceipt')
      .mockResolvedValue('PROCESSED');

    await expect(
      target.enqueueWebhook(
        'PAYSTACK',
        {
          event: 'charge.success',
          data: { reference: 'TH-UC-queue-fallback' },
        },
        {
          headers: {},
          rawBody: '{}',
          correlationId: 'corr-queue-fallback',
        },
      ),
    ).resolves.toBeUndefined();

    expect(processSpy).toHaveBeenCalledWith(
      'paystack:charge.success:TH-UC-queue-fallback',
      expect.objectContaining({
        source: 'INLINE_FALLBACK',
        correlationId: 'corr-queue-fallback',
      }),
    );
  });

  it('keeps the durable receipt and returns without throwing when queue and inline fallback both fail', async () => {
    const target = new PaymentService(
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {
        enqueuePaymentWebhook: jest
          .fn()
          .mockRejectedValue(new Error('queue unavailable')),
      } as any,
    );
    jest.spyOn(target as any, 'recordWebhookReceipt').mockResolvedValue({
      receiptId: 'receipt-double-fail',
      gateway: 'PAYSTACK',
      reference: 'TH-UC-double-fail',
      providerEventKey: 'paystack:charge.success:TH-UC-double-fail',
      attemptId: 'attempt-double-fail',
      correlationId: 'corr-double-fail',
      processedAt: null,
    });
    jest
      .spyOn(target as any, 'processWebhookReceipt')
      .mockRejectedValue(new Error(`provider verify down ${['sk', 'test', 'abcdef0123456789'].join('_')}`));
    const alertSpy = jest
      .spyOn(target as any, 'emitReliabilityAlert')
      .mockImplementation(() => undefined);

    await expect(
      target.enqueueWebhook(
        'PAYSTACK',
        { event: 'charge.success', data: { reference: 'TH-UC-double-fail' } },
        { headers: {}, rawBody: '{}', correlationId: 'corr-double-fail' },
      ),
    ).resolves.toBeUndefined();

    expect(alertSpy).toHaveBeenCalledWith(
      'PAYMENT_WEBHOOK_PIPELINE_FAILURE',
      expect.objectContaining({ reference: 'TH-UC-double-fail' }),
    );
    expect(JSON.stringify(alertSpy.mock.calls)).not.toContain('sk_test_abcdef');
  });

  it('enqueues only the receipt key and never the provider payload', async () => {
    const enqueuePaymentWebhook = jest.fn().mockResolvedValue(undefined);
    const target = new PaymentService(
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      { enqueuePaymentWebhook } as any,
    );
    jest.spyOn(target as any, 'recordWebhookReceipt').mockResolvedValue({
      receiptId: 'receipt-minimal-job',
      gateway: 'PAYSTACK',
      reference: 'TH-UC-minimal-job',
      providerEventKey: 'paystack:charge.success:TH-UC-minimal-job',
      attemptId: 'attempt-minimal-job',
      correlationId: 'corr-minimal-job',
      processedAt: null,
    });

    await target.enqueueWebhook(
      'PAYSTACK',
      {
        event: 'charge.success',
        data: {
          reference: 'TH-UC-minimal-job',
          authorization: { authorization_code: 'AUTH_secret', signature: 'SIG_secret' },
          customer: { email: 'buyer@example.test' },
        },
      },
      { headers: {}, rawBody: '{}', correlationId: 'corr-minimal-job' },
    );

    expect(enqueuePaymentWebhook).toHaveBeenCalledWith({
      version: 2,
      receiptId: 'receipt-minimal-job',
      gateway: 'PAYSTACK',
      providerEventKey: 'paystack:charge.success:TH-UC-minimal-job',
      reference: 'TH-UC-minimal-job',
      correlationId: 'corr-minimal-job',
    });
  });

  it('dedupes duplicate webhook receipts by durable provider event key', async () => {
    const processedAt = new Date('2026-04-17T08:00:00.000Z');
    const target = new PaymentService(
      {
        paymentAttempt: {
          findUnique: jest.fn().mockResolvedValue({
            id: 'attempt-dup-1',
            ...origin, provider: 'PAYSTACK',
            correlationId: 'corr-dup-1',
          }),
          updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        },
        paymentEvent: {
          create: jest
            .fn()
            .mockRejectedValue(
              new Error(
                'Unique constraint failed on the fields: (`providerEventKey`)',
              ),
            ),
          findFirst: jest.fn().mockResolvedValue({
            id: 'receipt-dup-existing',
            processedAt,
            correlationId: 'corr-dup-existing',
          }),
        },
      } as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );

    const payload = {
          event: 'charge.success',
          data: {
            reference: 'TH-UC-dup-1',
            status: 'success',
            id: 'provider-tx-1',
            paid_at: '2026-04-17T07:59:00.000Z',
          },
        };
    const rawBody = JSON.stringify(payload);
    await expect(
      (target as any).recordWebhookReceipt(
        'PAYSTACK',
        payload,
        {
          headers: { 'x-paystack-signature': createHmac('sha512', testSecret).update(rawBody).digest('hex') },
          rawBody, remoteAddress: '127.0.0.1',
          correlationId: 'corr-dup-incoming',
        },
      ),
    ).resolves.toEqual({
      receiptId: 'receipt-dup-existing',
      gateway: 'PAYSTACK',
      reference: 'TH-UC-dup-1',
      providerEventKey:
        'test:fixture:PAYSTACK:charge.success:TH-UC-dup-1:provider-tx-1:2026-04-17T07:59:00.000Z',
      attemptId: 'attempt-dup-1',
      correlationId: 'corr-dup-existing',
      processedAt,
    });
  });

  it('dedupes repeated deliveries verified only by the signing secret and refuses the same event with the modern header stripped', async () => {
    const signingSecret = ['whsec', 'd'.repeat(32)].join('_');
    process.env.PAYSTACK_WEBHOOK_SECRET = signingSecret;
    const processedAt = new Date('2026-04-17T08:00:00.000Z');
    const create = jest
      .fn()
      .mockRejectedValue(new Error('Unique constraint failed on the fields: (`providerEventKey`)'));
    const audit = jest.fn().mockResolvedValue({});
    const target = new PaymentService(
      {
        paymentAttempt: {
          findUnique: jest.fn().mockResolvedValue({ id: 'attempt-modern-1', ...origin, provider: 'PAYSTACK', correlationId: 'corr-modern-1' }),
          updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        },
        paymentEvent: {
          create,
          findFirst: jest.fn().mockResolvedValue({ id: 'receipt-modern-1', processedAt, correlationId: 'corr-modern-1' }),
        },
        webhookIngressAudit: { create: audit },
      } as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );
    const payload = {
      event: 'charge.success',
      data: { reference: 'TH-UC-modern-1', status: 'success', id: 'provider-tx-m1', paid_at: '2026-04-17T07:59:00.000Z' },
    };
    const rawBody = JSON.stringify(payload);
    const t = Math.floor(Date.now() / 1000);
    const signature = createHmac('sha512', signingSecret).update(`${t}.${rawBody}`).digest('hex');
    const delivery = (headers: Record<string, string>) =>
      (target as any).recordWebhookReceipt('PAYSTACK', payload, { headers, rawBody, remoteAddress: '127.0.0.1', correlationId: 'corr-in' });
    const modern = { 'paystack-signature': `t=${t},v1=whk_any:${signature}` };
    const legacy = { 'x-paystack-signature': createHmac('sha512', testSecret).update(rawBody).digest('hex') };

    for (let attempt = 0; attempt < 2; attempt += 1) {
      await expect(delivery({ ...modern, ...legacy })).resolves.toMatchObject({ receiptId: 'receipt-modern-1', processedAt });
    }
    await expect(delivery(legacy)).rejects.toThrow('Invalid provider webhook.');
    expect(create).toHaveBeenCalledTimes(2);
    expect(audit).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(audit.mock.calls)).not.toContain(signingSecret);
  });

  it('fails closed for missing, null, zero, wrong amount, or wrong currency webhook settlements', () => {
    expect((service as any).webhookAmountsMatch(145, 'NGN', 145, 'NGN')).toBe(
      true,
    );
    expect((service as any).webhookAmountsMatch(145, 'NGN', null, 'NGN')).toBe(
      false,
    );
    expect((service as any).webhookAmountsMatch(145, 'NGN', 0, 'NGN')).toBe(
      false,
    );
    expect((service as any).webhookAmountsMatch(145, 'NGN', 140, 'NGN')).toBe(
      false,
    );
    expect((service as any).webhookAmountsMatch(145, 'NGN', 145, null)).toBe(
      false,
    );
    expect((service as any).webhookAmountsMatch(145, 'NGN', 145, 'USD')).toBe(
      false,
    );
  });

  it('records signed amount contradictions for review without applying paid status', async () => {
    const attemptRow = {
      id: 'attempt-mismatch-1',
      ...origin, provider: 'PAYSTACK',
      buyerId: 'buyer_1',
      reference: 'TH-UC-mismatch-1',
      status: 'PROCESSING',
      amount: 145,
      currency: 'NGN',
      correlationId: 'corr-mismatch',
      subjectType: 'UNIFIED_CHECKOUT',
      responseSnapshot: {},
      savedPaymentMethodId: null,
      requestSnapshot: {},
    };
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([attemptRow]),
      paymentAttempt: { update: jest.fn().mockResolvedValue({}) },
      operationalAlert: { upsert: jest.fn().mockResolvedValue({}) },
    };
    const prisma = {
      paymentAttempt: {
        findUnique: jest.fn().mockResolvedValue(attemptRow),
      },
      paymentEvent: {
        create: jest.fn().mockResolvedValue({ id: 'evidence-1' }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      $transaction: jest.fn(async (callback: any) => callback(tx)),
    };
    const target = new PaymentService(
      prisma as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );
    const applyAttemptStatusSpy = jest.spyOn(
      target as any,
      'applyAttemptStatus',
    );
    const alertSpy = jest
      .spyOn(target as any, 'emitReliabilityAlert')
      .mockImplementation(() => undefined);

    await (target as any).processWebhookPayload(
      'PAYSTACK',
      {
        event: 'charge.success',
        data: {
          reference: 'TH-UC-mismatch-1',
          domain: 'test',
          status: 'success',
          amount: 14000,
          currency: 'NGN',
          id: 'provider-tx-mismatch',
          paid_at: '2026-04-17T08:00:00.000Z',
        },
      },
      'TH-UC-mismatch-1',
      'test:fixture:PAYSTACK:charge.success:TH-UC-mismatch-1:provider-tx-mismatch:2026-04-17T08:00:00.000Z',
      { source: 'INLINE_DIRECT', correlationId: 'corr-mismatch' },
    );

    expect(prisma.paymentEvent.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          type: 'PROVIDER_EVIDENCE_DISCREPANCY',
          paymentAttemptId: 'attempt-mismatch-1',
          providerEventKey: 'evidence:attempt-mismatch-1:provider-tx-mismatch:UNDERPAID',
        }),
      }),
    );
    expect(tx.paymentAttempt.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: {
          responseSnapshot: expect.objectContaining({
            recoveryAction: 'PAYMENT_UNDER_REVIEW',
            providerEvidenceReview: expect.objectContaining({
              outcome: 'DISCREPANCY',
              reasons: ['UNDERPAID'],
            }),
          }),
        },
      }),
    );
    expect(tx.operationalAlert.upsert).toHaveBeenCalled();
    expect(alertSpy).toHaveBeenCalledWith(
      'PAYMENT_PROVIDER_EVIDENCE_DISCREPANCY',
      expect.objectContaining({
        reference: 'TH-UC-mismatch-1',
        outcome: 'DISCREPANCY',
        reasons: ['UNDERPAID'],
      }),
    );
    expect(applyAttemptStatusSpy).not.toHaveBeenCalled();
    expect(prisma.paymentEvent.updateMany).toHaveBeenCalled();
  });

  it('does not mark a non-success signed event as paid even when its body claims success', async () => {
    const attemptRow = {
      id: 'attempt-refund-claim',
      ...origin, provider: 'PAYSTACK',
      buyerId: 'buyer_1',
      reference: 'TH-UC-refund-claim',
      status: 'PROCESSING',
      amount: 145,
      currency: 'NGN',
      correlationId: 'corr-refund-claim',
      subjectType: 'UNIFIED_CHECKOUT',
      responseSnapshot: {},
    };
    const prisma = {
      paymentAttempt: { findUnique: jest.fn().mockResolvedValue(attemptRow) },
      paymentEvent: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
    };
    const target = new PaymentService(
      prisma as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );
    const applyAttemptStatusSpy = jest.spyOn(target as any, 'applyAttemptStatus');
    const verifySpy = jest.spyOn(target as any, 'verifyPaystackAttempt');

    await (target as any).processWebhookPayload(
      'PAYSTACK',
      {
        event: 'refund.processed',
        data: {
          reference: 'TH-UC-refund-claim',
          domain: 'test',
          status: 'success',
          amount: 14500,
          currency: 'NGN',
          id: 'provider-refund-1',
        },
      },
      'TH-UC-refund-claim',
      'test:fixture:PAYSTACK:refund.processed:TH-UC-refund-claim:provider-refund-1',
      { source: 'INLINE_DIRECT', correlationId: 'corr-refund-claim' },
    );

    expect(applyAttemptStatusSpy).not.toHaveBeenCalled();
    expect(verifySpy).not.toHaveBeenCalled();
    expect(prisma.paymentEvent.updateMany).toHaveBeenCalled();
  });

  it('redacts sensitive webhook headers and provider payload snapshots', () => {
    const target = new PaymentService(
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );

    expect(
      (target as any).buildWebhookHeadersSnapshot({
        'x-paystack-signature': 'provider-signature',
        authorization: 'Bearer provider-token',
        cookie: 'session=private',
        'x-correlation-id': 'corr-safe',
      }),
    ).toEqual({
      'x-paystack-signature': '[REDACTED]',
      authorization: '[REDACTED]',
      cookie: '[REDACTED]',
      'x-correlation-id': 'corr-safe',
    });

    expect(
      (target as any).sanitizeWebhookPayloadSnapshot({
        event: 'charge.success',
        data: {
          reference: 'TH-UC-safe-1',
          amount: 14500,
          currency: 'NGN',
          authorization: {
            authorization_code: 'AUTH_sensitive',
            signature: 'SIG_sensitive',
            last4: '4242',
          },
          customer: { email: 'buyer@example.com', phone: '08030000000' },
        },
      }),
    ).toEqual({
      event: 'charge.success',
      data: {
        reference: 'TH-UC-safe-1',
        amount: 14500,
        currency: 'NGN',
        authorization: '[REDACTED]',
        customer: '[REDACTED]',
      },
    });
  });

  it('rejects invalid webhook signatures before processing', async () => {
    const prisma = {
      webhookIngressAudit: { create: jest.fn().mockResolvedValue({}) },
    };
    const target = new PaymentService(
      prisma as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );

    await expect(
      (target as any).recordWebhookReceipt(
        'PAYSTACK',
        {
          event: 'charge.success',
          data: {
            reference: 'TH-UC-invalid-sig',
            amount: 14500,
            currency: 'NGN',
          },
        },
        {
          headers: { 'x-paystack-signature': 'bad' },
          rawBody: '{}',
          remoteAddress: '203.0.113.99',
          correlationId: 'corr-invalid-sig',
        },
      ),
    ).rejects.toThrow('Invalid provider webhook');

    expect(prisma.webhookIngressAudit.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ rejectionReason: 'INVALID_SIGNATURE' }),
      }),
    );
  });

  it('does not treat frontend success hints as live Paystack confirmation', async () => {
    const target = new PaymentService(
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );
    jest.spyOn(target as any, 'verifyPaystackAttempt').mockResolvedValue({
      status: 'PENDING',
      rawStatus: 'pending',
      message: 'awaiting provider',
      paidAt: null,
      channel: null,
      reference: 'TH-UC-front-only',
      transactionId: null,
      amount: null,
      currency: null,
      authorization: null,
    });

    await expect(
      target.resolveAttemptVerification(
        {
          ...origin, provider: 'PAYSTACK',
          providerMode: 'live',
          responseSnapshot: {},
        } as any,
        {
          reference: 'TH-UC-front-only',
          gateway: 'PAYSTACK',
          statusHint: 'success',
        },
      ),
    ).resolves.toEqual(
      expect.objectContaining({
        nextStatus: 'PENDING',
        awaitingProviderConfirmation: true,
      }),
    );
  });

  it('rejects Paystack provider verification when the reference does not match the payment attempt', async () => {
    process.env.PAYSTACK_SECRET_KEY = testSecret;
    jest.spyOn(global, 'fetch').mockResolvedValue({
      ok: true,
      json: jest.fn().mockResolvedValue({
        status: true,
        data: {
          reference: 'TH-UC-other',
          amount: 14500,
          currency: 'NGN',
          status: 'success',
        },
      }),
    } as any);

    await expect(
      (service as any).verifyPaystackAttempt({ ...origin,
        reference: 'TH-UC-expected',
        amount: 145,
        currency: 'NGN',
      }),
    ).resolves.toEqual(
      expect.objectContaining({
        status: 'PROCESSING',
        evidence: expect.objectContaining({
          outcome: 'DISCREPANCY',
          reasons: expect.arrayContaining(['REFERENCE_MISMATCH']),
        }),
      }),
    );
  });

  it('rejects Paystack provider verification when the amount is missing', async () => {
    process.env.PAYSTACK_SECRET_KEY = testSecret;
    jest.spyOn(global, 'fetch').mockResolvedValue({
      ok: true,
      json: jest.fn().mockResolvedValue({
        status: true,
        data: {
          reference: 'TH-UC-expected',
          currency: 'NGN',
          status: 'success',
        },
      }),
    } as any);

    await expect(
      (service as any).verifyPaystackAttempt({ ...origin,
        reference: 'TH-UC-expected',
        amount: 145,
        currency: 'NGN',
      }),
    ).resolves.toEqual(
      expect.objectContaining({
        status: 'PROCESSING',
        authorization: null,
        evidence: expect.objectContaining({
          outcome: 'INCOMPLETE',
          reasons: expect.arrayContaining(['INVALID_AMOUNT']),
        }),
      }),
    );
  });

  it('releases unified checkout reservations and abandons custom bag lines after a failed attempt', async () => {
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue(undefined),
      $executeRaw: jest.fn().mockResolvedValue(1),
      paymentAttempt: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'attempt-release-1',
          reference: 'TH-UC-release-1',
          buyerId: 'buyer_1',
          subjectType: 'UNIFIED_CHECKOUT',
          checkoutSessionId: 'checkout-session-release-1',
          status: 'FAILED',
        }),
      },
      checkoutSession: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'checkout-session-release-1',
          status: 'PAYMENT_PROCESSING',
          lines: [
            {
              id: 'line-standard-1',
              lineType: 'STANDARD_ITEM',
              status: 'RESERVED',
              checkoutIntentId: null,
            },
            {
              id: 'line-custom-1',
              lineType: 'CUSTOM_ORDER',
              status: 'PENDING',
              checkoutIntentId: 'intent-release-1',
            },
          ],
          inventoryReservations: [
            {
              id: 'reservation-1',
              productId: 'product-1',
              productVariantId: 'variant-1',
              quantity: 2,
              reservedSize: 'M',
            },
          ],
        }),
        update: jest.fn().mockResolvedValue(undefined),
      },
      product: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'product-1',
            sizeStock: { M: 3 },
          },
        ]),
        update: jest.fn().mockResolvedValue(undefined),
      },
      productVariant: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      inventoryReservation: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      checkoutSessionLine: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      customOrderCheckoutSession: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      paymentAttemptCheckoutIntentLink: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
    };

    const target = new PaymentService(
      {
        $transaction: jest
          .fn()
          .mockImplementation(
            async (callback: (client: typeof tx) => Promise<void>) =>
              callback(tx),
          ),
      } as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );

    await expect(
      (target as any).releaseUnifiedCheckoutAttempt(
        'TH-UC-release-1',
        'buyer_1',
        {
          reason: 'ATTEMPT_FAILED',
        },
      ),
    ).resolves.toBeUndefined();

    expect(tx.inventoryReservation.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ['reservation-1'] }, status: 'RESERVED' },
      data: expect.objectContaining({
        status: 'RELEASED',
        releaseReason: 'ATTEMPT_FAILED',
      }),
    });
    expect(tx.customOrderCheckoutSession.updateMany).toHaveBeenCalledWith({
      where: {
        checkoutIntentId: {
          in: ['intent-release-1'],
        },
        customOrderId: null,
      },
      data: expect.objectContaining({
        status: 'ABANDONED',
        lastAttemptReference: 'TH-UC-release-1',
        lastAttemptStatus: 'FAILED',
      }),
    });
    expect(tx.checkoutSession.update).toHaveBeenCalledWith({
      where: { id: 'checkout-session-release-1' },
      data: expect.objectContaining({
        status: 'FAILED',
        failureReason: 'ATTEMPT_FAILED',
      }),
    });
  });

  it('locks mapped product inventory columns when reserving unified checkout stock', async () => {
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue(undefined),
      product: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'product-1',
          name: 'ARU Tee',
          totalStock: 5,
          sizeStock: null,
          trackInventory: true,
          allowBackorders: false,
        }),
        update: jest.fn().mockResolvedValue(undefined),
      },
      productVariant: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      inventoryReservation: {
        create: jest.fn().mockResolvedValue({ id: 'reservation-1' }),
      },
    };
    const target = new PaymentService(
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );

    await expect(
      (target as any).reserveUnifiedStandardLineInventory(
        tx,
        'checkout-session-1',
        'checkout-line-1',
        {
          cartItemId: 'cart-line-1',
          brandId: 'brand-1',
          productId: 'product-1',
          productName: 'ARU Tee',
          thumbnail: null,
          quantity: 1,
          selectedSize: 'M',
          selectedColor: 'Black',
          currency: 'NGN',
          unitPrice: 12000,
          lineTotal: 12000,
          sizingMode: 'STANDARD',
          requiredMeasurementKeys: [],
          sizeFitData: null,
          sizeRecommendationSnapshot: null,
          variantId: 'variant-1',
          reserveInventory: true,
          sourceProduct: {
            id: 'product-1',
            trackInventory: true,
            allowBackorders: false,
            totalStock: 5,
            sizeStock: null,
            sizes: ['M'],
            colors: ['Black'],
          },
        },
        new Date(Date.now() + 30 * 60 * 1000),
      ),
    ).resolves.toBeUndefined();

    expect(tx.$queryRaw).toHaveBeenCalledTimes(2);
    expect(String(tx.$queryRaw.mock.calls[0][0][0])).toContain(
      'SELECT "_id" FROM "Product" WHERE "_id"',
    );
    expect(String(tx.$queryRaw.mock.calls[1][0][0])).toContain(
      'SELECT "_id" FROM "ProductVariant" WHERE "_id"',
    );
    expect(tx.inventoryReservation.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        checkoutSessionId: 'checkout-session-1',
        checkoutSessionLineId: 'checkout-line-1',
        productId: 'product-1',
        productVariantId: 'variant-1',
        quantity: 1,
        status: 'RESERVED',
      }),
    });
  });

  it('purges old payment telemetry only for closed attempts', async () => {
    const tx = {
      paymentAttempt: {
        findMany: jest.fn().mockResolvedValue([{ id: 'attempt-retain-1' }]),
      },
      paymentEvent: {
        deleteMany: jest.fn().mockResolvedValue({ count: 9 }),
      },
      paymentAttemptRetryHistory: {
        deleteMany: jest.fn().mockResolvedValue({ count: 4 }),
      },
      webhookIngressAudit: {
        deleteMany: jest.fn().mockResolvedValue({ count: 3 }),
      },
    };
    const target = new PaymentService(
      {
        $transaction: jest
          .fn()
          .mockImplementation(
            async (
              callback: (
                client: typeof tx,
              ) => Promise<readonly [number, number, number]>,
            ) => callback(tx),
          ),
      } as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );

    await expect(target.purgeOldPaymentTelemetry()).resolves.toEqual({
      paymentEventsDeleted: 9,
      retryHistoryDeleted: 4,
      webhookIngressAuditsDeleted: 3,
      retainedDays: {
        paymentEvents: 180,
        retryHistory: 180,
        webhookIngressAudit: 120,
      },
    });

    expect(tx.paymentEvent.deleteMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          processedAt: { not: null },
          paymentAttemptId: { in: ['attempt-retain-1'] },
        }),
      }),
    );
    expect(tx.paymentAttemptRetryHistory.deleteMany).toHaveBeenCalled();
    expect(tx.webhookIngressAudit.deleteMany).toHaveBeenCalled();
  });

  it('emits redacted monitoring alerts for critical payment mismatches', () => {
    const monitoring = { emitAlert: jest.fn() };
    const target = new PaymentService(
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      monitoring as any,
    );

    (target as any).emitReliabilityAlert(
      'PAYMENT_WEBHOOK_AMOUNT_CURRENCY_MISMATCH',
      {
        paymentAttemptId: 'attempt_1',
        correlationId: 'corr_1',
        expectedAmount: 1000,
        expectedCurrency: 'NGN',
        receivedAmount: 1,
        receivedCurrency: 'USD',
        paystackSecret: 'sk_live_sensitive',
        webhookSignature: 'raw-signature',
      },
    );

    expect(monitoring.emitAlert).toHaveBeenCalledWith(
      expect.objectContaining({
        category: 'WEBHOOK',
        severity: 'critical',
        event: 'PAYMENT_WEBHOOK_AMOUNT_CURRENCY_MISMATCH',
        entityId: 'attempt_1',
        correlationId: 'corr_1',
        metadata: expect.objectContaining({
          paystackSecret: '[REDACTED]',
          webhookSignature: '[REDACTED]',
        }),
      }),
    );
  });

  describe('B.02 outdated checkout session reuse & late capture safety', () => {
    let previousPaymentsMode: string | undefined;

    beforeEach(() => {
      previousPaymentsMode = process.env.PAYMENTS_MODE;
      process.env.PAYMENTS_MODE = 'mock';
      process.env.ALLOW_PAYMENT_SIMULATION = 'true';
    });

    afterEach(() => {
      if (previousPaymentsMode === undefined) {
        delete process.env.PAYMENTS_MODE;
      } else {
        process.env.PAYMENTS_MODE = previousPaymentsMode;
      }
    });

    const baseDto = {
      customerName: 'Ada Okafor',
      shippingAddress: {
        firstName: 'Ada',
        lastName: 'Okafor',
        street: '1 Allen Avenue',
        city: 'Lagos',
        state: 'Lagos',
        country: 'Nigeria',
        phone: '08030000000',
      },
      contactInfo: { phone: '08030000000' },
      paymentMethod: PaymentMethod.BANK_TRANSFER,
      email: 'ada@example.com',
      idempotencyKey: 'idem-new',
      paymentData: {
        email: 'ada@example.com',
        phone: '+2348030000000',
        senderName: 'Ada Okafor',
        senderPhone: '+2348030000000',
        senderBankName: 'GTBank',
        transferPurpose: 'Order payment',
        consentAccepted: true,
        billingSameAsShipping: true,
      },
    };

    const makeDraft = (overrides: Record<string, any> = {}) => ({
      cartItemId: 'cart-1',
      brandId: 'brand-1',
      productId: 'prod-1',
      productName: 'Aso Oke Jacket',
      thumbnail: null,
      quantity: 1,
      selectedSize: 'M',
      selectedColor: 'Black',
      currency: 'NGN',
      unitPrice: 12000,
      lineTotal: 12000,
      sizingMode: 'NONE',
      requiredMeasurementKeys: [],
      sizeFitData: null,
      sizeRecommendationSnapshot: null,
      sourceSection: null,
      variantId: null,
      reserveInventory: false,
      sourceProduct: {
        id: 'prod-1',
        trackInventory: false,
        allowBackorders: true,
        totalStock: 10,
        sizeStock: null,
        sizes: ['M'],
        colors: ['Black'],
      },
      ...overrides,
    });

    it.each([
      [{ PAYSTACK_INITIALIZE_ENABLED: 'false' }, 'CHECKOUT_PAYMENT_UNAVAILABLE', 503],
      [{ PAYSTACK_SANDBOX_ACTOR_IDS: 'different-buyer' }, 'CHECKOUT_TEST_ACCOUNT_NOT_ALLOWED', 403],
    ])('rejects hosted checkout at the existing admission gate, before attempts or provider calls', async (patch, code, status) => {
      process.env.PAYMENTS_MODE = 'live';
      process.env.PAYSTACK_DEPLOYMENT = 'sit';
      process.env.PAYSTACK_SANDBOX_ACTOR_IDS = 'buyer_1';
      Object.assign(process.env, patch);
      const redis = { set: jest.fn().mockResolvedValue('OK'), eval: jest.fn().mockResolvedValue(1) };
      const prisma = { checkoutSession: { findFirst: jest.fn().mockResolvedValue(null) }, $transaction: jest.fn() } as any;
      const fxQuote = jest.fn().mockResolvedValue({ convertedAmount: new Prisma.Decimal('14500'), snapshot: { id: 'fixture-fx' } });
      const target = new PaymentService(
        prisma, { getBaseCurrency: () => 'NGN', quoteAndPersist: fxQuote } as any,
        {} as any, {} as any, {} as any, { getRedisClient: jest.fn().mockResolvedValue(redis) } as any,
      );
      jest.spyOn(target as any, 'loadUnifiedStandardLineDrafts').mockResolvedValue([makeDraft()]);
      jest.spyOn(target as any, 'loadUnifiedCustomLineDrafts').mockResolvedValue({ lines: [], blocked: [] });
      jest.spyOn(target as any, 'assertBuyerReservationAllowance').mockResolvedValue(undefined);
      const gateway = jest.spyOn(target as any, 'initializeGateway');
      await expect(target.initializeUnifiedCheckout({
        ...baseDto, paymentMethod: PaymentMethod.PAYSTACK, expectedTotalMinor: 1450000,
        expectedCurrency: 'NGN', acceptPaystackProviderFee: true,
        paymentData: { email: 'ada@example.com', phone: '+2348030000000', channel: 'CARD',
          consentAccepted: true, billingSameAsShipping: true, useSavedCard: false },
      } as any, 'buyer_1', 'corr-checkout-denied')).rejects.toMatchObject({ status, response: { code } });
      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(gateway).not.toHaveBeenCalled();
      expect(redis.eval).toHaveBeenCalled();
    });

    it('reuses an active session only when the authoritative checkout snapshot matches', async () => {
      const redis = {
        set: jest.fn().mockResolvedValue('OK'),
        eval: jest.fn().mockResolvedValue(1),
      };
      const target = new PaymentService(
        {} as any,
        { getBaseCurrency: () => 'NGN', quoteAndPersist: jest.fn() } as any,
        {} as any,
        {} as any,
        {} as any,
        { getRedisClient: jest.fn().mockResolvedValue(redis) } as any,
      );
      const snapshot = (target as any).computeUnifiedCheckoutSnapshot({
        userId: 'buyer_1',
        standardLineDrafts: [makeDraft()],
        customLineDrafts: [],
        shippingAddress: baseDto.shippingAddress,
        shippingState: 'Lagos',
        paymentMethod: PaymentMethod.BANK_TRANSFER,
        channel: '',
        savedCardId: null,
      });

      const prisma = {
        checkoutSession: {
          findFirst: jest
            .fn()
            .mockResolvedValueOnce(null)
            .mockResolvedValueOnce({
              id: 'session-active-1',
              buyerId: 'buyer_1',
              currency: 'NGN',
              paymentMethod: PaymentMethod.BANK_TRANSFER,
              summaryJson: {
                items: [{ name: 'Aso Oke Jacket', quantity: 1, price: 12000 }],
                subtotal: 12000,
                shippingCost: 2500,
                discount: 0,
                grandTotal: 14500,
                shippingState: 'Lagos',
                snapshotDigest: snapshot.snapshotDigest,
              },
              blockedLinesJson: { items: [] },
              inventoryReservations: [],
              lines: [],
              paymentAttempt: {
                id: 'attempt-active-1',
                buyerId: 'buyer_1',
                reference: 'TH-UC-active-1',
                provider: 'BANK_TRANSFER',
                status: 'PENDING',
                currency: 'NGN',
                settlementCurrency: 'NGN',
                settlementAmount: 14500,
                amount: 14500,
                channel: null,
                expiresAt: new Date(Date.now() + 10 * 60 * 1000),
              },
            }),
        },
        $transaction: jest.fn(),
      } as any;
      (target as any).prisma = prisma;
      jest
        .spyOn(target as any, 'loadUnifiedStandardLineDrafts')
        .mockResolvedValue([makeDraft()]);
      jest
        .spyOn(target as any, 'loadUnifiedCustomLineDrafts')
        .mockResolvedValue({ lines: [], blocked: [] });

      const reuseGateway=jest.spyOn(target as any,'initializeGateway').mockRejectedValue(new Error('unexpected active reuse provider initialization'));
      const reuseSettlement=jest.spyOn(target as any,'settleAttemptBeforeReplacement').mockRejectedValue(new Error('unexpected active reuse provider verification'));
      const result = await target.initializeUnifiedCheckout(
        baseDto as any,
        'buyer_1',
        'corr-reuse',
      );
      expect(reuseGateway).not.toHaveBeenCalled();
      expect(reuseSettlement).not.toHaveBeenCalled();
      expect(result).toMatchObject({reference:'TH-UC-active-1',reused:true,nextAction:{type:'PENDING_CONFIRMATION'}});
      expect(result).not.toHaveProperty('providerAccessCode');
      expect(result).not.toHaveProperty('authorizationUrl');
      expect(result).not.toHaveProperty('bankAccount');
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('matches on the channel the client sent, not the one the gateway filled in', () => {
      const target = new PaymentService(
        {} as any,
        { getBaseCurrency: () => 'NGN' } as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
      );
      const snapshotFor = (channel: string) =>
        (target as any).computeUnifiedCheckoutSnapshot({
          userId: 'buyer_1',
          standardLineDrafts: [makeDraft()],
          customLineDrafts: [],
          shippingAddress: baseDto.shippingAddress,
          shippingState: 'Lagos',
          paymentMethod: PaymentMethod.BANK_TRANSFER,
          channel,
          savedCardId: null,
        });
      const matches = (
        attempt: { channel: string | null; requestSnapshot: any },
        current: any,
        stored: any = current,
      ) =>
        (target as any).doesSessionMatchUnifiedSnapshot(
          {
            buyerId: 'buyer_1',
            currency: 'NGN',
            paymentMethod: PaymentMethod.BANK_TRANSFER,
            summaryJson: { snapshotDigest: stored.snapshotDigest },
          },
          { buyerId: 'buyer_1', savedPaymentMethodId: null, ...attempt },
          current,
        );
      const noChannel = snapshotFor('');
      const card = snapshotFor('CARD');

      expect(
        matches({ channel: 'BANK_TRANSFER', requestSnapshot: {} }, noChannel),
      ).toBe(true);
      expect(
        matches(
          { channel: 'CARD', requestSnapshot: { channel: 'CARD' } },
          noChannel,
          card,
        ),
      ).toBe(false);
      expect(matches({ channel: 'CARD', requestSnapshot: {} }, card)).toBe(
        true,
      );
    });

    it('supersedes an active session when cart quantity or shipping state changes', async () => {
      const redis = {
        set: jest.fn().mockResolvedValue('OK'),
        eval: jest.fn().mockResolvedValue(1),
      };
      const fxRateService = {
        getBaseCurrency: () => 'NGN',
        quoteAndPersist: jest.fn().mockResolvedValue({
          convertedAmount: 27500,
          snapshot: { id: 'fx-new' },
        }),
      };
      const prisma = {
        checkoutSession: {
          findMany: jest.fn().mockResolvedValue([]),
          findFirst: jest
            .fn()
            .mockResolvedValueOnce(null)
            .mockResolvedValueOnce({
              id: 'session-old-1',
              buyerId: 'buyer_1',
              currency: 'NGN',
              paymentMethod: PaymentMethod.BANK_TRANSFER,
              summaryJson: {
                shippingState: 'Lagos',
                snapshotDigest: 'stale-digest-from-1-item',
              },
              blockedLinesJson: { items: [] },
              inventoryReservations: [],
              lines: [],
              paymentAttempt: {
                id: 'attempt-old-1',
                buyerId: 'buyer_1',
                reference: 'TH-UC-old-1',
                provider: 'BANK_TRANSFER',
                status: 'PENDING',
                currency: 'NGN',
                settlementCurrency: 'NGN',
                settlementAmount: 14500,
                amount: 14500,
                channel: null,
                expiresAt: new Date(Date.now() + 10 * 60 * 1000),
              },
            }),
          create: jest.fn().mockResolvedValue({
            id: 'session-new-2',
            summaryJson: {
              items: [{ name: 'Aso Oke Jacket', quantity: 2, price: 12000 }],
              subtotal: 24000,
              shippingCost: 3500,
              discount: 0,
              grandTotal: 27500,
              shippingState: 'Abuja',
            },
            blockedLinesJson: { items: [] },
          }),
          update: jest.fn().mockResolvedValue({ id: 'session-new-2' }),
        },
        checkoutSessionLine: {
          create: jest.fn().mockResolvedValue({ id: 'line-new-1' }),
        },
        product: {
          findMany: jest.fn().mockResolvedValue([
            {
              id: 'prod-1',
              name: 'Aso Oke Jacket',
              totalStock: 10,
              sizeStock: null,
              trackInventory: false,
              allowBackorders: true,
              deletedAt: null,
              archivedAt: null,
              isActive: true,
              publishAt: null,
              standardCheckoutEnabled: true,
            },
          ]),
        },
        paymentAttempt: {
          create: jest.fn().mockResolvedValue({
            id: 'attempt-new-2',
            buyerId: 'buyer_1',
            reference: 'TH-UC-new-2',
            provider: 'BANK_TRANSFER',
            status: 'PROCESSING',
            currency: 'NGN',
            settlementCurrency: 'NGN',
            settlementAmount: 27500,
            amount: 27500,
          }),
          update: jest.fn().mockResolvedValue({
            id: 'attempt-new-2',
            buyerId: 'buyer_1',
            reference: 'TH-UC-new-2',
            provider: 'BANK_TRANSFER',
            status: 'PENDING',
            currency: 'NGN',
            settlementCurrency: 'NGN',
            settlementAmount: 27500,
            amount: 27500,
            channel: 'BANK_TRANSFER',
          }),
        },
        paymentEvent: {
          create: jest.fn().mockResolvedValue({ id: 'evt-1' }),
        },
        $queryRaw: jest.fn().mockResolvedValue([]),
        $transaction: jest.fn(async (cb: any) => cb(prisma)),
      } as any;
      const target = new PaymentService(
        prisma,
        fxRateService as any,
        {} as any,
        {} as any,
        {} as any,
        { getRedisClient: jest.fn().mockResolvedValue(redis) } as any,
      );
      process.env.PAYMENTS_MODE = 'mock';
      process.env.ALLOW_PAYMENT_SIMULATION = 'true';
      jest
        .spyOn(target as any, 'loadUnifiedStandardLineDrafts')
        .mockResolvedValue([makeDraft({ quantity: 2, lineTotal: 24000 })]);
      jest
        .spyOn(target as any, 'loadUnifiedCustomLineDrafts')
        .mockResolvedValue({ lines: [], blocked: [] });
      const applyStatusSpy = jest
        .spyOn(target as any, 'applyAttemptStatus')
        .mockResolvedValue({ status: 'CANCELLED', reference: 'TH-UC-old-1' });
      jest
        .spyOn(target as any, 'initializeGateway')
        .mockResolvedValue({
          gateway: 'BANK_TRANSFER',
          status: 'PENDING',
          channel: 'BANK_TRANSFER',
        });

      const updatedDto = {
        ...baseDto,
        shippingAddress: { ...baseDto.shippingAddress, state: 'Abuja' },
      };
      const result = await target.initializeUnifiedCheckout(
        updatedDto as any,
        'buyer_1',
        'corr-supersede',
      );

      expect(applyStatusSpy).toHaveBeenCalledWith(
        'TH-UC-old-1',
        'buyer_1',
        'CANCELLED',
        'initialize',
        expect.objectContaining({
          eventPayload: expect.objectContaining({
            reason: 'CHECKOUT_SESSION_SUPERSEDED',
          }),
        }),
      );
      expect(result.checkoutSessionId).toBe('session-new-2');
      expect(result.settlementAmount).toBe(27500);
    });

    it('rejects reusing an active idempotencyKey when shipping state changed', async () => {
      const redis = {
        set: jest.fn().mockResolvedValue('OK'),
        eval: jest.fn().mockResolvedValue(1),
      };
      const prisma = {
        checkoutSession: {
          findFirst: jest.fn().mockResolvedValueOnce({
            id: 'session-idem-1',
            buyerId: 'buyer_1',
            paymentMethod: PaymentMethod.BANK_TRANSFER,
            summaryJson: { shippingState: 'Lagos' },
            paymentAttempt: {
              id: 'attempt-idem-1',
              buyerId: 'buyer_1',
              reference: 'TH-UC-idem-1',
              status: 'PENDING',
              expiresAt: new Date(Date.now() + 10 * 60 * 1000),
            },
          }),
        },
      } as any;
      const target = new PaymentService(
        prisma,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        { getRedisClient: jest.fn().mockResolvedValue(redis) } as any,
      );

      await expect(
        target.initializeUnifiedCheckout(
          {
            ...baseDto,
            shippingAddress: { ...baseDto.shippingAddress, state: 'Abuja' },
          } as any,
          'buyer_1',
          'corr-conflict',
        ),
      ).rejects.toBeInstanceOf(ConflictException);
    });

    it('records an operational alert and payment event on late PAID webhook for superseded/expired attempt without fulfilling', async () => {
      const supersededAttempt = {
        id: 'attempt-superseded',
        buyerId: 'buyer_1',
        reference: 'TH-UC-superseded',
        subjectType: PaymentSubjectType.UNIFIED_CHECKOUT,
        status: 'CANCELLED',
        amount: 14500,
        currency: 'NGN',
        ...origin, provider: 'PAYSTACK',
        correlationId: 'corr-late',
        responseSnapshot: { supersededAt: '2026-11-30T10:00:00.000Z' },
      };
      const tx = {
        $queryRaw: jest.fn().mockResolvedValue([supersededAttempt]),
        paymentAttempt: {
          findUnique: jest.fn().mockResolvedValue(supersededAttempt),
          update: jest.fn().mockResolvedValue({}),
        },
        paymentEvent: {
          create: jest.fn().mockResolvedValue({}),
        },
        paymentAttemptRetryHistory: {
          create: jest.fn().mockResolvedValue({}),
        },
        operationalAlert: {
          upsert: jest.fn().mockResolvedValue({}),
        },
      };
      const prisma = {
        paymentAttempt: {
          findUnique: jest.fn().mockResolvedValue({
            id: 'attempt-superseded',
            buyerId: 'buyer_1',
            reference: 'TH-UC-superseded',
            subjectType: PaymentSubjectType.UNIFIED_CHECKOUT,
            status: 'CANCELLED',
            amount: 14500,
            currency: 'NGN',
            ...origin, provider: 'PAYSTACK',
            correlationId: 'corr-late',
          }),
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
        paymentEvent: {
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
        $transaction: jest.fn(async (cb: any) => cb(tx)),
      } as any;
      const target = new PaymentService(
        prisma,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
      );
      const finalizeSpy = jest
        .spyOn(target as any, 'finalizeUnifiedCheckoutAttempt')
        .mockResolvedValue(null);
      const verifySpy = jest
        .spyOn(target as any, 'verifyPaystackAttempt')
        .mockResolvedValue({
          status: 'PAID',
          evidence: {
            outcome: 'CONFIRMED',
            reasons: [],
            rawStatus: 'success',
            reference: 'TH-UC-superseded',
            transactionId: '998877',
            currency: 'NGN',
            amountMinor: 1450000,
            expectedMinor: 1450000,
          },
          rawStatus: 'success',
          reference: 'TH-UC-superseded',
          transactionId: '998877',
          amount: 14500,
          currency: 'NGN',
        });

      await (target as any).processWebhookPayload(
        'PAYSTACK',
        {
          event: 'charge.success',
          data: {
            id: 998877,
            reference: 'TH-UC-superseded',
            domain: 'test',
            status: 'success',
            amount: 1450000,
            currency: 'NGN',
          },
        },
        'TH-UC-superseded',
        'test:fixture:evt-late-1',
        { source: 'QUEUE', correlationId: 'corr-late' },
      );

      expect(verifySpy).toHaveBeenCalled();
      expect(finalizeSpy).not.toHaveBeenCalled();
      expect(tx.paymentEvent.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            type: 'LATE_PAYMENT_ON_TERMINAL_ATTEMPT',
          }),
        }),
      );
      expect(tx.operationalAlert.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { dedupeKey: 'late-payment-terminal:attempt-superseded' },
        }),
      );
    });
  });

  describe('B.04 Paystack chargebacks & dispute webhooks', () => {
    it('routes charge.dispute.create via data.transaction.reference, freezes escrow without premature debit, and handles resolution', async () => {
      process.env.PAYSTACK_SECRET_KEY = testSecret;
      process.env.PAYSTACK_WEBHOOK_IP_ALLOWLIST_DISABLED = 'false';

      const holdRow = {
        id: 'hold-1',
        orderId: 'order-1',
        brandId: 'brand-1',
        currency: 'NGN',
        totalAmount: new Prisma.Decimal('10000.00'),
        firstReleasedAt: new Date('2026-11-20T10:00:00.000Z'),
        firstReleaseAmount: new Prisma.Decimal('6000.00'),
        firstReleaseCommissionAmount: new Prisma.Decimal('600.00'),
        firstReleaseNetAmount: new Prisma.Decimal('5400.00'),
        secondReleasedAt: null,
        secondReleaseAmount: new Prisma.Decimal('4000.00'),
        secondReleaseCommissionAmount: new Prisma.Decimal('400.00'),
        secondReleaseNetAmount: new Prisma.Decimal('3600.00'),
        status: EscrowHoldStatus.PARTIALLY_RELEASED,
        frozenAt: null,
        frozenById: null,
      };

      let currentAttempt: Record<string, any> = {
        id: 'attempt-disp-1',
        buyerId: 'buyer-1',
        reference: 'TH-UC-disp-1',
        ...origin, provider: 'PAYSTACK',
        status: 'PAID',
        amount: 10000,
        settlementAmount: 10000,
        currency: 'NGN',
        settlementCurrency: 'NGN',
        responseSnapshot: {},
      };

      const tx: any = {
        $queryRaw: jest.fn(async () => [currentAttempt]),
        paymentAttempt: {
          findUnique: jest.fn(async () => currentAttempt),
          update: jest.fn().mockResolvedValue({}),
        },
        order: {
          findMany: jest.fn().mockResolvedValue([
            {
              id: 'order-1',
              brandId: 'brand-1',
              totalAmount: new Prisma.Decimal('10000.00'),
              currency: 'NGN',
            },
          ]),
        },
        customOrder: {
          findMany: jest.fn().mockResolvedValue([]),
        },
        escrowHold: {
          findUnique: jest.fn().mockResolvedValue(holdRow),
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
        standardOrderRefund: {
          findUnique: jest.fn().mockResolvedValue(null),
        },
        paymentEvent: {
          create: jest.fn().mockResolvedValue({}),
        },
        paymentAttemptRetryHistory: {
          create: jest.fn().mockResolvedValue({}),
        },
        operationalAlert: {
          upsert: jest.fn().mockResolvedValue({}),
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
      };

      const prisma = {
        paymentAttempt: {
          findUnique: tx.paymentAttempt.findUnique,
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
        paymentEvent: {
          create: jest.fn().mockResolvedValue({ id: 'pe-1' }),
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
          findFirst: jest.fn(async () => ({
            id: 'pe-1',
            paymentAttemptId: currentAttempt.id,
            payload: prisma.paymentEvent.create.mock.calls.at(-1)?.[0]?.data?.payload,
            processingAttempts: 1,
            correlationId: null,
          })),
        },
        $transaction: jest.fn(async (cb: any) => cb(tx)),
      } as any;

      const standardEscrow = {
        freezeHold: jest.fn().mockResolvedValue(undefined),
        unfreezeHold: jest.fn().mockResolvedValue(undefined),
        lockHoldByOrderId: jest.fn().mockResolvedValue(holdRow),
      };
      const brandBalance = {
        raiseAdjustment: jest.fn().mockResolvedValue({ id: 'adj-cb-1' }),
      };
      const ledgerService = {
        postTransaction: jest.fn().mockResolvedValue({ id: 'ledger-cb-1' }),
      };

      const target = new PaymentService(
        prisma,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        'https://api.paystack.co',
        undefined,
        standardEscrow as any,
        brandBalance as any,
        ledgerService as any,
      );

      const createBody = {
        event: 'charge.dispute.create',
        data: {
          id: 551122,
          refund_amount: 1000000,
          currency: 'NGN',
          status: 'awaiting-merchant-feedback',
          updated_at: '2026-11-30T10:00:00Z',
          transaction: { id: 778899, reference: 'TH-UC-disp-1', amount: 1000000 },
        },
      };
      const rawCreate = Buffer.from(JSON.stringify(createBody));
      const createSig = createHmac('sha512', process.env.PAYSTACK_SECRET_KEY)
        .update(rawCreate)
        .digest('hex');

      await target.handleWebhook('PAYSTACK', createBody, {
        headers: { 'x-paystack-signature': createSig },
        rawBody: rawCreate.toString('utf8'),
        remoteAddress: '127.0.0.1',
      });

      expect(standardEscrow.freezeHold).toHaveBeenCalledWith(
        tx,
        'order-1',
        'system-paystack-dispute',
        'PAYSTACK_DISPUTE:551122',
      );
      expect(brandBalance.raiseAdjustment).not.toHaveBeenCalled();

      currentAttempt = {
        id: 'attempt-disp-1',
        buyerId: 'buyer-1',
        reference: 'TH-UC-disp-1',
        ...origin, provider: 'PAYSTACK',
        status: 'PAID',
        amount: 10000,
        settlementAmount: 10000,
        currency: 'NGN',
        settlementCurrency: 'NGN',
        responseSnapshot: {
          hasActivePaystackDispute: true,
          paystackDisputes: { '551122': { outcome: 'OPEN' } },
        },
      };

      const resolveLostBody = {
        event: 'charge.dispute.resolve',
        data: {
          id: 551122,
          refund_amount: 1000000,
          currency: 'NGN',
          status: 'resolved',
          resolution: 'merchant-accepted',
          updated_at: '2026-11-30T12:00:00Z',
          transaction: { id: 778899, reference: 'TH-UC-disp-1', amount: 1000000 },
        },
      };
      const rawLost = Buffer.from(JSON.stringify(resolveLostBody));
      const lostSig = createHmac('sha512', process.env.PAYSTACK_SECRET_KEY)
        .update(rawLost)
        .digest('hex');

      await target.handleWebhook('PAYSTACK', resolveLostBody, {
        headers: { 'x-paystack-signature': lostSig },
        rawBody: rawLost.toString('utf8'),
        remoteAddress: '127.0.0.1',
      });

      expect(brandBalance.raiseAdjustment).toHaveBeenCalledWith(
        tx,
        expect.objectContaining({
          brandId: 'brand-1',
          type: 'CHARGEBACK',
          amount: new Prisma.Decimal('5400.00'),
          sourceKey: 'paystack-chargeback:551122:order:order-1',
        }),
      );
      expect(ledgerService.postTransaction).toHaveBeenCalledWith(
        tx,
        expect.objectContaining({
          idempotencyKey: 'ledger:chargeback:551122:order:order-1',
          totalAmount: new Prisma.Decimal('10000.00'),
        }),
      );

      currentAttempt = {
        id: 'attempt-disp-1',
        buyerId: 'buyer-1',
        reference: 'TH-UC-disp-1',
        ...origin, provider: 'PAYSTACK',
        status: 'PAID',
        amount: 10000,
        settlementAmount: 10000,
        currency: 'NGN',
        settlementCurrency: 'NGN',
        responseSnapshot: {
          hasActivePaystackDispute: false,
          hasLostPaystackChargeback: true,
          paystackDisputes: { '551122': { outcome: 'LOST' } },
        },
      };

      await (target as any).processPaystackDisputeWebhook(
        { id: 'attempt-disp-1', reference: 'TH-UC-disp-1', currency: 'NGN' },
        { event: 'charge.dispute.remind', data: { id: 551122, status: 'awaiting-merchant-feedback' } },
        'charge.dispute.remind',
        'evt-remind-stale',
        'corr-stale',
      );

      expect(tx.paymentEvent.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            type: 'PAYSTACK_DISPUTE_STALE_EVENT',
          }),
        }),
      );
    });
  });

  describe('B.05 exact minor-unit verification', () => {
    it('rejects 1-kobo difference and missing currency in verifyPaystackAttempt, accepts exact match and JPY minor units', async () => {
      process.env.PAYSTACK_SECRET_KEY = testSecret;

      jest.spyOn(global, 'fetch').mockResolvedValueOnce({
        ok: true,
        json: jest.fn().mockResolvedValue({
          status: true,
          data: {
            reference: 'TH-UC-1kobo',
            amount: 14499,
            currency: 'NGN',
            status: 'success',
          },
        }),
      } as any);

      await expect(
        (service as any).verifyPaystackAttempt({ ...origin,
          reference: 'TH-UC-1kobo',
          amount: 145,
          currency: 'NGN',
        }),
      ).resolves.toMatchObject({
        status: 'PROCESSING',
        evidence: { outcome: 'DISCREPANCY', reasons: expect.arrayContaining(['UNDERPAID']) },
      });

      jest.spyOn(global, 'fetch').mockResolvedValueOnce({
        ok: true,
        json: jest.fn().mockResolvedValue({
          status: true,
          data: {
            reference: 'TH-UC-frac',
            amount: 14500.5,
            currency: 'NGN',
            status: 'success',
          },
        }),
      } as any);

      await expect(
        (service as any).verifyPaystackAttempt({ ...origin,
          reference: 'TH-UC-frac',
          amount: 145,
          currency: 'NGN',
        }),
      ).resolves.toMatchObject({
        status: 'PROCESSING',
        evidence: { outcome: 'INCOMPLETE', reasons: expect.arrayContaining(['INVALID_AMOUNT']) },
      });

      jest.spyOn(global, 'fetch').mockResolvedValueOnce({
        ok: true,
        json: jest.fn().mockResolvedValue({
          status: true,
          data: {
            reference: 'TH-UC-nocur',
            amount: 14500,
            status: 'success',
          },
        }),
      } as any);

      await expect(
        (service as any).verifyPaystackAttempt({ ...origin,
          reference: 'TH-UC-nocur',
          amount: 145,
          currency: 'NGN',
        }),
      ).resolves.toMatchObject({
        status: 'PROCESSING',
        evidence: { outcome: 'INCOMPLETE', reasons: expect.arrayContaining(['MISSING_CURRENCY']) },
      });

      jest.spyOn(global, 'fetch').mockResolvedValueOnce({
        ok: true,
        json: jest.fn().mockResolvedValue({
          status: true,
          data: {
            id: 334455,
            domain: 'test',
            reference: 'TH-UC-jpy',
            amount: 1500,
            currency: 'JPY',
            status: 'success',
          },
        }),
      } as any);

      await expect(
        (service as any).verifyPaystackAttempt({ ...origin,
          reference: 'TH-UC-jpy',
          amount: 1500,
          currency: 'JPY',
        }),
      ).resolves.toMatchObject({
        status: 'PAID',
        amount: 1500,
        currency: 'JPY',
      });
    });
  });

  describe('B.07 & B.08 mock/bank-transfer live hardening', () => {
    it('blocks BANK_TRANSFER initialization directly in live mode', async () => {
      process.env.PAYMENTS_MODE = 'live';
      await expect(
        (service as any).initBankTransfer(
          'TH-UC-bt-live',
          { senderName: 'Ada' },
          15000,
          'NGN',
          'https://app.weaz.com/bag/payment-return',
        ),
      ).rejects.toThrow('Bank transfer checkout is only available in mock test mode');
    });

    it('fails startup in staging/sit if mock mode or payment simulation is enabled, or when sk_live_ is present', () => {
      const prevAppEnv = process.env.APP_ENV;
      const prevAllowSim = process.env.ALLOW_PAYMENT_SIMULATION;
      const prevSecret = process.env.PAYSTACK_SECRET_KEY;

      try {
        process.env.NODE_ENV = 'test';
        process.env.APP_ENV = 'staging';
        process.env.PAYMENTS_MODE = 'mock';
      process.env.ALLOW_PAYMENT_SIMULATION = 'true';
        delete process.env.PAYSTACK_SECRET_KEY;
        expect(() => service.onModuleInit()).toThrow(
          'PAYMENTS_MODE must be set to "live" outside local development and automated test environments.',
        );

        process.env.PAYMENTS_MODE = 'live';
        process.env.ALLOW_PAYMENT_SIMULATION = 'true';
        expect(() => service.onModuleInit()).toThrow(
          'ALLOW_PAYMENT_SIMULATION cannot be enabled outside local development and automated test environments.',
        );

        delete process.env.APP_ENV;
        process.env.NODE_ENV = 'test';
        process.env.PAYMENTS_MODE = 'mock';
      process.env.ALLOW_PAYMENT_SIMULATION = 'true';
        process.env.ALLOW_PAYMENT_SIMULATION = 'false';
        process.env.PAYSTACK_SECRET_KEY = 'sk_live_dangerous_key';
        expect(() => service.onModuleInit()).toThrow(
          'Mock payments and payment simulation cannot be enabled when a live Paystack secret key (sk_live_*) is configured.',
        );
      } finally {
        if (prevAppEnv === undefined) delete process.env.APP_ENV;
        else process.env.APP_ENV = prevAppEnv;
        if (prevAllowSim === undefined) delete process.env.ALLOW_PAYMENT_SIMULATION;
        else process.env.ALLOW_PAYMENT_SIMULATION = prevAllowSim;
        if (prevSecret === undefined) delete process.env.PAYSTACK_SECRET_KEY;
        else process.env.PAYSTACK_SECRET_KEY = prevSecret;
      }
    });

    it('refuses allowPaymentSimulation and client statusHint outside local dev/test or with sk_live_', () => {
      const prevAppEnv = process.env.APP_ENV;
      const prevAllowSim = process.env.ALLOW_PAYMENT_SIMULATION;
      const prevSecret = process.env.PAYSTACK_SECRET_KEY;

      try {
        process.env.NODE_ENV = 'staging';
        process.env.PAYMENTS_MODE = 'mock';
      process.env.ALLOW_PAYMENT_SIMULATION = 'true';
        process.env.ALLOW_PAYMENT_SIMULATION = 'true';
        expect((service as any).allowPaymentSimulation()).toBe(false);

        const resolved = (service as any).resolveVerificationStatus(
          {
            provider: 'BANK_TRANSFER',
            providerMode: 'mock',
            status: 'PENDING',
            responseSnapshot: {},
          },
          { reference: 'TH-UC-hint', gateway: 'BANK_TRANSFER', statusHint: 'success' },
        );
        expect(resolved).toBe('PENDING');

        process.env.NODE_ENV = 'test';
        process.env.PAYSTACK_SECRET_KEY = 'sk_live_prod';
        expect((service as any).allowPaymentSimulation()).toBe(false);
      } finally {
        if (prevAppEnv === undefined) delete process.env.APP_ENV;
        else process.env.APP_ENV = prevAppEnv;
        if (prevAllowSim === undefined) delete process.env.ALLOW_PAYMENT_SIMULATION;
        else process.env.ALLOW_PAYMENT_SIMULATION = prevAllowSim;
        if (prevSecret === undefined) delete process.env.PAYSTACK_SECRET_KEY;
        else process.env.PAYSTACK_SECRET_KEY = prevSecret;
      }
    });
  });

  describe('Phase 2.1 Group 2 (CYCLE-B-REV-02 & CYCLE-B-REV-04): Chargeback ledger & dispute outcomes', () => {
    const buildDisputeHarness = (overrides?: {
      attempt?: Record<string, any>;
      standardOrders?: any[];
      customOrders?: any[];
      holdRow?: any;
      standardRefund?: any;
      customAllocations?: any[];
      customRefundSum?: Prisma.Decimal | number | null;
      liveCustomOrder?: any;
      unfreezeHold?: jest.Mock;
      postCustomOrderFinalRelease?: jest.Mock;
      lockBrand?: jest.Mock;
      reconcileRecoveries?: jest.Mock;
    }) => {
      let currentAttempt: Record<string, any> = {
        id: 'attempt-rev24-1',
        buyerId: 'buyer-1',
        reference: 'TH-UC-rev24-1',
        ...origin, provider: 'PAYSTACK',
        status: 'PAID',
        amount: 10000,
        settlementAmount: 10000,
        currency: 'NGN',
        settlementCurrency: 'NGN',
        responseSnapshot: {
          hasActivePaystackDispute: true,
          paystackDisputes: { '9001': { outcome: 'OPEN' } },
        },
        ...(overrides?.attempt ?? {}),
      };

      const tx: any = {
        $queryRaw: jest.fn(async () => [currentAttempt]),
        paymentAttempt: {
          findUnique: jest.fn(async () => currentAttempt),
          update: jest.fn(async ({ data }: any) => {
            currentAttempt = { ...currentAttempt, ...data };
            return currentAttempt;
          }),
        },
        order: {
          findMany: jest.fn().mockResolvedValue(overrides?.standardOrders ?? []),
        },
        customOrder: {
          findMany: jest.fn().mockResolvedValue(overrides?.customOrders ?? []),
          findUnique: jest.fn(async ({ select }: any) => {
            const row = overrides?.liveCustomOrder ?? null;
            const included = select?.disputes?.where?.status?.in;
            return row && included ? {
              ...row,
              disputes: (row.disputes ?? []).filter((dispute: any) => !dispute.status || included.includes(dispute.status)),
            } : row;
          }),
        },
        escrowHold: {
          findUnique: jest.fn().mockResolvedValue(overrides?.holdRow ?? null),
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
        standardOrderRefund: {
          findUnique: jest
            .fn()
            .mockResolvedValue(overrides?.standardRefund ?? null),
        },
        customOrderLedgerAllocation: {
          findMany: jest
            .fn()
            .mockResolvedValue(overrides?.customAllocations ?? []),
          updateMany: jest.fn().mockResolvedValue({
            count: (overrides?.customAllocations ?? []).length,
          }),
        },
        customOrderQueueRefund: {
          aggregate: jest.fn().mockResolvedValue({
            _sum: { amount: overrides?.customRefundSum ?? null },
          }),
        },
        paymentEvent: {
          create: jest.fn().mockResolvedValue({}),
        },
        paymentAttemptRetryHistory: {
          create: jest.fn().mockResolvedValue({}),
        },
        operationalAlert: {
          upsert: jest.fn().mockResolvedValue({}),
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
      };

      const prisma = {
        paymentAttempt: {
          findUnique: tx.paymentAttempt.findUnique,
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
        paymentEvent: {
          create: jest.fn().mockResolvedValue({ id: 'pe-rev' }),
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
        $transaction: jest.fn(async (cb: any) => cb(tx)),
      } as any;

      const standardEscrow = {
        freezeHold: jest.fn().mockResolvedValue(undefined),
        unfreezeHold: overrides?.unfreezeHold ?? jest.fn().mockResolvedValue(undefined),
        lockHoldByOrderId: jest.fn().mockResolvedValue(overrides?.holdRow ?? null),
      };
      const brandBalance = {
        raiseAdjustment: jest.fn().mockResolvedValue({ id: 'adj-rev' }),
        lockBrand: overrides?.lockBrand ?? jest.fn().mockResolvedValue(undefined),
        reconcileRecoveries:
          overrides?.reconcileRecoveries ?? jest.fn().mockResolvedValue(undefined),
      };
      const ledgerService = {
        postTransaction: jest.fn().mockResolvedValue({ id: 'ledger-rev' }),
        postCustomOrderImmediateRelease: jest.fn().mockResolvedValue({ id: 'ledger-immediate-rev' }),
        postCustomOrderFinalRelease:
          overrides?.postCustomOrderFinalRelease ??
          jest.fn().mockResolvedValue({ id: 'ledger-final-rev' }),
      };

      const target = new PaymentService(
        prisma,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        'https://api.paystack.co',
        undefined,
        standardEscrow as any,
        brandBalance as any,
        ledgerService as any,
      );

      return {
        target,
        tx,
        prisma,
        standardEscrow,
        brandBalance,
        ledgerService,
        getAttempt: () => currentAttempt,
      };
    };

    it('REV-02: uses canonical BRAND_WALLET account on standard chargebacks and ignores FAILED refunds on partial chargebacks', async () => {
      const holdRow = {
        id: 'hold-rev2-std',
        orderId: 'order-std-1',
        brandId: 'brand-std-1',
        currency: 'NGN',
        totalAmount: new Prisma.Decimal('10000.00'),
        firstReleasedAt: new Date('2026-11-20T10:00:00.000Z'),
        firstReleaseAmount: new Prisma.Decimal('5000.00'),
        firstReleaseCommissionAmount: new Prisma.Decimal('500.00'),
        firstReleaseNetAmount: new Prisma.Decimal('4500.00'),
        secondReleasedAt: null,
        secondReleaseAmount: new Prisma.Decimal('5000.00'),
        secondReleaseCommissionAmount: new Prisma.Decimal('500.00'),
        secondReleaseNetAmount: new Prisma.Decimal('4500.00'),
        status: EscrowHoldStatus.PARTIALLY_RELEASED,
        frozenAt: null,
        frozenById: null,
      };

      const failedRefundHarness = buildDisputeHarness({
        standardOrders: [
          {
            id: 'order-std-1',
            brandId: 'brand-std-1',
            totalAmount: new Prisma.Decimal('10000.00'),
            currency: 'NGN',
          },
        ],
        holdRow,
        standardRefund: {
          status: 'FAILED',
          settlementAmount: new Prisma.Decimal('10000.00'),
        },
      });

      await (failedRefundHarness.target as any).processPaystackDisputeWebhook(
        failedRefundHarness.getAttempt(),
        {
          event: 'charge.dispute.resolve',
          data: {
            id: 9001,
            refund_amount: 800000, // 8000 NGN partial chargeback
            currency: 'NGN',
            status: 'resolved',
            resolution: 'merchant-lost',
            transaction: { reference: 'TH-UC-rev24-1', amount: 1000000 },
          },
        },
        'charge.dispute.resolve',
        'evt-std-lost',
        'corr-std-lost',
      );

      expect(failedRefundHarness.brandBalance.raiseAdjustment).toHaveBeenCalledWith(
        failedRefundHarness.tx,
        expect.objectContaining({
          brandId: 'brand-std-1',
          type: 'CHARGEBACK',
          amount: new Prisma.Decimal('2700.00'),
        }),
      );
      const ledgerArg =
        failedRefundHarness.ledgerService.postTransaction.mock.calls[0][1];
      expect(ledgerArg.lines).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            code: 'BRAND_WALLET:brand-std-1',
            direction: 'DEBIT',
            amount: new Prisma.Decimal('2700.00'),
          }),
          expect.objectContaining({
            code: 'SYSTEM:STANDARD_ORDER_ESCROW',
            direction: 'DEBIT',
            amount: new Prisma.Decimal('5000.00'),
          }),
          expect.objectContaining({
            code: 'SYSTEM:PLATFORM_COMMISSION_REVENUE',
            direction: 'DEBIT',
            amount: new Prisma.Decimal('300.00'),
          }),
          expect.objectContaining({
            code: 'SYSTEM:GATEWAY_RECEIVABLES',
            direction: 'CREDIT',
            amount: new Prisma.Decimal('8000.00'),
          }),
        ]),
      );
      expect(
        ledgerArg.lines.some((line: any) =>
          String(line.code).startsWith('BRAND:'),
        ),
      ).toBe(false);

      const settledRefundHarness = buildDisputeHarness({
        standardOrders: [
          {
            id: 'order-std-1',
            brandId: 'brand-std-1',
            totalAmount: new Prisma.Decimal('10000.00'),
            currency: 'NGN',
          },
        ],
        holdRow,
        standardRefund: {
          status: 'SETTLED',
          settlementAmount: new Prisma.Decimal('10000.00'),
        },
      });
      await (settledRefundHarness.target as any).processPaystackDisputeWebhook(
        settledRefundHarness.getAttempt(),
        {
          event: 'charge.dispute.resolve',
          data: {
            id: 9001,
            refund_amount: 1000000,
            currency: 'NGN',
            status: 'resolved',
            resolution: 'merchant-lost',
            transaction: { reference: 'TH-UC-rev24-1', amount: 1000000 },
          },
        },
        'charge.dispute.resolve',
        'evt-std-settled',
        'corr-std-settled',
      );
      expect(settledRefundHarness.brandBalance.raiseAdjustment).not.toHaveBeenCalled();
      expect(settledRefundHarness.ledgerService.postTransaction).not.toHaveBeenCalled();
    });

    it('REV-02: posts balanced custom-order REVERSAL ledger using split allocations, excludes PLACEMENT_CAPTURE and FAILED refunds, and is idempotent on replay', async () => {
      const customHarness = buildDisputeHarness({
        attempt: {
          amount: 20000,
          settlementAmount: 20000,
        },
        customOrders: [
          {
            id: 'co-1',
            brandId: 'brand-custom-1',
            buyerPriceSummaryJson: { grandTotal: 20000 },
            currency: 'NGN',
          },
        ],
        customAllocations: [
          {
            id: 'alloc-place',
            allocationType: CustomOrderLedgerAllocationType.PLACEMENT_CAPTURE,
            status: CustomOrderLedgerAllocationStatus.HELD,
            amount: new Prisma.Decimal('20000.00'),
            commissionAmount: new Prisma.Decimal('2000.00'),
            netBrandAmount: new Prisma.Decimal('18000.00'),
            payoutId: null,
            paidOutAt: null,
          },
          {
            id: 'alloc-accept',
            allocationType:
              CustomOrderLedgerAllocationType.BRAND_ACCEPTANCE_PORTION,
            status: CustomOrderLedgerAllocationStatus.PAID_OUT,
            amount: new Prisma.Decimal('10000.00'),
            commissionAmount: new Prisma.Decimal('1000.00'),
            netBrandAmount: new Prisma.Decimal('9000.00'),
            payoutId: 'payout-1',
            paidOutAt: new Date('2026-11-25T10:00:00.000Z'),
          },
          {
            id: 'alloc-final',
            allocationType:
              CustomOrderLedgerAllocationType.FINAL_COMPLETION_PORTION,
            status: CustomOrderLedgerAllocationStatus.HELD,
            amount: new Prisma.Decimal('10000.00'),
            commissionAmount: new Prisma.Decimal('1000.00'),
            netBrandAmount: new Prisma.Decimal('9000.00'),
            payoutId: null,
            paidOutAt: null,
          },
        ],
        customRefundSum: new Prisma.Decimal('5000.00'),
      });

      await (customHarness.target as any).processPaystackDisputeWebhook(
        customHarness.getAttempt(),
        {
          event: 'charge.dispute.resolve',
          data: {
            id: 9001,
            refund_amount: 2000000,
            currency: 'NGN',
            status: 'resolved',
            resolution: 'merchant-lost',
            transaction: { reference: 'TH-UC-rev24-1', amount: 2000000 },
          },
        },
        'charge.dispute.resolve',
        'evt-custom-lost',
        'corr-custom-lost',
      );

      expect(customHarness.tx.customOrderQueueRefund.aggregate).toHaveBeenCalledWith({
        where: {
          customOrderId: 'co-1',
          status: { notIn: ['FAILED', 'CANCELLED', 'REJECTED'] },
        },
        _sum: { amount: true },
      });

      expect(customHarness.brandBalance.raiseAdjustment).toHaveBeenCalledWith(
        customHarness.tx,
        expect.objectContaining({
          brandId: 'brand-custom-1',
          type: 'CHARGEBACK',
          customOrderId: 'co-1',
          amount: new Prisma.Decimal('4500.00'),
          sourceKey: 'paystack-chargeback:9001:custom:co-1',
        }),
      );
      expect(customHarness.ledgerService.postTransaction).toHaveBeenCalledWith(
        customHarness.tx,
        expect.objectContaining({
          idempotencyKey: 'ledger:chargeback:9001:custom:co-1',
          type: 'REVERSAL',
          referenceType: 'CustomOrder',
          referenceId: 'co-1',
          totalAmount: new Prisma.Decimal('15000.00'),
          lines: expect.arrayContaining([
            expect.objectContaining({
              code: 'SYSTEM:CUSTOM_ORDER_ESCROW',
              direction: 'DEBIT',
              amount: new Prisma.Decimal('10000.00'),
            }),
            expect.objectContaining({
              code: 'SYSTEM:PLATFORM_COMMISSION_REVENUE',
              direction: 'DEBIT',
              amount: new Prisma.Decimal('500.00'),
            }),
            expect.objectContaining({
              code: 'BRAND_WALLET:brand-custom-1',
              direction: 'DEBIT',
              amount: new Prisma.Decimal('4500.00'),
            }),
            expect.objectContaining({
              code: 'SYSTEM:GATEWAY_RECEIVABLES',
              direction: 'CREDIT',
              amount: new Prisma.Decimal('15000.00'),
            }),
          ]),
        }),
      );

      customHarness.brandBalance.raiseAdjustment.mockClear();
      customHarness.ledgerService.postTransaction.mockClear();
      await (customHarness.target as any).processPaystackDisputeWebhook(
        customHarness.getAttempt(),
        {
          event: 'charge.dispute.resolve',
          data: {
            id: 9001,
            refund_amount: 2000000,
            currency: 'NGN',
            status: 'resolved',
            resolution: 'merchant-lost',
            transaction: { reference: 'TH-UC-rev24-1', amount: 2000000 },
          },
        },
        'charge.dispute.resolve',
        'evt-custom-lost-replay',
        'corr-custom-lost-replay',
      );
      expect(customHarness.brandBalance.raiseAdjustment).not.toHaveBeenCalled();
      expect(customHarness.ledgerService.postTransaction).not.toHaveBeenCalled();
    });

    it('REV-04: fails closed on unrecognized charge.dispute.resolve outcomes without marking webhook processed', async () => {
      const markProcessedSpy = jest.fn();
      const harness = buildDisputeHarness({
        standardOrders: [
          {
            id: 'order-unrec-1',
            brandId: 'brand-unrec-1',
            totalAmount: new Prisma.Decimal('10000.00'),
            currency: 'NGN',
          },
        ],
      });
      jest
        .spyOn(harness.target as any, 'markProviderEventProcessed')
        .mockImplementation(markProcessedSpy);

      await expect(
        (harness.target as any).processWebhookPayload(
          'PAYSTACK',
          {
            event: 'charge.dispute.resolve',
            data: {
              id: 9001,
              refund_amount: 1000000,
              currency: 'NGN',
              status: 'resolved',
              resolution: 'pending-bank-arbitration',
              transaction: { reference: 'TH-UC-rev24-1', amount: 1000000 },
            },
          },
          'TH-UC-rev24-1',
          'test:fixture:evt-unrecognized-1',
          { source: 'QUEUE', correlationId: 'corr-unrec-1' },
        ),
      ).rejects.toThrow(ConflictException);

      expect(harness.standardEscrow.freezeHold).toHaveBeenCalledWith(
        harness.tx,
        'order-unrec-1',
        'system-paystack-dispute',
        'PAYSTACK_DISPUTE:9001',
      );
      expect(harness.standardEscrow.unfreezeHold).not.toHaveBeenCalled();
      expect(harness.brandBalance.raiseAdjustment).not.toHaveBeenCalled();
      expect(harness.getAttempt().responseSnapshot.hasActivePaystackDispute).toBe(
        true,
      );
      expect(harness.tx.paymentEvent.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            type: 'PAYSTACK_DISPUTE_UNRECOGNIZED_OUTCOME',
            processedAt: null,
          }),
        }),
      );
      expect(harness.tx.operationalAlert.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { dedupeKey: 'paystack-dispute-unrecognized:9001' },
        }),
      );
      expect(markProcessedSpy).not.toHaveBeenCalled();
    });

    it('REV-04: merchant-won restores eligible HELD allocations on COMPLETED custom order and respects open custom disputes', async () => {
      const wonHarness = buildDisputeHarness({
        customOrders: [
          {
            id: 'co-won-1',
            brandId: 'brand-won-1',
            buyerPriceSummaryJson: { grandTotal: 12000 },
            currency: 'NGN',
          },
        ],
        liveCustomOrder: {
          id: 'co-won-1',
          brandId: 'brand-won-1',
          currency: 'NGN',
          status: CustomOrderStatus.COMPLETED,
          paymentStatus: 'PAID',
          cancelledAt: null,
          disputes: [],
        },
        customAllocations: [
          {
            id: 'alloc-won-accept',
            allocationType:
              CustomOrderLedgerAllocationType.BRAND_ACCEPTANCE_PORTION,
            status: CustomOrderLedgerAllocationStatus.HELD,
            currency: 'NGN',
            amount: new Prisma.Decimal('6000.00'),
            commissionAmount: new Prisma.Decimal('600.00'),
            netBrandAmount: new Prisma.Decimal('5400.00'),
          },
          {
            id: 'alloc-won-final',
            allocationType:
              CustomOrderLedgerAllocationType.FINAL_COMPLETION_PORTION,
            status: CustomOrderLedgerAllocationStatus.HELD,
            currency: 'NGN',
            amount: new Prisma.Decimal('6000.00'),
            commissionAmount: new Prisma.Decimal('600.00'),
            netBrandAmount: new Prisma.Decimal('5400.00'),
          },
        ],
      });

      await (wonHarness.target as any).processPaystackDisputeWebhook(
        wonHarness.getAttempt(),
        {
          event: 'charge.dispute.resolve',
          data: {
            id: 9001,
            refund_amount: 1200000,
            currency: 'NGN',
            status: 'resolved',
            resolution: 'merchant-won',
            transaction: { reference: 'TH-UC-rev24-1', amount: 1200000 },
          },
        },
        'charge.dispute.resolve',
        'evt-won-1',
        'corr-won-1',
      );

      expect(
        wonHarness.tx.customOrderLedgerAllocation.updateMany,
      ).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            id: { in: ['alloc-won-accept', 'alloc-won-final'] },
            status: CustomOrderLedgerAllocationStatus.HELD,
          },
          data: expect.objectContaining({
            status: CustomOrderLedgerAllocationStatus.PAYOUT_ELIGIBLE,
          }),
        }),
      );
      expect(
        wonHarness.ledgerService.postCustomOrderFinalRelease,
      ).toHaveBeenCalledWith(
        wonHarness.tx,
        expect.objectContaining({
          customOrderId: 'co-won-1',
          brandId: 'brand-won-1',
          amount: 6000,
          commissionAmount: 600,
          netBrandAmount: 5400,
        }),
      );
      expect(wonHarness.brandBalance.lockBrand).toHaveBeenCalledWith(
        wonHarness.tx,
        'brand-won-1',
      );
      expect(wonHarness.brandBalance.reconcileRecoveries).toHaveBeenCalledWith(
        wonHarness.tx,
        'brand-won-1',
        'NGN',
      );

      const blockedByCustomDispute = buildDisputeHarness({
        customOrders: [
          {
            id: 'co-blocked-1',
            brandId: 'brand-won-1',
            buyerPriceSummaryJson: { grandTotal: 12000 },
            currency: 'NGN',
          },
        ],
        liveCustomOrder: {
          id: 'co-blocked-1',
          brandId: 'brand-won-1',
          currency: 'NGN',
          status: CustomOrderStatus.IN_PRODUCTION,
          paymentStatus: 'PAID',
          cancelledAt: null,
          disputes: [{ id: 'custom-dispute-open', status: 'AWAITING_PARTY_CONSENT' }],
        },
        customAllocations: [
          {
            id: 'alloc-blocked',
            allocationType:
              CustomOrderLedgerAllocationType.BRAND_ACCEPTANCE_PORTION,
            status: CustomOrderLedgerAllocationStatus.HELD,
            amount: new Prisma.Decimal('6000.00'),
            commissionAmount: new Prisma.Decimal('600.00'),
            netBrandAmount: new Prisma.Decimal('5400.00'),
          },
        ],
      });

      await (blockedByCustomDispute.target as any).processPaystackDisputeWebhook(
        blockedByCustomDispute.getAttempt(),
        {
          event: 'charge.dispute.resolve',
          data: {
            id: 9001,
            refund_amount: 1200000,
            currency: 'NGN',
            status: 'resolved',
            resolution: 'merchant-won',
            transaction: { reference: 'TH-UC-rev24-1', amount: 1200000 },
          },
        },
        'charge.dispute.resolve',
        'evt-won-blocked',
        'corr-won-blocked',
      );

      expect(
        blockedByCustomDispute.tx.customOrderLedgerAllocation.updateMany,
      ).not.toHaveBeenCalled();
      expect(blockedByCustomDispute.tx.customOrder.findUnique.mock.calls[0][0].select.disputes.where.status.in).toEqual(
        expect.arrayContaining(['OPEN', 'BRAND_RESPONDED', 'ADMIN_REVIEW', 'AWAITING_PARTY_CONSENT']),
      );
      expect(blockedByCustomDispute.ledgerService.postCustomOrderFinalRelease).not.toHaveBeenCalled();
      expect(blockedByCustomDispute.ledgerService.postCustomOrderImmediateRelease).not.toHaveBeenCalled();
    });
  });

  describe('Phase 2.1 Group 3 (CYCLE-B-REV-05): Terminal late capture & card validation mismatch', () => {
    const pendingCustomOrder = {
      id: 'co-late',
      buyerId: 'buyer-late',
      status: 'PENDING_PAYMENT',
      paymentStatus: 'PENDING',
      cancelledAt: null,
      currency: 'NGN',
      buyerPriceSummaryJson: { grandTotal: 1000 },
    };
    const lateCustomAttempt = {
      subjectType: 'CUSTOM_ORDER',
      customOrderId: 'co-late',
      checkoutIntentId: null,
      buyerId: 'buyer-late',
      amount: 1000,
      currency: 'NGN',
      responseSnapshot: {},
    };

    it.each<[string, Record<string, unknown>, boolean]>([
      ['still awaiting this amount', pendingCustomOrder, true],
      ['rejected by the brand', { ...pendingCustomOrder, status: 'REJECTED_BY_BRAND' }, false],
      ['already accepted', { ...pendingCustomOrder, status: 'ACCEPTED' }, false],
      ['requoted', { ...pendingCustomOrder, buyerPriceSummaryJson: { grandTotal: 1200 } }, false],
      ['in another currency', { ...pendingCustomOrder, currency: 'USD' }, false],
      ['cancelled', { ...pendingCustomOrder, cancelledAt: new Date() }, false],
    ])('admin late-capture reconcile treats a custom order %s correctly', async (_label, order, expected) => {
      const db = { customOrder: { findUnique: jest.fn().mockResolvedValue(order) } };

      await expect(
        (service as any).canAttemptStillFulfillSafely(lateCustomAttempt, new Date(), {
          tx: db,
          requireUnexpiredTarget: true,
        }),
      ).resolves.toBe(expected);
    });

    it('REV-05: verifyPayment inspects terminal Paystack attempts live, flags late capture without auto-fulfilling, and returns safe recovery copy', async () => {
      let storedAttempt: any = {
        id: 'attempt-term-verify',
        buyerId: 'buyer-1',
        reference: 'TH-UC-term-verify',
        ...origin, provider: 'PAYSTACK',
        providerMode: 'live',
        subjectType: PaymentSubjectType.UNIFIED_CHECKOUT,
        checkoutSessionId: 'session-term-1',
        status: 'EXPIRED',
        amount: 14500,
        settlementAmount: 14500,
        currency: 'NGN',
        settlementCurrency: 'NGN',
        correlationId: 'corr-term-verify',
        responseSnapshot: {},
      };

      const tx: any = {
        $queryRaw: jest.fn(async () => [storedAttempt]),
        paymentAttempt: {
          update: jest.fn(async ({ data }: any) => {
            storedAttempt = { ...storedAttempt, ...data };
            return storedAttempt;
          }),
        },
        paymentEvent: {
          create: jest.fn().mockResolvedValue({}),
        },
        paymentAttemptRetryHistory: {
          create: jest.fn().mockResolvedValue({}),
        },
        operationalAlert: {
          upsert: jest.fn().mockResolvedValue({}),
        },
      };

      const prisma = {
        paymentAttempt: {
          findUnique: jest.fn(async () => storedAttempt),
          update: jest.fn(async ({ data }: any) => {
            storedAttempt = { ...storedAttempt, ...data };
            return storedAttempt;
          }),
        },
        $transaction: jest.fn(async (cb: any) => cb(tx)),
      } as any;

      const target = new PaymentService(
        prisma,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
      );

      jest.spyOn(target as any, 'verifyPaystackAttempt').mockResolvedValue({
        status: 'PAID',
        rawStatus: 'success',
        reference: 'TH-UC-term-verify',
        transactionId: 'pstx-late-99',
        amount: 14500,
        currency: 'NGN',
        channel: 'card',
        paidAt: '2026-12-01T01:00:00Z',
      });
      const finalizeSpy = jest
        .spyOn(target as any, 'finalizeUnifiedCheckoutAttempt')
        .mockResolvedValue(null);

      const res = await target.verifyPayment(
        { reference: 'TH-UC-term-verify', gateway: 'PAYSTACK' } as any,
        'buyer-1',
      );

      expect(finalizeSpy).not.toHaveBeenCalled();
      expect(res.success).toBe(false);
      expect(res.status).toBe('EXPIRED');
      expect(res.gatewayResponse).toContain(
        'Fulfillment did not run; refund or reconciliation is queued.',
      );
      expect(tx.paymentEvent.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            type: 'LATE_PAYMENT_ON_TERMINAL_ATTEMPT',
            source: 'verify-explicit',
          }),
        }),
      );
      expect(storedAttempt.responseSnapshot).toMatchObject({
        requiresRefundOrManualReconciliation: true,
        lateCaptureRecoveryState: 'PENDING_RECOVERY_REVIEW',
        lateCaptureDisposition: 'TERMINAL_REFUND_OR_RECONCILE',
      });
    });

    it.each(['unavailable', 'pending'])('retains expired checkout reservations when Paystack is %s', async (providerState) => {
      const attempt = {
        id: 'attempt-held', reference: 'TH-UC-held', ...origin,
        provider: 'PAYSTACK', providerMode: 'test', status: 'PROCESSING',
        subjectType: PaymentSubjectType.UNIFIED_CHECKOUT,
        expiresAt: new Date(Date.now() - 60000),
      };
      const prisma = { $queryRaw: jest.fn().mockResolvedValue([{ id: attempt.id }]), paymentAttempt: { findMany: jest.fn().mockResolvedValueOnce([attempt]).mockResolvedValueOnce([]), updateMany: jest.fn().mockResolvedValue({ count: 1 }) } } as any;
      const target = new PaymentService(prisma, {} as any, {} as any, {} as any, {} as any, {} as any);
      const verify = jest.spyOn(target as any, 'resolveAttemptVerification');
      if (providerState === 'unavailable') verify.mockRejectedValue(new Error('provider unavailable'));
      else verify.mockResolvedValue({ nextStatus: 'PROCESSING', awaitingProviderConfirmation: true });
      const applyStatus = jest.spyOn(target as any, 'applyAttemptStatus');
      const result = await target.reconcileStalePaymentAttempts({ limit: 20 } as any, 'system-cron');
      expect(applyStatus).not.toHaveBeenCalled();
      expect(result.updated).toBe(0);
      expect(prisma.paymentAttempt.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ id: attempt.id }), data: expect.objectContaining({ nextProbeAt: expect.any(Date), probeCount: { increment: 1 }, probeLeaseExpiresAt: null }) }));
      if (providerState === 'unavailable') expect(result.failed).toEqual([expect.objectContaining({ reference: attempt.reference })]);
      else expect(result.skipped).toContain(`${attempt.reference}:awaiting-provider-confirmation`);
    });

    describe('PAY-P04-F001 authoritative quote', () => {
      const standardLine = (brandId: string, unitPrice: number, quantity = 1) => ({
        cartItemId: `cart-${brandId}-${unitPrice}`,
        brandId,
        productId: `product-${brandId}`,
        productName: `Item ${brandId}`,
        thumbnail: null,
        quantity,
        selectedSize: 'M',
        selectedColor: null,
        currency: 'NGN',
        unitPrice,
        lineTotal: unitPrice * quantity,
        sizingMode: 'STANDARD',
        requiredMeasurementKeys: [],
        sizeFitData: null,
        sizeRecommendationSnapshot: null,
        sourceSection: null,
        variantId: null,
        reserveInventory: false,
        sourceProduct: { id: `product-${brandId}`, trackInventory: false, allowBackorders: false, totalStock: 0, sizeStock: null, sizes: [], colors: [] },
      });
      const customLine = (lineTotal: number) => ({
        sessionId: `custom-session-${lineTotal}`,
        checkoutIntentId: `intent-${lineTotal}`,
        sourceTitle: 'Commissioned gown',
        sourceType: 'DESIGN',
        sourceId: 'design-1',
        sourcePrimaryMediaUrl: null,
        sourceBrandName: 'Atelier',
        currency: 'NGN',
        lineTotal,
        unitPrice: lineTotal,
      });

      function quoteService(standard: unknown[], custom: unknown[]) {
        const prisma = {
          checkoutSession: { findFirst: jest.fn().mockResolvedValue(null) },
        } as any;
        const target = new PaymentService(prisma, {} as any, {} as any, {} as any, {} as any, {} as any) as any;
        jest.spyOn(target, 'loadUnifiedStandardLineDrafts').mockResolvedValue(standard);
        jest.spyOn(target, 'loadUnifiedCustomLineDrafts').mockResolvedValue({ lines: custom, blocked: [] });
        return target;
      }

      it('issues a durable exact seller quote only when disabled-by-default delivery terms are explicitly configured', async () => {
        const seller = '2dc6be55-2b72-4d64-b204-7327034c831a';
        const line = { ...standardLine(seller, 10000), variantId: 'variant-fixture', reserveInventory: true,
          requiredMeasurementKeys: [], sizeFitData: null };
        const target = quoteService([line], []);
        const selection = { addressId: 'owned', destinationId: 'ng-la', sellers: [{ sellerId: seller, methodId: 'standard' }] };
        delete process.env.STANDARD_DELIVERY_CHECKOUT_ENABLED;
        const disabled = await target.quoteUnifiedCheckout('buyer-1', 'Lagos', selection);
        expect(disabled).toMatchObject({ payable: false, standardDelivery: { status: 'UNAVAILABLE' } });
        await expect(target.initializeUnifiedCheckout({ standardDeliveryAcceptance: {
          accepted: true, quoteId: '52a8f8d9-e5f2-41d0-84af-55a132a21559',
        }, paymentMethod: PaymentMethod.PAYSTACK, acceptPaystackProviderFee: true }, 'buyer-1'))
          .rejects.toMatchObject({ response: { code: 'STANDARD_DELIVERY_REQUOTE_REQUIRED' } });

        process.env.STANDARD_DELIVERY_CHECKOUT_ENABLED = 'true';
        process.env.PAYSTACK_CUSTOMER_FEE_POLICY = 'PAYSTACK_NG_LOCAL_AUTO_PASS_V1';
        process.env.PAYSTACK_CUSTOMER_FEE_MERCHANT_ID = 'fixture';
        process.env.STANDARD_DELIVERY_DESTINATION_CATALOG = JSON.stringify([{ id: 'ng-la', countryCode: 'NG', subdivisionCode: 'LA',
          countryLabels: ['Nigeria'], subdivisionLabels: ['Lagos'], timeZones: ['Africa/Lagos'] }]);
        target.prisma.userProfile = { findUnique: jest.fn().mockResolvedValue({ deliveryAddresses: [{ id: 'owned',
          street: 'Fixture street', city: 'Ikeja', country: 'Nigeria', state: 'Lagos' }] }) };
        target.prisma.storePolicy = { findMany: jest.fn().mockResolvedValue([{
          brandId: seller, updatedAt: new Date(), shippingMethods: ['standard'], shippingRegions: ['Nigeria'],
          returnsAccepted: false, returnWindow: null, returnConditions: [], refundMethod: null,
          shippingRules: { orderSettings: { orderCancellationWindow: 'none' } },
          standardDeliveryRules: [{ countryCode: 'NG', subdivisionCode: 'LA', methodId: 'standard', currency: 'NGN',
            calendar: 'CALENDAR_DAYS', timeZone: 'Africa/Lagos', dispatchMinDays: 1, dispatchMaxDays: 2,
            transitMinDays: 3, transitMaxDays: 5, rateMinor: 32100 }],
        }]) };
        target.prisma.standardDeliveryCheckoutQuote = { create: jest.fn().mockResolvedValue({}) };
        target.legalService = { getDocument: jest.fn().mockReturnValue({ version: 'payment-policy-fixture' }) };

        const quote = await target.quoteUnifiedCheckout('buyer-1', 'Lagos', selection);
        expect(quote).toMatchObject({ payable: true, shippingCost: 321, shippingRatePerBrand: null,
          standardDelivery: { status: 'AVAILABLE', shippingMinor: 32100, netMinor: 1032100, feeEstimated: true,
            sellerTerms: [{ sellerId: seller, cancellation: 'none', returns: { accepted: false } }],
            windows: [{ sellerId: seller, methodId: 'standard', calendar: 'CALENDAR_DAYS', rateMinor: 32100 }] } });
        expect(target.prisma.standardDeliveryCheckoutQuote.create).toHaveBeenCalledTimes(1);

        jest.spyOn(target, 'loadUnifiedCustomLineDrafts').mockResolvedValue({ lines: [customLine(1000)], blocked: [] });
        const mixed = await target.quoteUnifiedCheckout('buyer-1', 'Lagos', selection);
        expect(mixed).toMatchObject({ payable: false, standardDelivery: { status: 'UNAVAILABLE' } });
        expect(target.prisma.standardDeliveryCheckoutQuote.create).toHaveBeenCalledTimes(1);
      });

      it('keeps standard-only checkout and never-modern legacy quote absent with default-off consent', async () => {
        const prior=process.env.CUSTOM_QUEUE_DISCLOSURE_REQUIRED;
        delete process.env.CUSTOM_QUEUE_DISCLOSURE_REQUIRED;
        try {
          const standard=await quoteService([standardLine('b1',1000)],[]).quoteUnifiedCheckout('buyer-1','Lagos',undefined,'CUSTOM_QUEUE_WAIT_V1');
          expect(standard).toMatchObject({payable:true,shippingBrandCount:1});
          expect(standard).not.toHaveProperty('customQueueDisclosure');
          const legacy=await quoteService([],[customLine(1000)]).quoteUnifiedCheckout('buyer-1','Lagos');
          expect(legacy).toMatchObject({payable:true,grandTotal:1000});
          expect(legacy).not.toHaveProperty('customQueueDisclosure');
        } finally {
          if(prior===undefined) delete process.env.CUSTOM_QUEUE_DISCLOSURE_REQUIRED;
          else process.env.CUSTOM_QUEUE_DISCLOSURE_REQUIRED=prior;
        }
      });

      it('binds modern disclosed checkout to the canonical exact destination and authoritative standard lines', () => {
        const target=quoteService([],[]);
        const address={street:'Fixture road',city:'Ikeja',state:'Lagos',country:'Nigeria'};
        const one=standardLine('b1',1000), two={...one,productId:'different-product',brandId:'b1'};
        const digest=(lines:unknown[],destination:unknown)=>target.customQueueContextDigest(lines,destination,'Lagos','NGN',2500,0,4500,null);
        const original=digest([one],address);
        expect(original).toMatch(/^[a-f0-9]{64}$/);
        expect(digest([one],{...address,street:' FIXTURE  ROAD ',apartment:'',postalCode:null})).toBe(original);
        expect(digest([one],{...address,street:'Different road'})).not.toBe(original);
        expect(digest([two],address)).not.toBe(original);
        expect(digest([one],{...address,street:''})).toBeNull();
        expect(digest([one],{...address,state:'Ogun'})).toBeNull();
      });

      it('accepts only truly omitted legacy capability and refuses to downgrade unknown stored markers', () => {
        const dto=(fields:Record<string,unknown>)=>Object.assign(new UnifiedCheckoutQuoteDto(),{shippingState:'Lagos'},fields);
        expect(validateSync(dto({}))).toHaveLength(0);
        expect(validateSync(dto({customQueueDisclosureVersion:CUSTOM_QUEUE_DISCLOSURE_VERSION}))).toHaveLength(0);
        for (const malformed of [null,'','FUTURE_VERSION',false,123])
          expect(validateSync(dto({customQueueDisclosureVersion:malformed})).map(error=>error.property)).toContain('customQueueDisclosureVersion');
        expect(resolveStoredQueueDisclosureVersion(null,undefined)).toBeNull();
        expect(resolveStoredQueueDisclosureVersion(CUSTOM_QUEUE_DISCLOSURE_VERSION,null)).toBe(CUSTOM_QUEUE_DISCLOSURE_VERSION);
        expect(resolveStoredQueueDisclosureVersion(null,CUSTOM_QUEUE_DISCLOSURE_VERSION)).toBe(CUSTOM_QUEUE_DISCLOSURE_VERSION);
        expect(resolveStoredQueueDisclosureVersion(CUSTOM_QUEUE_DISCLOSURE_VERSION,'FUTURE_VERSION')).toBe('FUTURE_VERSION');
        expect(resolveStoredQueueDisclosureVersion('FUTURE_VERSION',CUSTOM_QUEUE_DISCLOSURE_VERSION)).toBe('FUTURE_VERSION');
        expect(resolveStoredQueueDisclosureVersion('',CUSTOM_QUEUE_DISCLOSURE_VERSION)).toBe('');
      });

      it('returns an uncertain initial attempt as status-only without mislabeling it as reused', () => {
        const target=quoteService([],[]);
        const attempt={id:'attempt-fixture',reference:'TH-UC-uncertain',provider:'PAYSTACK',status:'PROCESSING',currency:'NGN',
          settlementCurrency:'NGN',settlementAmount:1000,providerAccessCode:'fixture-code',authorizationUrl:'https://example.invalid/hosted',
          bankAccount:{accountNumber:'fixture'},nextAction:{type:'REDIRECT'}};
        const uncertain=target.buildRecoveryOnlyInitResult(attempt,false);
        expect(uncertain).toMatchObject({reused:false,reference:'TH-UC-uncertain',status:'PROCESSING',nextAction:{type:'PENDING_CONFIRMATION'}});
        expect(uncertain).not.toHaveProperty('authorizationUrl');
        expect(uncertain).not.toHaveProperty('providerAccessCode');
        expect(uncertain).not.toHaveProperty('bankAccount');
        const paid=target.buildRecoveryOnlyInitResult({...attempt,status:'PAID'},true);
        expect(paid).toMatchObject({reused:true,status:'PAID',reference:'TH-UC-uncertain'});
        expect(paid).not.toHaveProperty('nextAction');
        expect(paid).not.toHaveProperty('authorizationUrl');
        const initial=target.buildInitResultFromAttempt(attempt);
        expect(initial).toMatchObject({reused:false,providerAccessCode:'fixture-code',authorizationUrl:'https://example.invalid/hosted'});
      });

      it('returns a non-payable zero quote for an empty bag', async () => {
        const quote = await quoteService([], []).quoteUnifiedCheckout('buyer-1', 'Lagos');
        expect(quote).toEqual(expect.objectContaining({ payable: false, items: [], grandTotal: 0, grandTotalMinor: 0, shippingCost: 0 }));
      });

      it.each<[string, unknown[], unknown[], number]>([
        ['single brand', [standardLine('b1', 1000, 2)], [], 1],
        ['multi brand', [standardLine('b1', 1000), standardLine('b2', 2500.5)], [], 2],
        ['same brand twice', [standardLine('b1', 1000), standardLine('b1', 500)], [], 1],
        ['mixed standard and custom', [standardLine('b1', 1000)], [customLine(40000)], 1],
        ['custom only', [], [customLine(40000)], 0],
      ])('charges shipping once per standard brand for a %s bag', async (_label, standard, custom, brandCount) => {
        const target = quoteService(standard, custom);
        const rate = target.resolveShippingCostForState('Lagos');
        const quote = await target.quoteUnifiedCheckout('buyer-1', 'Lagos');
        const linesTotal = [...standard, ...custom].reduce<number>(
          (sum, line) => sum + Number((line as { lineTotal: number }).lineTotal),
          0,
        );

        expect(quote.shippingBrandCount).toBe(brandCount);
        expect(quote.shippingCost).toBe(rate * brandCount);
        expect(quote.grandTotal).toBeCloseTo(linesTotal + rate * brandCount, 2);
        expect(quote.grandTotalMinor).toBe(Math.round((linesTotal + rate * brandCount) * 100));
        expect(quote.items).toHaveLength(standard.length + custom.length);
        expect(quote.payable).toBe(true);
      });

      it('charges the same Lagos rate whether the address says Lagos or Lagos State', async () => {
        const target = quoteService([standardLine('b1', 1000)], []);
        const plain = await target.quoteUnifiedCheckout('buyer-1', 'Lagos');
        const withSuffix = await target.quoteUnifiedCheckout('buyer-1', 'Lagos State');
        expect(target.resolveShippingCostForState('Lagos State')).toBe(2500);
        expect(withSuffix.shippingCost).toBe(plain.shippingCost);
        expect(withSuffix.grandTotalMinor).toBe(plain.grandTotalMinor);
      });

      it('rejects initialization when the accepted total no longer matches', () => {
        const target = quoteService([], []);
        expect(() =>
          target.assertAcceptedCheckoutTotal({ expectedTotalMinor: 100000, expectedCurrency: 'NGN' }, { currency: 'NGN', grandTotal: 1200 }),
        ).toThrow(ConflictException);
        expect(() =>
          target.assertAcceptedCheckoutTotal({ expectedTotalMinor: 120000, expectedCurrency: 'USD' }, { currency: 'NGN', grandTotal: 1200 }),
        ).toThrow(ConflictException);
      });

      it('accepts a matching total and stays compatible with clients that send none', () => {
        const target = quoteService([], []);
        expect(() =>
          target.assertAcceptedCheckoutTotal({ expectedTotalMinor: 120050, expectedCurrency: 'ngn' }, { currency: 'NGN', grandTotal: 1200.5 }),
        ).not.toThrow();
        expect(() => target.assertAcceptedCheckoutTotal({}, { currency: 'NGN', grandTotal: 1200.5 })).not.toThrow();
      });

      it('tells the client where a custom-order reference must be verified', async () => {
        const prisma = {
          paymentAttempt: {
            findUnique: jest.fn().mockResolvedValue({ reference: 'TH-CO-1', buyerId: 'buyer-1', subjectType: 'CUSTOM_ORDER', customOrderId: 'co-1' }),
          },
        } as any;
        const target = new PaymentService(prisma, {} as any, {} as any, {} as any, {} as any, {} as any);

        await expect(target.verifyPayment({ reference: 'TH-CO-1', gateway: 'PAYSTACK' }, 'buyer-1')).rejects.toMatchObject({
          response: expect.objectContaining({ code: 'PAYMENT_SUBJECT_CUSTOM_ORDER', customOrderId: 'co-1' }),
        });
      });
    });

    describe('PAY-P05-F004 capture registry', () => {
      const paidAttempt = {
        id: 'attempt-paid-extra',
        reference: 'TH-UC-paid-extra',
        ...origin,
        buyerId: 'buyer-1',
        provider: 'PAYSTACK',
        providerMode: 'live',
        status: 'PAID',
        amount: 145,
        currency: 'NGN',
        providerTransactionId: 'tx-first',
        responseSnapshot: {},
      };

      function captureService(locked: Record<string, unknown>, createdCount = 1) {
        const tx = {
          $queryRaw: jest.fn().mockResolvedValue([locked]),
          paymentCaptureEvidence: {
            createMany: jest.fn().mockResolvedValue({ count: createdCount }),
            findUnique: jest.fn().mockResolvedValue({ id: 'evidence-2', amountMinor: 14500n, currency: 'NGN' }),
          },
          paymentEvent: { create: jest.fn().mockResolvedValue({}) },
          paymentAttempt: { update: jest.fn().mockResolvedValue(locked) },
          operationalAlert: { upsert: jest.fn().mockResolvedValue({}) },
        } as any;
        const prisma = {
          $transaction: jest.fn((callback: (inner: unknown) => unknown) => callback(tx)),
        } as any;
        const target = new PaymentService(prisma, {} as any, {} as any, {} as any, {} as any, {} as any);
        const ledgerService = {
          postExcessCaptureUnappliedReceived: jest.fn().mockResolvedValue({ id: 'ledger-tx-2' }),
        };
        (target as any).ledgerService = ledgerService;
        return { tx, target, ledgerService };
      }

      it('keeps seller-rated late recovery off by default and invokes only canonical verified liability when explicitly enabled', async () => {
        const buyerId='35dfdb06-4ad6-4cd2-b166-48388f30f34a';
        const terminal={...paidAttempt,buyerId,status:'EXPIRED',checkoutSessionId:'synthetic-session',
          providerTransactionId:'fixture-capture',requestSnapshot:{customerFeePolicy:'PAYSTACK_NG_LOCAL_AUTO_PASS_V1'}};
        const off=captureService(terminal);
        delete process.env.STANDARD_DELIVERY_RECOVERY_ENABLED;
        const denyVerify=jest.spyOn(off.target as any,'verifyPaystackAttempt');
        jest.spyOn(off.target as any,'recordProviderEvidenceDiscrepancy').mockResolvedValue(undefined);
        await (off.target as any).recordLatePaymentOnTerminalAttempt(terminal,'PAYSTACK',{},146.89,'NGN',
          'fixture-capture','evt','corr','cron-reconcile');
        expect(denyVerify).not.toHaveBeenCalled();
        expect(off.tx.paymentCaptureEvidence.createMany.mock.calls[0][0].data[0].disposition).toBe('UNRESOLVED_REVIEW');

        process.env.STANDARD_DELIVERY_CHECKOUT_ENABLED='true';
        process.env.STANDARD_DELIVERY_RECOVERY_ENABLED='true';
        process.env.PAYSTACK_DEPLOYMENT='sit';
        process.env.PAYSTACK_SANDBOX_ACTOR_IDS=buyerId;
        const on=captureService(terminal);
        (on.target as any).prisma.checkoutSession={findUnique:jest.fn().mockResolvedValue({summaryJson:{standardDeliveryQuoteId:'quote'}})};
        const proof={outcome:'PROVEN',orderNetMinor:14500,feeMinor:189,grossMinor:14689};
        const verified={evidence:{outcome:'CONFIRMED',customerFeeProof:proof},transactionId:'fixture-capture',currency:'NGN'};
        jest.spyOn(on.target as any,'verifyPaystackAttempt').mockResolvedValue(verified);
        jest.spyOn(on.target as any,'stageBuyerPaymentStatusNotice').mockResolvedValue(undefined);
        const canonical=jest.fn().mockResolvedValue({id:'liability',status:'DETECTED'});
        (on.target as any).lateCaptureRecovery={recordConfirmedLateCapture:canonical};
        const adopt=jest.spyOn(on.target as any,'tryRecoverRecordedSellerDelivery').mockResolvedValue(undefined);
        await (on.target as any).recordLatePaymentOnTerminalAttempt(terminal,'PAYSTACK',{},146.89,'NGN',
          'fixture-capture','evt','corr','cron-reconcile');
        expect(on.tx.paymentCaptureEvidence.createMany.mock.calls[0][0].data[0].disposition).toBe('LATE_LIABILITY');
        expect(canonical).toHaveBeenCalledTimes(1);
        expect(adopt).toHaveBeenCalledWith(terminal,verified);
      });

      it('books a second capture on a paid attempt as unapplied funds owed to the buyer, once', async () => {
        const { tx, target, ledgerService } = captureService(paidAttempt);

        await (target as any).recordLatePaymentOnTerminalAttempt(
          paidAttempt, 'PAYSTACK', {}, 145, 'NGN', 'tx-second', 'evt-2', 'corr-2', 'cron-reconcile',
        );

        expect(tx.paymentCaptureEvidence.findUnique).toHaveBeenCalledWith({
          where: {
            provider_environment_providerTransactionId: {
              provider: 'PAYSTACK',
              environment: 'test',
              providerTransactionId: 'tx-second',
            },
          },
          select: { id: true, amountMinor: true, currency: true },
        });
        expect(ledgerService.postExcessCaptureUnappliedReceived).toHaveBeenCalledTimes(1);
        const [, posting] = ledgerService.postExcessCaptureUnappliedReceived.mock.calls[0];
        expect(posting).toMatchObject({
          captureEvidenceId: 'evidence-2',
          paymentAttemptId: 'attempt-paid-extra',
          paymentReference: 'TH-UC-paid-extra',
          providerTransactionId: 'tx-second',
          currency: 'NGN',
        });
        expect(String(posting.totalAmount)).toBe('145');
        expect(tx.paymentEvent.create).toHaveBeenCalledWith({
          data: expect.objectContaining({
            payload: expect.objectContaining({ liabilityLedgerTxId: 'ledger-tx-2' }),
          }),
        });
        expect(tx.operationalAlert.upsert.mock.calls[0][0].create.message).toContain('owed to the buyer');
      });

      it('does not book the ledger again when the extra capture is replayed', async () => {
        const { target, ledgerService } = captureService(paidAttempt, 0);

        await (target as any).recordLatePaymentOnTerminalAttempt(
          paidAttempt, 'PAYSTACK', {}, 145, 'NGN', 'tx-second', 'evt-2', 'corr-2', 'cron-reconcile',
        );

        expect(ledgerService.postExcessCaptureUnappliedReceived).not.toHaveBeenCalled();
      });

      it('does not book an unresolved capture whose settled transaction is unknown', async () => {
        const unknownSettled = { ...paidAttempt, providerTransactionId: null };
        const { tx, target, ledgerService } = captureService(unknownSettled);

        await (target as any).recordLatePaymentOnTerminalAttempt(
          unknownSettled, 'PAYSTACK', {}, 145, 'NGN', 'tx-second', 'evt-2', 'corr-2', 'cron-reconcile',
        );

        expect(tx.paymentEvent.create).toHaveBeenCalled();
        expect(ledgerService.postExcessCaptureUnappliedReceived).not.toHaveBeenCalled();
        expect(tx.operationalAlert.upsert.mock.calls[0][0].create.message).toContain('not booked');
      });

      it('records a second verified capture on a paid attempt for review without fulfilment', async () => {
        const { tx, target } = captureService(paidAttempt);

        await (target as any).recordLatePaymentOnTerminalAttempt(
          paidAttempt, 'PAYSTACK', {}, 145, 'NGN', 'tx-second', 'evt-2', 'corr-2', 'cron-reconcile',
        );

        expect(tx.paymentCaptureEvidence.createMany).toHaveBeenCalledWith({
          data: [expect.objectContaining({ providerTransactionId: 'tx-second', disposition: 'EXCESS_REVIEW', amountMinor: 14500n })],
          skipDuplicates: true,
        });
        expect(tx.paymentEvent.create).toHaveBeenCalledWith({
          data: expect.objectContaining({ type: 'ADDITIONAL_CAPTURE_DETECTED' }),
        });
        expect(tx.operationalAlert.upsert).toHaveBeenCalledWith(
          expect.objectContaining({ where: { dedupeKey: 'payment-additional-capture:tx-second' } }),
        );
        expect(tx.paymentAttempt.update).not.toHaveBeenCalled();
      });

      it('does not repeat the review when the same extra capture is replayed', async () => {
        const { tx, target } = captureService(paidAttempt, 0);

        await (target as any).recordLatePaymentOnTerminalAttempt(
          paidAttempt, 'PAYSTACK', {}, 145, 'NGN', 'tx-second', 'evt-2', 'corr-2', 'cron-reconcile',
        );

        expect(tx.paymentEvent.create).not.toHaveBeenCalled();
        expect(tx.operationalAlert.upsert).not.toHaveBeenCalled();
      });

      it('treats a replay of the paid capture as already applied', async () => {
        const { tx, target } = captureService(paidAttempt, 0);

        await (target as any).recordLatePaymentOnTerminalAttempt(
          paidAttempt, 'PAYSTACK', {}, 145, 'NGN', 'tx-first', 'evt-1', 'corr-1', 'webhook-reconcile',
        );

        expect(tx.paymentCaptureEvidence.createMany).toHaveBeenCalledWith({
          data: [expect.objectContaining({ disposition: 'APPLIED' })],
          skipDuplicates: true,
        });
        expect(tx.paymentEvent.create).not.toHaveBeenCalled();
      });

      it('keeps a second late capture visible after the first was flagged', async () => {
        const lateFlagged = {
          ...paidAttempt,
          status: 'EXPIRED',
          responseSnapshot: { lateProviderCaptureDetectedAt: new Date().toISOString(), lateProviderTransactionId: 'tx-first' },
        };
        const { tx, target } = captureService(lateFlagged);

        await (target as any).recordLatePaymentOnTerminalAttempt(
          lateFlagged, 'PAYSTACK', {}, 145, 'NGN', 'tx-second', 'evt-2', 'corr-2', 'cron-reconcile',
        );

        expect(tx.paymentEvent.create).toHaveBeenCalledWith({
          data: expect.objectContaining({ type: 'ADDITIONAL_CAPTURE_DETECTED' }),
        });
        expect(tx.paymentAttempt.update).not.toHaveBeenCalled();
      });
    });

    describe('PAY-P05-F002 bounded holds', () => {
      const pastDeadline = () => new Date(Date.now() - 1000);
      const heldAttempt = (overrides: Record<string, unknown> = {}) => ({
        id: 'attempt-deadline',
        reference: 'TH-UC-deadline',
        ...origin,
        provider: 'PAYSTACK',
        providerMode: 'live',
        status: 'PROCESSING',
        subjectType: PaymentSubjectType.UNIFIED_CHECKOUT,
        createdAt: new Date(Date.now() - 3 * 60 * 60 * 1000),
        expiresAt: new Date(Date.now() - 2 * 60 * 60 * 1000),
        holdDeadlineAt: pastDeadline(),
        probeCount: 4,
        responseSnapshot: { gatewayInitializationStatus: 'UNCERTAIN' },
        ...overrides,
      });

      function deadlineService(attempt: Record<string, unknown>) {
        const prisma = {
          $queryRaw: jest.fn().mockResolvedValue([{ id: attempt.id }]),
          paymentAttempt: {
            findMany: jest.fn().mockResolvedValueOnce([attempt]).mockResolvedValueOnce([]),
            updateMany: jest.fn().mockResolvedValue({ count: 1 }),
          },
          operationalAlert: { upsert: jest.fn().mockResolvedValue({}) },
        } as any;
        const target = new PaymentService(prisma, {} as any, {} as any, {} as any, {} as any, {} as any);
        const applyStatus = jest
          .spyOn(target as any, 'applyAttemptStatus')
          .mockImplementation(async (...args: any[]) => ({ ...attempt, status: args[2] }));
        return { prisma, target, applyStatus };
      }

      it.each(['unavailable', 'pending'])(
        'releases stock once at the deadline when Paystack is %s',
        async (providerState) => {
          const attempt = heldAttempt();
          const { prisma, target, applyStatus } = deadlineService(attempt);
          const verify = jest.spyOn(target as any, 'resolveAttemptVerification');
          if (providerState === 'unavailable') verify.mockRejectedValue(new Error('provider unavailable'));
          else verify.mockResolvedValue({ nextStatus: 'PROCESSING', awaitingProviderConfirmation: true });

          const result = await target.reconcileStalePaymentAttempts({ limit: 20 } as any, 'system-cron');

          expect(applyStatus).toHaveBeenCalledWith(
            attempt.reference,
            '',
            'EXPIRED',
            'reconcile',
            expect.objectContaining({
              eventPayload: expect.objectContaining({ reason: 'HOLD_DEADLINE_REACHED' }),
            }),
          );
          expect(prisma.paymentAttempt.updateMany).toHaveBeenCalledWith({
            where: { id: attempt.id, holdReleasedAt: null },
            data: expect.objectContaining({
              holdReleasedAt: expect.any(Date),
              nextProbeAt: null,
              lateCaptureNextCheckAt: expect.any(Date),
            }),
          });
          expect(prisma.operationalAlert.upsert).toHaveBeenCalledWith(
            expect.objectContaining({
              where: { dedupeKey: `payment-hold-released:${attempt.id}` },
            }),
          );
          expect(result.failed).toEqual([]);
          expect(result.reconciled).toContain(`${attempt.reference}:PROCESSING->EXPIRED`);
        },
      );

      it('does not re-alert when a concurrent worker already released the hold', async () => {
        const attempt = heldAttempt();
        const { prisma, target } = deadlineService(attempt);
        prisma.paymentAttempt.updateMany.mockResolvedValue({ count: 0 });
        jest.spyOn(target as any, 'resolveAttemptVerification').mockRejectedValue(new Error('down'));

        await target.reconcileStalePaymentAttempts({ limit: 20 } as any, 'system-cron');

        expect(prisma.operationalAlert.upsert).not.toHaveBeenCalled();
      });

      it('does not release stock when the deadline has not passed', async () => {
        const attempt = heldAttempt({
          holdDeadlineAt: new Date(Date.now() + 60 * 60 * 1000),
          probeCount: 1,
        });
        const { prisma, target, applyStatus } = deadlineService(attempt);
        jest
          .spyOn(target as any, 'resolveAttemptVerification')
          .mockResolvedValue({ nextStatus: 'PROCESSING', awaitingProviderConfirmation: true });

        await target.reconcileStalePaymentAttempts({ limit: 20 } as any, 'system-cron');

        expect(applyStatus).not.toHaveBeenCalled();
        const scheduled = prisma.paymentAttempt.updateMany.mock.calls[0][0];
        expect(scheduled.data.nextProbeAt.getTime() - Date.now()).toBeGreaterThan(14 * 60 * 1000);
        expect(scheduled.data.nextProbeAt.getTime() - Date.now()).toBeLessThanOrEqual(15 * 60 * 1000);
      });

      it.each([
        ['passed', pastDeadline(), 'CLEAR'],
        ['ahead', new Date(Date.now() + 60 * 60 * 1000), 'PENDING'],
      ])('replacement treats an unresolved submission whose deadline is %s', async (_label, holdDeadlineAt, expected) => {
        const attempt = heldAttempt({ holdDeadlineAt });
        const { target, applyStatus } = deadlineService(attempt);
        jest.spyOn(target as any, 'getProviderModeForAttempt').mockReturnValue('live');
        jest.spyOn(target as any, 'verifyPaystackAttempt').mockRejectedValue(new Error('timeout'));

        await expect(
          (target as any).settleAttemptBeforeReplacement(attempt, 'buyer-1', 'corr-1'),
        ).resolves.toBe(expected);
        if (expected === 'CLEAR') {
          expect(applyStatus).toHaveBeenCalledWith(attempt.reference, '', 'EXPIRED', 'reconcile', expect.anything());
        } else {
          expect(applyStatus).not.toHaveBeenCalled();
        }
      });

      it('rejects a new checkout while two others still hold stock awaiting the provider', async () => {
        const prisma = {
          checkoutSession: {
            findMany: jest.fn().mockResolvedValue([
              { id: 's1', paymentAttempt: { reference: 'R1', status: 'PROCESSING' } },
              { id: 's2', paymentAttempt: { reference: 'R2', status: 'PENDING' } },
            ]),
          },
        } as any;
        const target = new PaymentService(prisma, {} as any, {} as any, {} as any, {} as any, {} as any);
        const release = jest.spyOn(target as any, 'releaseUnifiedCheckoutAttempt').mockResolvedValue(undefined);

        await expect((target as any).assertBuyerReservationAllowance('buyer-1')).rejects.toMatchObject({
          status: 429,
        });
        expect(release).not.toHaveBeenCalled();
      });

      it('reclaims stranded terminal holds before counting the allowance', async () => {
        const prisma = {
          checkoutSession: {
            findMany: jest.fn().mockResolvedValue([
              { id: 's1', paymentAttempt: { reference: 'R1', status: 'FAILED' } },
              { id: 's2', paymentAttempt: { reference: 'R2', status: 'PROCESSING' } },
              { id: 's3', paymentAttempt: { reference: 'R3', status: 'PAID' } },
            ]),
          },
        } as any;
        const target = new PaymentService(prisma, {} as any, {} as any, {} as any, {} as any, {} as any);
        const release = jest.spyOn(target as any, 'releaseUnifiedCheckoutAttempt').mockResolvedValue(undefined);

        await expect((target as any).assertBuyerReservationAllowance('buyer-1')).resolves.toBeUndefined();
        expect(release).toHaveBeenCalledTimes(1);
        expect(release).toHaveBeenCalledWith('R1', 'buyer-1', { reason: 'ATTEMPT_FAILED' });
      });

      it('never treats a hold-released attempt as still fulfillable', async () => {
        const prisma = {} as any;
        const target = new PaymentService(prisma, {} as any, {} as any, {} as any, {} as any, {} as any);
        await expect(
          (target as any).canAttemptStillFulfillSafely(
            heldAttempt({ holdReleasedAt: new Date(), status: 'EXPIRED' }),
            new Date(),
            { requireUnexpiredTarget: false },
          ),
        ).resolves.toBe(false);
      });
    });

    it('REV-05: reconcileStalePaymentAttempts recovers eligible expired PAID session, flags superseded expired PAID, and sweeps unchecked terminal attempts', async () => {
      const expiredRecoverable = {
        id: 'attempt-recov',
        buyerId: 'buyer-1',
        reference: 'TH-UC-recov',
        ...origin, provider: 'PAYSTACK',
        providerMode: 'live',
        subjectType: PaymentSubjectType.UNIFIED_CHECKOUT,
        checkoutSessionId: 'sess-recov',
        status: 'PENDING',
        amount: 9000,
        settlementAmount: 9000,
        currency: 'NGN',
        settlementCurrency: 'NGN',
        expiresAt: new Date(Date.now() - 60000),
        responseSnapshot: {},
      };
      const expiredSuperseded = {
        id: 'attempt-super',
        buyerId: 'buyer-1',
        reference: 'TH-UC-super',
        ...origin, provider: 'PAYSTACK',
        providerMode: 'live',
        subjectType: PaymentSubjectType.UNIFIED_CHECKOUT,
        checkoutSessionId: 'sess-super',
        status: 'PENDING',
        amount: 9000,
        settlementAmount: 9000,
        currency: 'NGN',
        settlementCurrency: 'NGN',
        expiresAt: new Date(Date.now() - 60000),
        responseSnapshot: { supersededAt: '2026-12-01T00:10:00Z' },
      };
      const terminalUnchecked = {
        id: 'attempt-term-sweep',
        buyerId: 'buyer-2',
        reference: 'TH-UC-sweep',
        ...origin, provider: 'PAYSTACK',
        providerMode: 'live',
        subjectType: PaymentSubjectType.UNIFIED_CHECKOUT,
        checkoutSessionId: 'sess-sweep',
        status: 'CANCELLED',
        amount: 5000,
        settlementAmount: 5000,
        currency: 'NGN',
        settlementCurrency: 'NGN',
        responseSnapshot: {},
      };

      const prisma = {
        $queryRaw: jest.fn().mockResolvedValue([{ id: 'attempt-recov' }, { id: 'attempt-super' }]),
        paymentAttempt: {
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
          findMany: jest
            .fn()
            .mockResolvedValueOnce([expiredRecoverable, expiredSuperseded])
            .mockResolvedValueOnce([terminalUnchecked]),
          findUnique: jest.fn(async ({ where }: any) =>
            where.reference === 'TH-UC-sweep' ? terminalUnchecked : null,
          ),
          update: jest.fn().mockResolvedValue(terminalUnchecked),
        },
        checkoutSession: {
          findUnique: jest.fn().mockResolvedValue({
            id: 'sess-recov',
            status: CheckoutSessionStatus.PAYMENT_PROCESSING,
            inventoryReservations: [
              {
                status: InventoryReservationStatus.RESERVED,
                expiresAt: new Date(Date.now() + 600000),
              },
            ],
            lines: [],
          }),
        },
      } as any;

      const target = new PaymentService(
        prisma,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
      );

      jest.spyOn(target as any, 'resolveAttemptVerification').mockResolvedValue({
        nextStatus: 'PAID',
        awaitingProviderConfirmation: false,
        providerTransactionId: 'pstx-stale-1',
        eventPayload: { status: 'success' },
        responseSnapshotPatch: {
          providerVerificationAmount: 9000,
          providerVerificationCurrency: 'NGN',
        },
      });
      const applyStatusSpy = jest
        .spyOn(target as any, 'applyAttemptStatus')
        .mockImplementation(async (ref: any, _uid: any, status: any) => ({
          ...(ref === 'TH-UC-recov' ? expiredRecoverable : expiredSuperseded),
          status,
        }));
      const finalizeSpy = jest
        .spyOn(target as any, 'finalizeUnifiedCheckoutAttempt')
        .mockResolvedValue({});
      const recordLateSpy = jest
        .spyOn(target as any, 'recordLatePaymentOnTerminalAttempt')
        .mockResolvedValue(undefined);
      jest.spyOn(target as any, 'verifyPaystackAttempt').mockResolvedValue({
        status: 'PAID',
        rawStatus: 'success',
        reference: 'TH-UC-sweep',
        transactionId: 'pstx-sweep-1',
        amount: 5000,
        currency: 'NGN',
        channel: 'card',
        paidAt: '2026-12-01T01:05:00Z',
      });

      const summary = await target.reconcileStalePaymentAttempts(
        { limit: 20 } as any,
        'system-cron',
      );

      expect(applyStatusSpy).toHaveBeenCalledWith(
        'TH-UC-recov',
        '',
        'PAID',
        'reconcile',
        expect.anything(),
      );
      expect(finalizeSpy).toHaveBeenCalledWith('TH-UC-recov', 'buyer-1');
      expect(applyStatusSpy).toHaveBeenCalledWith(
        'TH-UC-super',
        '',
        'EXPIRED',
        'reconcile',
        expect.anything(),
      );
      expect(recordLateSpy).toHaveBeenCalledWith(
        expect.objectContaining({ reference: 'TH-UC-super' }),
        'PAYSTACK',
        expect.anything(),
        9000,
        'NGN',
        'pstx-stale-1',
        expect.stringContaining('reconcile:TH-UC-super'),
        expect.any(String),
        'cron-reconcile',
      );
      expect(recordLateSpy).toHaveBeenCalledWith(
        expect.objectContaining({ reference: 'TH-UC-sweep' }),
        'PAYSTACK',
        expect.anything(),
        5000,
        'NGN',
        'pstx-sweep-1',
        expect.stringContaining('cron-reconcile:TH-UC-sweep'),
        expect.any(String),
        'cron-reconcile',
      );
      expect(summary.reconciled).toEqual(
        expect.arrayContaining(['TH-UC-recov:PENDING->PAID', 'TH-UC-super:PENDING->EXPIRED']),
      );
    });

    it('REV-05: rejects mismatched card validationSessionId on idempotency session reuse', () => {
      expect(() =>
        (service as any).assertExistingSessionMatchesRequest(
          { buyerId: 'buyer-1', paymentMethod: PaymentMethod.PAYSTACK },
          { channel: 'card', cardValidationSessionId: 'val-sess-A' },
          {
            userId: 'buyer-1',
            paymentMethod: PaymentMethod.PAYSTACK,
            shippingState: null,
            paymentData: {},
            gatewayPaymentData: { channel: 'card' },
            validationSessionId: 'val-sess-B',
          },
        ),
      ).toThrow('Card validation session changed for an existing idempotency key');
    });

    it('REV-05: reconcileLateCaptureToPaid atomically reverses unapplied funds, marks PAID, finalizes checkout, and rejects expired/consumed custom intents or refunded recoveries', async () => {
      const recoveryRow: Record<string, any> = {
        id: 'rec-paid-1',
        paymentAttemptId: 'attempt-late-ok',
        paymentReference: 'TH-UC-RECON-OK',
        buyerId: 'buyer-1',
        ...origin, provider: 'PAYSTACK',
        providerMode: 'live',
        captureAmount: new Prisma.Decimal('20000.00'),
        captureCurrency: 'NGN',
        disposition: 'TERMINAL_REFUND_OR_RECONCILE',
        discoverySource: 'webhook-reconcile',
        status: 'DETECTED',
        unappliedLedgerTxId: 'ltx-unapp-1',
      };
      const attemptRow: Record<string, any> = {
        id: 'attempt-late-ok',
        reference: 'TH-UC-RECON-OK',
        buyerId: 'buyer-1',
        ...origin, provider: 'PAYSTACK',
        providerMode: 'live',
        subjectType: PaymentSubjectType.UNIFIED_CHECKOUT,
        checkoutSessionId: 'sess-ok',
        status: 'EXPIRED',
        amount: new Prisma.Decimal('20000.00'),
        currency: 'NGN',
        orderIds: [],
        responseSnapshot: {
          lateProviderCaptureDetectedAt: '2026-12-01T00:10:00Z',
          lateCaptureRecoveryState: 'PENDING_RECOVERY_REVIEW',
          requiresRefundOrManualReconciliation: true,
        },
      };
      const tx: any = {
        $queryRaw: jest.fn().mockResolvedValue([attemptRow]),
        standardOrderRefund: { count: jest.fn().mockResolvedValue(0) },
        customOrderQueueRefund: { count: jest.fn().mockResolvedValue(0) },
        checkoutSession: {
          findUnique: jest.fn().mockResolvedValue({
            id: 'sess-ok',
            status: CheckoutSessionStatus.PAYMENT_PROCESSING,
            expiresAt: new Date(Date.now() + 600000),
            inventoryReservations: [],
            lines: [
              {
                id: 'line-c-1',
                lineType: 'CUSTOM_ORDER',
                status: 'PENDING',
                quantity: 1,
                orderId: null,
                customOrderId: null,
                checkoutIntentId: 'intent-valid-1',
              },
            ],
          }),
        },
        paymentAttemptCheckoutIntentLink: {
          findMany: jest.fn().mockResolvedValue([{ checkoutIntentId: 'intent-valid-1' }]),
        },
        customOrderCheckoutIntent: {
          findMany: jest.fn().mockResolvedValue([
            {
              id: 'intent-valid-1',
              buyerId: 'buyer-1',
              configurationId: 'cfg-1',
              expiresAt: new Date(Date.now() + 600000),
              consumedAt: null,
            },
          ]),
        },
        customOrderConfiguration: {
          findMany: jest.fn().mockResolvedValue([{ id: 'cfg-1', isActive: true }]),
        },
        customOrder: { findMany: jest.fn().mockResolvedValue([]) },
        customOrderCheckoutSession: { findMany: jest.fn().mockResolvedValue([]) },
        paymentAttempt: {
          update: jest.fn(async ({ data }: any) => {
            Object.assign(attemptRow, data);
            return { ...attemptRow };
          }),
        },
        lateCaptureRecovery: {
          findFirst: jest.fn(async () => ({ ...recoveryRow })),
          update: jest.fn(async ({ data }: any) => {
            Object.assign(recoveryRow, data);
            return { ...recoveryRow };
          }),
        },
        paymentEvent: { create: jest.fn().mockResolvedValue({}) },
        operationalAlert: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
        adminAuditLog: { create: jest.fn().mockResolvedValue({}) },
      };
      const prisma: any = {
        ...tx,
        $transaction: jest.fn(async (cb: any) => cb(tx)),
        paymentAttempt: {
          ...tx.paymentAttempt,
          findUnique: jest.fn().mockResolvedValue(attemptRow),
        },
        lateCaptureRecovery: {
          findFirst: jest.fn(async () => ({
            ...recoveryRow,
            paymentAttempt: attemptRow,
          })),
        },
      };
      const ledgerService: any = {
        postLateCaptureUnappliedReceived: jest.fn(),
        postLateCaptureReconciliationReversal: jest
          .fn()
          .mockResolvedValue({ id: 'ltx-rev-1' }),
      };
      const recoverySvc = new (require('src/finance/late-capture-recovery.service').LateCaptureRecoveryService)(
        prisma,
        ledgerService,
      );
      const target = new PaymentService(
        prisma,
        {
          resolveSettlement: jest.fn().mockResolvedValue({
            settlementCurrency: 'NGN',
            settlementAmount: 20000,
            exchangeRateSnapshotId: null,
          }),
        } as any,
        {} as any,
        {} as any,
        { emit: jest.fn() } as any,
        {} as any,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        ledgerService,
        recoverySvc,
      );
      const finalizeInTxSpy = jest
        .spyOn(target as any, 'finalizeUnifiedCheckoutInTx')
        .mockResolvedValue({
          checkoutSessionId: 'sess-ok',
          orderIds: [],
          customOrderIds: ['co-new-1'],
          summary: {
            currency: 'NGN',
            items: [],
            subtotal: 20000,
            shippingCost: 0,
            discount: 0,
            grandTotal: 20000,
            shippingName: 'Buyer',
            shippingCity: 'Lagos',
            shippingState: 'Lagos',
          },
        });
      jest
        .spyOn(target as any, 'postUnifiedCheckoutFinalizationSideEffects')
        .mockResolvedValue(undefined);

      const reconciled = await target.reconcileLateCaptureToPaid(
        'TH-UC-RECON-OK',
        'admin-1',
        { note: 'Intent valid and confirmed', expectedReference: 'TH-UC-RECON-OK' },
      );

      expect(ledgerService.postLateCaptureReconciliationReversal).toHaveBeenCalledTimes(1);
      expect(finalizeInTxSpy).toHaveBeenCalledTimes(1);
      expect(reconciled.status).toBe('RECONCILED_PAID');
      expect(attemptRow.status).toBe('PAID');
      expect(attemptRow.responseSnapshot.requiresRefundOrManualReconciliation).toBe(false);

      tx.customOrderCheckoutIntent.findMany.mockResolvedValue([
        {
          id: 'intent-valid-1',
          buyerId: 'buyer-1',
          configurationId: 'cfg-1',
          expiresAt: new Date(Date.now() - 1000),
          consumedAt: new Date(),
        },
      ]);
      const canFulfill = await (target as any).canExpiredAttemptStillFulfillSafely(
        {
          ...attemptRow,
          status: 'EXPIRED',
          responseSnapshot: {},
        },
        new Date(),
      );
      expect(canFulfill).toBe(false);
    });

    it('REV-05: reconcileTerminalLateCaptures sweeps attempts older than 24h without single-check permanent skip and surfaces refund states cleanly to buyers', async () => {
      const oldUnchecked = {
        id: 'attempt-old-45d',
        buyerId: 'buyer-1',
        reference: 'TH-UC-OLD-45D',
        ...origin, provider: 'PAYSTACK',
        providerMode: 'live',
        subjectType: PaymentSubjectType.STANDARD_ORDER,
        status: 'EXPIRED',
        amount: 7500,
        currency: 'NGN',
        lateCaptureCheckCount: 1,
        lateCaptureNextCheckAt: new Date(Date.now() - 1000),
        updatedAt: new Date(Date.now() - 45 * 24 * 60 * 60 * 1000),
        responseSnapshot: { lateCaptureCheckedAt: '2026-10-15T00:00:00Z' },
      };
      const prisma: any = {
        paymentAttempt: {
          findMany: jest.fn().mockResolvedValue([oldUnchecked]),
          update: jest.fn().mockResolvedValue(oldUnchecked),
        },
      };
      const target = new PaymentService(
        prisma,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
      );
      jest.spyOn(target as any, 'verifyPaystackAttempt').mockResolvedValue({
        status: 'PROCESSING',
        rawStatus: 'abandoned',
      });

      const sweep = await (target as any).reconcileTerminalLateCaptures(50, new Date());
      expect(sweep.scanned).toBe(1);
      expect(prisma.paymentAttempt.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'attempt-old-45d' },
          data: expect.objectContaining({
            lateCaptureCheckCount: 2,
            lateCaptureNextCheckAt: expect.any(Date),
          }),
        }),
      );

      const verifyRes = (target as any).buildUnifiedVerifyResult(
        {
          id: 'att-ref-1',
          reference: 'TH-UC-REFUNDED',
          status: 'EXPIRED',
          amount: 7500,
          currency: 'NGN',
          settlementCurrency: 'NGN',
          settlementAmount: 7500,
          providerMode: 'live',
          responseSnapshot: {
            requiresRefundOrManualReconciliation: false,
            lateCaptureRecoveryState: 'REFUNDED',
          },
        },
        false,
      );
      expect(verifyRes.lateRecoveryStatus).toBe('REFUNDED');
      expect(verifyRes.gatewayResponse).toContain('has been refunded');
    });

    it('REV-04 + Dispute Outcomes + Severities: handles Paystack customer-won, emits CRITICAL/ERROR severities, and calls postCustomOrderImmediateRelease idempotently on merchant-won', async () => {
      const ledgerMock = {
        postCustomOrderImmediateRelease: jest.fn().mockResolvedValue({ id: 'ltx-imm-1' }),
        postCustomOrderFinalRelease: jest.fn().mockResolvedValue({ id: 'ltx-fin-1' }),
        postTransaction: jest.fn().mockResolvedValue({ id: 'ltx-cb-1' }),
      };

      const makeTx = (attemptSnap: any, hasExistingImmTx = false) => {
        const lockedAttemptRow = {
          id: 'attempt-disp-custom',
          buyerId: 'buyer-1',
          reference: 'TH-UC-CUSTOM-DISP',
          ...origin, provider: 'PAYSTACK',
          status: 'PAID',
          amount: 30000,
          settlementAmount: 30000,
          currency: 'NGN',
          settlementCurrency: 'NGN',
          responseSnapshot: attemptSnap,
        };
        const tx: any = {
          $queryRaw: jest.fn().mockResolvedValue([lockedAttemptRow]),
          paymentAttempt: {
            findUnique: jest.fn().mockResolvedValue(lockedAttemptRow),
            update: jest.fn().mockResolvedValue({}),
          },
          order: { findMany: jest.fn().mockResolvedValue([]) },
          customOrder: {
            findMany: jest.fn().mockResolvedValue([
              {
                id: 'co-disp-1',
                brandId: 'brand-1',
                currency: 'NGN',
                buyerPriceSummaryJson: { grandTotal: 30000 },
              },
            ]),
            findUnique: jest.fn().mockResolvedValue({
              id: 'co-disp-1',
              brandId: 'brand-1',
              currency: 'NGN',
              status: CustomOrderStatus.ACCEPTED,
              paymentStatus: 'PAID',
              cancelledAt: null,
              disputes: [],
            }),
          },
          customOrderLedgerAllocation: {
            findMany: jest.fn().mockResolvedValue([
              {
                id: 'alloc-accept-1',
                allocationType: 'BRAND_ACCEPTANCE_PORTION',
                status: CustomOrderLedgerAllocationStatus.HELD,
                amount: new Prisma.Decimal('15000.00'),
                commissionAmount: new Prisma.Decimal('1500.00'),
                netBrandAmount: new Prisma.Decimal('13500.00'),
                currency: 'NGN',
              },
            ]),
            updateMany: jest.fn().mockResolvedValue({ count: 1 }),
          },
          customOrderQueueRefund: {
            aggregate: jest.fn().mockResolvedValue({ _sum: { amount: 0 } }),
          },
          ledgerTransaction: {
            findUnique: jest
              .fn()
              .mockResolvedValue(hasExistingImmTx ? { id: 'existing-imm' } : null),
          },
          paymentEvent: { create: jest.fn().mockResolvedValue({}) },
          operationalAlert: {
            upsert: jest.fn().mockResolvedValue({}),
            updateMany: jest.fn().mockResolvedValue({ count: 1 }),
          },
        };
        return tx;
      };

      const txWon = makeTx({
        hasActivePaystackDispute: true,
        paystackDisputes: { 'dp-1': { disputeId: 'dp-1', outcome: 'OPEN', amount: '30000.00' } },
      });
      const targetWon = new PaymentService(
        { $transaction: jest.fn(async (cb: any) => cb(txWon)) } as any,
        {} as any,
        {} as any,
        {} as any,
        { emit: jest.fn() } as any,
        {} as any,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        ledgerMock as any,
      );
      await (targetWon as any).processPaystackDisputeWebhook(
        { id: 'attempt-disp-custom', reference: 'TH-UC-CUSTOM-DISP', currency: 'NGN' },
        {
          event: 'charge.dispute.resolve',
          data: {
            id: 'dp-1',
            status: 'resolved',
            resolution: 'merchant-won',
            refund_amount: 3000000,
            currency: 'NGN',
          },
        },
        'charge.dispute.resolve',
        'evt-dp-won',
        'corr-dp-won',
      );
      expect(ledgerMock.postCustomOrderImmediateRelease).toHaveBeenCalledWith(
        txWon,
        expect.objectContaining({
          customOrderId: 'co-disp-1',
          amount: 15000,
          commissionAmount: 1500,
          netBrandAmount: 13500,
        }),
      );

      ledgerMock.postCustomOrderImmediateRelease.mockClear();
      const txIdem = makeTx(
        {
          hasActivePaystackDispute: true,
          paystackDisputes: { 'dp-2': { disputeId: 'dp-2', outcome: 'OPEN', amount: '30000.00' } },
        },
        true,
      );
      const targetIdem = new PaymentService(
        { $transaction: jest.fn(async (cb: any) => cb(txIdem)) } as any,
        {} as any,
        {} as any,
        {} as any,
        { emit: jest.fn() } as any,
        {} as any,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        ledgerMock as any,
      );
      await (targetIdem as any).processPaystackDisputeWebhook(
        { id: 'attempt-disp-custom', reference: 'TH-UC-CUSTOM-DISP', currency: 'NGN' },
        {
          event: 'charge.dispute.resolve',
          data: {
            id: 'dp-2',
            status: 'resolved',
            resolution: 'declined',
            refund_amount: 3000000,
            currency: 'NGN',
          },
        },
        'charge.dispute.resolve',
        'evt-dp-idem',
        'corr-dp-idem',
      );
      expect(ledgerMock.postCustomOrderImmediateRelease).not.toHaveBeenCalled();

      const txCustomerWon = makeTx({});
      const targetCustomerWon = new PaymentService(
        { $transaction: jest.fn(async (cb: any) => cb(txCustomerWon)) } as any,
        {} as any,
        {} as any,
        {} as any,
        { emit: jest.fn() } as any,
        {} as any,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        ledgerMock as any,
      );
      await (targetCustomerWon as any).processPaystackDisputeWebhook(
        { id: 'attempt-disp-custom', reference: 'TH-UC-CUSTOM-DISP', currency: 'NGN' },
        {
          event: 'charge.dispute.create',
          data: { id: 'dp-cust', status: 'awaiting-merchant-feedback', amount: 3000000, currency: 'NGN' },
        },
        'charge.dispute.create',
        'evt-dp-open',
        'corr-dp-open',
      );
      expect(txCustomerWon.operationalAlert.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          create: expect.objectContaining({ severity: 'ERROR' }),
        }),
      );

      await (targetCustomerWon as any).processPaystackDisputeWebhook(
        { id: 'attempt-disp-custom', reference: 'TH-UC-CUSTOM-DISP', currency: 'NGN' },
        {
          event: 'charge.dispute.resolve',
          data: {
            id: 'dp-cust',
            status: 'resolved',
            resolution: 'customer-won',
            refund_amount: 3000000,
            currency: 'NGN',
          },
        },
        'charge.dispute.resolve',
        'evt-dp-cw',
        'corr-dp-cw',
      );
      expect(txCustomerWon.paymentAttempt.update).toHaveBeenLastCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            responseSnapshot: expect.objectContaining({
              hasLostPaystackChargeback: true,
              paystackDisputes: expect.objectContaining({
                'dp-cust': expect.objectContaining({ outcome: 'LOST' }),
              }),
            }),
          }),
        }),
      );
    });
  });
});


describe('released original capture shopper decision', () => {
  const reference = 'TH-UC-recovery-fixture';
  const buyerId = 'buyer-fixture';
  const make = () => {
    const attempt = { id: 'p', buyerId, reference, currency: 'NGN', status: 'EXPIRED', orderIds: [], responseSnapshot: {}, correlationId: null };
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([attempt]),
      paymentAttempt: { update: jest.fn().mockResolvedValue(attempt) },
      paymentCaptureEvidence: { createMany: jest.fn().mockResolvedValue({ count: 1 }) },
      checkoutSessionLine: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      paymentEvent: { create: jest.fn().mockResolvedValue({}) },
      operationalAlert: { upsert: jest.fn().mockResolvedValue({}) },
      order: { findUnique: jest.fn().mockResolvedValue({ buyerId, currency: 'NGN', totalAmount: 97500, paymentReference: reference }) },
      inventoryReservation: { count: jest.fn().mockResolvedValue(1) },
    };
    const prisma = { $transaction: jest.fn().mockImplementation(cb => cb(tx)) };
    const service = new PaymentService(prisma as never, {} as never, {} as never, {} as never, {} as never, {} as never);
    const privateService = service as any;
    privateService.ledgerService = { postBuyerFundedPaymentProviderFee: jest.fn().mockResolvedValue({}) };
    jest.spyOn(privateService, 'loadReleasedCaptureForBuyer').mockResolvedValue(attempt);
    const verify = jest.spyOn(privateService, 'verifyPaystackAttempt').mockResolvedValue({ reference });
    const ctx = {
      view: { quoteId: 'server-quote', canFulfill: true, expiresAt: 'later', deliveryTerms: 'confirmed terms' },
      attempt: { ...attempt, provider: 'PAYSTACK', paystackEnvironment: 'test', paystackMerchantId: 'fixture' },
      session: { id: 'session' }, line: { id: 'line', quantity: 1 },
      providerTransactionId: '98765', proof: { grossMinor: 9908630, feeMinor: 158630, orderNetMinor: 9750000 },
      fresh: { productId: 'product' }, snapshot: {}, inventory: new Map(),
    };
    jest.spyOn(privateService, 'releasedCaptureQuoteInTx').mockResolvedValue(ctx);
    const reserve = jest.spyOn(privateService, 'reserveUnifiedStandardLineInventory').mockResolvedValue(undefined);
    const finalize = jest.spyOn(privateService, 'finalizeUnifiedCheckoutInTx').mockResolvedValue({ orderIds: ['order'], customOrderIds: [] });
    jest.spyOn(privateService, 'stageBuyerPaymentStatusNotice').mockResolvedValue(undefined);
    jest.spyOn(privateService, 'postUnifiedCheckoutFinalizationSideEffects').mockResolvedValue(undefined);
    return { service, tx, attempt, ctx, verify, reserve, finalize, prisma, privateService };
  };

  afterEach(() => jest.restoreAllMocks());

  it('applies an exact accepted quote to the original capture once and never initializes another payment', async () => {
    const t = make();
    await expect(t.service.decideReleasedBuyerCapture(reference, buyerId, 'server-quote', 'FULFILL'))
      .resolves.toEqual({ reference, status: 'PAID', orderIds: ['order'] });
    expect(t.verify).toHaveBeenCalledTimes(1);
    expect(t.prisma.$transaction).toHaveBeenCalledWith(expect.any(Function), { isolationLevel: 'Serializable' });
    expect(t.reserve).toHaveBeenCalledWith(t.tx, 'session', 'line', t.ctx.fresh, expect.any(Date), t.ctx.inventory);
    expect(t.tx.checkoutSessionLine.updateMany).toHaveBeenCalledWith({ where: { id: 'line', checkoutSessionId: 'session', status: 'CANCELLED' }, data: { status: 'RESERVED' } });
    expect(t.tx.paymentCaptureEvidence.createMany).toHaveBeenCalledTimes(1);
    expect(t.finalize).toHaveBeenCalledWith(t.tx, reference, buyerId);
    expect(t.tx.paymentEvent.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ type: 'BUYER_RELEASED_CAPTURE_FULFILLED' }) }));
    Object.assign(t.attempt, { status: 'PAID', orderIds: ['order'], responseSnapshot: { releasedBuyerDecision: 'FULFILLED' } });
    await expect(t.service.decideReleasedBuyerCapture(reference, buyerId, 'server-quote', 'FULFILL'))
      .resolves.toEqual({ reference, status: 'PAID', orderIds: ['order'] });
    expect(t.reserve).toHaveBeenCalledTimes(1);
    expect(t.finalize).toHaveBeenCalledTimes(1);
  });

  it('blocks changed terms or unavailable stock before reserving, and never finalizes a refund review', async () => {
    const t = make();
    await expect(t.service.decideReleasedBuyerCapture(reference, buyerId, 'old-quote', 'FULFILL')).rejects.toThrow('expired or changed');
    t.ctx.view.canFulfill = false;
    await expect(t.service.decideReleasedBuyerCapture(reference, buyerId, 'server-quote', 'FULFILL')).rejects.toThrow('no longer available');
    await expect(t.service.decideReleasedBuyerCapture(reference, buyerId, 'server-quote', 'REFUND_REVIEW'))
      .resolves.toEqual({ reference, status: 'REFUND_REVIEW_REQUESTED' });
    expect(t.reserve).not.toHaveBeenCalled();
    expect(t.finalize).not.toHaveBeenCalled();
    expect(t.tx.paymentCaptureEvidence.createMany).not.toHaveBeenCalled();
    expect(t.tx.paymentAttempt.update).toHaveBeenCalledTimes(1);
    expect(t.tx.operationalAlert.upsert).toHaveBeenCalledTimes(1);
  });

  it('quotes the actual system-expired line and rejects order cancellation, unavailable stock and price drift', async () => {
    const t = make();
    const env = process.env;
    process.env = { ...env, PAYSTACK_DEPLOYMENT: 'sit', PAYSTACK_MERCHANT_ID: 'fixture',
      PAYSTACK_SECRET_KEY: 'sk_test_' + 'a'.repeat(40), PAYSTACK_SANDBOX_ACTOR_IDS: buyerId,
      PAYSTACK_CUSTOMER_FEE_MERCHANT_ID: 'fixture' };
    const now = new Date('2026-12-22T12:00:00Z');
    const expiredBefore = new Date('2026-12-22T11:00:00Z');
    const expectedAttempt = { ...t.ctx.attempt, subjectType: 'UNIFIED_CHECKOUT',
      checkoutSessionId: 'session', amount: 97500, holdReleasedAt: expiredBefore, requestSnapshot: {},
      responseSnapshot: { holdDeadlineReachedAt: expiredBefore.toISOString(), providerEvidenceReview: { outcome: 'DISCREPANCY', reasons: ['OVERPAID'] } },
    };
    const expectedSession = { id: 'session', buyerId, status: 'EXPIRED', failureReason: 'ATTEMPT_EXPIRED',
      expiresAt: expiredBefore, currency: 'NGN', grandTotal: 97500, shippingCost: 2500, discountAmount: 0,
      shippingAddressJson: { state: 'Lagos' },
    };
    const inventoryLine = { id: 'line', lineType: 'STANDARD_ITEM', status: 'CANCELLED', selectedSize: 'Medium', selectedColor: null,
      itemSnapshotJson: { name: 'Fixture', sizingMode: 'RTW' }, productId: 'product', brandId: 'brand',
      quantity: 1, unitPrice: 95000, cartItemId: 'cart',
    };
    let current = { brandId: 'brand', productId: 'product', productName: 'Fixture', sizingMode: 'RTW', currency: 'NGN',
      unitPrice: 95000, selectedSize: 'Medium', selectedColor: null, quantity: 1,
      reserveInventory: true, requiredMeasurementKeys: [], variantId: 'variant' };
    const query = jest.fn();
    const zero = { count: jest.fn().mockResolvedValue(0) };
    const db = { $queryRaw: query, order: zero, customOrder: zero, standardOrderRefund: zero, customOrderQueueRefund: zero,
      paymentCaptureRefund: zero, paymentAttempt: zero, paymentCaptureEvidence: zero,
      lateCaptureRecovery: { findUnique: jest.fn().mockResolvedValue(null) },
      checkoutSessionLine: { findMany: jest.fn().mockResolvedValue([inventoryLine]) },
      inventoryReservation: { ...zero, findMany: jest.fn().mockResolvedValue([{ reservedSize: 'Medium', reservedColor: null, quantity: 1, productVariantId: 'variant' }]) },
      product: { findMany: jest.fn().mockResolvedValue([{ id: 'product', deletedAt: null, archivedAt: null, isActive: true, publishAt: null, standardCheckoutEnabled: true }]) },
      user: { findUnique: jest.fn().mockResolvedValue({ status: 'ACTIVE' }) },
      brand: { findUnique: jest.fn().mockResolvedValue({ isStoreOpen: true, verificationStatus: 'APPROVED', owner: { status: 'ACTIVE' } }) },
    };
    const verification = { rawStatus: 'success', transactionId: '98765', legacyCustomerFeeCandidate: { outcome: 'PROVEN', ...t.ctx.proof } };
    t.privateService.releasedCaptureQuoteInTx.mockRestore();
    jest.spyOn(t.privateService, 'loadUnifiedStandardLineDrafts').mockImplementation(async () => current ? [current] : []);
    const quote = (session = expectedSession) => {
      query.mockReset().mockResolvedValueOnce([expectedAttempt]).mockResolvedValueOnce([session]).mockResolvedValue([]);
      return t.privateService.releasedCaptureQuoteInTx(db, reference, buyerId, verification, now);
    };
    try {
      const offered = await quote();
      expect(offered.view).toMatchObject({ canFulfill: true, grossMinor: 9908630, netMinor: 9750000, feeMinor: 158630 });
      expect((await quote()).view.quoteId).toBe(offered.view.quoteId);
      await expect(quote({ ...expectedSession, failureReason: 'ATTEMPT_CANCELLED' })).rejects.toThrow('Original order terms');
      current = { ...current, unitPrice: 96000 };
      expect((await quote()).view.canFulfill).toBe(false);
      current = null as any;
      expect((await quote()).view.canFulfill).toBe(false);
    } finally { process.env = env; }
  });

  it('refuses duplicate provider capture evidence and missing final reservation proof', async () => {
    const t = make();
    t.tx.paymentCaptureEvidence.createMany.mockResolvedValueOnce({ count: 0 });
    await expect(t.service.decideReleasedBuyerCapture(reference, buyerId, 'server-quote', 'FULFILL')).rejects.toThrow('cannot be uniquely assigned');
    expect(t.finalize).not.toHaveBeenCalled();
    t.tx.inventoryReservation.count.mockResolvedValueOnce(0);
    await expect(t.service.decideReleasedBuyerCapture(reference, buyerId, 'server-quote', 'FULFILL')).rejects.toThrow('totals do not match');
    expect(t.tx.paymentEvent.create).not.toHaveBeenCalled();
  });
});

describe('released capture snapshot and safe mismatch messages', () => {
  it('copies exact variant and inventory terms rather than retaining a reference to mutable cart/product objects', () => {
    const input = { variantId: 'original-variant', reserveInventory: true, sourceProduct: { trackInventory: true, allowBackorders: false } };
    const evidence = captureStandardCheckoutSelectionV1(input);
    input.variantId = 'changed';
    input.sourceProduct.allowBackorders = true;
    expect(evidence).toEqual({ version: 1, variantId: 'original-variant', reserveInventory: true, trackInventory: true, allowBackorders: false });
  });

  it('does not guess a delivery change when the original bag line is unavailable, and stops before unrelated checks', () => {
    const comparePrice = jest.fn(() => false);
    expect(firstReleasedCaptureMismatch([
      ['DELIVERY_UNCONFIRMED', () => true],
      ['ORIGINAL_BAG_ITEM_UNCONFIRMED', () => false],
      ['PRICE_CHANGED', comparePrice],
    ])).toBe('ORIGINAL_BAG_ITEM_UNCONFIRMED');
    expect(comparePrice).not.toHaveBeenCalled();
  });

  it('distinguishes a changed price from an unavailable delivery price and returns null when all conditions match', () => {
    expect(firstReleasedCaptureMismatch([['DELIVERY_UNCONFIRMED', () => false]])).toBe('DELIVERY_UNCONFIRMED');
    expect(firstReleasedCaptureMismatch([['DELIVERY_UNCONFIRMED', () => true], ['PRICE_CHANGED', () => false]])).toBe('PRICE_CHANGED');
    expect(firstReleasedCaptureMismatch([['PRICE_CHANGED', () => true]])).toBeNull();
  });
});
