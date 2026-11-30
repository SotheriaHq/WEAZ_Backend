import {
  MARKET_DEFAULT_FACETS_KEY,
  MARKET_DEFAULT_FACETS_MAX_AGE_MS,
  MARKET_DEFAULT_FACETS_MAX_BYTES,
  MARKET_DEFAULT_FACETS_OPEN_MS,
  MARKET_DEFAULT_FACETS_READ_TIMEOUT_MS,
  MarketDefaultFacetsStore,
  parseStoredDefaultFacets,
} from './market-default-facets';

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
