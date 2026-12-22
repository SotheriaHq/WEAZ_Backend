import { BadRequestException } from '@nestjs/common';
import {
  assertStoreCustomOrderCapability,
  resolveStoreCustomOrderCapabilities,
  storeCustomOrderCapabilityError,
} from './store-custom-order-capabilities';

describe('store custom order authority', () => {
  it.each([null, undefined, {}, { customOrderSettings: {} }, { customOrderSettings: { leadTime: '2-4' } }])('preserves explicit legacy entitlement when flags are missing: %p', (rules) => {
    expect(resolveStoreCustomOrderCapabilities(rules)).toEqual({ customOrdersAllowed: true, rushAllowed: true });
  });

  it('explicit store OFF overrides even a stale item-level enabled setting', () => {
    const rules = { customOrderSettings: { customOrdersEnabled: false, rushSupported: true } };
    expect(resolveStoreCustomOrderCapabilities(rules)).toEqual({ customOrdersAllowed: false, rushAllowed: false });
    expect(storeCustomOrderCapabilityError(rules, false)).toMatchObject({ code: 'STORE_CUSTOM_ORDERS_DISABLED' });
    expect(() => assertStoreCustomOrderCapability(rules, true)).toThrow(BadRequestException);
  });

  it('rush OFF permits ordinary custom orders and denies new rush only', () => {
    const rules = { customOrderSettings: { customOrdersEnabled: true, rushSupported: false } };
    expect(assertStoreCustomOrderCapability(rules, false)).toBeUndefined();
    expect(storeCustomOrderCapabilityError(rules, true)).toMatchObject({ code: 'STORE_RUSH_ORDERS_DISABLED', field: 'rushEnabled' });
    expect(() => assertStoreCustomOrderCapability(rules, true)).toThrow(BadRequestException);
  });

  it('explicit enabled capabilities allow item opt-down without modifying store settings', () => {
    const rules = { customOrderSettings: { customOrdersEnabled: true, rushSupported: true } };
    expect(assertStoreCustomOrderCapability(rules, false)).toBeUndefined();
    expect(assertStoreCustomOrderCapability(rules, true)).toBeUndefined();
    expect(rules.customOrderSettings.rushSupported).toBe(true);
  });
});

import { CustomOrdersService } from '../custom-orders/custom-orders.service';
import { PaymentService } from '../payment/payment.service';
import { CustomOrderConfigurationsService } from '../custom-order-configurations/custom-order-configurations.service';

describe('store capability enforcement entry points', () => {
  it('denies a new quote before prices or payment intents are created', async () => {
    const service = Object.create(CustomOrdersService.prototype) as CustomOrdersService;
    const internals = service as any;
    internals.normalizeMeasurementValues = jest.fn().mockReturnValue([]);
    internals.getActiveConfiguration = jest.fn().mockResolvedValue({
      brand: { policy: { shippingRules: { customOrderSettings: { customOrdersEnabled: true, rushSupported: false } } } },
    });
    await expect(service.createPricePreview('buyer', { configurationId: 'configuration', rushSelected: true } as any)).rejects.toMatchObject({
      response: { code: 'STORE_RUSH_ORDERS_DISABLED' },
    });
  });

  it('blocks new unified checkout lines without altering the existing saved configuration', async () => {
    const payment = Object.create(PaymentService.prototype) as any;
    const configuration = {
      id: 'configuration', title: 'Design', brand: { policy: { shippingRules: { customOrderSettings: { customOrdersEnabled: false } } } },
    };
    payment.prisma = {
      customOrderCheckoutSession: { findMany: jest.fn().mockResolvedValue([{
        id: 'session', checkoutIntent: {
          id: 'intent', configurationId: configuration.id, expiresAt: new Date(Date.now() + 120000),
          requestSnapshotJson: { rushSelected: false }, consumedAt: null,
        },
      }]) },
      customOrderConfiguration: { findMany: jest.fn().mockResolvedValue([configuration]) },
    };
    const result = await payment.loadUnifiedCustomLineDrafts('buyer');
    expect(result).toMatchObject({ lines: [], blocked: [{ reason: 'STORE_CUSTOM_ORDERS_DISABLED' }] });
    expect(configuration.brand.policy.shippingRules.customOrderSettings.customOrdersEnabled).toBe(false);
  });

  it('rejects newly enabled rush at configuration save while permitting an existing store opt-down', async () => {
    const service = Object.create(CustomOrderConfigurationsService.prototype) as any;
    service.prisma = {
      storePolicy: { findUnique: jest.fn().mockResolvedValue({ shippingRules: { customOrderSettings: { customOrdersEnabled: true, rushSupported: false } } }) },
    };
    await expect(service.assertWithinStoreLeadTime('brand', 3, { rushSelected: true })).rejects.toMatchObject({ response: { code: 'STORE_RUSH_ORDERS_DISABLED' } });
    await expect(service.assertWithinStoreLeadTime('brand', 3, { rushSelected: false })).resolves.toBeUndefined();
  });
});
