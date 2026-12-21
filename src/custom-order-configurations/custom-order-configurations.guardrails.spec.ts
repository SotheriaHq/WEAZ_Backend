import { BadRequestException, ConflictException } from '@nestjs/common';
import { CustomOrderSourceType, Prisma } from '@prisma/client';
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

describe('Product custom-order yard profile updates', () => {
  const storedNotes = 'YARD_PROFILE:{"averageBaseYards":4,"sizeExtraYards":[{"sizeLabel":"XL","extraYards":1.5}]}\n\nKeep this note';

  function setup() {
    const service = Object.create(CustomOrderConfigurationsService.prototype) as any;
    const existing = {
      id: 'configuration', brandId: 'brand', currentVersion: 1,
      sourceType: CustomOrderSourceType.PRODUCT, sourceId: 'product',
      title: 'Custom jacket', notes: storedNotes, baseProductionCharge: new Prisma.Decimal(80),
      fabricCostPerYard: new Prisma.Decimal(10), productionLeadDays: 4, deliveryMinDays: 2, deliveryMaxDays: 5,
      deliveryScope: 'Local', revisionPolicy: 'None', returnPolicy: 'None', defectPolicy: 'Replace',
      rules: [{ priority: 1, conditionsJson: {}, outputYards: new Prisma.Decimal(6), isFallback: true }],
    };
    const tx = {
      customOrderConfiguration: {
        update: jest.fn(async ({ data }) => ({ ...existing, ...data })),
      },
      customOrderConfigurationVersion: { create: jest.fn() },
    };
    service.prisma = {
      customOrderConfiguration: { findFirst: jest.fn().mockResolvedValue(existing), findUnique: jest.fn().mockResolvedValue(existing) },
      $transaction: jest.fn((work) => work(tx)),
    };
    service.pricingService = { validateConfigurationRules: jest.fn((rules) => rules) };
    service.resolveBrand = jest.fn().mockResolvedValue({ id: 'brand' });
    service.assertWithinStoreLeadTime = jest.fn();
    service.deactivateSiblingConfigurations = jest.fn();
    service.enableSourceCustomOrdering = jest.fn();
    service.buildConfigurationSnapshot = jest.fn((configuration) => ({ notes: configuration.notes }));
    return { service, tx };
  }

  it('keeps saved sizing, rule and selling rate when unrelated Product fields are patched', async () => {
    const { service, tx } = setup();
    await service.updateConfiguration('owner', 'configuration', { title: 'Custom jacket two' });
    const update = tx.customOrderConfiguration.update.mock.calls[0][0].data;
    expect(update.notes).toBe(storedNotes);
    expect(update.fabricCostPerYard.toString()).toBe('10');
    expect(update.baseProductionCharge.toString()).toBe('80');
    expect(update.rules.create[0].outputYards.toString()).toBe('6');
    expect(tx.customOrderConfigurationVersion.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ snapshotJson: { notes: storedNotes } }),
    }));
  });

  it('keeps size extras when only the base yards are explicitly changed', async () => {
    const { service, tx } = setup();
    await service.updateConfiguration('owner', 'configuration', { averageBaseYards: 5.5 });
    expect(tx.customOrderConfiguration.update.mock.calls[0][0].data.notes)
      .toBe(storedNotes.replace('"averageBaseYards":4', '"averageBaseYards":5.5'));
  });

  it('still accepts explicit clears without removing unrelated notes', async () => {
    const { service, tx } = setup();
    await service.updateConfiguration('owner', 'configuration', { averageBaseYards: null, sizeExtraYards: [] });
    expect(tx.customOrderConfiguration.update.mock.calls[0][0].data.notes).toBe('Keep this note');
  });
});
