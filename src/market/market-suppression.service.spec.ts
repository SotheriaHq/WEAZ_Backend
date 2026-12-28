import { BadRequestException, NotFoundException } from '@nestjs/common';
import { MarketSignalTargetType, MarketSuppressionType } from '@prisma/client';
import { MarketSuppressionService } from './market-suppression.service';

describe('MarketSuppressionService', () => {
  const createPrisma = (overrides: Record<string, any> = {}) => ({
    userContentSuppression: {
      create: jest.fn().mockResolvedValue({ id: 'suppression_1' }),
      findFirst: jest.fn().mockResolvedValue(null),
      findMany: jest.fn().mockResolvedValue([]),
      deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    ...overrides,
  });

  it('creates guest suppressions with anonymousSessionId', async () => {
    const prisma = createPrisma();
    const service = new MarketSuppressionService(prisma as any);

    await service.createSuppression(
      {
        anonymousSessionId: 'anon_1',
        targetType: MarketSignalTargetType.PRODUCT,
        targetId: 'product_1',
        suppressionType: MarketSuppressionType.NOT_INTERESTED,
        reason: 'market_section_card',
      },
      {},
    );

    expect(prisma.userContentSuppression.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        userId: null,
        anonymousSessionId: 'anon_1',
        targetType: MarketSignalTargetType.PRODUCT,
        targetId: 'product_1',
        suppressionType: MarketSuppressionType.NOT_INTERESTED,
      }),
    });
  });

  it('returns an existing active suppression for duplicate requests', async () => {
    const existing = {
      id: 'suppression_existing',
      targetType: MarketSignalTargetType.PRODUCT,
      targetId: 'product_1',
      brandId: null,
      categoryId: null,
      sectionKey: null,
      suggestionBlockKey: null,
      suppressionType: MarketSuppressionType.NOT_INTERESTED,
    };
    const prisma = createPrisma({
      userContentSuppression: {
        create: jest.fn(),
        findFirst: jest.fn().mockResolvedValue(existing),
        findMany: jest.fn().mockResolvedValue([]),
        deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
    });
    const aggregation = { aggregateBatch: jest.fn() };
    const service = new MarketSuppressionService(
      prisma as any,
      aggregation as any,
    );

    await expect(
      service.createSuppression(
        {
          anonymousSessionId: 'anon_1',
          targetType: MarketSignalTargetType.PRODUCT,
          targetId: 'product_1',
          suppressionType: MarketSuppressionType.NOT_INTERESTED,
        },
        {},
      ),
    ).resolves.toEqual(existing);

    expect(prisma.userContentSuppression.findFirst).toHaveBeenCalledWith({
      where: {
        AND: [
          { OR: [{ anonymousSessionId: 'anon_1' }] },
          {
            OR: [{ expiresAt: null }, { expiresAt: { gt: expect.any(Date) } }],
          },
          {
            targetType: MarketSignalTargetType.PRODUCT,
            targetId: 'product_1',
            brandId: null,
            categoryId: null,
            sectionKey: null,
            suggestionBlockKey: null,
            suppressionType: MarketSuppressionType.NOT_INTERESTED,
          },
        ],
      },
    });
    expect(prisma.userContentSuppression.create).not.toHaveBeenCalled();
    expect(aggregation.aggregateBatch).not.toHaveBeenCalled();
  });

  it('rejects unsupported control characters in suppression identifiers', async () => {
    const service = new MarketSuppressionService(createPrisma() as any);

    await expect(
      service.createSuppression(
        {
          anonymousSessionId: 'anon_1',
          targetType: MarketSignalTargetType.PRODUCT,
          targetId: 'product_1\nspoofed',
          suppressionType: MarketSuppressionType.NOT_INTERESTED,
        },
        {},
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects guest suppressions without anonymousSessionId', async () => {
    const service = new MarketSuppressionService(createPrisma() as any);

    await expect(
      service.createSuppression(
        {
          targetType: MarketSignalTargetType.PRODUCT,
          targetId: 'product_1',
          suppressionType: MarketSuppressionType.NOT_INTERESTED,
        },
        {},
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('builds a suppression scope for targets, brands, categories, and sections', async () => {
    const prisma = createPrisma({
      userContentSuppression: {
        create: jest.fn(),
        findFirst: jest.fn(),
        deleteMany: jest.fn(),
        findMany: jest.fn().mockResolvedValue([
          {
            targetType: MarketSignalTargetType.PRODUCT,
            targetId: 'product_1',
            brandId: null,
            categoryId: null,
            sectionKey: null,
            suggestionBlockKey: null,
            suppressionType: MarketSuppressionType.NOT_INTERESTED,
          },
          {
            targetType: MarketSignalTargetType.BRAND,
            targetId: 'brand_1',
            brandId: 'brand_1',
            categoryId: null,
            sectionKey: null,
            suggestionBlockKey: null,
            suppressionType: MarketSuppressionType.HIDE_BRAND,
          },
          {
            targetType: MarketSignalTargetType.SECTION,
            targetId: 'fresh-drops',
            brandId: null,
            categoryId: null,
            sectionKey: 'fresh-drops',
            suggestionBlockKey: null,
            suppressionType: MarketSuppressionType.HIDE_SECTION,
          },
        ]),
      },
    });
    const service = new MarketSuppressionService(prisma as any);

    const scope = await service.getSuppressionScope({ userId: 'user_1' });

    expect(scope.targetKeys.has('PRODUCT:product_1')).toBe(true);
    expect(scope.brandIds.has('brand_1')).toBe(true);
    expect(scope.sectionKeys.has('fresh-drops')).toBe(true);
  });

  it('lists only authenticated user suppressions when user context is present', async () => {
    const prisma = createPrisma();
    const service = new MarketSuppressionService(prisma as any);

    await service.listSuppressions(
      { userId: 'user_1' },
      { anonymousSessionId: 'anon_other' },
    );

    expect(prisma.userContentSuppression.findMany).toHaveBeenCalledWith({
      where: {
        AND: [
          { OR: [{ userId: 'user_1' }] },
          {
            OR: [{ expiresAt: null }, { expiresAt: { gt: expect.any(Date) } }],
          },
        ],
      },
      orderBy: [{ createdAt: 'desc' }],
      take: 100,
    });
  });

  it('lists guest suppressions by anonymousSessionId when unauthenticated', async () => {
    const prisma = createPrisma();
    const service = new MarketSuppressionService(prisma as any);

    await service.listSuppressions({}, { anonymousSessionId: 'anon_1' });

    expect(prisma.userContentSuppression.findMany).toHaveBeenCalledWith({
      where: {
        AND: [
          { OR: [{ anonymousSessionId: 'anon_1' }] },
          {
            OR: [{ expiresAt: null }, { expiresAt: { gt: expect.any(Date) } }],
          },
        ],
      },
      orderBy: [{ createdAt: 'desc' }],
      take: 100,
    });
  });

  it('names a hidden piece a shopper can still see, and leaves the rest without a name', async () => {
    const shown = '11111111-1111-4111-8111-111111111111';
    const gone = '22222222-2222-4222-8222-222222222222';
    const row = (id: string, targetType: MarketSignalTargetType, targetId: string | null) => ({ id, targetType, targetId });
    const product = {
      findMany: jest.fn().mockResolvedValue([
        { id: shown, name: 'Navy Silver Kaftan', thumbnail: null, images: ['first.jpg'], brand: { name: 'The 02 Liners' } },
      ]),
    };
    const brand = { findMany: jest.fn() };
    const prisma = createPrisma({ product, brand });
    prisma.userContentSuppression.findMany.mockResolvedValue([
      row('a', MarketSignalTargetType.PRODUCT, shown),
      row('b', MarketSignalTargetType.PRODUCT, gone),
      row('c', MarketSignalTargetType.PRODUCT, 'not-an-id'),
      row('d', MarketSignalTargetType.SECTION, null),
    ]);
    const service = new MarketSuppressionService(prisma as any);

    const list = await service.listSuppressions({ userId: 'user_1' }, {});

    expect(list.map((item) => item.target)).toEqual([
      { name: 'Navy Silver Kaftan', brandName: 'The 02 Liners', image: 'first.jpg' },
      null,
      null,
      null,
    ]);
    expect(product.findMany).toHaveBeenCalledTimes(1);
    const where = JSON.stringify(product.findMany.mock.calls[0][0].where);
    expect(where).toContain(shown);
    expect(where).not.toContain('not-an-id');
    expect(brand.findMany).not.toHaveBeenCalled();
  });

  it('rejects suppression listing without authenticated or guest scope', async () => {
    const service = new MarketSuppressionService(createPrisma() as any);

    await expect(service.listSuppressions({}, {})).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it('deletes suppressions as a restore action', async () => {
    const prisma = createPrisma();
    const service = new MarketSuppressionService(prisma as any);

    await expect(
      service.deleteSuppression('suppression_1', { userId: 'user_1' }),
    ).resolves.toEqual({ deleted: true, id: 'suppression_1' });
    expect(prisma.userContentSuppression.deleteMany).toHaveBeenCalledWith({
      where: {
        id: 'suppression_1',
        OR: [{ userId: 'user_1' }],
      },
    });
  });

  it('returns a controlled error when restore cannot find the suppression', async () => {
    const prisma = createPrisma({
      userContentSuppression: {
        create: jest.fn(),
        findFirst: jest.fn(),
        findMany: jest.fn(),
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
    });
    const service = new MarketSuppressionService(prisma as any);

    await expect(
      service.deleteSuppression('missing', { userId: 'user_1' }),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('does not restore another owner suppression', async () => {
    const prisma = createPrisma({
      userContentSuppression: {
        create: jest.fn(),
        findFirst: jest.fn(),
        findMany: jest.fn(),
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
    });
    const service = new MarketSuppressionService(prisma as any);

    await expect(
      service.deleteSuppression('suppression_from_user_2', {
        userId: 'user_1',
      }),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(prisma.userContentSuppression.deleteMany).toHaveBeenCalledWith({
      where: {
        id: 'suppression_from_user_2',
        OR: [{ userId: 'user_1' }],
      },
    });
  });
});
