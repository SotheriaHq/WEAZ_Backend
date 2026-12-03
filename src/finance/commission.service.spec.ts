import { BadRequestException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { CommissionService } from './commission.service';

describe('CommissionService (CYCLE-B-B02-03)', () => {
  const createService = (existingRule: any = null) => {
    const prisma: any = {
      commissionRule: {
        findUnique: jest.fn().mockResolvedValue(existingRule),
        findFirst: jest.fn().mockResolvedValue(null),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        create: jest.fn().mockImplementation(async ({ data }) => ({ id: 'rule-1', ...data })),
        update: jest.fn().mockImplementation(async ({ data }) => ({ id: 'rule-1', ...data })),
      },
      $transaction: jest.fn(async (cb: any) => cb(prisma)),
    };
    const systemConfig = {
      get: jest.fn().mockResolvedValue(10),
    } as any;
    return { service: new CommissionService(prisma, systemConfig), prisma };
  };

  it('rejects out-of-range commission rates, inverted fees, and inverted date windows', async () => {
    const { service } = createService();

    await expect(
      service.createRule({
        name: 'Bad Rate High',
        scope: 'PLATFORM',
        ratePercent: new Prisma.Decimal('101.00'),
        effectiveFrom: new Date('2026-01-01T00:00:00Z'),
      }),
    ).rejects.toThrow(BadRequestException);

    await expect(
      service.createRule({
        name: 'Bad Rate Negative',
        scope: 'PLATFORM',
        ratePercent: new Prisma.Decimal('-1.00'),
        effectiveFrom: new Date('2026-01-01T00:00:00Z'),
      }),
    ).rejects.toThrow(BadRequestException);

    await expect(
      service.createRule({
        name: 'Inverted Fees',
        scope: 'PLATFORM',
        ratePercent: new Prisma.Decimal('10.00'),
        minFeeAmount: new Prisma.Decimal('5000.00'),
        maxFeeAmount: new Prisma.Decimal('1000.00'),
        effectiveFrom: new Date('2026-01-01T00:00:00Z'),
      }),
    ).rejects.toThrow(BadRequestException);

    await expect(
      service.createRule({
        name: 'Inverted Dates',
        scope: 'PLATFORM',
        ratePercent: new Prisma.Decimal('10.00'),
        effectiveFrom: new Date('2026-12-01T00:00:00Z'),
        effectiveTo: new Date('2026-01-01T00:00:00Z'),
      }),
    ).rejects.toThrow(BadRequestException);
  });

  it('enforces cross-field minFeeAmount <= maxFeeAmount when partially updating a rule', async () => {
    const { service } = createService({
      id: 'rule-1',
      name: 'Existing Rule',
      scope: 'PLATFORM',
      brandId: null,
      currency: 'NGN',
      ratePercent: new Prisma.Decimal('10.00'),
      minFeeAmount: new Prisma.Decimal('1000.00'),
      maxFeeAmount: new Prisma.Decimal('5000.00'),
      isDefault: true,
      effectiveFrom: new Date('2026-01-01T00:00:00Z'),
      effectiveTo: null,
    });

    await expect(
      service.updateRule('rule-1', {
        maxFeeAmount: new Prisma.Decimal('500.00'),
      }),
    ).rejects.toThrow(BadRequestException);

    const { service: missingService } = createService(null);
    await expect(
      missingService.updateRule('missing', { ratePercent: new Prisma.Decimal('12.00') }),
    ).rejects.toThrow(NotFoundException);
  });

  it('prevents negative brand earnings in calculateBreakdown when minFeeAmount exceeds gross', async () => {
    const { service, prisma } = createService();
    prisma.commissionRule.findFirst.mockResolvedValue({
      id: 'rule-min',
      scope: 'PLATFORM',
      ratePercent: new Prisma.Decimal('10.00'),
      minFeeAmount: new Prisma.Decimal('500.00'),
      maxFeeAmount: null,
    });

    await expect(
      service.calculateBreakdown(300, { currency: 'NGN' }),
    ).rejects.toThrow(BadRequestException);

    const valid = await service.calculateBreakdown(1000, { currency: 'NGN' });
    expect(valid.commissionAmount).toBe(500);
    expect(valid.netAmount).toBe(500);
  });
});
