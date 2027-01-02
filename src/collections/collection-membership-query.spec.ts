import { ConflictException, ForbiddenException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { CollectionsService } from './collections.service';

const create = (productIds: string[], initial: any[] = []) => {
  const ownerId = randomUUID();
  const rows = initial.map((row) => ({
    createdAt: new Date(0),
    orderIndex: 0,
    ...row,
  }));
  const tx = {
    $queryRaw: jest.fn().mockResolvedValue([]),
    $executeRaw: jest.fn().mockResolvedValue(1),
    storeCollection: {
      findUnique: jest.fn().mockResolvedValue({ status: 'DRAFT', deletedAt: null, ownerId }),
    },
    product: {
      findMany: jest
        .fn()
        .mockResolvedValue(
          productIds.map((id) => ({ id, brand: { ownerId } })),
        ),
    },
    storeCollectionProduct: {
      findMany: jest
        .fn()
        .mockImplementation(async ({ where }) =>
          rows
            .filter(
              (row) =>
                (!where.collectionId ||
                  row.collectionId === where.collectionId) &&
                (!where.productId?.in ||
                  where.productId.in.includes(row.productId)),
            )
            .sort(
              (a, b) =>
                Number(b.isPrimary) - Number(a.isPrimary) ||
                a.createdAt.getTime() - b.createdAt.getTime(),
            ),
        ),
      aggregate: jest
        .fn()
        .mockResolvedValue({ _count: { _all: 2 }, _max: { orderIndex: 5 } }),
      createMany: jest.fn().mockImplementation(async ({ data }) => {
        rows.push(...data.map((row) => ({ ...row, createdAt: new Date() })));
        return { count: data.length };
      }),
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      deleteMany: jest.fn().mockImplementation(async ({ where }) => {
        for (let index = rows.length - 1; index >= 0; index--) {
          if (
            rows[index].collectionId === where.collectionId &&
            where.productId.in.includes(rows[index].productId)
          )
            rows.splice(index, 1);
        }
        return { count: 1 };
      }),
    },
  };
  const service = Object.assign(Object.create(CollectionsService.prototype), {
    prisma: { $transaction: jest.fn(async (callback) => callback(tx)) },
    maxProductsPerCollection: 100,
    assertOwner: jest.fn().mockResolvedValue({ ownerId }),
    touchDraftActivity: jest.fn().mockResolvedValue(undefined),
    recalculateCollectionPriceRange: jest.fn().mockResolvedValue(undefined),
    syncStoreCollectionFiltersFromProducts: jest
      .fn()
      .mockResolvedValue(undefined),
  }) as CollectionsService;
  return { service, tx, rows, ownerId };
};

describe('Collection membership bulk reads', () => {
  it('reports exact owned advisory capacity in one bounded membership read, including retained deleted links and current exemption', async () => {
    const [eligible, capped] = [randomUUID(), randomUUID()];
    const target = randomUUID();
    const { service, tx, ownerId } = create([eligible, capped], [
      { productId: eligible, collectionId: randomUUID(), isPrimary: true },
      { productId: eligible, collectionId: randomUUID(), isPrimary: false, collection: { deletedAt: new Date() } },
      { productId: capped, collectionId: target, isPrimary: true },
      { productId: capped, collectionId: randomUUID(), isPrimary: false },
      { productId: capped, collectionId: randomUUID(), isPrimary: false },
    ]);
    const subject = service as any;
    subject.resolveCatalogOwnerContext = jest.fn().mockResolvedValue({ ownerId });
    subject.prisma.storeCollection = {findUnique: jest.fn().mockResolvedValue({ownerId,deletedAt:null})};
    subject.assertActorCanManageLegacyOwnerCatalog = jest.fn().mockResolvedValue(undefined);
    tx.storeCollection.findUnique.mockResolvedValue({ ownerId, deletedAt: null });
    await expect(service.getProductMembershipCapacity(ownerId, [eligible, capped])).resolves.toEqual({
      products: [
        { productId: eligible, count: 2, limit: 3, alreadyInCurrentCollection: false, eligible: true },
        { productId: capped, count: 3, limit: 3, alreadyInCurrentCollection: false, eligible: false },
      ],
    });
    expect(tx.product.findMany).toHaveBeenCalledWith({
      where: { id: { in: [eligible, capped] }, deletedAt: null, brand: { ownerId } },
      select: { id: true },
    });
    expect(tx.storeCollectionProduct.findMany).toHaveBeenCalledTimes(1);
    await expect(service.getProductMembershipCapacity(ownerId, [capped], target)).resolves.toEqual({
      products: [{ productId: capped, count: 3, limit: 3, alreadyInCurrentCollection: true, eligible: true }],
    });
    expect(subject.assertActorCanManageLegacyOwnerCatalog).toHaveBeenCalledWith(ownerId, ownerId);
    expect(tx.storeCollectionProduct.findMany).toHaveBeenCalledTimes(2);
    expect(tx.storeCollectionProduct.createMany).not.toHaveBeenCalled();
    expect(tx.$executeRaw).not.toHaveBeenCalled();
  });

  it('denies malformed, duplicate and oversized IDs, foreign products or target, before exposing any membership', async () => {
    const id = randomUUID(), target = randomUUID();
    const { service, tx, ownerId } = create([id]);
    const subject = service as any;
    subject.resolveCatalogOwnerContext = jest.fn().mockResolvedValue({ ownerId });
    for (const invalid of [[], ['invalid'], [id, id.toUpperCase()], Array.from({length: 101}, () => randomUUID())]) {
      await expect(service.getProductMembershipCapacity(ownerId, invalid)).rejects.toMatchObject({status:400});
    }
    expect(tx.product.findMany).not.toHaveBeenCalled();
    tx.product.findMany.mockResolvedValue([]);
    await expect(service.getProductMembershipCapacity(ownerId, [id])).rejects.toMatchObject({status:404});
    expect(tx.storeCollectionProduct.findMany).not.toHaveBeenCalled();
    subject.prisma.storeCollection={findUnique:jest.fn().mockResolvedValue(null)};
    subject.assertActorCanManageLegacyOwnerCatalog=jest.fn().mockRejectedValue(new ForbiddenException('Not owner'));
    await expect(service.getProductMembershipCapacity(ownerId,[id],target)).rejects.toMatchObject({status:404});
    for(const deletedAt of [null,new Date()]){
      subject.prisma.storeCollection.findUnique.mockResolvedValue({ownerId:randomUUID(),deletedAt});
      await expect(service.getProductMembershipCapacity(ownerId,[id],target)).rejects.toMatchObject({status:404});
    }
    expect(tx.storeCollectionProduct.findMany).not.toHaveBeenCalled();
    subject.assertActorCanManageLegacyOwnerCatalog.mockResolvedValue(undefined);
    subject.prisma.storeCollection.findUnique.mockResolvedValue({ownerId,deletedAt:new Date()});
    await expect(service.getProductMembershipCapacity(ownerId,[id],target)).rejects.toMatchObject({status:410});
    subject.prisma.storeCollection.findUnique.mockResolvedValue({ownerId,deletedAt:null});
    tx.storeCollection.findUnique.mockResolvedValue({ownerId: randomUUID(), deletedAt:null});
    await expect(service.getProductMembershipCapacity(ownerId, [id], target)).rejects.toMatchObject({status:404});
    expect(tx.storeCollectionProduct.findMany).not.toHaveBeenCalled();
  });

  it('returns every exact capped product ID without changing a mixed request', async () => {
    const [eligible, first, second] = [randomUUID(), randomUUID(), randomUUID()];
    const target = randomUUID();
    const retained = [first, second].flatMap(productId =>
      Array.from({length:3}, () => ({productId, collectionId:randomUUID(),isPrimary:false})));
    const {service, tx, ownerId, rows}=create([eligible,first,second],retained);
    const before=[...rows];
    await expect(service.addProductsToCollection(target, ownerId, [eligible,first,second])).rejects.toMatchObject({
      response:{code:'COLLECTION_MAX_MEMBERSHIP',productIds:[first,second]},
    });
    expect(rows).toEqual(before);
    expect(tx.storeCollectionProduct.createMany).not.toHaveBeenCalled();
  });

  it('loads 50 product memberships in a constant query count and appends after index gaps', async () => {
    const ids = Array.from({ length: 50 }, () => randomUUID());
    const { service, tx, ownerId } = create(ids, [
      { productId: ids[0], collectionId: randomUUID(), isPrimary: true },
    ]);
    await service.addProductsToCollection(randomUUID(), ownerId, ids);
    expect(tx.storeCollectionProduct.findMany).toHaveBeenCalledTimes(3);
    expect(tx.storeCollectionProduct.aggregate).toHaveBeenCalledTimes(1);
    expect(tx.storeCollectionProduct.createMany).toHaveBeenCalledTimes(1);
    const created = tx.storeCollectionProduct.createMany.mock.calls[0][0].data;
    expect(created).toHaveLength(50);
    expect(created[0]).toMatchObject({ orderIndex: 6, isPrimary: false });
    expect(created[49].orderIndex).toBe(55);
    expect(tx.$queryRaw).toHaveBeenCalledTimes(2);
    expect(String(tx.$queryRaw.mock.calls[0][0].text)).toContain(
      'FOR NO KEY UPDATE',
    );
    expect(tx.$queryRaw.mock.invocationCallOrder[1]).toBeLessThan(
      tx.storeCollectionProduct.findMany.mock.invocationCallOrder[0],
    );
  });

  it('rejects a fourth membership before performing any writes', async () => {
    const id = randomUUID();
    const { service, tx, ownerId } = create(
      [id],
      Array.from({ length: 3 }, () => ({
        productId: id,
        collectionId: randomUUID(),
        isPrimary: false,
      })),
    );
    await expect(
      service.addProductsToCollection(randomUUID(), ownerId, [id]),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(tx.storeCollectionProduct.createMany).not.toHaveBeenCalled();
    expect(tx.$executeRaw).not.toHaveBeenCalled();
  });

  it('treats an already attached third membership as idempotent, without counting itself as a new link', async () => {
    const id = randomUUID();
    const target = randomUUID();
    const { service, tx, ownerId, rows } = create([id], [
      { productId: id, collectionId: target, isPrimary: true },
      { productId: id, collectionId: randomUUID(), isPrimary: false },
      { productId: id, collectionId: randomUUID(), isPrimary: false },
    ]);
    await expect(service.addProductsToCollection(target, ownerId, [id])).resolves.toEqual({ success: true });
    expect(rows).toHaveLength(3);
    expect(tx.storeCollectionProduct.createMany).not.toHaveBeenCalled();
    expect(tx.storeCollectionProduct.findMany).toHaveBeenCalledTimes(1);
  });

  it('rejects a mixed two-product attachment atomically when one has three retained memberships', async () => {
    const eligible = randomUUID();
    const capped = randomUUID();
    const target = randomUUID();
    const conflictingCollectionIds = Array.from({ length: 3 }, () => randomUUID());
    const { service, tx, ownerId, rows } = create([eligible, capped], [
      { productId: eligible, collectionId: randomUUID(), isPrimary: true },
      ...conflictingCollectionIds.map(collectionId => ({ productId: capped, collectionId, isPrimary: false })),
    ]);
    const before = [...rows];
    await expect(service.addProductsToCollection(target, ownerId, [eligible, capped])).rejects.toMatchObject({
      response: { code: 'COLLECTION_MAX_MEMBERSHIP', message: 'Product already belongs to maximum 3 collections.', productIds: [capped], conflictingCollectionIds },
    });
    expect(rows).toEqual(before);
    expect(rows.filter(row => row.collectionId === target)).toEqual([]);
    expect(tx.storeCollectionProduct.createMany).not.toHaveBeenCalled();
    expect(tx.storeCollectionProduct.deleteMany).not.toHaveBeenCalled();
    expect(tx.$executeRaw).not.toHaveBeenCalled();
  });

  it('does not delete or reattach an already existing link when another requested link is capped', async () => {
    const existing = randomUUID(), capped = randomUUID(), target = randomUUID();
    const { service, tx, ownerId, rows } = create([existing, capped], [
      { productId: existing, collectionId: target, isPrimary: true },
      ...Array.from({ length: 3 }, () => ({ productId: capped, collectionId: randomUUID(), isPrimary: false })),
    ]);
    const before = [...rows];
    await expect(service.addProductsToCollection(target, ownerId, [existing, capped])).rejects.toMatchObject({
      response: { code: 'COLLECTION_MAX_MEMBERSHIP' },
    });
    expect(rows).toEqual(before);
    expect(rows.filter(row => row.collectionId === target)).toHaveLength(1);
    expect(tx.storeCollectionProduct.createMany).not.toHaveBeenCalled();
    expect(tx.storeCollectionProduct.deleteMany).not.toHaveBeenCalled();
  });

  it('a metadata-only initialization does not claim attached products after a rejected membership request', async () => {
    const eligible = randomUUID(), capped = randomUUID();
    const { service, tx, ownerId, rows } = create([eligible, capped], [
      ...Array.from({ length: 3 }, () => ({ productId: capped, collectionId: randomUUID(), isPrimary: false })),
    ]);
    let current: any;
    Object.assign(tx.storeCollection, {
      count: jest.fn().mockResolvedValue(0),
      create: jest.fn().mockImplementation(async ({ data }) => {
        current = { ...data, deletedAt: null, updatedAt: new Date(0) };
        return current;
      }),
    });
    const subject = service as any;
    subject.resolveCatalogOwnerContext = jest.fn().mockResolvedValue({ ownerId });
    subject.mapCollectionOwner = jest.fn().mockReturnValue(null);
    subject.canViewStoreCollection = jest.fn().mockResolvedValue(true);
    subject.prisma.storeCollection = {
      findFirst: jest.fn().mockImplementation(async ({ where }) => {
        expect(where.id).toBe(current.id);
        return { ...current, products: rows.filter(row => row.collectionId === current.id) };
      }),
    };
    const initiated = await service.initializeCollection(ownerId, { mode: 'existing', title: 'Synthetic capsule' } as any) as any;
    expect(initiated.sessionId).toBe(current.id);
    expect(current).toMatchObject({ status: 'DRAFT', visibility: 'PRIVATE' });
    expect(rows.filter(row => row.collectionId === current.id)).toEqual([]);
    await expect(service.addProductsToCollection(current.id, ownerId, [eligible, capped])).rejects.toMatchObject({
      response: { code: 'COLLECTION_MAX_MEMBERSHIP' },
    });
    const fresh = await service.getCollection(current.id, ownerId, 'store');
    expect(fresh).toMatchObject({ id: current.id, status: 'DRAFT', storedStatus: 'DRAFT', publicationBlockedReason: 'NO_PRODUCTS', products: [], membershipLinks: [], coverImageUrl: null });
  });

  it('preserves brand ownership checks before membership reads or writes', async () => {
    const id = randomUUID();
    const { service, tx, ownerId } = create([id]);
    tx.product.findMany.mockResolvedValue([
      { id, brand: { ownerId: 'another-owner' } },
    ]);
    await expect(
      service.addProductsToCollection(randomUUID(), ownerId, [id]),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(tx.storeCollectionProduct.findMany).not.toHaveBeenCalled();
    expect(tx.storeCollectionProduct.createMany).not.toHaveBeenCalled();
  });

  it('does not add an unpublished product to a published collection', async () => {
    const id = randomUUID();
    const { service, tx, ownerId } = create([id]);
    tx.storeCollection.findUnique.mockResolvedValue({ status: 'PUBLISHED', deletedAt: null });
    tx.product.findMany.mockResolvedValue([
      { id, brand: { ownerId }, publicationStatus: 'IN_REVIEW', isActive: false },
    ]);
    await expect(service.addProductsToCollection(randomUUID(), ownerId, [id]))
      .rejects.toMatchObject({
        response: { code: 'STORE_COLLECTION_PRODUCTS_NOT_PUBLISHED', hasProductsInReview: true },
      });
    expect(tx.storeCollectionProduct.createMany).not.toHaveBeenCalled();
  });

  it('never locks or synchronizes unrelated product IDs during removal', async () => {
    const target = randomUUID(),
      member = randomUUID(),
      unrelated = randomUUID();
    const { service, tx, ownerId } = create(
      [],
      [{ productId: member, collectionId: target, isPrimary: true }],
    );
    await service.removeProductsFromCollection(target, ownerId, [
      member,
      unrelated,
    ]);
    const productLock = tx.$queryRaw.mock.calls[1][0];
    expect(productLock.values).toEqual([member]);
    const synchronizationRead =
      tx.storeCollectionProduct.findMany.mock.calls[1][0];
    expect(synchronizationRead.where.productId.in).toEqual([member]);
    expect(tx.$executeRaw.mock.calls[0][0].values).toEqual([member, null]);
  });

  it('checks duplicate collection membership capacity after obtaining product locks', async () => {
    const id = randomUUID();
    const { service, tx, ownerId } = create(
      [id],
      Array.from({ length: 3 }, () => ({
        productId: id,
        collectionId: randomUUID(),
        isPrimary: false,
      })),
    );
    Object.assign(tx, { storeCollection: { count: jest.fn().mockResolvedValue(0) } });
    const prisma = (service as any).prisma;
    prisma.storeCollection = {
      findUnique: jest.fn().mockResolvedValue({ ownerId }),
    };
    prisma.storeCollectionProduct = {
      findMany: jest.fn().mockResolvedValue([{ productId: id, orderIndex: 0 }]),
    };
    (service as any).assertActorCanManageLegacyOwnerCatalog = jest
      .fn()
      .mockResolvedValue(undefined);
    await expect(
      service.duplicateCollection(randomUUID(), ownerId, 'store'),
    ).rejects.toMatchObject({
      response: { code: 'COLLECTION_MAX_MEMBERSHIP', productIds: [id] },
    });
    expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
    expect(tx.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
      tx.storeCollectionProduct.findMany.mock.invocationCallOrder[0],
    );
  });

  it('rejects malformed cross-domain links before duplicating a design', async () => {
    const service = Object.assign(Object.create(CollectionsService.prototype), {
      prisma: {
        collection: {
          findUnique: jest
            .fn()
            .mockResolvedValue({
              id: randomUUID(),
              ownerId: 'owner',
              domain: 'DESIGN',
            }),
        },
        storeCollectionProduct: {
          findMany: jest
            .fn()
            .mockResolvedValue([{ productId: randomUUID(), orderIndex: 0 }]),
        },
        $transaction: jest.fn(),
      },
      assertActorCanManageLegacyOwnerCatalog: jest
        .fn()
        .mockResolvedValue(undefined),
    });
    await expect(
      service.duplicateCollection(randomUUID(), 'owner', 'design'),
    ).rejects.toMatchObject({
      response: { code: 'COLLECTION_DOMAIN_INTEGRITY' },
    });
    expect(service.prisma.$transaction).not.toHaveBeenCalled();
  });
});
