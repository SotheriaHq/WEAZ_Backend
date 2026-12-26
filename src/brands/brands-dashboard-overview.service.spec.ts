import { BrandsService } from './brands.service';

describe('brand Overview read-only metrics', () => {
  const brand = { id: 'brand-id', ownerId: 'owner-id', name: 'Test', currency: 'NGN' };

  function fixture(standardPaid = 2, customPaid = 1, standardAmountCount = standardPaid, customAmountCount = customPaid) {
    const prisma = {
      order: {
        count: jest.fn().mockResolvedValueOnce(4).mockResolvedValueOnce(1),
        aggregate: jest.fn().mockResolvedValue({ _sum: { totalAmount: 200 }, _count: { _all: standardPaid, totalAmount: standardAmountCount } }),
        findMany: jest.fn().mockResolvedValue([]),
      },
      customOrder: { count: jest.fn().mockResolvedValue(2) },
      brand: { findFirst: jest.fn().mockResolvedValue(brand) },
      featureFlag: { findUnique: jest.fn().mockResolvedValue({ isEnabled: true }) },
      review: { aggregate: jest.fn().mockResolvedValue({ _count: { rating: 2 }, _avg: { rating: 4.5 } }) },
      patchConnection: { count: jest.fn().mockResolvedValue(0) },
      product: { count: jest.fn().mockResolvedValue(2) },
      notification: { findMany: jest.fn().mockResolvedValue([]) },
      $queryRaw: jest.fn().mockResolvedValue([{ total: 100, paidCount: customPaid, paidAmountCount: customAmountCount }]),
    };
    const service = Object.create(BrandsService.prototype) as BrandsService;
    Object.assign(service, { prisma, buildDashboardActionRequired: jest.fn().mockResolvedValue([]), mapNotificationsToRecentActivity: jest.fn().mockReturnValue([]) });
    return { service, prisma };
  }

  it('uses the same paid-order cohort for amount and AOV, while total orders include all statuses', async () => {
    const { service, prisma } = fixture();
    const result = await service.getDashboardOverview(brand.id);
    expect(result.kpis).toMatchObject({ totalRevenue: 300, totalOrders: 6, paidOrders: 3, paidAmountCount: 3, avgOrderValue: 100, patches: 0, activeProducts: 2 });
    expect(result.range).toBe('all');
    expect(result.kpis).toMatchObject({ reviewCount: 2, reviewScore: 4.5 });
    expect(prisma.featureFlag.findUnique).toHaveBeenCalledWith({ where: { key: 'reviews.capture.enabled' }, select: { isEnabled: true } });
    expect(prisma.review.aggregate).toHaveBeenCalledWith({ where: { brandId: brand.id, status: { not: 'DELETED' } }, _avg: { rating: true }, _count: { rating: true } });
    expect(prisma.order.aggregate).toHaveBeenCalledWith({
      where: { brandId: 'brand-id', paymentStatus: 'PAID' },
      _sum: { totalAmount: true }, _count: { _all: true, totalAmount: true },
    });
  });

  it('returns no AOV when paid amount completeness is unknown or the paid cohort is empty', async () => {
    expect((await fixture(2, 1, 2, 0).service.getDashboardOverview(brand.id)).kpis.avgOrderValue).toBeNull();
    const empty = fixture(0, 0);
    empty.prisma.order.aggregate.mockResolvedValue({ _sum: { totalAmount: null }, _count: { _all: 0, totalAmount: 0 } });
    empty.prisma.$queryRaw.mockResolvedValue([{ total: 0, paidCount: 0, paidAmountCount: 0 }]);
    expect((await empty.service.getDashboardOverview(brand.id)).kpis).toMatchObject({ totalRevenue: 0, paidOrders: 0, avgOrderValue: null });
  });

  it.each(['7d', '30d', 'ytd'])('uses a matching bounded created-at window in both order counts and paid aggregates (%s)', async (range) => {
    const { service, prisma } = fixture();
    const result = await service.getDashboardOverview(brand.id, range);
    const window = { gte: result.rangeStart, lte: result.rangeEnd };
    expect(result.range).toBe(range);
    expect(result.rangeStart).toBeInstanceOf(Date);
    expect(prisma.order.count.mock.calls[0][0]).toEqual({ where: { brandId: brand.id, createdAt: window } });
    expect(prisma.customOrder.count).toHaveBeenCalledWith({ where: { brandId: brand.id, createdAt: window } });
    expect(prisma.order.aggregate.mock.calls[0][0].where).toMatchObject({ brandId: brand.id, paymentStatus: 'PAID', createdAt: window });
    expect(prisma.$queryRaw.mock.calls[0][2].values).toEqual([result.rangeStart, result.rangeEnd]);
    expect(prisma.patchConnection.count.mock.calls[0][0].where).not.toHaveProperty('createdAt');
    expect(prisma.product.count.mock.calls[0][0].where).not.toHaveProperty('createdAt');
    expect(prisma.review.aggregate).toHaveBeenCalledTimes(1);
    expect(prisma.review.aggregate.mock.calls[0][0].where).toEqual({ brandId: brand.id, status: { not: 'DELETED' } });
    expect(result.kpis).toMatchObject({ reviewCount: 2, reviewScore: 4.5 });
  });

  it('distinguishes disabled and unavailable review evidence from a true empty brand', async () => {
    const disabled = fixture();
    disabled.prisma.featureFlag.findUnique.mockResolvedValue({ isEnabled: false });
    expect((await disabled.service.getDashboardOverview(brand.id)).kpis).toMatchObject({ reviewCount: null, reviewScore: null });
    expect(disabled.prisma.review.aggregate).not.toHaveBeenCalled();
    const unavailable = fixture();
    unavailable.prisma.review.aggregate.mockRejectedValue(new Error('Synthetic review read failure'));
    expect((await unavailable.service.getDashboardOverview(brand.id)).kpis).toMatchObject({ totalOrders: 6, reviewCount: null, reviewScore: null });
    const empty = fixture();
    empty.prisma.review.aggregate.mockResolvedValue({ _count: { rating: 0 }, _avg: { rating: null } });
    expect((await empty.service.getDashboardOverview(brand.id)).kpis).toMatchObject({ reviewCount: 0, reviewScore: null });
  });

  it('masks the shopper email and phone on recent orders until they are shipped', async () => {
    const { service, prisma } = fixture();
    const contactInfo = {
      email: 'dami.ade@gmail.com',
      phone: '+2348012345678',
    };
    const shippingAddress = { city: 'Lagos', phone: '+2348012345678' };
    prisma.order.findMany.mockResolvedValue([
      {
        id: 'o1',
        status: 'PROCESSING',
        deliveredAt: null,
        contactInfo,
        shippingAddress,
      },
      {
        id: 'o2',
        status: 'SHIPPED',
        deliveredAt: null,
        contactInfo,
        shippingAddress,
      },
    ]);
    const [early, shipped] = (await service.getDashboardOverview(brand.id))
      .recentOrders as any[];
    expect(early.contactInfo).toEqual({
      email: 'd\u2022\u2022\u2022@gmail.com',
      phone: '\u2022\u2022\u2022\u2022 5678',
    });
    expect(early.shippingAddress).toEqual({
      city: 'Lagos',
      phone: '\u2022\u2022\u2022\u2022 5678',
    });
    expect(early.contactMasked).toBe(true);
    expect(shipped.contactInfo).toEqual(contactInfo);
    expect(shipped.contactMasked).toBe(false);
  });

  it('rejects unsupported ranges instead of silently reporting another range', async () => {
    const { service, prisma } = fixture();
    await expect(service.getDashboardOverview(brand.id, 'today')).rejects.toThrow('Unsupported dashboard range');
    expect(prisma.order.aggregate).not.toHaveBeenCalled();
  });

  it('retains all qualifying actions in the bounded existing priority candidate scan, not just eight', async () => {
    const old = new Date(Date.now() - 48*60*60*1000);
    const orders = Array.from({ length: 40 }, (_, i) => ({ id: 'order-'+i, customerName: 'Buyer', status: 'PENDING', createdAt: old, updatedAt: old, orderItems: [{ nameAtPurchase: 'Item' }], messageThread: null }));
    const prisma = { order: { findMany: jest.fn().mockResolvedValue(orders) }, product: { findMany: jest.fn().mockResolvedValue([]) } };
    const service = Object.create(BrandsService.prototype) as BrandsService;
    Object.assign(service, { prisma });
    const actions = await (service as any).buildDashboardActionRequired(brand);
    expect(actions).toHaveLength(40);
    expect(new Set(actions.map((x: any) => x.link)).size).toBe(40);
    expect(prisma.order.findMany).toHaveBeenCalledWith(expect.objectContaining({ take: 40 }));
    expect(prisma.product.findMany).toHaveBeenCalledWith(expect.objectContaining({ take: 12 }));
  });
});