import { BadRequestException, ConflictException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { CustomOrderConfigurationsService } from './custom-order-configurations.service';

describe('CustomOrderConfigurationsService delivery/rush guardrails (Phase 2B)', () => {
  const svc = Object.create(
    CustomOrderConfigurationsService.prototype,
  ) as CustomOrderConfigurationsService;
  const validate = (dto: any, rules: any[] = []) =>
    (svc as any).validateConfigurationGuardrails(dto, rules);

  const base = {
    rushEnabled: false,
    productionLeadDays: 5,
    deliveryMinDays: 2,
    deliveryMaxDays: 5,
    baseProductionCharge: '100',
    fabricCostPerYard: '10',
  };

  it('accepts delivery range of exactly 1 day', () => {
    expect(() =>
      validate({ ...base, deliveryMinDays: 1, deliveryMaxDays: 1 }),
    ).not.toThrow();
  });

  it('accepts delivery range 1-2', () => {
    expect(() =>
      validate({ ...base, deliveryMinDays: 1, deliveryMaxDays: 2 }),
    ).not.toThrow();
  });

  it('accepts delivery max of exactly 7 days', () => {
    expect(() =>
      validate({ ...base, deliveryMinDays: 3, deliveryMaxDays: 7 }),
    ).not.toThrow();
  });

  it('rejects delivery max of 0 with a field-mapped error', () => {
    expect.assertions(2);
    try {
      validate({ ...base, deliveryMinDays: 0, deliveryMaxDays: 0 });
    } catch (err) {
      expect(err).toBeInstanceOf(BadRequestException);
      expect((err as BadRequestException).getResponse()).toMatchObject({
        code: 'DELIVERY_RANGE_INVALID',
      });
    }
  });

  it('rejects delivery max above 7 (legacy 2-14 behaviour)', () => {
    expect(() =>
      validate({ ...base, deliveryMinDays: 2, deliveryMaxDays: 14 }),
    ).toThrow(BadRequestException);
  });

  it('rejects delivery min greater than delivery max', () => {
    expect(() =>
      validate({ ...base, deliveryMinDays: 6, deliveryMaxDays: 4 }),
    ).toThrow(BadRequestException);
  });

  it('keeps the 70% rush-fee cap as a field-mapped error', () => {
    expect.assertions(2);
    try {
      validate(
        {
          ...base,
          rushEnabled: true,
          rushFee: '1000', // far above 70% of 100 base
          rushProductionLeadDays: 2,
          productionLeadDays: 5,
        },
        [],
      );
    } catch (err) {
      expect(err).toBeInstanceOf(BadRequestException);
      expect((err as BadRequestException).getResponse()).toMatchObject({
        field: 'rushFee',
        code: 'RUSH_FEE_CAP_EXCEEDED',
      });
    }
  });

  it('accepts a rush fee within the 70% cap with max 3-day (72h) turnaround', () => {
    expect(() =>
      validate(
        {
          ...base,
          rushEnabled: true,
          rushFee: '50', // within 70% of 100
          rushProductionLeadDays: 3,
          productionLeadDays: 5,
        },
        [],
      ),
    ).not.toThrow();
  });

  it('rejects rush turnaround above 3 days (72h)', () => {
    expect(() =>
      validate(
        {
          ...base,
          rushEnabled: true,
          rushFee: '50',
          rushProductionLeadDays: 4,
          productionLeadDays: 6,
        },
        [],
      ),
    ).toThrow(BadRequestException);
  });

  describe('store custom-order lead time cap', () => {
    const withPolicy = (shippingRules: unknown) => {
      const service = Object.create(
        CustomOrderConfigurationsService.prototype,
      ) as any;
      service.prisma = {
        storePolicy: {
          findUnique: jest
            .fn()
            .mockResolvedValue(
              shippingRules === undefined ? null : { shippingRules },
            ),
        },
      };
      return (days: number) =>
        service.assertWithinStoreLeadTime('brand-1', days);
    };

    it('rejects a production timeline longer than the store lead time with a field-mapped error', async () => {
      expect.assertions(2);
      const assert = withPolicy({ customOrderSettings: { leadTime: '2-4' } });
      await expect(assert(5)).rejects.toBeInstanceOf(BadRequestException);
      await assert(7).catch((err: BadRequestException) => {
        expect(err.getResponse()).toMatchObject({
          field: 'productionLeadDays',
          code: 'PRODUCTION_LEAD_EXCEEDS_STORE_LEAD_TIME',
          maxDays: 4,
          leadTime: '2-4',
        });
      });
    });

    it('accepts timelines within the store lead time', async () => {
      const assert = withPolicy({ customOrderSettings: { leadTime: '2-4' } });
      await expect(assert(4)).resolves.toBeUndefined();
      await expect(assert(1)).resolves.toBeUndefined();
    });

    it('maps legacy lead times and skips stores without one', async () => {
      await expect(
        withPolicy({ customOrderSettings: { leadTime: '14-21' } })(7),
      ).resolves.toBeUndefined();
      await expect(
        withPolicy({ customOrderSettings: { leadTime: '1-2' } })(3),
      ).rejects.toBeInstanceOf(BadRequestException);
      await expect(withPolicy({})(7)).resolves.toBeUndefined();
      await expect(withPolicy(undefined)(7)).resolves.toBeUndefined();
    });
  });

  describe('second configuration for the same item', () => {
    const creating = (failure: unknown) => {
      const service = Object.create(
        CustomOrderConfigurationsService.prototype,
      ) as any;
      service.resolveBrand = jest.fn().mockResolvedValue({ id: 'brand-1' });
      service.assertSourceOwnership = jest.fn().mockResolvedValue(undefined);
      service.assertFreeformPointsAccessible = jest.fn().mockResolvedValue(undefined);
      service.resolveSourceTitleSafe = jest.fn().mockResolvedValue('floral');
      service.validateConfigurationGuardrails = jest.fn();
      service.assertWithinStoreLeadTime = jest.fn().mockResolvedValue(undefined);
      service.pricingService = { validateConfigurationRules: jest.fn().mockReturnValue([]) };
      service.prisma = { $transaction: jest.fn().mockRejectedValue(failure) };
      return service.createConfiguration('owner-1', {
        sourceType: 'PRODUCT',
        sourceId: 'product-1',
        rules: [],
        productionLeadDays: 3,
      });
    };

    it('answers 409 with a stable code instead of a server error', async () => {
      const duplicate = new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
        code: 'P2002',
        clientVersion: 'test',
      });
      const result = creating(duplicate);
      await expect(result).rejects.toBeInstanceOf(ConflictException);
      await creating(duplicate).catch((err: ConflictException) => {
        expect(err.getResponse()).toMatchObject({ code: 'CUSTOM_ORDER_CONFIGURATION_EXISTS' });
      });
    });

    it('passes any other database failure through unchanged', async () => {
      const other = new Error('connection reset');
      await expect(creating(other)).rejects.toBe(other);
    });
  });
});
