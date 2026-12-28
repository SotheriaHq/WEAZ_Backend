import { BadRequestException } from '@nestjs/common';
import { HEADERS_METADATA } from '@nestjs/common/constants';
import { CollectionStatus, TagStatus } from '@prisma/client';
import { SearchController } from './search.controller';
import { RECENT_SEARCH_TTL_SECONDS, SearchService } from './search.service';

const OWNER_IN_GOOD_STANDING = {
  OR: [
    { status: 'ACTIVE' },
    {
      status: 'SUSPENDED',
      adminSuspendedReason: { startsWith: 'Automatic security suspension' },
    },
  ],
};


describe('SearchController', () => {
  it('marks both search endpoints private and no-store for every viewer', () => {
    for (const handler of [SearchController.prototype.search, SearchController.prototype.suggest]) {
      const headers = Reflect.getMetadata(HEADERS_METADATA, handler);
      expect(headers).toEqual(expect.arrayContaining([
        { name: 'Cache-Control', value: 'private, no-store' },
        { name: 'Vary', value: 'Authorization, Cookie' },
      ]));
    }
  });

  it('only derives the recent search owner from the authenticated viewer', async () => {
    const suggest = jest.fn().mockResolvedValue({});
    const controller = new SearchController({ suggest } as unknown as SearchService);
    await controller.suggest({ q: '', userId: 'other' } as any, { user: { id: 'viewer-a' } });
    await controller.suggest({ q: '', userId: 'other' } as any, {});
    expect(suggest.mock.calls).toEqual([
      ['', 'viewer-a', undefined],
      ['', undefined, undefined],
    ]);
  });
  it('does not request or expose internal search index diagnostics publicly', async () => {
    const health = jest.fn().mockResolvedValue({
      postgres: { ready: true },
      redis: { ready: true, degraded: false, circuitOpen: false, suggestionIndexCounts: { brands: 3 } },
      mode: 'database-and-redis',
    });
    const controller = new SearchController({ health } as unknown as SearchService);
    await expect(controller.health()).resolves.toEqual({
      postgres: { ready: true },
      redis: { ready: true, degraded: false },
      mode: 'database-and-redis',
    });
    expect(health).toHaveBeenCalledWith(false);
  });
  it('rejects invalid type values instead of broadening the query', async () => {
    const service = {
      search: jest.fn(),
      suggest: jest.fn(),
      health: jest.fn(),
    } as unknown as SearchService;
    const controller = new SearchController(service);

    await expect(
      controller.search(
        { q: 'jacket', type: 'product,nope' } as any,
        {} as any,
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(service.search).not.toHaveBeenCalled();
  });
});

describe('SearchService', () => {
  const buildItem = () => ({
    id: 'product-1',
    type: 'product' as const,
    title: 'Red Jacket',
    href: '/p/red-jacket',
    score: 101,
  });

  const createService = () => {
    const prisma = {
      brand: { findUnique: jest.fn() },
      product: { findMany: jest.fn() },
      tag: { count: jest.fn(), findMany: jest.fn(), findUnique: jest.fn() },
      $queryRaw: jest.fn(),
    } as any;

    const tags = {
      searchTags: jest.fn(),
    } as any;

    const service = new SearchService(prisma, tags);
    jest.spyOn(service as any, 'getCachedSearchResult').mockResolvedValue(null);
    jest
      .spyOn(service as any, 'setCachedSearchResult')
      .mockResolvedValue(undefined);
    jest.spyOn(service as any, 'recordSearch').mockResolvedValue(undefined);

    return { service, prisma };
  };

  it('rejects page > 1 for mixed-result searches', async () => {
    const { service } = createService();

    await expect(
      service.search({
        query: 'jacket',
        types: ['product', 'brand'],
        page: 2,
        limit: 20,
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('uses database-level page offsets for single-type searches', async () => {
    const { service } = createService();
    const searchProductsPage = jest
      .spyOn(service as any, 'searchProductsPage')
      .mockResolvedValue({ items: [buildItem()], total: 41 });

    const response = await service.search({
      query: 'jacket',
      types: ['product'],
      page: 2,
      limit: 20,
    });

    expect(searchProductsPage).toHaveBeenCalledWith(
      'jacket',
      ['jacket'],
      20,
      20,
      undefined,
    );
    expect(response.items).toHaveLength(1);
    expect(response.counts.product).toBe(41);
    expect(response.meta.hasNextPage).toBe(true);
    expect(response.meta.paginationMode).toBe('single');
  });

  it('treats @-prefixed searches as profile-only queries', async () => {
    const { service } = createService();
    const searchProfilesPage = jest
      .spyOn(service as any, 'searchProfilesPage')
      .mockResolvedValue({
        items: [
          {
            id: 'profile-1',
            type: 'profile',
            title: 'Avery Cotour',
            href: '/profile/profile-1',
            score: 80,
          },
        ],
        total: 1,
      });
    const searchProductsPage = jest.spyOn(service as any, 'searchProductsPage');
    jest
      .spyOn(service as any, 'getSearchCacheVersionToken')
      .mockResolvedValue('0.0');

    const response = await service.search({
      query: '@averycotour',
      page: 1,
      limit: 20,
    });

    expect(searchProfilesPage).toHaveBeenCalledWith(
      'averycotour',
      ['averycotour'],
      20,
      0,
    );
    expect(searchProductsPage).not.toHaveBeenCalled();
    expect(response.types).toEqual(['profile']);
    expect(response.counts.profile).toBe(1);
  });

  it('returns unlocked profile matches without requiring an open store', async () => {
    const { service, prisma } = createService();
    prisma.$queryRaw
      .mockResolvedValueOnce([
        {
          id: 'user-avery',
          username: 'averycotour',
          firstName: 'Avery',
          lastName: 'Agunji',
          profileImage: 'https://cdn.example/avatar.jpg',
          showUsername: true,
          isBrand: true,
          brandId: 'brand-avery',
          brandName: 'Avery Cotour',
          brandDescription: 'Closed-store profile',
          brandTagline: null,
          brandLogo: null,
          brandTags: ['couture'],
          isStoreOpen: false,
          score: 650,
        },
      ])
      .mockResolvedValueOnce([{ total: 1 }]);

    const response = await service.search({
      query: 'cotour',
      types: ['profile'],
      limit: 20,
    });

    expect(response.items).toEqual([
      expect.objectContaining({
        id: 'user-avery',
        type: 'profile',
        title: 'Avery Cotour',
        subtitle: '@averycotour',
        href: '/profile/user-avery',
        metadata: expect.objectContaining({
          username: 'averycotour',
          brandId: 'brand-avery',
          isStoreOpen: false,
          resultKind: 'identity',
        }),
      }),
    ]);
    expect(response.counts.profile).toBe(1);
    expect((service as any).getCachedSearchResult).not.toHaveBeenCalled();
    expect((service as any).setCachedSearchResult).not.toHaveBeenCalled();

    const sqlText = prisma.$queryRaw.mock.calls
      .map(([sql]: any[]) => sql.strings.join(' '))
      .join('\n');
    expect(sqlText).toContain('up."profileVisibility"');
    expect(sqlText).toContain('u.status');
    expect(sqlText).toContain("u.role = 'User'");
    expect(sqlText).toContain('up."showUsername"');
    expect(sqlText).toContain('CASE WHEN (b."_id" IS NOT NULL OR u."type"::text = \'BRAND\') THEN \'\' ELSE CONCAT_WS');
    expect(sqlText).not.toContain('b."isStoreOpen" = true');
  });

  it('keeps empty suggestion behavior unchanged while exposing a profiles section', async () => {
    const { service } = createService();

    const response = await service.suggest('');

    expect(response.profiles).toEqual({ items: [], total: 0 });
    expect(response.products).toEqual({ items: [], total: 0 });
    expect(response.brands).toEqual({ items: [], total: 0 });
    expect(response.tags).toEqual([]);
  });

  it('returns suggestions for one-character queries', async () => {
    const { service } = createService();
    const fetchSuggestionItems = jest
      .spyOn(service as any, 'fetchSuggestionItems')
      .mockResolvedValue([]);
    const searchProductsPage = jest.spyOn(service as any, 'searchProductsPage');
    jest
      .spyOn(service as any, 'searchProfilesPage')
      .mockResolvedValue({ items: [], total: 0 });
    jest
      .spyOn(service as any, 'resolveBrandOwnerId')
      .mockResolvedValue(undefined);

    await service.suggest('r');

    expect(fetchSuggestionItems).toHaveBeenCalled();
    expect(searchProductsPage).not.toHaveBeenCalled();
  });

  it('falls back to database search when redis suggestions miss', async () => {
    const { service } = createService();
    jest.spyOn(service as any, 'fetchSuggestionItems').mockResolvedValue([]);
    jest
      .spyOn(service as any, 'resolveBrandOwnerId')
      .mockResolvedValue(undefined);
    const searchProductsPage = jest
      .spyOn(service as any, 'searchProductsPage')
      .mockResolvedValue({ items: [buildItem()], total: 1 });
    jest
      .spyOn(service as any, 'searchProfilesPage')
      .mockResolvedValue({ items: [], total: 0 });
    jest
      .spyOn(service as any, 'searchBrandsPage')
      .mockResolvedValue({ items: [], total: 0 });
    jest
      .spyOn(service as any, 'searchDesignsPage')
      .mockResolvedValue({ items: [], total: 0 });
    jest
      .spyOn(service as any, 'searchCollectionsPage')
      .mockResolvedValue({ items: [], total: 0 });
    jest
      .spyOn(service as any, 'searchTagsPage')
      .mockResolvedValue({ items: [], total: 0 });

    const response = await service.suggest('ada');

    expect(searchProductsPage).toHaveBeenCalledWith(
      'ada',
      ['ada'],
      3,
      0,
      undefined,
    );
    expect(response.products.items).toHaveLength(1);
    expect(response.products.total).toBe(1);
  });

  it('treats /-prefixed suggestions as tag-only queries', async () => {
    const { service } = createService();
    const fetchSuggestionItems = jest
      .spyOn(service as any, 'fetchSuggestionItems')
      .mockResolvedValue([]);
    jest
      .spyOn(service as any, 'resolveBrandOwnerId')
      .mockResolvedValue(undefined);
    const searchTagsPage = jest
      .spyOn(service as any, 'searchTagsPage')
      .mockResolvedValue({ items: [], total: 0 });

    await service.suggest('/summer');

    expect(fetchSuggestionItems).toHaveBeenCalledTimes(1);
    expect(fetchSuggestionItems).toHaveBeenCalledWith(
      'search:suggest:index:tags',
      'summer',
      6,
      undefined,
    );
    expect(searchTagsPage).toHaveBeenCalledWith('summer', ['summer'], 6, 0);
  });

  it('gives store collection results the picture of their first public product', async () => {
    const { service, prisma } = createService();
    prisma.storeCollectionProduct = { findMany: jest.fn().mockResolvedValue([
      { collectionId: 'c1', product: { thumbnail: '  ', images: [] } },
      { collectionId: 'c1', product: { thumbnail: null, images: ['https://cdn.test/c1.jpg'] } },
      { collectionId: 'c1', product: { thumbnail: 'https://cdn.test/later.jpg', images: [] } },
    ]) };
    prisma.$queryRaw
      .mockResolvedValueOnce([
        { id: 'c1', ownerId: 'o1', title: 'Ceremony set', description: null, viewsCount: 0 },
        { id: 'c2', ownerId: 'o1', title: 'Ceremony empty', description: null, viewsCount: 0 },
      ])
      .mockResolvedValueOnce([{ total: 2 }]);

    const page = await (service as any).searchCollectionsPage('ceremony', ['ceremony'], 10, 0);

    expect(page.items.map((item: any) => [item.id, item.imageUrl])).toEqual([
      ['c1', 'https://cdn.test/c1.jpg'],
      ['c2', null],
    ]);
    const args = prisma.storeCollectionProduct.findMany.mock.calls[0][0];
    expect(args.where.collectionId).toEqual({ in: ['c1', 'c2'] });
    expect(args.where.product).toMatchObject({ isActive: true, publicationStatus: 'PUBLISHED' });
  });

  it('keeps product search restricted to public published products', async () => {
    const { service, prisma } = createService();
    prisma.$queryRaw
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ total: 0 }]);

    await (service as any).searchProductsPage('jacket', ['jacket'], 10, 0);

    const sqlText = prisma.$queryRaw.mock.calls
      .map(([sql]: any[]) => sql.strings.join(' '))
      .join('\n');
    const sqlValues = prisma.$queryRaw.mock.calls.flatMap(
      ([sql]: any[]) => sql.values,
    );

    expect(sqlText).toContain('p."marketEligibleBase" = true');
    expect(sqlText).toContain('p."publishAt"');
    expect(sqlValues.some((value: unknown) => value instanceof Date)).toBe(
      true,
    );
  });

  it('keeps product suggestion rebuilds restricted to public published products', async () => {
    const { service, prisma } = createService();
    prisma.product.findMany.mockResolvedValueOnce([]);

    await (service as any).rebuildProductSuggestions();

    expect(prisma.product.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          isActive: true,
          publicationStatus: CollectionStatus.PUBLISHED,
          deletedAt: null,
          archivedAt: null,
          brand: { isStoreOpen: true, owner: OWNER_IN_GOOD_STANDING },
          AND: expect.arrayContaining([
            {
              OR: [
                { publishAt: null },
                { publishAt: { lte: expect.any(Date) } },
              ],
            },
          ]),
        }),
      }),
    );
  });

  it('removes product suggestions when a product leaves public published state', async () => {
    const { service, prisma } = createService();
    prisma.product.findUnique = jest.fn().mockResolvedValue({
      id: 'product-1',
      name: 'Draft jacket',
      description: null,
      tags: [],
      thumbnail: null,
      images: [],
      price: 100,
      salePrice: null,
      currency: 'NGN',
      slug: 'draft-jacket',
      brandId: 'brand-1',
      isActive: true,
      publicationStatus: CollectionStatus.IN_REVIEW,
      publishAt: null,
      deletedAt: null,
      archivedAt: null,
      brand: {
        ownerId: 'brand-owner-1',
        name: 'Draft Store',
        isStoreOpen: true,
      },
    });
    const removeSuggestion = jest
      .spyOn(service as any, 'removeSuggestion')
      .mockResolvedValue(undefined);
    const upsertSuggestion = jest.spyOn(service as any, 'upsertSuggestion');

    await (service as any).syncProductSuggestionById('product-1');

    expect(removeSuggestion).toHaveBeenCalledWith(
      'product',
      'search:suggest:index:products',
      'product-1',
    );
    expect(upsertSuggestion).not.toHaveBeenCalled();
  });

  it('keeps tag search and suggestions restricted to approved public tags', async () => {
    const { service, prisma } = createService();
    prisma.tag.count.mockResolvedValueOnce(0);
    prisma.tag.findMany.mockResolvedValueOnce([]);

    await (service as any).searchTagsPage('ankara', ['ankara'], 10, 0);

    expect(prisma.tag.count).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          normalizedName: { startsWith: 'ankara' },
          status: TagStatus.APPROVED,
          isBanned: false,
          aliasOfTagId: null,
        }),
      }),
    );
    expect(prisma.tag.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          status: TagStatus.APPROVED,
          isBanned: false,
          aliasOfTagId: null,
        }),
      }),
    );

    prisma.tag.findMany.mockClear();
    prisma.tag.findMany.mockResolvedValueOnce([]);
    await (service as any).rebuildTagSuggestions();

    expect(prisma.tag.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          status: TagStatus.APPROVED,
          isBanned: false,
          aliasOfTagId: null,
          usageCount: { gt: 0 },
        }),
      }),
    );
  });

  it('applies a distinctive-token gate so multi-word queries cannot match on one shared word', async () => {
    const { service, prisma } = createService();
    prisma.$queryRaw
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ total: 0 }]);

    await (service as any).searchProductsPage(
      'avery cotour',
      ['avery', 'cotour'],
      10,
      0,
    );

    const sqlText = prisma.$queryRaw.mock.calls
      .map(([sql]: any[]) => sql.strings.join(' '))
      .join('\n');
    const sqlValues = prisma.$queryRaw.mock.calls.flatMap(
      ([sql]: any[]) => sql.values,
    );

    expect(sqlText).toContain('word_similarity');
    expect(sqlText).toContain('query_tokens');
    expect(sqlText.slice(sqlText.indexOf('@@ sp.tsq'))).toContain(
      'word_similarity',
    );
    expect(sqlText.slice(sqlText.indexOf('ilike_fallback'))).toContain(
      'word_similarity',
    );
    expect(sqlValues).toContain('avery');
    expect(sqlValues).toContain('cotour');
    expect(sqlValues).toContain(0.6);
  });

  it('omits the token gate for single-character queries to preserve typo tolerance', async () => {
    const { service, prisma } = createService();
    prisma.$queryRaw
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ total: 0 }]);

    await (service as any).searchProductsPage('a', ['a'], 10, 0);

    const sqlText = prisma.$queryRaw.mock.calls
      .map(([sql]: any[]) => sql.strings.join(' '))
      .join('\n');
    expect(sqlText).not.toContain('word_similarity');
  });

  it('applies the distinctive-token gate to brand fuzzy matching', async () => {
    const { service, prisma } = createService();
    prisma.$queryRaw
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ total: 0 }]);

    await (service as any).searchBrandsPage(
      'avery cotour',
      ['avery', 'cotour'],
      10,
      0,
    );

    const sqlText = prisma.$queryRaw.mock.calls
      .map(([sql]: any[]) => sql.strings.join(' '))
      .join('\n');
    expect(sqlText).toContain('word_similarity');
    expect(sqlText).toContain('b.tagline');
  });

  it('ranks identity above higher-scoring commerce and dedupes the owner brand', async () => {
    const { service } = createService();
    jest
      .spyOn(service as any, 'getSearchCacheVersionToken')
      .mockResolvedValue('0');

    const averyProfile = {
      id: 'user-avery',
      type: 'profile',
      title: 'Avery Cotour',
      href: '/profile/user-avery',
      score: 50,
      matchTier: 0,
      metadata: { ownerId: 'user-avery' },
    };
    const averyBrand = {
      id: 'brand-avery',
      type: 'brand',
      title: 'Avery Cotour',
      href: '/profile/user-avery',
      score: 80,
      matchTier: 0,
      metadata: { ownerId: 'user-avery' },
    };
    const louderProduct = {
      id: 'prod-1',
      type: 'product',
      title: 'Fancy Piece',
      href: '/p/fancy',
      score: 999,
      matchTier: 4,
      metadata: { brandId: 'brand-x' },
    };

    jest
      .spyOn(service as any, 'searchProfilesPage')
      .mockResolvedValue({ items: [averyProfile], total: 1 });
    jest
      .spyOn(service as any, 'searchProductsPage')
      .mockResolvedValue({ items: [louderProduct], total: 1 });
    jest
      .spyOn(service as any, 'searchBrandsPage')
      .mockResolvedValue({ items: [averyBrand], total: 1 });
    jest
      .spyOn(service as any, 'searchDesignsPage')
      .mockResolvedValue({ items: [], total: 0 });
    jest
      .spyOn(service as any, 'searchCollectionsPage')
      .mockResolvedValue({ items: [], total: 0 });
    jest
      .spyOn(service as any, 'searchTagsPage')
      .mockResolvedValue({ items: [], total: 0 });

    const response = await service.search({
      query: 'avery cotour',
      types: ['profile', 'product', 'brand'],
      limit: 20,
    });

    expect(response.items[0].id).toBe('user-avery');
    expect(response.items[0].type).toBe('profile');
    expect(response.items.some((item) => item.id === 'brand-avery')).toBe(
      false,
    );
    expect(response.items.map((item) => item.id)).toEqual([
      'user-avery',
      'prod-1',
    ]);
  });

  it('keeps an open-store brand when its owner profile is absent (private)', async () => {
    const { service } = createService();
    jest
      .spyOn(service as any, 'getSearchCacheVersionToken')
      .mockResolvedValue('0');

    const orphanBrand = {
      id: 'brand-jaff',
      type: 'brand',
      title: 'Jaff View Cotour',
      href: '/profile/user-jaff',
      score: 80,
      matchTier: 0,
      metadata: { ownerId: 'user-jaff' },
    };

    jest
      .spyOn(service as any, 'searchProfilesPage')
      .mockResolvedValue({ items: [], total: 0 });
    jest
      .spyOn(service as any, 'searchProductsPage')
      .mockResolvedValue({ items: [], total: 0 });
    jest
      .spyOn(service as any, 'searchBrandsPage')
      .mockResolvedValue({ items: [orphanBrand], total: 1 });
    jest
      .spyOn(service as any, 'searchDesignsPage')
      .mockResolvedValue({ items: [], total: 0 });
    jest
      .spyOn(service as any, 'searchCollectionsPage')
      .mockResolvedValue({ items: [], total: 0 });
    jest
      .spyOn(service as any, 'searchTagsPage')
      .mockResolvedValue({ items: [], total: 0 });

    const response = await service.search({
      query: 'jaff view',
      types: ['profile', 'brand'],
      limit: 20,
    });

    expect(response.items.map((item) => item.id)).toEqual(['brand-jaff']);
  });

  it('returns no items for a no-match query', async () => {
    const { service } = createService();
    jest
      .spyOn(service as any, 'getSearchCacheVersionToken')
      .mockResolvedValue('0');
    for (const method of [
      'searchProfilesPage',
      'searchProductsPage',
      'searchBrandsPage',
      'searchDesignsPage',
      'searchCollectionsPage',
      'searchTagsPage',
    ]) {
      jest
        .spyOn(service as any, method)
        .mockResolvedValue({ items: [], total: 0 });
    }

    const response = await service.search({
      query: 'zzzznomatchwiez',
      limit: 20,
    });

    expect(response.items).toEqual([]);
    expect(
      Object.values(response.counts).reduce((sum, value) => sum + value, 0),
    ).toBe(0);
  });

  it('assigns an exact-identity tier to a profile whose handle matches', async () => {
    const { service } = createService();
    const item = (service as any).profileToItem(
      {
        id: 'user-avery',
        username: 'averycotour',
        firstName: 'Avery',
        lastName: 'Agunji',
        profileImage: null,
        showUsername: true,
        isBrand: true,
        brandId: 'brand-avery',
        brandName: 'Avery Cotour',
        brandDescription: null,
        brandTagline: null,
        brandLogo: null,
        brandTags: [],
        isStoreOpen: false,
        score: 1000,
      },
      'avery cotour',
      ['avery', 'cotour'],
    );

    expect(item.matchTier).toBe(0);
    expect(item.matchReason).toBe('exact-handle');
  });

  it('never ranks or renders a brand identity from the owner name, avatar or hidden handle', async () => {
    const { service } = createService();
    const item = (service as any).profileToItem(
      {
        id: 'synthetic-brand-owner',
        username: 'hiddenhandle',
        firstName: 'Privategiven',
        lastName: 'Privatefamily',
        profileImage: 'https://example.invalid/private-avatar',
        showUsername: false,
        isBrand: true,
        brandId: 'synthetic-brand',
        brandName: 'Public Atelier',
        brandDescription: null,
        brandTagline: null,
        brandLogo: null,
        brandTags: [],
        isStoreOpen: false,
        score: 0,
      },
      'privategiven privatefamily hiddenhandle',
      ['privategiven', 'privatefamily', 'hiddenhandle'],
    );
    expect(item.title).toBe('Public Atelier');
    expect(item.subtitle).toBeNull();
    expect(item.description).toBeNull();
    expect(item.imageUrl).toBeNull();
    expect(item.metadata).toMatchObject({ isBrand: true, brandLogo: null, username: null });
    expect(item.matchTier).not.toBe(0);
    expect(item.matchedTokens).toEqual([]);
    expect(JSON.stringify(item)).not.toMatch(/privategiven|privatefamily|hiddenhandle|private-avatar/i);
  });

  it('preserves ordinary unlocked profile identity without exposing a hidden username', async () => {
    const { service } = createService();
    const item = (service as any).profileToItem({
      id: 'synthetic-shopper', username: 'hiddenhandle', firstName: 'Public', lastName: 'Shopper',
      profileImage: 'https://example.invalid/avatar', showUsername: false, isBrand: false,
      brandId: null, brandName: null, brandDescription: null, brandLogo: null, brandTagline: null,
      brandTags: null, isStoreOpen: false, score: 0,
    }, 'public shopper', ['public', 'shopper']);
    expect(item.matchTier).toBe(0);
    expect(item.title).toBe('Public Shopper');
    expect(item.imageUrl).toBe('https://example.invalid/avatar');
    expect(item.metadata.username).toBeNull();
    expect(item.metadata.isBrand).toBe(false);
  });

  it('removes tag suggestions when a tag is not approved', async () => {
    const { service, prisma } = createService();
    prisma.tag.findUnique.mockResolvedValue({
      id: 'tag-1',
      normalizedName: 'pending-tag',
      usageCount: 10,
      status: TagStatus.PENDING,
      isBanned: false,
      aliasOfTagId: null,
    });
    const removeSuggestion = jest
      .spyOn(service as any, 'removeSuggestion')
      .mockResolvedValue(undefined);
    const upsertSuggestion = jest.spyOn(service as any, 'upsertSuggestion');

    await (service as any).syncTagSuggestionById('tag-1');

    expect(removeSuggestion).toHaveBeenCalledWith(
      'tag',
      'search:suggest:index:tags',
      'tag-1',
    );
    expect(upsertSuggestion).not.toHaveBeenCalled();
  });
});

describe('SearchService recent searches', () => {
  it('never exposes historical raw global trending data or persists a guest query', async () => {
    const privateQuery = 'synthetic-private-contact@example.test';
    const redis = {
      hGetAll: jest.fn().mockResolvedValue({ [privateQuery]: '1' }),
      lRange: jest.fn(async (key: string) =>
        key === 'search:recent:viewer-a' ? [privateQuery] : [],
      ),
      multi: jest.fn(),
    };
    const service = new SearchService({} as any, {} as any);
    (service as any).redis = redis;
    const controller = new SearchController(service);
    const own = await controller.suggest({ q: '' } as any, { user: { id: 'viewer-a' } });
    const other = await controller.suggest({ q: '' } as any, { user: { id: 'viewer-b' } });
    const guest = await controller.suggest({ q: '' } as any, {});
    expect(own.recent.map((item) => item.query)).toEqual([privateQuery]);
    expect(other.recent).toEqual([]);
    expect(guest.recent).toEqual([]);
    expect([own.trending, other.trending, guest.trending]).toEqual([[], [], []]);
    expect(redis.hGetAll).not.toHaveBeenCalled();
    expect(redis.lRange.mock.calls.map(([key]) => key)).toEqual([
      'search:recent:viewer-a', 'search:recent:viewer-b',
    ]);
    await (service as any).recordSearch(undefined, privateQuery);
    expect(redis.multi).not.toHaveBeenCalled();
  });

  it("keeps a user's server-side recent searches for 30 days", async () => {
    const pipeline = {
      lRem: jest.fn(),
      lPush: jest.fn(),
      lTrim: jest.fn(),
      expire: jest.fn(),
      hIncrBy: jest.fn(),
      exec: jest.fn().mockResolvedValue([]),
    };
    const service = new SearchService({} as any, {} as any);
    (service as any).redis = { multi: () => pipeline };

    await (service as any).recordSearch('user-1', 'Ankara dress');

    expect(pipeline.lPush).toHaveBeenCalledWith('search:recent:user-1', 'ankara dress');
    expect(pipeline.hIncrBy).not.toHaveBeenCalled();
    expect(pipeline.expire).toHaveBeenCalledTimes(1);
    expect(RECENT_SEARCH_TTL_SECONDS).toBe(30 * 24 * 60 * 60);
    expect(pipeline.expire).toHaveBeenCalledWith(
      'search:recent:user-1',
      RECENT_SEARCH_TTL_SECONDS,
    );
  });
});

describe('public design search presentation', () => {
  const design1 = {
    id: 'design-a',
    title: 'Emerald couture',
    description: 'Five garment views',
    ownerId: 'owner-a',
    coverMediaId: 'chosen-cover',
    owner: { username: 'private-owner', brand: { name: 'Public Atelier' } },
    medias: [
      { id: 'earlier', fileUploadId: 'earlier-file', mediaType: 'POST_IMAGE' },
      { id: 'chosen-cover', fileUploadId: 'cover-file', mediaType: 'POST_IMAGE' },
    ],
  };
  const design2 = {
    ...design1, id: 'design-b', ownerId: 'owner-b',
    owner: { username: 'private-no-brand', brand: null },
    coverMediaId: null,
    medias: [{ id: 'blocked', fileUploadId: 'blocked-file', mediaType: 'POST_IMAGE' }],
  };
  const fixture = () => {
    const prisma = {
      collection: { findMany: jest.fn().mockResolvedValue([design1, design2]), findFirst: jest.fn() },
      tag: { findMany: jest.fn().mockResolvedValue([]) },
      $queryRaw: jest.fn(),
    };
    const upload = {
      getBatchAuthorizedDisplayUrls: jest.fn().mockResolvedValue(new Map([['cover-file', 'https://cdn.example.test/cover']])),
      getBatchVariantDisplayUrls: jest.fn().mockResolvedValue(new Map([['cover-file', 'https://cdn.example.test/card']])),
    };
    const service = new SearchService(prisma as never, {} as never, undefined, undefined, undefined, upload as never) as any;
    return { service, prisma, upload };
  };
  it('keeps ranked identities, revalidates public scope and authorizes covers in a single batch', async () => {
    const { service, prisma, upload } = fixture();
    prisma.$queryRaw.mockResolvedValueOnce([
      { ...design2, score: 20 }, { ...design1, score: 12 },
    ]).mockResolvedValueOnce([{ total: BigInt(2) }]);
    const result = await service.searchDesignsPage('emerald', ['emerald'], 10, 0);
    expect(result.items.map((item: { id: string }) => item.id)).toEqual(['design-b', 'design-a']);
    expect(result.items[0]).toMatchObject({ subtitle: null, imageUrl: null });
    expect(result.items[1]).toMatchObject({ subtitle: 'Public Atelier', imageUrl: 'https://cdn.example.test/card' });
    expect(result.total).toBe(2);
    expect(prisma.collection.findMany).toHaveBeenCalledTimes(1);
    expect(prisma.collection.findMany.mock.calls[0][0].where).toMatchObject({ visibility: 'PUBLIC', status: 'PUBLISHED' });
    expect(upload.getBatchAuthorizedDisplayUrls).toHaveBeenCalledTimes(1);
    expect(upload.getBatchAuthorizedDisplayUrls).toHaveBeenCalledWith(['cover-file', 'blocked-file'], [
      { fileId: 'cover-file', source: { type: 'DESIGN', id: 'design-a' } },
      { fileId: 'blocked-file', source: { type: 'DESIGN', id: 'design-b' } },
    ]);
    expect(upload.getBatchVariantDisplayUrls).toHaveBeenCalledWith(['cover-file'], 'CARD');
  });
  it('uses the same approved canonical tag coverage and fallback in design rows and count', async () => {
    const { service, prisma } = fixture();
    prisma.$queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce([{ total: BigInt(0) }]);
    await service.searchDesignsPage('adire', ['adire'], 10, 0);
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(2);
    for (const [query] of prisma.$queryRaw.mock.calls) {
      const sql = query.sql as string;
      expect(sql).toMatch(/COALESCE\(c\.description, ''\) \|\| ' ' \|\| \(COALESCE\(\(/);
      expect(sql).toMatch(/OR immutable_unaccent\(COALESCE\(\(\s*SELECT string_agg\(tag\."normalizedName"/);
      expect(sql).toContain("tag.status = 'APPROVED' AND NOT tag.\"isBanned\" AND tag.\"aliasOfTagId\" IS NULL");
    }
  });
  it('indexes only approved canonical design tags during single-design synchronization', async () => {
    const { service, prisma } = fixture();
    prisma.collection.findFirst.mockResolvedValue({
      ...design1, title: 'Weekend couture', description: 'Linen', tags: ['adire', 'banned-tag', 'old-alias'],
    });
    prisma.tag.findMany.mockResolvedValue([{ normalizedName: 'adire' }]);
    const upsert = jest.spyOn(service, 'upsertSuggestion').mockResolvedValue(undefined);
    await service.syncDesignSuggestionById('design-a');
    expect(upsert).toHaveBeenCalledTimes(1);
    const [, , document, words] = upsert.mock.calls[0] as [string, string, { matchText: string }, string[]];
    expect(document.matchText).toContain('adire');
    expect(document.matchText).not.toContain('banned');
    expect(document.matchText).not.toContain('alias');
    expect(words).toContain('adire');
    expect(words).not.toContain('banned');
    expect(words).not.toContain('alias');
  });
  it('revalidates suggestion match against current canonical tags in one batch, not stale indexed tags', async () => {
    const { service, prisma } = fixture();
    prisma.collection.findMany.mockResolvedValue([
      { ...design1, title: 'Weekend couture', description: 'Linen', tags: ['adire'] },
      { ...design2, title: 'Evening couture', description: 'Velvet', tags: ['banned-adire', 'retired-adire'] },
    ]);
    prisma.tag.findMany.mockResolvedValue([{ normalizedName: 'adire' }]);
    const items = ['design-a', 'design-b', 'private-design'].map(id => ({ id, type: 'design', title: 'Old indexed Adire' }));
    expect((await service.revalidateCommerceItems(items, 'adir')).map((item: { id: string }) => item.id)).toEqual(['design-a']);
    expect(prisma.tag.findMany).toHaveBeenCalledTimes(1);
    expect(prisma.tag.findMany).toHaveBeenCalledWith({
      where: { normalizedName: { in: ['adire', 'banned-adire', 'retired-adire'] }, status: TagStatus.APPROVED, isBanned: false, aliasOfTagId: null },
      select: { normalizedName: true },
    });
    prisma.tag.findMany.mockResolvedValue([]);
    expect(await service.revalidateCommerceItems(items, 'adir')).toEqual([]);
    expect((await service.revalidateCommerceItems(items, 'weekend')).map((item: { id: string }) => item.id)).toEqual(['design-a']);
  });
  it('replaces stale indexed art and brand names, and omits a now-private suggestion', async () => {
    const { service } = fixture();
    const items = await service.revalidateCommerceItems(['design-a', 'private-design'].map(id => ({
      id, type: 'design', title: 'Old title', subtitle: 'Design', imageUrl: 'stale-image',
    })));
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ id: 'design-a', title: 'Emerald couture', subtitle: 'Public Atelier', imageUrl: 'https://cdn.example.test/card' });
  });
});
