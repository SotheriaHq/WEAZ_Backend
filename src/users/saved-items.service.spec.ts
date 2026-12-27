import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { SavedItemTypeDto } from './dto/create-saved-item.dto';
import { SavedItemsService } from './saved-items.service';

describe('SavedItemsService.checkSavedStatus', () => {
  const userId = '0b276284-a917-4c64-95f4-18a8c3cc0aa0';
  const targetId = 'bc692576-3808-4f74-8f4f-0dcfcadb1784';
  const findUnique = jest.fn();
  const service = new SavedItemsService({ savedItem: { findUnique } } as any);

  beforeEach(() => {
    findUnique.mockReset();
  });

  it('reports a saved item', async () => {
    findUnique.mockResolvedValue({ id: 'row' });
    await expect(
      service.checkSavedStatus(userId, SavedItemTypeDto.PRODUCT, targetId),
    ).resolves.toEqual({ isSaved: true });
  });

  it('reports an unsaved item', async () => {
    findUnique.mockResolvedValue(null);
    await expect(
      service.checkSavedStatus(userId, SavedItemTypeDto.DESIGN, targetId),
    ).resolves.toEqual({ isSaved: false });
  });

  it.each(['CATEGORY', 'BRAND', '', undefined])(
    'refuses the unsavable type %s without reaching the database',
    async (targetType) => {
      await expect(
        service.checkSavedStatus(userId, targetType as any, targetId),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(findUnique).not.toHaveBeenCalled();
    },
  );

  it.each(['not-a-uuid', '', undefined])(
    'refuses the malformed id %s without reaching the database',
    async (badId) => {
      await expect(
        service.checkSavedStatus(
          userId,
          SavedItemTypeDto.PRODUCT,
          badId as any,
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(findUnique).not.toHaveBeenCalled();
    },
  );
});

describe('SavedItemsService public author identity', () => {
  it('uses the actual product brand and redacts the owner profile identity', async () => {
    const service = new SavedItemsService({
      savedItem: { findMany: jest.fn().mockResolvedValue([{ id: 'saved', targetId: 'product', targetType: 'PRODUCT' }]) },
      product: { findMany: jest.fn().mockResolvedValue([{
        id: 'product', name: 'Kaftan', price: 100, images: [],
        brand: {
          id: 'actual-brand', name: 'Public Atelier', logo: 'public-logo',
          owner: {
            id: 'user', type: 'BRAND', username: 'private-handle',
            brand: { name: 'Different brand' },
            userProfile: { firstName: 'Private', lastName: 'Person', showUsername: false },
          },
        },
      }]) },
    } as any);

    const [saved] = await service.getUserSavedItems('shopper');
    expect(saved.brand).toMatchObject({
      id: 'user', isBrand: true, brandFullName: 'Public Atelier', profileImage: 'public-logo',
      username: '', firstName: '', lastName: '',
    });
  });

  it('preserves the display name for an ordinary non-brand collection author', async () => {
    const service = new SavedItemsService({
      savedItem: { findMany: jest.fn().mockResolvedValue([{ id: 'saved', targetId: 'collection', targetType: 'COLLECTION' }]) },
      storeCollection: { findMany: jest.fn().mockResolvedValue([]) },
      collection: { findMany: jest.fn().mockResolvedValue([{
        id: 'collection', title: 'Public collection', medias: [],
        owner: { id: 'user', type: 'REGULAR', username: 'shopper', brand: null,
          userProfile: { firstName: 'Public', lastName: 'Author', showUsername: true } },
      }]) },
    } as any);

    const [saved] = await service.getUserSavedItems('shopper');
    expect(saved.brand).toMatchObject({ isBrand: false, username: 'shopper', firstName: 'Public', lastName: 'Author' });
  });
});


describe('SavedItemsService canonical store collection clips', () => {
  const userId = '0b276284-a917-4c64-95f4-18a8c3cc0aa0';
  const storeId = 'bc692576-3808-4f74-8f4f-0dcfcadb1784';
  const target = { targetType: SavedItemTypeDto.COLLECTION, targetId: storeId };
  const eligible = {
    id: storeId,
    products: [{ product: { thumbnail: 'public-cover', images: [] } }],
  };

  const createPrisma = () => ({
    savedItem: {
      findUnique: jest.fn().mockResolvedValue(null),
      createMany: jest.fn().mockResolvedValue({ count: 1 }),
      findUniqueOrThrow: jest.fn().mockResolvedValue({ id: 'clip', ...target }),
      deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
      findMany: jest.fn(),
    },
    storeCollection: {
      findUnique: jest.fn().mockResolvedValue({ id: storeId, ownerId: 'brand-owner' }),
      findFirst: jest.fn().mockResolvedValue(eligible),
      findMany: jest.fn(),
    },
    collection: { findUnique: jest.fn().mockResolvedValue(null), findMany: jest.fn() },
  });

  it('saves an eligible public store collection under its existing COLLECTION target and removes only the actor’s clip', async () => {
    const prisma = createPrisma();
    const service = new SavedItemsService(prisma as any);
    await expect(service.saveItem(userId, target)).resolves.toMatchObject(target);
    expect(prisma.storeCollection.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        id: storeId, status: 'PUBLISHED', visibility: 'PUBLIC', deletedAt: null, isAvailableInStore: true,
      }),
    }));
    expect(prisma.collection.findUnique).not.toHaveBeenCalled();
    expect(prisma.savedItem.createMany).toHaveBeenCalledWith({
      data: [expect.objectContaining({ userId, ...target })], skipDuplicates: true,
    });
    await expect(service.unsaveItem(userId, target)).resolves.toEqual({ message: 'Item unsaved successfully' });
    expect(prisma.savedItem.deleteMany).toHaveBeenCalledWith({ where: { userId, ...target } });
  });

  it('keeps an existing eligible clip idempotent and creates no duplicate', async () => {
    const prisma = createPrisma();
    const existing = { id: 'prior', ...target };
    prisma.savedItem.findUnique.mockResolvedValue(existing);
    await expect(new SavedItemsService(prisma as any).saveItem(userId, target)).resolves.toEqual(existing);
    expect(prisma.savedItem.createMany).not.toHaveBeenCalled();
  });

  it.each([null, { id: storeId, products: [{ product: { thumbnail: ' ', images: [] } }] }])(
    'does not save a nonpublic or unusable canonical collection even if a legacy record matches (%j)',
    async (ineligible) => {
      const prisma = createPrisma();
      prisma.storeCollection.findFirst.mockResolvedValue(ineligible);
      prisma.collection.findUnique.mockResolvedValue({ id: storeId, ownerId: 'legacy-owner' });
      await expect(new SavedItemsService(prisma as any).saveItem(userId, target)).rejects.toBeInstanceOf(NotFoundException);
      expect(prisma.collection.findUnique).not.toHaveBeenCalled();
      expect(prisma.savedItem.createMany).not.toHaveBeenCalled();
    },
  );

  it('refuses a canonical collection owned by the actor', async () => {
    const prisma = createPrisma();
    prisma.storeCollection.findUnique.mockResolvedValue({ id: storeId, ownerId: userId });
    await expect(new SavedItemsService(prisma as any).saveItem(userId, target)).rejects.toBeInstanceOf(ForbiddenException);
    expect(prisma.savedItem.createMany).not.toHaveBeenCalled();
  });

  it('preserves the legacy COLLECTION clip mapping for a design without a store-table row', async () => {
    const prisma = createPrisma();
    prisma.storeCollection.findUnique.mockResolvedValue(null);
    prisma.collection.findUnique.mockResolvedValue({ id: storeId, ownerId: 'legacy-owner' });
    await expect(new SavedItemsService(prisma as any).saveItem(userId, target)).resolves.toMatchObject(target);
    expect(prisma.collection.findUnique).toHaveBeenCalledWith({
      where: { id: storeId }, select: { id: true, ownerId: true },
    });
    expect(prisma.storeCollection.findFirst).not.toHaveBeenCalled();
  });

  it('hydrates the actual public store cover and eligible price range and does not leak the private canonical record', async () => {
    const prisma = createPrisma();
    const privateId = 'private-store';
    const legacyId = 'legacy-design';
    const publicRow = { id: 'public-clip', targetId: storeId, targetType: 'COLLECTION' };
    const privateRow = { id: 'private-clip', targetId: privateId, targetType: 'COLLECTION' };
    const legacyRow = { id: 'legacy-clip', targetId: legacyId, targetType: 'COLLECTION' };
    prisma.savedItem.findMany.mockResolvedValue([publicRow, privateRow, legacyRow]);
    prisma.storeCollection.findMany.mockResolvedValueOnce([{ id: storeId }, { id: privateId }])
      .mockResolvedValueOnce([{
        id: storeId, title: 'Public Capsule',
        owner: {
          id: 'brand-owner', type: 'BRAND', username: 'private-handle',
          brand: { name: 'Public Brand', logo: 'public-logo' },
          userProfile: { showUsername: false },
        },
        products: [
          { product: { thumbnail: 'first-image', images: [], price: 82000, salePrice: 80000 } },
          { product: { thumbnail: null, images: ['second-image'], price: 95000, salePrice: null } },
          { product: { thumbnail: ' ', images: [], price: 1, salePrice: null } },
        ],
      }]);
    prisma.collection.findMany.mockResolvedValue([{ id: legacyId, title: 'Legacy design', medias: [] }]);

    const result = await new SavedItemsService(prisma as any).getUserSavedItems(userId);
    expect(result.map(({ id }) => id)).toEqual(['public-clip', 'private-clip', 'legacy-clip']);
    expect(result[0]).toMatchObject({
      title: 'Public Capsule', thumbnail: 'first-image', collectionId: storeId,
      domain: 'STORE', entityType: 'COLLECTION', isAvailableInStore: true,
      minPrice: 80000, maxPrice: 95000, brand: { id: 'brand-owner', username: '' },
    });
    expect(result[1]).toEqual({
      ...privateRow, collectionId: privateId, entityType: 'COLLECTION',
      domain: 'STORE', isAvailableInStore: false,
    });
    expect(result[1]).not.toHaveProperty('title');
    expect(result[1]).not.toHaveProperty('thumbnail');
    expect(result[1]).not.toHaveProperty('price');
    expect(result[1]).not.toHaveProperty('brand');
    expect(result[2]).toMatchObject({ title: 'Legacy design' });
    expect(prisma.collection.findMany.mock.calls[0][0].where.id.in).toEqual([legacyId]);
    expect(prisma.storeCollection.findMany.mock.calls[1][0].where).toMatchObject({
      id: { in: [storeId, privateId] }, status: 'PUBLISHED', visibility: 'PUBLIC', deletedAt: null,
    });
  });
});
