import { BrandVerificationStatus, Prisma } from '@prisma/client';
import { AdminBrandsService } from './admin-brands.service';

describe('Admin brand dispute overview', () => {
  const brandId = '10000000-0000-4000-8000-000000000001';
  const now = new Date('2026-12-22T11:00:00Z');
  const mockSource = (rows: unknown[]) => {
    const emptyList = { findMany: jest.fn().mockResolvedValue([]) };
    const count = { count: jest.fn().mockResolvedValue(0) };
    const query = jest.fn(async (_sql: Prisma.Sql) => rows);
    const prisma = {
      brand: { findUnique: jest.fn().mockResolvedValue({
        id: brandId, ownerId: 'owner', name: 'Fixture brand', currency: 'NGN',
        createdAt: now, verificationStatus: BrandVerificationStatus.APPROVED, owner: null,
      }) },
      collection: count, product: count, post: count,
      order: emptyList, customOrder: emptyList, payout: emptyList, notification: emptyList,
      $queryRaw: query,
    };
    return { service: new AdminBrandsService(prisma as never, {} as never, {} as never, {} as never), query };
  };

  it('shows the dedicated open custom dispute and legacy cases with unclipped counts', async () => {
    const details = { createdAt: now, resolvedAt: null, resolution: null, totalCount: 40n, openCount: 3n };
    const { service, query } = mockSource([
      { ...details, id: 'custom-case', type: 'UNREASONABLE_DELAY', status: 'OPEN', targetType: 'CUSTOM_ORDER',
        targetId: 'custom-order', source: 'CUSTOM_ORDER', isOpen: true, description: 'Unreasonable Delay' },
      { ...details, id: 'legacy-case', type: 'PAYMENT', status: 'RESOLVED', targetType: 'ORDER',
        targetId: 'standard-order', source: 'ADMIN', isOpen: false, description: 'Payment concern' },
    ]);
    const result = await service.getOverview(brandId);
    expect(result.disputeCounts).toEqual({ total: 40, open: 3 });
    expect(result.disputes).toMatchObject([
      { id: 'custom-case', source: 'CUSTOM_ORDER', targetId: 'custom-order', isOpen: true },
      { id: 'legacy-case', source: 'ADMIN', targetId: 'standard-order', isOpen: false },
    ]);
    const sql = query.mock.calls[0][0];
    expect(sql.text).toContain('JOIN "CustomOrder" o ON o."id" = d."customOrderId"');
    expect(sql.text).toContain('d."targetType" = \'ORDER\' AND EXISTS');
    expect(sql.text).toContain('AWAITING_PARTY_CONSENT');
    expect(sql.text).toContain('COUNT(*) FILTER (WHERE "isOpen") OVER ()');
    expect(sql.values.filter((value) => value === brandId)).toHaveLength(3);
    expect(sql.text).not.toContain(brandId);
  });

  it('returns zero and no rows when neither source has a case scoped to the brand', async () => {
    const { service } = mockSource([]);
    const result = await service.getOverview(brandId);
    expect(result.disputeCounts).toEqual({ total: 0, open: 0 });
    expect(result.disputes).toEqual([]);
  });
});
