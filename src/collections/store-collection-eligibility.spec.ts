import { CollectionStatus } from '@prisma/client';
import {
  eligibleStoreCollectionWhere,
  isEligibleProduct,
  isProductReadyForDraftCollection,
  storeCollectionPublicationProjection,
} from '../market/eligibility/market-eligibility';
import { CollectionsService } from './collections.service';

const OWNER_IN_GOOD_STANDING = {
  OR: [
    { status: 'ACTIVE' },
    {
      status: 'SUSPENDED',
      adminSuspendedReason: { startsWith: 'Automatic security suspension' },
    },
  ],
};


const product = (publicationStatus = 'PUBLISHED') => ({
  id: publicationStatus,
  name: publicationStatus === 'PUBLISHED' ? 'Public piece' : 'Private piece',
  publicationStatus,
  isActive: true,
  price: 10000,
  thumbnail: null,
  images: [`https://media.example/${publicationStatus}.webp`],
  totalStock: 1,
  customOrderEnabled: false,
  deletedAt: null,
  archivedAt: null,
  publishAt: null,
  collections: [],
  brand: { isStoreOpen: true, owner: { status: 'ACTIVE' } },
});

function fixture() {
  const collection = {
    id: 'collection',
    ownerId: 'owner',
    status: 'PUBLISHED',
    visibility: 'PUBLIC',
    products: [
      { product: product() },
      { product: { ...product('DRAFT'), costPerItem: 4000 } },
    ],
    _count: { products: 2 },
  };
  const prisma = {
    storeCollection: {
      findFirst: jest.fn().mockResolvedValue(collection),
      findMany: jest.fn().mockResolvedValue([collection]),
    },
  };
  const service = Object.create(CollectionsService.prototype) as any;
  service.prisma = prisma;
  service.uploadService = {
    getBatchAuthorizedDisplayUrls: jest.fn().mockResolvedValue(new Map()),
  };
  jest.spyOn(service, 'canViewStoreCollection').mockResolvedValue(true);
  jest.spyOn(service, 'mapCollectionOwner').mockReturnValue(null);
  return { collection, prisma, service };
}

describe('public Store Collection eligibility', () => {
  it.each(['PRIVATE', undefined])(
    "does not reveal a linked product's published collection ID with visibility %s",
    (visibility) => {
      const { service } = fixture();
      const link = {
        product: {
          ...product(),
          collectionId: 'hidden-capsule-id',
          collections: [
            {
              collectionId: 'hidden-capsule-id',
              collection: {
                status: 'PUBLISHED',
                visibility,
                isAvailableInStore: true,
                deletedAt: null,
              },
            },
          ],
        },
      };
      const view = service.storeCollectionProductProjection(link, false);
      expect(view.product.collectionId).toBeNull();
      expect(JSON.stringify(view)).not.toContain('hidden-capsule-id');
      expect(
        service.storeCollectionProductProjection(link, true).product
          .collectionId,
      ).toBe('hidden-capsule-id');
    },
  );

  it.each(['', '   '])(
    'uses valid later images instead of thumbnail %j for detail and public list covers',
    async (thumbnail) => {
      const { service, collection } = fixture();
      collection.products = [
        {
          product: {
            ...product(),
            thumbnail,
            images: ['', '  ', 'https://media.example/visible.webp'],
          },
        },
      ];
      const detail = await service.getStoreCollection('collection', 'shopper');
      const list = await service.listPublicStoreCollections();
      expect(detail.coverImageUrl).toBe('https://media.example/visible.webp');
      expect(list.items[0].coverImage).toBe(
        'https://media.example/visible.webp',
      );
    },
  );

  it('also protects commerce products linked to a public design detail', async () => {
    const { service, collection } = fixture();
    service.prisma.collection = {
      findUnique: jest.fn().mockResolvedValue({
        ...collection,
        domain: 'DESIGN',
        medias: [],
        threadsCount: 0,
        collectionCollabsCount: 0,
      }),
    };
    service.prisma.collectionMedia = {
      aggregate: jest.fn().mockResolvedValue({ _sum: { threadsCount: 0 } }),
    };
    jest.spyOn(service, 'canViewCollection').mockResolvedValue(true);
    jest.spyOn(service, 'filterViewableCollectionMedias').mockReturnValue([]);
    const result = await service.getCollection('collection', 'shopper');
    expect(result.products.map((link: any) => link.product.id)).toEqual([
      'PUBLISHED',
    ]);
    expect(JSON.stringify(result)).not.toContain('Private piece');
    expect(JSON.stringify(result)).not.toContain('DRAFT.webp');
  });

  it.each([undefined, 'shopper'])(
    'detail never exposes a nested draft to requester %s',
    async (requester) => {
      const { service, prisma } = fixture();
      const result = await service.getStoreCollection('collection', requester);
      expect(result.products.map((link: any) => link.product.id)).toEqual([
        'PUBLISHED',
      ]);
      expect(JSON.stringify(result)).not.toContain('Private piece');
      expect(JSON.stringify(result)).not.toContain('DRAFT.webp');
      expect(result.products[0].product.brand).toBeUndefined();
      expect(
        prisma.storeCollection.findFirst.mock.calls[0][0].where.OR,
      ).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            products: expect.any(Object),
            owner: { ...OWNER_IN_GOOD_STANDING, brand: { isStoreOpen: true } },
          }),
        ]),
      );
    },
  );

  it('keeps the owner draft-preview behavior', async () => {
    const { service } = fixture();
    const result = await service.getStoreCollection('collection', 'owner');
    expect(result.products).toHaveLength(2);
  });

  it('returns exact owner-only persisted membership identities including hidden trailing links', async () => {
    const { service, collection } = fixture();
    const visible = { collectionId: 'collection', productId: 'PUBLISHED', orderIndex: 0, isPrimary: true, product: product() };
    const archived = { collectionId: 'collection', productId: 'ARCHIVED-HIDDEN', orderIndex: 1, isPrimary: false, product: { ...product('ARCHIVED'), id: 'ARCHIVED-HIDDEN', archivedAt: new Date(0), name: 'Hidden archive name', images: ['https://media.example/hidden.webp'] } };
    const deleted = { collectionId: 'collection', productId: 'DELETED-HIDDEN', orderIndex: 2, isPrimary: false, product: { ...product('DRAFT'), id: 'DELETED-HIDDEN', deletedAt: new Date(0), name: 'Hidden delete name' } };
    collection.products = [visible, archived, deleted] as any;
    const owner = await service.getStoreCollection('collection', 'owner');
    expect(owner.products.map(link => link.productId)).toEqual(['PUBLISHED']);
    expect(owner.membershipLinks).toEqual([
      { productId: 'PUBLISHED', orderIndex: 0, isPrimary: true },
      { productId: 'ARCHIVED-HIDDEN', orderIndex: 1, isPrimary: false },
      { productId: 'DELETED-HIDDEN', orderIndex: 2, isPrimary: false },
    ]);
    expect(JSON.stringify(owner)).not.toContain('Hidden archive name');
    expect(JSON.stringify(owner)).not.toContain('Hidden delete name');
    expect(JSON.stringify(owner)).not.toContain('hidden.webp');
    for (const requester of [undefined, 'shopper']) {
      const publicDetail = await service.getStoreCollection('collection', requester);
      expect(publicDetail.membershipLinks).toBeUndefined();
      expect(JSON.stringify(publicDetail)).not.toContain('ARCHIVED-HIDDEN');
      expect(JSON.stringify(publicDetail)).not.toContain('DELETED-HIDDEN');
    }
  });

  it('public lists count and return eligible children only', async () => {
    const { service } = fixture();
    const result = await service.listPublicStoreCollections();
    expect(result.items).toHaveLength(1);
    expect(result.items[0].productCount).toBe(1);
    expect(result.items[0].products[0].product.brand).toBeUndefined();
    expect(JSON.stringify(result)).not.toContain('Private piece');
  });

  it('shows all five linked products to the owner, despite three catalog-eligible products', async () => {
    const { collection, service } = fixture();
    collection.visibility = 'PRIVATE';
    const membership = [{
      collection: {
        status: 'PUBLISHED', visibility: 'PRIVATE', isAvailableInStore: true, deletedAt: null,
      },
    }];
    collection.products = [
      ...Array.from({ length: 3 }, (_, index) => ({
        product: { ...product(), id: `public-${index}`, collections: membership },
      })),
      { product: { ...product('DRAFT'), id: 'draft-1', isActive: false } },
      { product: { ...product('IN_REVIEW'), id: 'review-2', isActive: false } },
    ];
    const result = await service.getUserStoreCollections('owner', 'owner');
    expect(result.items[0]).toMatchObject({
      status: 'IN_REVIEW',
      storedStatus: 'PUBLISHED',
      visibility: 'PRIVATE',
      linkedProductCount: 5,
      catalogEligibleProductCount: 3,
    });
    expect(result.items[0].products).toHaveLength(5);
  });

  it('counts both existing and inline-ready products in the owner draft without public promotion', async () => {
    const { collection, service } = fixture();
    collection.status = 'DRAFT';
    collection.visibility = 'PRIVATE';
    const ownDraft = {
      collectionId: collection.id,
      collection: { status: 'DRAFT', isAvailableInStore: true, deletedAt: null },
    };
    const existingMembership = {
      collectionId: 'another-collection',
      collection: { status: 'PUBLISHED', isAvailableInStore: true, deletedAt: null },
    };
    collection.products = [
      ...Array.from({ length: 2 }, (_, index) => ({
        product: { ...product(), id: `existing-${index}`, collections: [ownDraft, existingMembership] },
      })),
      ...Array.from({ length: 2 }, (_, index) => ({
        product: { ...product(), id: `inline-${index}`, collections: [ownDraft] },
      })),
    ];
    const result = await service.getUserStoreCollections('owner', 'owner');
    expect(result.items[0]).toMatchObject({
      status: 'DRAFT', linkedProductCount: 4, catalogEligibleProductCount: 4,
    });
    expect(isEligibleProduct(collection.products[2].product)).toBe(false);
    expect(isEligibleProduct(collection.products[0].product)).toBe(true);
  });

  it('does not relax any other catalog readiness checks or an unrelated draft membership', () => {
    const membership = {
      collectionId: 'draft-collection',
      collection: { status: 'DRAFT', isAvailableInStore: true, deletedAt: null },
    };
    const ready = { ...product(), collections: [membership] };
    expect(isProductReadyForDraftCollection(ready, 'other-draft')).toBe(false);
    expect(isProductReadyForDraftCollection(ready, 'draft-collection')).toBe(true);
    for (const unavailable of [
      { ...ready, isActive: false },
      { ...ready, deletedAt: new Date() },
      { ...ready, archivedAt: new Date() },
      { ...ready, publicationStatus: 'IN_REVIEW' },
      { ...ready, totalStock: 0 },
      { ...ready, price: 0 },
      { ...ready, publishAt: new Date(Date.now() + 60_000) },
      { ...ready, brand: { ...ready.brand, isStoreOpen: false } },
      { ...ready, images: [] },
      { ...ready, collections: [{ ...membership, collection: { ...membership.collection, isAvailableInStore: false } }] },
    ]) {
      expect(isProductReadyForDraftCollection(unavailable, 'draft-collection')).toBe(false);
    }
  });

  it('nonowner profile lists cannot leak draft product preview media', async () => {
    const { service } = fixture();
    const result = await service.getUserStoreCollections('owner', 'shopper');
    expect(result.items[0].itemCount).toBe(1);
    expect(result.items[0]._count.products).toBe(1);
    expect(result.items[0]).not.toHaveProperty('linkedProductCount');
    expect(result.items[0]).not.toHaveProperty('catalogEligibleProductCount');
    expect(JSON.stringify(result)).not.toContain('DRAFT.webp');
  });
});

describe('store collection publication owns only collection state', () => {
  function publishFixture(status = 'DRAFT') {
    const existing = {
      id: 'collection', ownerId: 'owner', title: 'New collection',
      status: 'DRAFT', visibility: 'PRIVATE', draftVersion: 2, updatedAt: new Date(0),
      deletedAt: null, categoryId: 'category', categoryTypeId: 'type', type: 'WOMEN',
      tags: ['style'],
    };
    const row = {
      product: {
        id: 'ready-product', images: ['https://media.example/ready.webp'],
        thumbnail: null, price: 100, salePrice: null, variants: [{ price: 120 }],
      },
    };
    const update = jest.fn().mockImplementation(({ data }) => ({ ...existing, ...data }));
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([]),
      storeCollection: {
        findUnique: jest.fn().mockResolvedValue({ ...existing, status }),
        update,
      },
      storeCollectionProduct: {
        findMany: jest.fn().mockImplementation(({ where, select }) => {
          if (select.productId) return Promise.resolve([{ productId: 'ready-product' }]);
          if (where.product?.OR) return Promise.resolve([]);
          return Promise.resolve([row]);
        }),
      },
      entityFilter: { findMany: jest.fn().mockResolvedValue([{ filterValueId: 'filter' }]) },
      product: { updateMany: jest.fn() },
    };
    const service = Object.assign(Object.create(CollectionsService.prototype), {
      maxProductsPerCollection: 5,
      prisma: {
        storeCollection: { findUnique: jest.fn().mockResolvedValue(existing) },
        $transaction: jest.fn().mockImplementation((work) => work(tx)),
      },
      assertOwner: jest.fn().mockResolvedValue(undefined),
      assertActiveCategory: jest.fn().mockResolvedValue(undefined),
      assertCategoryTypeMatchesCategory: jest.fn().mockResolvedValue(undefined),
      assertAudienceForPublish: jest.fn(),
      assertStructuredFiltersForPublish: jest.fn().mockImplementation((_entity, _id, filters) => filters),
    });
    return {
      tx, row,
      publish: () => service.finalizeCollection(
        'collection', 'owner', { action: 'publish', draftVersion: 2 }, 'store',
      ),
    };
  }

  it('derives collection metadata from eligible members and never activates other links', async () => {
    const { tx, publish } = publishFixture();
    await expect(publish()).resolves.toMatchObject({ status: 'PUBLISHED', minPrice: 120, maxPrice: 120 });
    expect(tx.storeCollectionProduct.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { collectionId: 'collection', product: expect.objectContaining({
        publicationStatus: 'PUBLISHED', isActive: true, archivedAt: null, deletedAt: null,
      }) },
      take: 6,
    }));
    expect(tx.entityFilter.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { entityType: 'PRODUCT', entityId: { in: ['ready-product'] } },
    }));
    expect(tx.product.updateMany).not.toHaveBeenCalled();
    expect(tx.storeCollection.update).toHaveBeenCalledTimes(1);
  });

  it('keeps the draft unchanged when no eligible published product exists', async () => {
    const { tx, publish } = publishFixture();
    tx.storeCollectionProduct.findMany.mockResolvedValue([]);
    await expect(publish()).rejects.toThrow('Add at least one published product');
    expect(tx.storeCollection.update).not.toHaveBeenCalled();
    expect(tx.product.updateMany).not.toHaveBeenCalled();
  });

  it('refuses to publish above the existing published product capacity', async () => {
    const { tx, row, publish } = publishFixture();
    tx.storeCollectionProduct.findMany.mockImplementation(({ where, select }) => {
      if (select.productId || where.product?.OR) return Promise.resolve([]);
      return Promise.resolve(Array.from({ length: 6 }, () => row));
    });
    await expect(publish()).rejects.toThrow('maximum 5 published products');
    expect(tx.storeCollection.update).not.toHaveBeenCalled();
  });

  it('rejects three eligible products plus two unpublished children without a state write', async () => {
    const { tx, row, publish } = publishFixture();
    tx.storeCollectionProduct.findMany.mockImplementation(({ where, select }) => {
      if (select.productId) return Promise.resolve(Array.from({ length: 5 }, (_, i) => ({ productId: String(i) })));
      if (where.product?.OR) return Promise.resolve([
        { product: { publicationStatus: 'DRAFT' } },
        { product: { publicationStatus: 'IN_REVIEW' } },
      ]);
      return Promise.resolve([row, row, row]);
    });
    await expect(publish()).rejects.toMatchObject({
      response: { code: 'STORE_COLLECTION_PRODUCTS_NOT_PUBLISHED', hasProductsInReview: true },
    });
    expect(tx.storeCollection.update).not.toHaveBeenCalled();
    expect(tx.product.updateMany).not.toHaveBeenCalled();
  });

  it('rejects a stale publication snapshot before reading or writing members', async () => {
    const { tx, publish } = publishFixture('ARCHIVED');
    await expect(publish()).rejects.toThrow('This collection changed.');
    expect(tx.storeCollectionProduct.findMany).not.toHaveBeenCalled();
    expect(tx.storeCollection.update).not.toHaveBeenCalled();
  });
});

describe('store collection draft limit', () => {
  it('checks the new-draft limit only after acquiring the owner lock', async () => {
    const tx = {
      $executeRaw: jest.fn().mockResolvedValue(undefined),
      storeCollection: { count: jest.fn().mockResolvedValue(4), create: jest.fn() },
    };
    const service = Object.assign(Object.create(CollectionsService.prototype), {
      resolveCatalogOwnerContext: jest.fn().mockResolvedValue({ ownerId: 'owner' }),
      prisma: { $transaction: jest.fn().mockImplementation((work) => work(tx)) },
    });
    await expect(service.initializeCollection(
      'actor', { mode: 'existing' },
    )).rejects.toThrow('maximum 4 draft collections');
    expect(tx.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(
      tx.storeCollection.count.mock.invocationCallOrder[0],
    );
    expect(tx.storeCollection.count).toHaveBeenCalledWith({
      where: { ownerId: 'owner', status: 'DRAFT', deletedAt: null },
    });
    expect(tx.storeCollection.create).not.toHaveBeenCalled();
  });
});

describe('effective Store collection publication', () => {
  const published = () => ({ product: product() });
  const status = (value: string) => ({ product: product(value) });

  it('keeps explicit drafts private and gives child review precedence', () => {
    const threePublished = [published(), published(), published()];
    expect(storeCollectionPublicationProjection(CollectionStatus.PUBLISHED, [
      ...threePublished, status('DRAFT'), status('DRAFT'),
    ])).toMatchObject({ status: 'DRAFT', storedStatus: 'PUBLISHED' });
    expect(storeCollectionPublicationProjection(CollectionStatus.PUBLISHED, [
      ...threePublished, status('DRAFT'), status('IN_REVIEW'),
    ])).toMatchObject({ status: 'IN_REVIEW', publicationBlockedReason: 'PRODUCTS_IN_REVIEW' });
    expect(storeCollectionPublicationProjection(CollectionStatus.DRAFT, threePublished).status).toBe('DRAFT');
    expect(storeCollectionPublicationProjection(CollectionStatus.PUBLISHED, threePublished).status).toBe('PUBLISHED');
  });

  it('handles removed links, soft deletion, returned/archived products and stock separately', () => {
    const soldOut = { product: { ...product(), totalStock: 0 } };
    const deleted = { product: { ...product('DRAFT'), deletedAt: new Date() } };
    const archived = { product: { ...product(), archivedAt: new Date() } };
    expect(storeCollectionPublicationProjection(CollectionStatus.PUBLISHED, [published(), soldOut, deleted]).status).toBe('PUBLISHED');
    expect(storeCollectionPublicationProjection(CollectionStatus.PUBLISHED, [deleted])).toMatchObject({
      status: 'DRAFT', publicationBlockedReason: 'NO_PRODUCTS',
    });
    for (const blocker of [archived, status('CHANGES_REQUESTED'), status('REJECTED'), { product: { ...product(), isActive: false } }]) {
      expect(storeCollectionPublicationProjection(CollectionStatus.PUBLISHED, [published(), blocker]).status).toBe('DRAFT');
    }
    expect(storeCollectionPublicationProjection(CollectionStatus.ARCHIVED, [status('IN_REVIEW')]).status).toBe('ARCHIVED');
  });

  it('requires public collections to have an eligible child and no current unpublished children', () => {
    expect(eligibleStoreCollectionWhere()).toMatchObject({
      status: 'PUBLISHED',
      visibility: 'PUBLIC',
      products: {
        none: { product: { deletedAt: null, OR: expect.arrayContaining([
          { publicationStatus: { not: 'PUBLISHED' } },
          { isActive: false },
          { archivedAt: { not: null } },
        ]) } },
        some: { product: { publicationStatus: 'PUBLISHED' } },
      },
    });
  });
});


describe('store collection membership classification writes', () => {
  it('preserves explicitly supplied collection classification and awaits the legacy derived write under the membership transaction', async () => {
    const service = Object.create(CollectionsService.prototype) as any;
    const tx = { storeCollectionProduct: { findMany: jest.fn().mockResolvedValue([{ productId: 'product-a' }]) }, entityFilter: { findMany: jest.fn().mockResolvedValue([{ filterValueId: 'product-derived' }]) } };
    const setEntityFilters = jest.fn().mockResolvedValue([]);
    service.categoriesService = { setEntityFilters };
    await service.deriveMembershipClassification(tx, 'festival', true);
    expect(setEntityFilters).not.toHaveBeenCalled();
    expect(tx.entityFilter.findMany).not.toHaveBeenCalled();
    await service.deriveMembershipClassification(tx, 'festival', false);
    expect(setEntityFilters).toHaveBeenCalledWith('STORE_COLLECTION', 'festival', ['product-derived'], tx);
    expect(tx.entityFilter.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { entityType: 'PRODUCT', entityId: { in: ['product-a'] } } }));
  });
});
