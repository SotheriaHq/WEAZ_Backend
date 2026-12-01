import {
  MARKET_DEFAULT_FACETS_KEY,
  MARKET_DEFAULT_FACETS_MAX_AGE_MS,
  MARKET_DEFAULT_FACETS_MAX_BYTES,
  MARKET_DEFAULT_FACETS_OPEN_MS,
  MARKET_DEFAULT_FACETS_READ_TIMEOUT_MS,
  MARKET_FACET_VOCABULARY_KEY,
  MARKET_FACET_VOCABULARY_MAX_TOKENS,
  MarketDefaultFacetsStore,
  computeDefaultMarketFacets,
  parseStoredDefaultFacets,
  parseStoredFacetVocabulary,
} from './market-default-facets';
import { readMarketFacets } from './market-facets';

jest.mock('./market-facets', () => ({ readMarketFacets: jest.fn() }));

const now = Date.parse('2026-11-30T12:00:00.000Z');
const value = { colors: [] };
const raw = (asOf: number, extra: object = {}) =>
  JSON.stringify({ v: 1, asOf, value, ...extra });

describe('stored default facet counts', () => {
  it('accepts a fresh value', () => {
    expect(parseStoredDefaultFacets(raw(now - 60_000), now)).toEqual(value);
  });
  it.each([
    ['missing', null],
    ['not JSON', '{'],
    ['wrong version', raw(now, { v: 2 })],
    ['array value', JSON.stringify({ v: 1, asOf: now, value: [] })],
    ['no clock', JSON.stringify({ v: 1, value })],
    ['too old', raw(now - MARKET_DEFAULT_FACETS_MAX_AGE_MS - 1)],
    ['from the future', raw(now + 5 * 60_000)],
    ['oversized', 'x'.repeat(MARKET_DEFAULT_FACETS_MAX_BYTES + 1)],
  ])('rejects a %s value', (_, input) => {
    expect(parseStoredDefaultFacets(input, now)).toBeNull();
  });
});

describe('MarketDefaultFacetsStore', () => {
  afterEach(() => jest.useRealTimers());

  it('reads the single bounded key', async () => {
    const get = jest.fn().mockResolvedValue(raw(now));
    const store = new MarketDefaultFacetsStore(
      { get, set: jest.fn() },
      () => now,
    );
    await expect(store.read()).resolves.toEqual(value);
    expect(get).toHaveBeenCalledWith(MARKET_DEFAULT_FACETS_KEY);
  });

  it('falls back after a slow read and skips Redis while open', async () => {
    jest.useFakeTimers();
    let clock = now;
    const get = jest.fn(() => new Promise<string>(() => undefined));
    const store = new MarketDefaultFacetsStore(
      { get, set: jest.fn() },
      () => clock,
    );
    const pending = store.read();
    await jest.advanceTimersByTimeAsync(MARKET_DEFAULT_FACETS_READ_TIMEOUT_MS);
    await expect(pending).resolves.toBeNull();
    await expect(store.read()).resolves.toBeNull();
    expect(get).toHaveBeenCalledTimes(1);
    clock += MARKET_DEFAULT_FACETS_OPEN_MS;
    get.mockReturnValueOnce(Promise.resolve(raw(clock)));
    await expect(store.read()).resolves.toEqual(value);
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('never throws when Redis fails', async () => {
    const get = jest.fn().mockRejectedValue(new Error('down'));
    const store = new MarketDefaultFacetsStore(
      { get, set: jest.fn() },
      () => now,
    );
    await expect(store.read()).resolves.toBeNull();
  });

  it('writes with an expiry and returns the stored size', async () => {
    const set = jest.fn().mockResolvedValue('OK');
    const store = new MarketDefaultFacetsStore(
      { get: jest.fn(), set },
      () => now,
    );
    const bytes = await store.write(value, new Date(now));
    expect(set).toHaveBeenCalledWith(
      MARKET_DEFAULT_FACETS_KEY,
      raw(now),
      MARKET_DEFAULT_FACETS_MAX_AGE_MS,
    );
    expect(bytes).toBe(raw(now).length);
  });

  it('refuses to store counts over the size limit', async () => {
    const set = jest.fn();
    const store = new MarketDefaultFacetsStore(
      { get: jest.fn(), set },
      () => now,
    );
    const huge = {
      colors: [
        {
          value: 'x'.repeat(MARKET_DEFAULT_FACETS_MAX_BYTES),
          label: 'x',
          count: 1,
          disabled: false,
        },
      ],
    };
    await expect(store.write(huge, new Date(now))).rejects.toThrow(RangeError);
    expect(set).not.toHaveBeenCalled();
  });
});

describe('stored facet vocabularies', () => {
  const vocabulary = { sizes: ['l', 'm'], colors: ['red'] };
  const stored = (asOf: number, extra: object = {}) =>
    JSON.stringify({ v: 1, asOf, ...vocabulary, ...extra });

  it('accepts fresh, bounded token lists', () => {
    expect(parseStoredFacetVocabulary(stored(now - 60_000), now)).toEqual(
      vocabulary,
    );
  });
  it.each([
    ['missing', null],
    ['not JSON', '{'],
    ['wrong version', stored(now, { v: 2 })],
    ['too old', stored(now - MARKET_DEFAULT_FACETS_MAX_AGE_MS - 1)],
    ['from the future', stored(now + 5 * 60_000)],
    ['missing sizes', stored(now, { sizes: undefined })],
    ['non-string token', stored(now, { colors: ['red', 1] })],
    ['empty token', stored(now, { colors: [''] })],
    ['long token', stored(now, { sizes: ['x'.repeat(121)] })],
    [
      'too many tokens',
      stored(now, {
        sizes: Array.from(
          { length: MARKET_FACET_VOCABULARY_MAX_TOKENS + 1 },
          (_, i) => `s${i}`,
        ),
      }),
    ],
  ])('rejects a %s value', (_, input) => {
    expect(parseStoredFacetVocabulary(input, now)).toBeNull();
  });

  it('reads and writes its own key with the same expiry', async () => {
    const set = jest.fn().mockResolvedValue('OK');
    const get = jest.fn().mockResolvedValue(stored(now));
    const store = new MarketDefaultFacetsStore({ get, set }, () => now);
    await expect(store.readVocabulary()).resolves.toEqual(vocabulary);
    expect(get).toHaveBeenCalledWith(MARKET_FACET_VOCABULARY_KEY);
    const bytes = await store.writeVocabulary(vocabulary, new Date(now));
    expect(set).toHaveBeenCalledWith(
      MARKET_FACET_VOCABULARY_KEY,
      stored(now),
      MARKET_DEFAULT_FACETS_MAX_AGE_MS,
    );
    expect(bytes).toBe(stored(now).length);
  });

  it('never stores a vocabulary the reader would reject', async () => {
    const set = jest.fn();
    const store = new MarketDefaultFacetsStore(
      { get: jest.fn(), set },
      () => now,
    );
    await expect(
      store.writeVocabulary({ sizes: [''], colors: [] }, new Date(now)),
    ).rejects.toThrow(RangeError);
    expect(set).not.toHaveBeenCalled();
  });

  it('shares the default counts circuit when Redis fails', async () => {
    const get = jest.fn().mockRejectedValue(new Error('down'));
    const store = new MarketDefaultFacetsStore(
      { get, set: jest.fn() },
      () => now,
    );
    await expect(store.readVocabulary()).resolves.toBeNull();
    await expect(store.read()).resolves.toBeNull();
    expect(get).toHaveBeenCalledTimes(1);
  });
});

describe('computeDefaultMarketFacets', () => {
  const asOf = new Date(now);
  const transaction = (lists: unknown[]) => {
    const queryRaw = jest
      .fn()
      .mockResolvedValueOnce([{ asOf }])
      .mockResolvedValueOnce(lists);
    const tx = { $executeRawUnsafe: jest.fn(), $queryRaw: queryRaw };
    return {
      queryRaw,
      prisma: {
        $transaction: jest.fn((work: (client: unknown) => unknown) => work(tx)),
      },
    };
  };

  it('returns the counts and vocabularies from one snapshot', async () => {
    jest.mocked(readMarketFacets).mockResolvedValue(value);
    const { prisma, queryRaw } = transaction([
      { kind: 'sizes', values: ['m'] },
      { kind: 'colors', values: ['red'] },
    ]);
    await expect(computeDefaultMarketFacets(prisma as never)).resolves.toEqual({
      value,
      vocabulary: { sizes: ['m'], colors: ['red'] },
      asOf,
    });
    expect(queryRaw).toHaveBeenCalledTimes(2);
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
  });

  it('fails the refresh when a vocabulary list is missing', async () => {
    jest.mocked(readMarketFacets).mockResolvedValue(value);
    const { prisma } = transaction([{ kind: 'sizes', values: ['m'] }]);
    await expect(computeDefaultMarketFacets(prisma as never)).rejects.toThrow(
      'Facet vocabulary unavailable',
    );
  });
});
