import { Prisma } from '@prisma/client';
import { CapturedMarketCard } from '../catalog/market-catalog-cards';
import {
  captureMarketPipelinePage,
  pipelineRequestKey,
  publicPipelineBatchKey,
  readPipelineEpochContext,
  sharePublicPipelineBatch,
  resolveCapturedPipelinePorts,
  guardPipelineMembership,
} from './market-pipeline.database';
import {
  pipelineBatchSourcesSql,
  pipelineProductSourceSql,
} from './market-pipeline.database.sql';
import { parsePipelineSpec } from './market-pipeline.schema';
import {
  PipelineCandidate,
  PipelineContext,
  PipelineSource,
  PipelineSourceRequest,
} from './market-pipeline.types';

const date = new Date('2026-11-21T12:00:00.000Z');
const productId = '11111111-1111-4111-8111-111111111111';
const brandId = '22222222-2222-4222-8222-222222222222';
const fileId = '33333333-3333-4333-8333-333333333333';
const candidate: PipelineCandidate = {
  id: productId,
  entityType: 'PRODUCT',
  brandId,
  categoryId: null,
  firstPublishedAt: date.toISOString(),
  brandCreatedAt: date.toISOString(),
  tags: [],
  dimensions: [],
  features: {
    popularity: null,
    quality: null,
    trend: null,
    trendRatio: null,
    actors7d: null,
    trendEligible: false,
    intent7d: null,
    minStock: 2,
    sourceOrder: 0,
    similarity: null,
  },
};
function context(): PipelineContext {
  return {
    asOf: date,
    epoch: null,
    surface: 'HOME',
    signedIn: false,
    filters: {},
    suppression: {
      targetKeys: new Set(),
      brandIds: new Set(),
      categoryIds: new Set(),
      sectionKeys: new Set(),
    },
    retentionHours: 24,
    personalEnabled: false,
    regionalEnabled: false,
    tenure: new Map(),
  };
}
function request(source: PipelineSource): PipelineSourceRequest {
  return {
    source,
    sectionKey: 'catalog',
    fixedFilterLayers: [{}],
    filters: {},
    asOf: date,
    epoch: null,
    limit: 100,
    suppressionMode: 'public_pool',
    signal: new AbortController().signal,
  };
}

describe('Market pipeline database source shapes', () => {
  it.each<PipelineSource>([
    { kind: 'catalog', sort: 'newest', firstPublishedAfter: null },
    { kind: 'catalog', sort: 'popular', firstPublishedAfter: null },
    { kind: 'catalog', sort: 'trending', firstPublishedAfter: null },
    { kind: 'low_stock', threshold: 3 },
    { kind: 'curated', placementKey: 'STYLE_PICKS' },
    { kind: 'similar', productId },
    { kind: 'complements', productId },
    { kind: 'from_runway' },
    { kind: 'looks', minEligibleProducts: 2, minEligibleRatio: 0.7 },
    { kind: 'new_designers', maxAgeDays: 180, minEligibleProducts: 3 },
    { kind: 'category_tiles', minEligibleProducts: 2 },
  ])('builds an actual bounded public query for %j', (source) => {
    const input = request(source);
    const sql = pipelineBatchSourcesSql(
      [{ key: pipelineRequestKey(input), request: input }],
      {},
    );
    expect(sql.text).toMatch(/LIMIT/);
    expect(sql.values).toContain(61);
    expect(sql.text).not.toMatch(
      /"email"|"firstName"|"lastName"|"phone"|"pendingCategoryName"/,
    );
    // WP17: product sources read the stored flag; design sources keep their
    // own publication rule.
    expect(sql.text).toMatch(/"marketEligibleBase" = true|PUBLISHED/);
  });
  it('uses parameter binding for placements and context IDs', () => {
    const input = request({ kind: 'curated', placementKey: 'STYLE_PICKS' });
    const sql = pipelineBatchSourcesSql(
      [{ key: pipelineRequestKey(input), request: input }],
      {},
    );
    expect(sql.text).not.toContain("STYLE_PICKS' OR true --");
    expect(sql.values).toContain('STYLE_PICKS');
    expect(() =>
      pipelineProductSourceSql(
        { kind: 'curated', placementKey: "STYLE_PICKS' OR true --" },
        date,
      ),
    ).toThrow();
    expect(() =>
      pipelineProductSourceSql(
        { kind: 'similar', productId: 'not-an-id' },
        date,
      ),
    ).toThrow();
  });
  it('keeps current source restrictions reusable for See All', () => {
    const scarcity = pipelineProductSourceSql(
      { kind: 'low_stock', threshold: 3 },
      date,
    ).text;
    expect(scarcity).toContain('"trackInventory"');
    expect(scarcity).toContain('"standardCheckoutEnabled"');
    expect(scarcity).toContain('"ProductVariant"');
    const pairs = pipelineProductSourceSql(
      { kind: 'complements', productId },
      date,
    ).text;
    expect(pairs).toContain("status='APPROVED'");
    expect(pairs).toContain('NOT EXISTS');
    expect(pairs).toContain('"marketEligibleBase" = true');
  });
  it('separates global source keys from viewer-filtered ones', () => {
    const global = request({
      kind: 'catalog',
      sort: 'newest',
      firstPublishedAfter: null,
    });
    expect(pipelineRequestKey(global)).not.toBe(
      pipelineRequestKey({ ...global, sectionKey: 'another' }),
    );
    expect(
      pipelineRequestKey({ ...global, suppressionMode: 'viewer' }),
    ).not.toBe(pipelineRequestKey(global));
  });
});

describe('Market pipeline captured database adapter', () => {
  it('binds epoch evidence to the captured clock and the live eligible catalogue', async () => {
    const clock = { asOf: date, isolation: 'repeatable read', readOnly: 'on' };
    const tx = {
      $queryRaw: jest
        .fn()
        .mockResolvedValueOnce([clock])
        .mockResolvedValueOnce([{ ...clock, epoch: null }]),
    };
    expect(await readPipelineEpochContext(tx as never)).toEqual({
      asOf: date,
      epoch: null,
    });
    const sql = tx.$queryRaw.mock.calls[1][0];
    expect(sql.text).toContain(
      'FROM "Product" p WHERE p."_id"=f."productId" LIMIT 1',
    );
    expect(sql.text).toContain('LIMIT 8');
    expect(sql.text).not.toContain('bool_and');
    expect(sql.text).toContain('"marketEligibleBase" = true');
    expect(sql.values).toContain(date.toISOString());
  });
  it('rechecks membership for the exact source even when another source still allows the same item', async () => {
    const first = request({ kind: 'curated', placementKey: 'STYLE_PICKS' });
    const second = request({
      kind: 'catalog',
      sort: 'newest',
      firstPublishedAfter: null,
    });
    const hydrate = jest.fn(async (candidates: readonly PipelineCandidate[]) =>
      candidates.map((value) => ({ item: { id: value.id } })),
    );
    const ports = guardPipelineMembership(
      { retrieve: async () => [candidate], hydrate: hydrate as never },
      new Set([`${pipelineRequestKey(second)}:PRODUCT:${productId}`]),
    );
    expect(await ports.retrieve(first)).toEqual([candidate]);
    await ports.hydrate([candidate], date, first.signal, first);
    expect(hydrate.mock.calls[0][0]).toEqual([]);
    await ports.hydrate([candidate], date, second.signal, second);
    expect(hydrate.mock.calls[1][0]).toEqual([candidate]);
  });
  it('rejects non-repeatable or writable context before reading an epoch', async () => {
    const tx = {
      $queryRaw: jest
        .fn()
        .mockResolvedValue([
          { asOf: date, isolation: 'read committed', readOnly: 'off' },
        ]),
    };
    await expect(
      readPipelineEpochContext(
        tx as unknown as Parameters<typeof readPipelineEpochContext>[0],
      ),
    ).rejects.toThrow();
    expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
  });
  it('captures one batch, signs one batch, and serves repeated composer reads without DB work', async () => {
    const input = request({
      kind: 'catalog',
      sort: 'newest',
      firstPublishedAfter: null,
    });
    const key = pipelineRequestKey(input);
    const file = {
      id: fileId,
      s3Url: 'https://private.example/source',
      width: 600,
      height: 900,
      assetVersion: 1,
    };
    const product = {
      id: productId,
      name: 'Public product',
      description: null,
      slug: null,
      isActive: true,
      publicationStatus: 'PUBLISHED',
      deletedAt: null,
      archivedAt: null,
      publishAt: null,
      price: new Prisma.Decimal(100),
      salePrice: null,
      saleStartAt: null,
      saleEndAt: null,
      currency: 'NGN',
      thumbnail: file.s3Url,
      images: [],
      totalStock: 2,
      customOrderEnabled: false,
      standardCheckoutEnabled: true,
      collections: [],
      brandId,
      brand: {
        id: brandId,
        name: 'Public brand',
        logo: null,
        createdAt: date,
        isStoreOpen: true,
        owner: { id: brandId, status: 'ACTIVE' },
      },
      firstPublishedAt: date,
      category: null,
      media: [{ file }],
      viewsCount: 0,
      threadsCount: 0,
      createdAt: date,
      updatedAt: date,
    } as unknown as CapturedMarketCard['product'];
    const databaseRow = {
      requestKey: key,
      candidate,
      amount: '100',
      fileId: null,
      projection: null,
      scarcity: {
        trackInventory: true,
        standardCheckoutEnabled: true,
        minPositiveStock: 2,
      },
    };
    const tx = {
      product: { findMany: jest.fn().mockResolvedValue([product]) },
      fileUpload: { findMany: jest.fn().mockResolvedValue([]) },
      $executeRaw: jest.fn().mockResolvedValue(0),
      $queryRaw: jest
        .fn()
        .mockResolvedValueOnce([databaseRow])
        .mockResolvedValueOnce([
          { targets: [], brands: [], categories: [], sections: [], tenure: {} },
        ])
        .mockResolvedValueOnce([
          {
            product: JSON.parse(JSON.stringify(product)),
            logoFileId: null,
            tags: [],
            matchingFileId: fileId,
          },
        ])
        .mockResolvedValueOnce([]),
    };
    const capture = await captureMarketPipelinePage(
      tx as unknown as Parameters<typeof captureMarketPipelinePage>[0],
      {
        specs: [
          parsePipelineSpec({
            key: 'catalog',
            template: 'CATALOG_FILTER',
            status: 'ACTIVE',
            capacity: { minItems: 1 },
          }),
        ],
        context: context(),
        viewer: {},
      },
    );
    const uploads = {
      getBatchPublicSignedUrls: jest
        .fn()
        .mockResolvedValue(
          new Map([[fileId, 'https://signed.example/original']]),
        ),
      getBatchVariantDisplayUrls: jest
        .fn()
        .mockResolvedValue(new Map([[fileId, 'https://signed.example/card']])),
    };
    const ports = await resolveCapturedPipelinePorts(capture, uploads);
    const reads = tx.$queryRaw.mock.calls.length;
    const rows = await ports.retrieve(input);
    const first = await ports.hydrate(rows, date, input.signal);
    const second = await ports.hydrate(rows, date, input.signal);
    expect(first[0].item.media?.url).toBe('https://signed.example/card');
    expect(second).toEqual(first);
    expect(tx.$queryRaw).toHaveBeenCalledTimes(reads);
    expect(tx.product.findMany).not.toHaveBeenCalled();
    expect(uploads.getBatchPublicSignedUrls).toHaveBeenCalledTimes(1);
    expect(uploads.getBatchVariantDisplayUrls).toHaveBeenCalledTimes(1);
    await expect(
      ports.hydrate(rows, new Date(date.getTime() + 1), input.signal),
    ).rejects.toThrow();
    uploads.getBatchPublicSignedUrls.mockRejectedValue(
      new Error('private provider credentials'),
    );
    const failed = await resolveCapturedPipelinePorts(capture, uploads);
    expect(await failed.hydrate(rows, date, input.signal)).toEqual([]);
  });
});

describe('shared candidate pools at capture', () => {
  const sourceKey = () =>
    pipelineRequestKey(
      request({ kind: 'catalog', sort: 'newest', firstPublishedAfter: null }),
    );
  const homeSpec = () =>
    parsePipelineSpec({
      key: 'catalog',
      template: 'CATALOG_FILTER',
      status: 'ACTIVE',
      capacity: { minItems: 1 },
    });
  const row = () => ({
    requestKey: sourceKey(),
    candidate,
    amount: '100',
    fileId: null,
    projection: null,
    scarcity: null,
  });
  function readTx(rows: unknown[]) {
    return {
      product: { findMany: jest.fn() },
      fileUpload: { findMany: jest.fn() },
      filterDimension: { findMany: jest.fn() },
      $executeRaw: jest.fn().mockResolvedValue(0),
      $queryRaw: jest
        .fn()
        .mockResolvedValueOnce(rows)
        .mockResolvedValueOnce([
          { targets: [], brands: [], categories: [], sections: [], tenure: {} },
        ])
        .mockResolvedValue([]),
    };
  }
  function cacheWith(
    lookup: (
      keys: readonly string[],
    ) => Promise<Map<string, { id: string; score: number }[]>>,
  ) {
    return { get: jest.fn(), set: jest.fn(), getMany: jest.fn(lookup) };
  }
  const capture = (
    tx: ReturnType<typeof readTx>,
    cache: ReturnType<typeof cacheWith>,
    filters: PipelineContext['filters'] = {},
  ) =>
    captureMarketPipelinePage(
      tx as unknown as Parameters<typeof captureMarketPipelinePage>[0],
      {
        specs: [homeSpec()],
        context: { ...context(), filters },
        viewer: {},
        cache,
      },
    );
  const batchSql = (tx: ReturnType<typeof readTx>) =>
    tx.$queryRaw.mock.calls[0][0] as Prisma.Sql;

  it('runs the full source on a miss and stores the scored pool afterwards', async () => {
    const tx = readTx([row()]);
    const cache = cacheWith(async () => new Map());
    const result = await capture(tx, cache);
    expect(cache.getMany).toHaveBeenCalledTimes(1);
    expect(batchSql(tx).values).not.toContain(productId);
    expect(result.cacheWrites).toHaveLength(1);
    expect(result.cacheWrites[0].rows.map((entry) => entry.id)).toEqual([
      productId,
    ]);
    expect(result.cacheWrites[0].ttlSeconds).toBe(120);
    expect(cache.set).not.toHaveBeenCalled();
  });
  it('narrows the source query to cached IDs on a hit and never rewrites it', async () => {
    const tx = readTx([row()]);
    const cache = cacheWith(
      async (keys) =>
        new Map(keys.map((key) => [key, [{ id: productId, score: 1 }]])),
    );
    const result = await capture(tx, cache);
    expect(batchSql(tx).values).toContainEqual([productId]);
    expect(result.cacheWrites).toEqual([]);
  });
  it('treats an empty cached pool as a miss so a first product appears at once', async () => {
    const tx = readTx([row()]);
    const cache = cacheWith(
      async (keys) => new Map(keys.map((key) => [key, []])),
    );
    const result = await capture(tx, cache);
    expect(batchSql(tx).values).not.toContain(productId);
    expect(result.cacheWrites).toHaveLength(1);
  });
  it('reads normally when the cache fails or never answers', async () => {
    const failing = cacheWith(async () => {
      throw new Error('provider failure');
    });
    expect((await capture(readTx([row()]), failing)).cacheWrites).toHaveLength(
      1,
    );
    const silent = cacheWith(() => new Promise(() => undefined));
    const started = Date.now();
    expect((await capture(readTx([row()]), silent)).cacheWrites).toHaveLength(
      1,
    );
    expect(Date.now() - started).toBeLessThan(2000);
  });
  it('never consults the shared pool for a filtered request', async () => {
    const cache = cacheWith(async () => new Map());
    const result = await capture(readTx([]), cache, { onSale: true });
    expect(cache.getMany).not.toHaveBeenCalled();
    expect(result.cacheWrites).toEqual([]);
  });
});

describe('public pipeline batch stampede guard', () => {
  const row = { requestKey: 'a'.repeat(64), candidate: { id: productId } };
  it('runs one statement for concurrent identical public batches', async () => {
    let release!: (rows: unknown[]) => void;
    const read = jest.fn(
      () => new Promise<any[]>((resolve) => (release = resolve as never)),
    );
    const leader = sharePublicPipelineBatch('k1', read);
    const followers = [1, 2, 3].map(() => sharePublicPipelineBatch('k1', read));
    release([row]);
    const [first, ...rest] = await Promise.all([leader, ...followers]);
    expect(read).toHaveBeenCalledTimes(1);
    for (const copy of rest) {
      expect(copy).toEqual(first);
      expect(copy[0]).not.toBe(first[0]);
    }
  });
  it('keeps nothing once the statement settles', async () => {
    const read = jest.fn(async () => [row] as any[]);
    await sharePublicPipelineBatch('k2', read);
    await sharePublicPipelineBatch('k2', read);
    expect(read).toHaveBeenCalledTimes(2);
  });
  it('lets a follower read itself when the leader fails', async () => {
    let fail!: (error: Error) => void;
    const leaderRead = jest.fn(
      () => new Promise<any[]>((_, reject) => (fail = reject)),
    );
    const followerRead = jest.fn(async () => [row] as any[]);
    const leader = sharePublicPipelineBatch('k3', leaderRead);
    const follower = sharePublicPipelineBatch('k3', followerRead);
    fail(new Error('Request ended'));
    await expect(leader).rejects.toThrow('Request ended');
    await expect(follower).resolves.toEqual([row]);
    expect(followerRead).toHaveBeenCalledTimes(1);
  });
  it('elects one new leader when the leader fails, instead of one read per follower', async () => {
    let fail!: (error: Error) => void;
    const leaderRead = jest.fn(
      () => new Promise<any[]>((_, reject) => (fail = reject)),
    );
    let release!: (rows: unknown[]) => void;
    const followerRead = jest.fn(
      () => new Promise<any[]>((resolve) => (release = resolve as never)),
    );
    const leader = sharePublicPipelineBatch('k4', leaderRead);
    const followers = [1, 2, 3, 4].map(() =>
      sharePublicPipelineBatch('k4', followerRead),
    );
    fail(new Error('statement timeout'));
    await expect(leader).rejects.toThrow('statement timeout');
    await new Promise((resolve) => setImmediate(resolve));
    expect(followerRead).toHaveBeenCalledTimes(1);
    release([row]);
    const results = await Promise.all(followers);
    for (const result of results) expect(result).toEqual([row]);
    expect(followerRead).toHaveBeenCalledTimes(1);
  });
  it('sheds load when the re-elected leader fails too', async () => {
    const failing = () =>
      jest.fn(() => Promise.reject(new Error('database overloaded')));
    const leaderRead = failing();
    const followerRead = failing();
    const leader = sharePublicPipelineBatch('k5', leaderRead);
    const followers = [1, 2, 3].map(() =>
      sharePublicPipelineBatch('k5', followerRead),
    );
    await expect(leader).rejects.toThrow('database overloaded');
    for (const follower of followers)
      await expect(follower).rejects.toThrow('database overloaded');
    expect(followerRead).toHaveBeenCalledTimes(1);
    await sharePublicPipelineBatch('k5', async () => [row] as any[]);
  });
  it('keys batches by request identity, limit and cached ids', () => {
    const request = { limit: 61 } as PipelineSourceRequest;
    const base = publicPipelineBatchKey([{ key: 'a', request }]);
    expect(publicPipelineBatchKey([{ key: 'a', request }])).toBe(base);
    expect(
      publicPipelineBatchKey([
        { key: 'a', request: { ...request, limit: 12 } },
      ]),
    ).not.toBe(base);
    expect(
      publicPipelineBatchKey([
        { key: 'a', request: { ...request, cachedIds: [productId] } },
      ]),
    ).not.toBe(base);
    expect(publicPipelineBatchKey([{ key: 'b', request }])).not.toBe(base);
  });
});
