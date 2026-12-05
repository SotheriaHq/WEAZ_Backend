import { BadRequestException, HttpException, ServiceUnavailableException, UnprocessableEntityException } from '@nestjs/common';
import { StoreService } from './store.service';
import {
  destinationConfirmationKey,
  issueDestinationConfirmation,
  verifyDestinationConfirmation,
} from './payment-destination-confirmation';

/** In-memory stand-in for the shared Redis throttle store, with the same counting contract. */
function memoryThrottleStore() {
  const hits = new Map<string, number>();
  return {
    hits,
    increment: jest.fn(async (key: string, ttl: number, limit: number, _block: number, name: string) => {
      const id = `${name}:${key}`;
      const total = (hits.get(id) ?? 0) + 1;
      hits.set(id, total);
      return { totalHits: total, timeToExpire: ttl / 1000, isBlocked: total > limit, timeToBlockExpire: total > limit ? ttl / 1000 : 0 };
    }),
  };
}

describe('StoreService payout destination lookup and confirmation', () => {
  const saved = { ...process.env };
  const prisma = {
    brand: { findUnique: jest.fn() },
    user: { findUnique: jest.fn() },
    storePaymentAccount: { findUnique: jest.fn() },
  } as any;
  let service: StoreService;
  let store: ReturnType<typeof memoryThrottleStore>;
  let callPaystack: jest.SpyInstance;
  let brandId = 'brand_1';

  beforeEach(() => {
    jest.clearAllMocks();
    process.env = { ...saved, STORE_PAYMENT_ACCOUNT_SECRET: 'store-secret', PAYSTACK_DEPLOYMENT: 'test', PAYSTACK_MERCHANT_ID: 'fixture', PAYSTACK_SECRET_KEY: `sk_test_${'a'.repeat(40)}` };
    delete process.env.PAYMENT_DESTINATION_CONFIRMATION_REQUIRED;
    service = new StoreService(prisma, {} as any, {} as any, {} as any);
    store = memoryThrottleStore();
    (service as any).throttlerStorage = store;
    brandId = 'brand_1';
    jest.spyOn(service as any, 'assertEmailVerifiedForStoreSetup').mockResolvedValue(undefined);
    jest.spyOn(service as any, 'resolveBrandByIdOrOwner').mockImplementation(async () => ({ id: brandId, ownerId: 'owner_1' }));
    jest.spyOn(service as any, 'listSupportedPaymentBanks').mockResolvedValue([{ id: 1, code: '058', name: 'Bank A', currency: 'NGN' }]);
    jest.spyOn(service as any, 'shouldBypassPaystackSyncForDevTestAccount').mockReturnValue(false);
    prisma.brand.findUnique.mockImplementation(async () => ({ id: brandId, name: 'Brand One' }));
    callPaystack = jest.spyOn(service as any, 'callPaystack').mockResolvedValue({ account_number: '0123456789', account_name: 'OKAFOR ADA', bank_id: 9 });
  });

  afterAll(() => {
    process.env = saved;
  });

  const lookup = (accountNumber = '0123456789', owner = 'owner_1') =>
    service.verifyStorePaymentAccount(owner, { bankCode: '058', accountNumber } as any);
  const key = () => destinationConfirmationKey((service as any).getStorePaymentAccountEncryptionKey());

  it('reports a lookup as resolution only, with a token bound to the exact destination', async () => {
    const result: any = await lookup();

    expect(result).toMatchObject({
      bankCode: '058',
      accountName: 'OKAFOR ADA',
      maskedAccountNumber: expect.stringMatching(/6789$/),
      resolution: { status: 'RESOLVED', authoritative: true },
      ownership: { status: 'UNVERIFIED', reasonCode: 'LOOKUP_IS_NOT_OWNERSHIP' },
    });
    expect(result.message).not.toMatch(/verified/i);
    expect(
      verifyDestinationConfirmation(key(), result.confirmationToken, { brandId, bankCode: '058', accountNumber: '0123456789' }, Date.now()),
    ).toBe('OKAFOR ADA');
    expect(
      verifyDestinationConfirmation(key(), result.confirmationToken, { brandId: 'brand_2', bankCode: '058', accountNumber: '0123456789' }, Date.now()),
    ).toBeNull();
  });

  it('marks the development test bank as synthetic and never authoritative, without spending the allowance', async () => {
    (service as any).shouldBypassPaystackSyncForDevTestAccount.mockReturnValue(true);

    const result: any = await lookup();

    expect(result.resolution).toEqual({ status: 'SYNTHETIC', authoritative: false });
    expect(callPaystack).not.toHaveBeenCalled();
    expect(store.increment).not.toHaveBeenCalled();
  });

  it.each([
    ['no holder name', { account_number: '0123456789', account_name: '' }],
    ['no account number', { account_name: 'OKAFOR ADA' }],
  ])('refuses with 422 when the provider returns %s', async (_label, response) => {
    callPaystack.mockResolvedValue(response);
    await expect(lookup()).rejects.toBeInstanceOf(UnprocessableEntityException);
  });

  it('refuses a provider answer for a different account number', async () => {
    callPaystack.mockResolvedValue({ account_number: '9999999999', account_name: 'BELLO MUSA' });
    await expect(lookup()).rejects.toBeInstanceOf(BadRequestException);
  });

  it('stops paid lookups at the per-brand daily allowance before contacting Paystack', async () => {
    for (let index = 0; index < 20; index++) await lookup();
    const refused = await lookup().catch((error) => error);

    expect(refused).toBeInstanceOf(HttpException);
    expect(refused.getStatus()).toBe(429);
    expect(refused.getResponse()).toMatchObject({ code: 'PAYMENT_ACCOUNT_LOOKUP_DAILY_LIMIT' });
    expect(callPaystack).toHaveBeenCalledTimes(20);
  });

  it('stops one person at the per-user allowance across several brands', async () => {
    for (let index = 0; index < 30; index++) {
      brandId = `brand_${index % 3}`;
      await lookup();
    }
    brandId = 'brand_new';
    const refused = await lookup().catch((error) => error);

    expect(refused.getStatus()).toBe(429);
    expect(callPaystack).toHaveBeenCalledTimes(30);
  });

  it('refuses the paid lookup when the allowance store is unavailable', async () => {
    store.increment.mockRejectedValue(new ServiceUnavailableException('Service temporarily unavailable'));

    await expect(lookup()).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(callPaystack).not.toHaveBeenCalled();
  });

  describe('confirmation at save', () => {
    const confirm = (existing: any, accountNumber: string, token?: string) =>
      (service as any).assertDestinationConfirmed('brand_1', existing, '058', accountNumber, token);
    const issued = (accountNumber = '0123456789') =>
      issueDestinationConfirmation(key(), { brandId: 'brand_1', bankCode: '058', accountNumber, holderName: 'OKAFOR ADA' }, Date.now()).token;
    const existing = () => ({ bankCode: '058', accountNumberEncrypted: (service as any).encryptStorePaymentValue('0123456789') });

    it('needs no token for an unchanged destination (contact edits, resync)', () => {
      process.env.PAYMENT_DESTINATION_CONFIRMATION_REQUIRED = 'true';
      expect(() => confirm(existing(), '0123456789')).not.toThrow();
    });

    it('accepts a changed destination without a token only while confirmation is optional', () => {
      expect(() => confirm(existing(), '1111111111')).not.toThrow();
      process.env.PAYMENT_DESTINATION_CONFIRMATION_REQUIRED = 'true';
      expect(() => confirm(existing(), '1111111111')).toThrow(BadRequestException);
      expect(() => confirm(null, '1111111111')).toThrow(BadRequestException);
    });

    it('accepts the token from the lookup of this exact destination', () => {
      process.env.PAYMENT_DESTINATION_CONFIRMATION_REQUIRED = 'true';
      expect(() => confirm(null, '1111111111', issued('1111111111'))).not.toThrow();
    });

    it('always checks a supplied token, even while confirmation is optional', () => {
      expect(() => confirm(null, '1111111111', issued('2222222222'))).toThrow(BadRequestException);
      expect(() => confirm(existing(), '0123456789', 'v1.forged.token.value')).toThrow(BadRequestException);
    });
  });
});
