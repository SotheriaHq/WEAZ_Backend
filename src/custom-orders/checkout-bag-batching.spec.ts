import { CustomOrdersService } from './custom-orders.service';

describe('custom checkout bag source batching', () => {
  it('deduplicates sources and bounds source hydration to 500 per joined read', async () => {
    const query = jest.fn().mockResolvedValue([]);
    const service = Object.assign(Object.create(CustomOrdersService.prototype), { prisma: { $queryRaw: query } });
    const sources = Array.from({ length: 501 }, (_, i) => ({ sourceType: 'PRODUCT', sourceId: String(i) }));
    await service.loadCheckoutBagSourceSnapshots([...sources, sources[0]]);
    expect(query).toHaveBeenCalledTimes(2);
    expect(query.mock.calls[0][0].values[0]).toHaveLength(500);
  });

  it('keeps missing-source bag lines without falling back to per-item reads', async () => {
    const resolve = jest.fn();
    const service = Object.assign(Object.create(CustomOrdersService.prototype), {
      resolveSourceSnapshot: resolve,
      normalizeCheckoutIntentRequestSnapshot: () => ({ chartLock: {}, measurementValues: {} }),
    });
    const now = new Date();
    const session = { id: 'session', submittedAt: now, updatedAt: now, checkoutIntent: {
      configurationId: 'config', expiresAt: new Date(+now + 1000), buyerPriceSummaryJson: {},
    } };
    const config = new Map([['config', { sourceType: 'PRODUCT', sourceId: 'gone', title: 'Saved title' }]]);
    const line = await service.mapCheckoutBagLine(session, config, new Map());
    expect(line.sourceTitle).toBe('Saved title');
    expect(line.sourcePrimaryMediaUrl).toBeNull();
    expect(resolve).not.toHaveBeenCalled();
  });

  it('says where the locked price delivers to, without the street or contact details', async () => {
    const service = Object.assign(Object.create(CustomOrdersService.prototype), {
      resolveSourceSnapshot: jest.fn(),
      normalizeCheckoutIntentRequestSnapshot: () => ({
        chartLock: {}, measurementValues: {},
        shippingAddress: { street: '12 Admiralty Way', city: ' Lekki ', state: 'Lagos', country: 'Nigeria', phone: '0800' },
      }),
    });
    const now = new Date();
    const session = { id: 'session', submittedAt: now, updatedAt: now, checkoutIntent: {
      configurationId: 'config', expiresAt: new Date(+now + 1000), buyerPriceSummaryJson: {},
    } };
    const config = new Map([['config', { sourceType: 'PRODUCT', sourceId: 'gone', title: 'Saved title' }]]);
    const line = await service.mapCheckoutBagLine(session, config, new Map());
    expect(line.deliveryPlace).toEqual({ city: 'Lekki', state: 'Lagos', country: 'Nigeria' });
  });
});

describe('custom checkout price-lock boundary', () => {
  const instant = new Date('2026-12-29T12:00:00.000Z');

  beforeEach(() => { jest.useFakeTimers(); jest.setSystemTime(instant); });
  afterEach(() => { jest.useRealTimers(); });

  it.each([-1, 0])('rejects a price lock at expiry offset %i ms before bagging or payment', async (offset) => {
    const consume = jest.fn();
    const bag = jest.fn();
    const order = jest.fn();
    const payment = jest.fn();
    const transaction = jest.fn();
    const notice = jest.fn();
    const prisma = {
      user: { findUnique: jest.fn().mockResolvedValue({ type: 'REGULAR' }) },
      customOrder: { findFirst: jest.fn().mockResolvedValue(null), create: order },
      customOrderCheckoutIntent: {
        findFirst: jest.fn().mockResolvedValue({ expiresAt: new Date(+instant + offset), consumedAt: null }),
        update: consume, updateMany: consume,
      },
      checkoutSession: { create: bag, upsert: bag, update: bag },
      checkoutSessionLine: { create: bag, upsert: bag },
      paymentAttempt: { create: payment, update: payment },
      $transaction: transaction,
    };
    const service = Object.assign(Object.create(CustomOrdersService.prototype), {
      prisma, notifyBuyerCustomOrderBagged: notice,
    });
    await expect(service.createOrder('buyer', {
      checkoutIntentId: 'intent', configurationId: 'config', idempotencyKey: 'fresh-order',
      measurementValues: { chest: 100 },
    })).rejects.toThrow('CUSTOM_ORDER_CHECKOUT_INTENT_EXPIRED');
    expect(prisma.customOrderCheckoutIntent.findFirst).toHaveBeenCalledWith({
      where: { id: 'intent', buyerId: 'buyer' },
    });
    for (const write of [consume, bag, order, payment, transaction, notice]) {
      expect(write).not.toHaveBeenCalled();
    }
  });

  it.each([
    [1, false, 'AUTO_PRICED', false, false, true],
    [0, false, 'AUTO_PRICED', true, true, false],
    [-1, false, 'AUTO_PRICED', true, true, false],
    [1, true, 'AUTO_PRICED', false, false, false],
    [1, false, 'MANUAL_QUOTE_REQUIRED', false, false, false],
  ])('projects exact price lock boundary at %i ms (consumed=%s; quote=%s)', async (offset, consumed, quoteStatus, expired, relock, payable) => {
    const service = Object.assign(Object.create(CustomOrdersService.prototype), {
      resolveSourceSnapshot: jest.fn(),
      normalizeCheckoutIntentRequestSnapshot: () => ({ chartLock: { quoteStatus }, measurementValues: {} }),
    });
    const expiresAt = new Date(+instant + Number(offset));
    const session = {
      id: 'session', submittedAt: instant, updatedAt: instant,
      checkoutIntent: {
        id: 'intent', configurationId: 'config', expiresAt,
        consumedAt: consumed ? instant : null,
        buyerPriceSummaryJson: { grandTotal: 139000 }, currency: 'NGN',
      },
    };
    const config = new Map([['config', { sourceType: 'PRODUCT', sourceId: 'synthetic', title: 'Saved quote' }]]);
    const line = await service.mapCheckoutBagLine(session, config, new Map());
    expect(line).toMatchObject({
      priceLockExpiresAt: expiresAt.toISOString(), isPriceLockExpired: expired,
      canRelockPrice: relock, canProceedToPayment: payable,
      buyerPriceSummary: { grandTotal: 139000, currency: 'NGN' },
    });
    expect(service.resolveSourceSnapshot).not.toHaveBeenCalled();
  });
});
