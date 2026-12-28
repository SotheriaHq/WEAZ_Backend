import { StoreService } from './store.service';

describe('store product categories', () => {
  const brandId = '11111111-1111-4111-8111-111111111111';
  const make = () => {
    const findMany = jest.fn().mockResolvedValue([{ id: 'c1', slug: 'kaftans', name: 'Kaftans', description: null }]);
    const service = Object.assign(Object.create(StoreService.prototype), {
      prisma: { collectionCategory: { findMany } },
      resolveBrandByIdOrOwner: jest.fn().mockResolvedValue({ id: brandId, isStoreOpen: true, ownerId: 'owner' }),
    });
    return { service, findMany };
  };

  it('lists every active category when no store is named', async () => {
    const { service, findMany } = make();
    await service.getProductCategories();
    expect(findMany.mock.calls[0][0].where).toEqual({ isActive: true });
  });

  it("lists only the categories that hold a store's visible products", async () => {
    const { service, findMany } = make();
    await service.getProductCategories(brandId);
    const where = findMany.mock.calls[0][0].where;
    expect(where.isActive).toBe(true);
    expect(where.products.some.AND[0]).toEqual({ brandId });
    expect(where.products.some.AND[1]).toMatchObject({ isActive: true, publicationStatus: 'PUBLISHED' });
  });

  it('answers an unknown or malformed store with no categories', async () => {
    const { service, findMany } = make();
    expect(await service.getProductCategories('not-a-uuid')).toEqual([]);
    service.resolveBrandByIdOrOwner.mockResolvedValue(null);
    expect(await service.getProductCategories(brandId)).toEqual([]);
    expect(findMany).not.toHaveBeenCalled();
  });
});
