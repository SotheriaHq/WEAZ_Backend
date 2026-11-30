import { FactoryProvider } from '@nestjs/common';
import { getQueueToken } from '@nestjs/bullmq';
import { Prisma, PrismaClient } from '@prisma/client';
import { Queue } from 'bullmq';
import { SEARCH_QUEUE } from '../../queue/queue.constants';
import { createMarketCatalogScope } from './market-catalog-scope';
import { MarketFacetsResponse, readMarketFacets } from './market-facets';

/**
 * Default facet counts (no filters, no trusted scope, no hides) are the one
 * filter-panel read every visitor makes, and on a large catalogue the cold
 * statement outgrows the API's 1.5 s statement budget. The worker computes
 * them on the existing 10-minute price sweep and keeps one bounded Redis
 * value; an API miss for the default key reads it instead of the database.
 */
export const MARKET_DEFAULT_FACETS_KEY = 'mkt:facets:default:v1';
/** One missed sweep is tolerated; older counts fall back to a live read. */
export const MARKET_DEFAULT_FACETS_MAX_AGE_MS = 15 * 60_000;
export const MARKET_DEFAULT_FACETS_MAX_BYTES = 512 * 1024;
export const MARKET_DEFAULT_FACETS_READ_TIMEOUT_MS = 50;
export const MARKET_DEFAULT_FACETS_WRITE_TIMEOUT_MS = 1_000;
/** After a Redis failure the API skips the store this long (live reads only). */
export const MARKET_DEFAULT_FACETS_OPEN_MS = 30_000;
/** Worker statement budget; the API's own limit stays 1.5 s. */
export const MARKET_DEFAULT_FACETS_STATEMENT_MS = 20_000;
const CLOCK_SKEW_MS = 60_000;

export const MARKET_DEFAULT_FACETS_STORE = Symbol(
  'MARKET_DEFAULT_FACETS_STORE',
);

export interface MarketDefaultFacetsClient {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlMs: number): Promise<unknown>;
}

interface StoredDefaultFacets {
  readonly v: 1;
  readonly asOf: number;
  readonly value: MarketFacetsResponse;
}

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error('Default facets store timed out')),
      ms,
    );
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

/** Null for anything missing, malformed, oversized or older than the limit. */
export function parseStoredDefaultFacets(
  raw: unknown,
  now: number,
): MarketFacetsResponse | null {
  if (typeof raw !== 'string' || raw.length > MARKET_DEFAULT_FACETS_MAX_BYTES)
    return null;
  let parsed: Partial<StoredDefaultFacets> | null;
  try {
    parsed = JSON.parse(raw) as Partial<StoredDefaultFacets> | null;
  } catch {
    return null;
  }
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    parsed.v !== 1 ||
    typeof parsed.asOf !== 'number' ||
    !Number.isFinite(parsed.asOf) ||
    !parsed.value ||
    typeof parsed.value !== 'object' ||
    Array.isArray(parsed.value)
  )
    return null;
  const age = now - parsed.asOf;
  if (age < -CLOCK_SKEW_MS || age > MARKET_DEFAULT_FACETS_MAX_AGE_MS)
    return null;
  return parsed.value;
}

export class MarketDefaultFacetsStore {
  private openUntil = 0;

  constructor(
    private readonly client: MarketDefaultFacetsClient,
    private readonly now: () => number = () => Date.now(),
  ) {}

  /** Never throws: a slow or failed Redis means a live database read. */
  async read(): Promise<MarketFacetsResponse | null> {
    if (this.now() < this.openUntil) return null;
    try {
      const raw = await withTimeout(
        this.client.get(MARKET_DEFAULT_FACETS_KEY),
        MARKET_DEFAULT_FACETS_READ_TIMEOUT_MS,
      );
      return parseStoredDefaultFacets(raw, this.now());
    } catch {
      this.openUntil = this.now() + MARKET_DEFAULT_FACETS_OPEN_MS;
      return null;
    }
  }

  async write(value: MarketFacetsResponse, asOf: Date): Promise<number> {
    const stored: StoredDefaultFacets = { v: 1, asOf: asOf.getTime(), value };
    const raw = JSON.stringify(stored);
    if (raw.length > MARKET_DEFAULT_FACETS_MAX_BYTES)
      throw new RangeError('Default facet counts exceed the stored size limit');
    await withTimeout(
      this.client.set(
        MARKET_DEFAULT_FACETS_KEY,
        raw,
        MARKET_DEFAULT_FACETS_MAX_AGE_MS,
      ),
      MARKET_DEFAULT_FACETS_WRITE_TIMEOUT_MS,
    );
    return raw.length;
  }
}

/** Reuses the existing search-queue Redis connection in both the API and the
 * worker; no extra client or connection loop is introduced. */
export function createMarketDefaultFacetsStore(
  queue: Pick<Queue, 'client'>,
): MarketDefaultFacetsStore {
  return new MarketDefaultFacetsStore({
    get: async (key) => (await queue.client).get(key),
    set: async (key, value, ttlMs) =>
      (await queue.client).set(key, value, 'PX', ttlMs),
  });
}

export const marketDefaultFacetsStoreProvider: FactoryProvider<MarketDefaultFacetsStore> =
  {
    provide: MARKET_DEFAULT_FACETS_STORE,
    inject: [getQueueToken(SEARCH_QUEUE)],
    useFactory: createMarketDefaultFacetsStore,
  };

/** Worker only: one bounded, read-only, repeatable-read transaction. */
export async function computeDefaultMarketFacets(
  prisma: Pick<PrismaClient, '$transaction'>,
): Promise<{ value: MarketFacetsResponse; asOf: Date }> {
  return prisma.$transaction(
    async (tx) => {
      await tx.$executeRawUnsafe(
        'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY;' +
          `SET LOCAL statement_timeout=${MARKET_DEFAULT_FACETS_STATEMENT_MS};SET LOCAL lock_timeout=250`,
      );
      const [row] = await tx.$queryRaw<Array<{ asOf: Date }>>(
        Prisma.sql`SELECT date_trunc('milliseconds',statement_timestamp()) AS "asOf"`,
      );
      if (!(row?.asOf instanceof Date) || !Number.isFinite(row.asOf.getTime()))
        throw new Error('Default facets clock unavailable');
      const value = await readMarketFacets(tx, {
        filters: {},
        now: row.asOf,
        scope: createMarketCatalogScope({
          key: 'catalog',
          version: '1',
          viewer: {},
        }),
      });
      return { value, asOf: row.asOf };
    },
    { maxWait: 2_000, timeout: MARKET_DEFAULT_FACETS_STATEMENT_MS + 5_000 },
  );
}
