import { FactoryProvider } from '@nestjs/common';
import { getQueueToken } from '@nestjs/bullmq';
import { Prisma, PrismaClient } from '@prisma/client';
import { Queue } from 'bullmq';
import { SEARCH_QUEUE } from '../../queue/queue.constants';
import { createMarketCatalogScope } from './market-catalog-scope';
import { MarketFacetsResponse, readMarketFacets } from './market-facets';
import {
  MarketFacetVocabulary,
  marketFacetVocabularySql,
} from './market-facets.sql';

export const MARKET_DEFAULT_FACETS_KEY = 'mkt:facets:default:v1';
export const MARKET_DEFAULT_FACETS_MAX_AGE_MS = 15 * 60_000;
export const MARKET_DEFAULT_FACETS_MAX_BYTES = 512 * 1024;
export const MARKET_DEFAULT_FACETS_READ_TIMEOUT_MS = 50;
export const MARKET_DEFAULT_FACETS_WRITE_TIMEOUT_MS = 1_000;
export const MARKET_DEFAULT_FACETS_OPEN_MS = 30_000;
export const MARKET_DEFAULT_FACETS_STATEMENT_MS = 20_000;
const CLOCK_SKEW_MS = 60_000;
export const MARKET_FACET_VOCABULARY_KEY = 'mkt:facets:vocabulary:v1';
export const MARKET_FACET_VOCABULARY_MAX_TOKENS = 4_000;
const MARKET_FACET_TOKEN_MAX_LENGTH = 120;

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

const tokenList = (value: unknown): readonly string[] | null =>
  Array.isArray(value) &&
  value.length <= MARKET_FACET_VOCABULARY_MAX_TOKENS &&
  value.every(
    (token) =>
      typeof token === 'string' &&
      token.length > 0 &&
      token.length <= MARKET_FACET_TOKEN_MAX_LENGTH,
  )
    ? (value as string[])
    : null;

export function parseStoredFacetVocabulary(
  raw: unknown,
  now: number,
): MarketFacetVocabulary | null {
  if (typeof raw !== 'string' || raw.length > MARKET_DEFAULT_FACETS_MAX_BYTES)
    return null;
  let parsed: {
    v?: unknown;
    asOf?: unknown;
    sizes?: unknown;
    colors?: unknown;
  } | null;
  try {
    parsed = JSON.parse(raw) as typeof parsed;
  } catch {
    return null;
  }
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    parsed.v !== 1 ||
    typeof parsed.asOf !== 'number' ||
    !Number.isFinite(parsed.asOf)
  )
    return null;
  const age = now - parsed.asOf;
  if (age < -CLOCK_SKEW_MS || age > MARKET_DEFAULT_FACETS_MAX_AGE_MS)
    return null;
  const sizes = tokenList(parsed.sizes);
  const colors = tokenList(parsed.colors);
  return sizes && colors ? { sizes, colors } : null;
}

export class MarketDefaultFacetsStore {
  private openUntil = 0;

  constructor(
    private readonly client: MarketDefaultFacetsClient,
    private readonly now: () => number = () => Date.now(),
  ) {}

  async read(): Promise<MarketFacetsResponse | null> {
    return this.readKey(MARKET_DEFAULT_FACETS_KEY, parseStoredDefaultFacets);
  }

  async readVocabulary(): Promise<MarketFacetVocabulary | null> {
    return this.readKey(
      MARKET_FACET_VOCABULARY_KEY,
      parseStoredFacetVocabulary,
    );
  }

  async write(value: MarketFacetsResponse, asOf: Date): Promise<number> {
    const stored: StoredDefaultFacets = { v: 1, asOf: asOf.getTime(), value };
    return this.writeKey(MARKET_DEFAULT_FACETS_KEY, JSON.stringify(stored));
  }

  async writeVocabulary(
    vocabulary: MarketFacetVocabulary,
    asOf: Date,
  ): Promise<number> {
    if (!tokenList(vocabulary.sizes) || !tokenList(vocabulary.colors))
      throw new RangeError('Facet vocabulary exceeds the stored limits');
    return this.writeKey(
      MARKET_FACET_VOCABULARY_KEY,
      JSON.stringify({
        v: 1,
        asOf: asOf.getTime(),
        sizes: vocabulary.sizes,
        colors: vocabulary.colors,
      }),
    );
  }

  private async readKey<T>(
    key: string,
    parse: (raw: unknown, now: number) => T | null,
  ): Promise<T | null> {
    if (this.now() < this.openUntil) return null;
    try {
      const raw = await withTimeout(
        this.client.get(key),
        MARKET_DEFAULT_FACETS_READ_TIMEOUT_MS,
      );
      return parse(raw, this.now());
    } catch {
      this.openUntil = this.now() + MARKET_DEFAULT_FACETS_OPEN_MS;
      return null;
    }
  }

  private async writeKey(key: string, raw: string): Promise<number> {
    if (raw.length > MARKET_DEFAULT_FACETS_MAX_BYTES)
      throw new RangeError('Stored facet value exceeds the size limit');
    await withTimeout(
      this.client.set(key, raw, MARKET_DEFAULT_FACETS_MAX_AGE_MS),
      MARKET_DEFAULT_FACETS_WRITE_TIMEOUT_MS,
    );
    return raw.length;
  }
}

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

export async function computeDefaultMarketFacets(
  prisma: Pick<PrismaClient, '$transaction'>,
): Promise<{
  value: MarketFacetsResponse;
  vocabulary: MarketFacetVocabulary;
  asOf: Date;
}> {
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
      const lists = await tx.$queryRaw<
        Array<{ kind: string; values: string[] }>
      >(marketFacetVocabularySql(row.asOf));
      const list = (kind: string) => {
        const found = lists.find((entry) => entry.kind === kind)?.values;
        if (!Array.isArray(found))
          throw new Error('Facet vocabulary unavailable');
        return found;
      };
      return {
        value,
        vocabulary: { sizes: list('sizes'), colors: list('colors') },
        asOf: row.asOf,
      };
    },
    { maxWait: 2_000, timeout: MARKET_DEFAULT_FACETS_STATEMENT_MS + 5_000 },
  );
}
