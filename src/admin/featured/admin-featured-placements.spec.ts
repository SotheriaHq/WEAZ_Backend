import { BadRequestException } from '@nestjs/common';
import { defaultPipelineSpecs } from 'src/market/pipeline/market-pipeline.defaults';
import { AdminFeaturedService } from './admin-featured.service';
import { FeaturedAutoRemovalService } from './featured-auto-removal.service';
import {
  HOME_FEATURED_PLACEMENT,
  MAX_PER_CURATED_PLACEMENT,
  curatedPlacementsFromSpecs,
  parsePlacementKey,
} from './featured-placements';

const PRODUCT_ID = '11111111-1111-4111-8111-111111111111';
const BRAND_ID = '22222222-2222-4222-8222-222222222222';
const req = { socket: {}, headers: {} } as any;

function createPrisma() {
  const prisma: any = {
    $queryRaw: jest.fn().mockResolvedValue([{ _id: 'row' }]),
    $executeRaw: jest.fn().mockResolvedValue(1),
    product: {
      findFirst: jest.fn().mockResolvedValue({
        id: PRODUCT_ID,
        name: 'Adire shirt',
        brandId: BRAND_ID,
        isActive: true,
        deletedAt: null,
        isFeaturedBlocked: false,
      }),
      update: jest.fn().mockResolvedValue({}),
    },
    brand: {
      findUnique: jest.fn().mockResolvedValue({
        isFeaturedBlocked: false,
        featuredPenaltyUntil: null,
        owner: { status: 'ACTIVE' },
        ownerId: 'owner',
      }),
      update: jest.fn().mockResolvedValue({}),
    },
    featuredItem: {
      count: jest.fn().mockResolvedValue(0),
      findFirst: jest.fn().mockResolvedValue(null),
      findMany: jest.fn().mockResolvedValue([]),
      findUnique: jest.fn(),
      aggregate: jest.fn().mockResolvedValue({ _max: { position: 2 } }),
      create: jest.fn().mockImplementation(({ data }) =>
        Promise.resolve({
          ...data,
          brand: { id: BRAND_ID },
          featuredBy: null,
        }),
      ),
      update: jest
        .fn()
        .mockImplementation(({ data }) =>
          Promise.resolve({ id: 'featured', ...data }),
        ),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      findUniqueOrThrow: jest.fn().mockImplementation(() =>
        Promise.resolve({
          id: 'featured',
          position: prisma.featuredItem.updateMany.mock.calls.at(-1)?.[0]
            ?.data?.position,
        }),
      ),
      groupBy: jest.fn().mockResolvedValue([]),
    },
    adminAuditLog: { create: jest.fn().mockResolvedValue({}) },
  };
  prisma.$transaction = jest.fn((fn: (tx: unknown) => unknown) => fn(prisma));
  return prisma;
}

function createService(prisma = createPrisma()) {
  const notifications = {
    create: jest.fn().mockResolvedValue({}),
    createEvents: jest.fn().mockResolvedValue([]),
  };
  const service = new AdminFeaturedService(
    prisma,
    notifications as any,
    { list: jest.fn().mockResolvedValue([]) } as any,
  );
  return { prisma, notifications, service };
}

describe('featured placements', () => {
  it('offers the default Style Picks section and never home or look keys', () => {
    const placements = curatedPlacementsFromSpecs(defaultPipelineSpecs());
    expect(placements.map((p) => p.placementKey)).toContain('STYLE_PICKS');
    expect(
      placements.find((p) => p.placementKey === 'STYLE_PICKS')?.sectionKey,
    ).toBe('style-picks-of-the-week');
    expect(
      placements.some(
        (p) =>
          p.placementKey === HOME_FEATURED_PLACEMENT ||
          p.placementKey.startsWith('LOOK'),
      ),
    ).toBe(false);
  });

  it('rejects malformed placement keys in queries', () => {
    expect(parsePlacementKey(undefined)).toBeUndefined();
    expect(parsePlacementKey('STYLE_PICKS')).toBe('STYLE_PICKS');
    expect(() => parsePlacementKey("style'; drop")).toThrow(
      BadRequestException,
    );
  });

  describe('featuring into a curated section', () => {
    it('appends the product after the current last position, with no home side effects', async () => {
      const { prisma, notifications, service } = createService();

      const item = await service.featureItem(
        {
          entityType: 'PRODUCT',
          entityId: PRODUCT_ID,
          placementKey: 'STYLE_PICKS',
          durationDays: 14,
        },
        'admin',
        req,
      );

      expect(item.placementKey).toBe('STYLE_PICKS');
      expect(item.position).toBe(3);
      const data = prisma.featuredItem.create.mock.calls[0][0].data;
      expect(data.expiresAt.getTime() - data.startsAt.getTime()).toBe(
        14 * 24 * 60 * 60 * 1000,
      );
      // Per-placement lock through $executeRaw (a void $queryRaw throws under the pg adapter).
      expect(prisma.$executeRaw).toHaveBeenCalled();
      expect(prisma.featuredItem.count).toHaveBeenCalledWith({
        where: { placementKey: 'STYLE_PICKS', isActive: true },
      });
      expect(prisma.featuredItem.findFirst).toHaveBeenCalledWith({
        where: {
          placementKey: 'STYLE_PICKS',
          entityType: 'PRODUCT',
          entityId: PRODUCT_ID,
          isActive: true,
        },
      });
      expect(prisma.brand.update).not.toHaveBeenCalled();
      expect(prisma.product.update).not.toHaveBeenCalled();
      expect(notifications.create).not.toHaveBeenCalled();
    });

    it('keeps an explicit position', async () => {
      const { prisma, service } = createService();
      await service.featureItem(
        {
          entityType: 'PRODUCT',
          entityId: PRODUCT_ID,
          placementKey: 'STYLE_PICKS',
          position: 0,
        },
        'admin',
        req,
      );
      expect(prisma.featuredItem.aggregate).not.toHaveBeenCalled();
      expect(prisma.featuredItem.create.mock.calls[0][0].data.position).toBe(0);
    });

    it('refuses designs, unknown sections and a full section', async () => {
      const { prisma, service } = createService();
      await expect(
        service.featureItem(
          {
            entityType: 'DESIGN',
            entityId: PRODUCT_ID,
            placementKey: 'STYLE_PICKS',
          },
          'admin',
          req,
        ),
      ).rejects.toThrow('Curated Market sections show products only');
      await expect(
        service.featureItem(
          {
            entityType: 'PRODUCT',
            entityId: PRODUCT_ID,
            placementKey: 'NOT_A_SECTION',
          },
          'admin',
          req,
        ),
      ).rejects.toThrow('Unknown placement NOT_A_SECTION');

      prisma.featuredItem.count.mockResolvedValue(MAX_PER_CURATED_PLACEMENT);
      await expect(
        service.featureItem(
          {
            entityType: 'PRODUCT',
            entityId: PRODUCT_ID,
            placementKey: 'STYLE_PICKS',
          },
          'admin',
          req,
        ),
      ).rejects.toThrow(/is full/);
      expect(prisma.featuredItem.create).not.toHaveBeenCalled();
    });
  });

  describe('home featuring', () => {
    it('keeps its 7-day run, quotas, legacy flag and notice', async () => {
      const { prisma, notifications, service } = createService();
      await expect(
        service.featureItem(
          { entityType: 'PRODUCT', entityId: PRODUCT_ID, durationDays: 3 },
          'admin',
          req,
        ),
      ).rejects.toThrow('Home featured items always run 7 days');

      await service.featureItem(
        { entityType: 'PRODUCT', entityId: PRODUCT_ID },
        'admin',
        req,
      );
      const data = prisma.featuredItem.create.mock.calls[0][0].data;
      expect(data.placementKey).toBe(HOME_FEATURED_PLACEMENT);
      expect(data.position).toBe(0);
      expect(prisma.featuredItem.count).toHaveBeenCalledWith({
        where: {
          placementKey: HOME_FEATURED_PLACEMENT,
          brandId: BRAND_ID,
          isActive: true,
        },
      });
      expect(prisma.product.update).toHaveBeenCalledWith({
        where: { id: PRODUCT_ID },
        data: { isFeatured: true },
      });
      expect(prisma.brand.update).toHaveBeenCalled();
      await new Promise((resolve) => setImmediate(resolve));
      expect(notifications.create).toHaveBeenCalled();
    });

    it('public endpoints serve home featuring only', async () => {
      const { prisma, service } = createService();
      await service.publicListActive();
      expect(prisma.featuredItem.findMany.mock.calls[0][0].where).toMatchObject(
        { placementKey: HOME_FEATURED_PLACEMENT },
      );
      prisma.featuredItem.findUnique.mockResolvedValue({
        id: 'featured',
        placementKey: 'STYLE_PICKS',
        isActive: true,
        startsAt: new Date(0),
        expiresAt: new Date(Date.now() + 60_000),
      });
      await expect(service.publicGetById('featured')).rejects.toThrow(
        'Featured item not found',
      );
    });
  });

  describe('reordering', () => {
    it('moves a curated item and audits the change', async () => {
      const { prisma, service } = createService();
      prisma.featuredItem.findUnique.mockResolvedValue({
        id: 'featured',
        isActive: true,
        placementKey: 'STYLE_PICKS',
        position: 4,
      });
      const item = await service.updatePosition('featured', 1, 'admin', req);
      expect(item.position).toBe(1);
      expect(prisma.adminAuditLog.create.mock.calls[0][0].data).toMatchObject({
        action: 'ADMIN_FEATURED_REORDER',
        previousState: { position: 4 },
        newState: {
          placementKey: 'STYLE_PICKS',
          position: 1,
        },
      });
    });

    it('refuses home, inactive and missing items', async () => {
      const { prisma, service } = createService();
      prisma.featuredItem.findUnique.mockResolvedValueOnce({
        id: 'featured',
        isActive: true,
        placementKey: HOME_FEATURED_PLACEMENT,
        position: 0,
      });
      await expect(
        service.updatePosition('featured', 1, 'admin', req),
      ).rejects.toThrow('Home featured items have no order');
      prisma.featuredItem.findUnique.mockResolvedValueOnce({
        id: 'featured',
        isActive: false,
        placementKey: 'STYLE_PICKS',
        position: 0,
      });
      await expect(
        service.updatePosition('featured', 1, 'admin', req),
      ).rejects.toThrow('Item is no longer active');
      prisma.featuredItem.findUnique.mockResolvedValueOnce(null);
      await expect(
        service.updatePosition('featured', 1, 'admin', req),
      ).rejects.toThrow('Featured item not found');
      expect(prisma.featuredItem.updateMany).not.toHaveBeenCalled();
    });

    it('refuses a move when a removal commits before the lock', async () => {
      const { prisma, service } = createService();
      prisma.featuredItem.findUnique.mockResolvedValue({
        id: 'featured',
        isActive: true,
        placementKey: 'STYLE_PICKS',
        position: 4,
      });
      prisma.featuredItem.updateMany.mockResolvedValueOnce({ count: 0 });
      await expect(
        service.updatePosition('featured', 1, 'admin', req),
      ).rejects.toThrow('Item is no longer active');
      expect(prisma.featuredItem.updateMany.mock.calls[0][0].where).toEqual({
        id: 'featured',
        isActive: true,
      });
      expect(prisma.adminAuditLog.create).not.toHaveBeenCalled();
    });
  });

  describe('auto-removal', () => {
    it('deactivates every active row of the item and penalises only a pulled home promotion', async () => {
      const { prisma, service } = createService();
      prisma.featuredItem.findFirst.mockResolvedValue({ id: 'a' });
      prisma.featuredItem.findMany.mockResolvedValue([
        { id: 'a', brandId: BRAND_ID, placementKey: 'STYLE_PICKS' },
        { id: 'b', brandId: BRAND_ID, placementKey: HOME_FEATURED_PLACEMENT },
      ]);
      await service.autoRemoveForEntity(
        'PRODUCT',
        PRODUCT_ID,
        'ARCHIVED',
        true,
      );
      expect(prisma.featuredItem.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: { in: ['a', 'b'] }, isActive: true },
        }),
      );
      expect(prisma.brand.update).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: BRAND_ID } }),
      );

      prisma.brand.update.mockClear();
      prisma.featuredItem.findMany.mockResolvedValue([
        { id: 'a', brandId: BRAND_ID, placementKey: 'STYLE_PICKS' },
      ]);
      await service.autoRemoveForEntity(
        'PRODUCT',
        PRODUCT_ID,
        'ARCHIVED',
        true,
      );
      expect(prisma.brand.update).not.toHaveBeenCalled();
    });

    it('a deactivated product leaves curated sections without a penalty or notice', async () => {
      const prisma = createPrisma();
      const notifications = { create: jest.fn(), createEvents: jest.fn() };
      prisma.featuredItem.findMany.mockResolvedValue([
        { id: 'a', brandId: BRAND_ID, placementKey: 'STYLE_PICKS' },
        { id: 'c', brandId: BRAND_ID, placementKey: 'SUMMER' },
      ]);
      const removal = new FeaturedAutoRemovalService(
        prisma,
        notifications as any,
      );
      await removal.onProductDeactivated(PRODUCT_ID, 'DELETED');
      expect(prisma.featuredItem.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: { in: ['a', 'c'] }, isActive: true },
        }),
      );
      expect(prisma.brand.update).not.toHaveBeenCalled();
      expect(notifications.create).not.toHaveBeenCalled();
    });
  });

  it('lists home featuring first, then curated sections with live counts', async () => {
    const { prisma, service } = createService();
    prisma.featuredItem.groupBy.mockResolvedValue([
      { placementKey: 'STYLE_PICKS', _count: { _all: 5 } },
    ]);
    const placements = await service.listPlacements();
    expect(placements[0]).toMatchObject({
      placementKey: HOME_FEATURED_PLACEMENT,
      kind: 'HOME',
      activeCount: 0,
    });
    expect(
      placements.find((p) => p.placementKey === 'STYLE_PICKS'),
    ).toMatchObject({
      kind: 'CURATED',
      entityTypes: ['PRODUCT'],
      activeCount: 5,
      capacity: MAX_PER_CURATED_PLACEMENT,
    });
  });
});
