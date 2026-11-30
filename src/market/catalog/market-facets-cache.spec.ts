import {
  MARKET_FACETS_FRESH_MS,
  MARKET_FACETS_MAX_ENTRIES,
  MARKET_FACETS_STALE_MS,
  MarketFacetsCache,
} from './market-facets-cache';

describe('MarketFacetsCache', () => {
  let clock = 0;
  const now = () => clock;
  beforeEach(() => {
    clock = 1_000_000;
  });

  it('shares one load between concurrent misses for the same key', async () => {
    const cache = new MarketFacetsCache<number>(now);
    let release!: (value: { value: number; cacheable: boolean }) => void;
    const load = jest.fn(
      () =>
        new Promise<{ value: number; cacheable: boolean }>((resolve) => {
          release = resolve;
        }),
    );
    const reads = Array.from({ length: 20 }, () => cache.read('k', load));
    release({ value: 7, cacheable: true });
    await expect(Promise.all(reads)).resolves.toEqual(Array(20).fill(7));
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('serves a fresh entry without loading', async () => {
    const cache = new MarketFacetsCache<number>(now);
    await cache.read('k', async () => ({ value: 1, cacheable: true }));
    clock += MARKET_FACETS_FRESH_MS - 1;
    const load = jest.fn(async () => ({ value: 2, cacheable: true }));
    await expect(cache.read('k', load)).resolves.toBe(1);
    expect(load).not.toHaveBeenCalled();
  });

  it('serves a stale entry at once and refreshes it in the background', async () => {
    const cache = new MarketFacetsCache<number>(now);
    await cache.read('k', async () => ({ value: 1, cacheable: true }));
    clock += MARKET_FACETS_FRESH_MS;
    const load = jest.fn(async () => ({ value: 2, cacheable: true }));
    await expect(cache.read('k', load)).resolves.toBe(1);
    await new Promise((resolve) => setImmediate(resolve));
    expect(load).toHaveBeenCalledTimes(1);
    await expect(cache.read('k', load)).resolves.toBe(2);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('never serves an entry older than the stale limit', async () => {
    const cache = new MarketFacetsCache<number>(now);
    await cache.read('k', async () => ({ value: 1, cacheable: true }));
    clock += MARKET_FACETS_STALE_MS;
    await expect(
      cache.read('k', async () => ({ value: 2, cacheable: true })),
    ).resolves.toBe(2);
  });

  it('returns but does not store an uncacheable load', async () => {
    const cache = new MarketFacetsCache<number>(now);
    await expect(
      cache.read('k', async () => ({ value: 1, cacheable: false })),
    ).resolves.toBe(1);
    expect(cache.size).toBe(0);
  });

  it('propagates a failed miss and caches nothing', async () => {
    const cache = new MarketFacetsCache<number>(now);
    const error = new Error('Unavailable');
    await expect(
      cache.read('k', async () => {
        throw error;
      }),
    ).rejects.toBe(error);
    expect(cache.size).toBe(0);
    await expect(
      cache.read('k', async () => ({ value: 3, cacheable: true })),
    ).resolves.toBe(3);
  });

  it('keeps serving the stale entry when its background refresh fails', async () => {
    const failures: unknown[] = [];
    const cache = new MarketFacetsCache<number>(now, (error) =>
      failures.push(error),
    );
    await cache.read('k', async () => ({ value: 1, cacheable: true }));
    clock += MARKET_FACETS_FRESH_MS;
    await expect(
      cache.read('k', async () => {
        throw new Error('Unavailable');
      }),
    ).resolves.toBe(1);
    await new Promise((resolve) => setImmediate(resolve));
    expect(failures).toHaveLength(1);
    await expect(
      cache.read('k', async () => ({ value: 2, cacheable: true })),
    ).resolves.toBe(1);
  });

  it('is bounded and evicts the least recently used key', async () => {
    const cache = new MarketFacetsCache<number>(now);
    for (let index = 0; index <= MARKET_FACETS_MAX_ENTRIES; index++)
      await cache.read(`k${index}`, async () => ({
        value: index,
        cacheable: true,
      }));
    expect(cache.size).toBe(MARKET_FACETS_MAX_ENTRIES);
    const load = jest.fn(async () => ({ value: -1, cacheable: true }));
    await expect(cache.read('k0', load)).resolves.toBe(-1);
    expect(load).toHaveBeenCalledTimes(1);
  });
});
