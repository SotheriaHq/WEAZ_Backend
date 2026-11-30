/** Facet counts stay fresh this long; afterwards the first read refreshes. */
export const MARKET_FACETS_FRESH_MS = 60_000;
/** A stale entry is served (while one refresh runs) at most this long. */
export const MARKET_FACETS_STALE_MS = 300_000;
/** Distinct filter/scope/viewer-fingerprint combinations kept per process. */
export const MARKET_FACETS_MAX_ENTRIES = 256;

export interface MarketFacetsLoad<T> {
  readonly value: T;
  /** False when the inputs changed while loading; the value is still served. */
  readonly cacheable: boolean;
}

interface Entry<T> {
  value: T;
  storedAt: number;
}

/**
 * Bounded, per-process stale-while-revalidate cache for facet counts.
 * Concurrent misses for one key share a single load, so a burst of identical
 * filter-panel opens costs one database statement. A stale hit is served at
 * once and refreshed in the background. Failures never become cached data.
 */
export class MarketFacetsCache<T> {
  private readonly entries = new Map<string, Entry<T>>();
  private readonly loading = new Map<string, Promise<MarketFacetsLoad<T>>>();

  constructor(
    private readonly now: () => number = () => Date.now(),
    private readonly onRefreshError: (error: unknown) => void = () => undefined,
  ) {}

  async read(
    key: string,
    load: () => Promise<MarketFacetsLoad<T>>,
  ): Promise<T> {
    const entry = this.entries.get(key);
    const age = entry ? this.now() - entry.storedAt : Infinity;
    if (entry && age >= 0 && age < MARKET_FACETS_FRESH_MS) {
      this.touch(key, entry);
      return entry.value;
    }
    if (entry && age >= 0 && age < MARKET_FACETS_STALE_MS) {
      this.touch(key, entry);
      this.share(key, load).catch(this.onRefreshError);
      return entry.value;
    }
    if (entry) this.entries.delete(key);
    return (await this.share(key, load)).value;
  }

  get size(): number {
    return this.entries.size;
  }

  private share(
    key: string,
    load: () => Promise<MarketFacetsLoad<T>>,
  ): Promise<MarketFacetsLoad<T>> {
    const running = this.loading.get(key);
    if (running) return running;
    const started = this.now();
    const next = (async () => {
      try {
        const result = await load();
        if (result.cacheable) this.store(key, result.value, started);
        return result;
      } finally {
        this.loading.delete(key);
      }
    })();
    this.loading.set(key, next);
    return next;
  }

  private store(key: string, value: T, storedAt: number): void {
    this.entries.delete(key);
    this.entries.set(key, { value, storedAt });
    while (this.entries.size > MARKET_FACETS_MAX_ENTRIES) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  private touch(key: string, entry: Entry<T>): void {
    this.entries.delete(key);
    this.entries.set(key, entry);
  }
}
