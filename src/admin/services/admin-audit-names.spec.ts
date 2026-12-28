import { AdminAuditService } from './admin-audit.service';

const actorId = '11111111-1111-4111-8111-111111111111';
const designId = '22222222-2222-4222-8222-222222222222';
const userId = '33333333-3333-4333-8333-333333333333';
const row = (id: string, targetType: string | null, targetId: string | null) => ({
  id, actorUserId: actorId, action: 'ADMIN_COLLECTION_MODERATE', targetType, targetId, createdAt: new Date(0),
});

function fixture(rows: unknown[]) {
  const prisma = {
    adminAuditLog: { findMany: jest.fn().mockResolvedValue(rows) },
    user: { findMany: jest.fn().mockResolvedValue([{ id: actorId, userProfile: { firstName: 'Fixture', lastName: 'Admin' } }]) },
    brand: { findMany: jest.fn().mockResolvedValue([]) },
    product: { findMany: jest.fn().mockResolvedValue([]) },
    collection: { findMany: jest.fn().mockResolvedValue([{ id: designId, title: 'Fixture Kaftan' }]) },
    storeCollection: { findMany: jest.fn().mockResolvedValue([]) },
  };
  return { prisma, service: new AdminAuditService(prisma as any) };
}

describe('Admin audit names', () => {
  it('names the staff member and the item, once per page for each kind', async () => {
    const { prisma, service } = fixture([row('a', 'DESIGN', designId), row('b', 'Collection', designId)]);
    const { items } = await service.findMany({});
    expect(items).toHaveLength(2);
    for (const item of items) {
      expect(item).toMatchObject({ actor: { firstName: 'Fixture', lastName: 'Admin' }, targetLabel: 'Fixture Kaftan' });
    }
    expect(prisma.user.findMany).toHaveBeenCalledTimes(1);
    expect(prisma.collection.findMany).toHaveBeenCalledTimes(1);
    expect(prisma.collection.findMany.mock.calls[0][0].where).toEqual({ id: { in: [designId] } });
    expect(prisma.brand.findMany).not.toHaveBeenCalled();
    expect(prisma.product.findMany).not.toHaveBeenCalled();
  });

  it('keeps contact details and the names of accounts acted on out of the log', async () => {
    const { prisma, service } = fixture([row('a', 'User', userId)]);
    const { items } = await service.findMany({});
    expect(items[0].targetLabel).toBeNull();
    expect(prisma.user.findMany.mock.calls[0][0].where).toEqual({ id: { in: [actorId] } });
    expect(JSON.stringify(prisma.user.findMany.mock.calls[0][0].select)).not.toMatch(/email|phone|address|username/i);
  });

  it('still lists the log when an item is gone, its reference is not an id, or names cannot be read', async () => {
    const gone = fixture([row('a', 'Brand', designId), row('b', 'Design', 'not-an-id'), row('c', null, null)]);
    expect((await gone.service.findMany({})).items.map((item) => item.targetLabel)).toEqual([null, null, null]);
    expect(gone.prisma.collection.findMany).not.toHaveBeenCalled();

    const failing = fixture([row('a', 'Design', designId)]);
    failing.prisma.user.findMany.mockRejectedValue(new Error('unavailable'));
    expect((await failing.service.findMany({})).items).toEqual([
      expect.objectContaining({ id: 'a', actor: null, targetLabel: null }),
    ]);
  });
});
