import { Prisma } from '@prisma/client';
import { BadRequestException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import {
  CapturedMarketCard,
  hydrateMarketCatalogCards,
} from '../catalog/market-catalog-cards';
import { captureMarketCatalogCardsBatched as captureMarketCatalogCards } from '../catalog/market-catalog-card-batch';
import {
  MarketCatalogViewer,
  marketCatalogOwnerSql,
  createMarketCatalogScope,
} from '../catalog/market-catalog-scope';
import {
  encodeMarketFilters,
  marketFilterHash,
  CanonicalMarketFilters,
} from '../catalog/market-filters';
import {
  marketCatalogProductFiltersSql,
  marketProductFiltersSql,
} from '../catalog/market-filter.sql';
import {
  isUnfilteredMarketRead,
  marketPlan,
  marketPlanIf,
} from '../catalog/market-read-plans';
import { pipelineTrendRatioSql } from './market-pipeline.trend';
import {
  MARKET_FEATURE_PARAMETERS,
  parseMarketSnapshotReadSummary,
} from '../intelligence/market-intelligence.contracts';
import {
  pipelineBatchSourcesSql,
  PipelineDatabaseRow,
} from './market-pipeline.database.sql';
import {
  parsePipelineSpec,
  validatePipelineGraph,
} from './market-pipeline.schema';
import {
  defaultPipelineFallbacks,
  pipelineSource,
  pipelineUnavailableReason,
  resolvePipelineFallback,
} from './market-pipeline.sources';
import { scorePipelineCandidates } from './market-pipeline.ranking';
import {
  MarketPipelineComposer,
  PIPELINE_CAPTURE_LIMIT,
  pipelineSuppressionMode,
} from './market-pipeline.composer';
import {
  PIPELINE_CACHE_MAX_BATCH,
  PipelineCachedCandidate,
  PipelineCandidateCache,
  pipelineCacheKey,
} from './market-pipeline.cache';
import {
  PipelineContext,
  PipelineEpoch,
  PipelineHydrated,
  PipelinePorts,
  PipelineSourceRequest,
  PipelineSpec,
} from './market-pipeline.types';

type ReadTx = Pick<
  Prisma.TransactionClient,
  '$queryRaw' | 'product' | 'fileUpload' | '$executeRaw' | 'filterDimension'
>;
export interface CapturedPipelinePage {
  readonly viewer: MarketCatalogViewer;
  readonly context: PipelineContext;
  readonly specs: readonly PipelineSpec[];
  readonly rows: readonly PipelineDatabaseRow[];
  readonly products: readonly CapturedMarketCard[];
  readonly requests: readonly {
    key: string;
    request: PipelineSourceRequest;
    spec: PipelineSpec;
  }[];
  readonly captureIds: ReadonlySet<string>;
  /** Shared candidate pools to store after the read transaction (cache misses only). */
  readonly cacheWrites: readonly PipelineCacheWrite[];
}
export interface PipelineCacheWrite {
  readonly key: string;
  readonly rows: readonly PipelineCachedCandidate[];
  readonly ttlSeconds: number;
}
/** Redis lookups never hold the read transaction longer than this. */
export const PIPELINE_CACHE_WAIT_MS = 30;

/** Bounded, failure-tolerant read: a slow or broken cache is an ordinary miss. */
async function readPipelineCandidateCache(
  cache: PipelineCandidateCache,
  keys: readonly string[],
  signal: AbortSignal | undefined,
): Promise<ReadonlyMap<string, readonly PipelineCachedCandidate[]>> {
  if (!keys.length || signal?.aborted) return new Map();
  const lookup = cache.getMany(keys);
  // The adapter keeps admission until its command settles; a late rejection
  // after this wait expires must not surface as an unhandled rejection.
  lookup.catch(() => undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      lookup,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error('Candidate cache wait expired')),
          PIPELINE_CACHE_WAIT_MS,
        );
      }),
    ]);
  } catch {
    return new Map();
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** In-memory source reads over one capture; shared by planning and rendering. */
function capturedRetrieve(
  requests: CapturedPipelinePage['requests'],
  rows: readonly PipelineDatabaseRow[],
  asOf: Date,
): PipelinePorts['retrieve'] {
  return async (request) => {
    if (request.signal.aborted || request.asOf.getTime() !== asOf.getTime())
      throw new Error('Request context ended');
    const key = pipelineRequestKey(request);
    if (!requests.some((entry) => entry.key === key))
      throw new Error('Uncaptured source');
    const cached = request.cachedIds ? new Set(request.cachedIds) : null;
    return rows
      .filter(
        (row) =>
          row.requestKey === key && (!cached || cached.has(row.candidate.id)),
      )
      .map((row) => row.candidate)
      .slice(0, request.limit);
  };
}
/**
 * Public-pool source batches ignore the viewer (productScope reads `{}`), so
 * identical concurrent batches can share one statement. When a shared pool in
 * the candidate cache expires, every concurrent HOME request would otherwise
 * run the same full cold batch at once. Each viewer's CURRENT suppression is
 * still enforced later by currentPipelineSourcesSql; nothing is kept after the
 * statement settles, so this is a stampede guard, not a cache.
 */
const publicPipelineBatches = new Map<
  string,
  Promise<readonly PipelineDatabaseRow[]>
>();

export function publicPipelineBatchKey(
  requests: readonly {
    readonly key: string;
    readonly request: PipelineSourceRequest;
  }[],
): string {
  return createHash('sha256')
    .update(
      JSON.stringify(
        requests.map(({ key, request }) => [
          key,
          request.limit,
          request.cachedIds ?? null,
        ]),
      ),
    )
    .digest('hex');
}

export async function sharePublicPipelineBatch(
  key: string,
  read: () => Promise<PipelineDatabaseRow[]>,
  reelected = false,
): Promise<PipelineDatabaseRow[]> {
  const running = publicPipelineBatches.get(key);
  if (running) {
    try {
      // Followers get their own copy; rows are never shared by reference.
      return structuredClone([...(await running)]);
    } catch (error) {
      // The leader's request ended or timed out. Its entry is already gone
      // (the settle handler runs before any follower resumes), so the first
      // follower back becomes the new leader and the rest share its read:
      // one statement, not one per follower, when the database is already
      // slow. If that leader fails too, shed the load instead of stampeding.
      if (reelected) throw error;
      return sharePublicPipelineBatch(key, read, true);
    }
  }
  const next = read();
  publicPipelineBatches.set(key, next);
  next
    .finally(() => {
      if (publicPipelineBatches.get(key) === next)
        publicPipelineBatches.delete(key);
    })
    .catch(() => undefined);
  return next;
}

export function pipelineRequestKey(request: PipelineSourceRequest): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        source: request.source,
        filters: marketFilterHash(request.filters),
        fixed: request.fixedFilterLayers.map(marketFilterHash),
        epoch: request.epoch?.id ?? null,
        mode: request.suppressionMode ?? 'viewer',
        // Section identity is required by the final CURRENT suppression gate.
        // Shared SQL pools must not merge two separately hideable sections.
        section: request.sectionKey,
      }),
    )
    .digest('hex');
}

/** Capture the clock and immutable evidence in the enclosing bounded read-only RR transaction. */
export async function readPipelineEpochContext(
  tx: Pick<Prisma.TransactionClient, '$queryRaw'>,
  probe?: {
    readonly filters: CanonicalMarketFilters;
    readonly viewer: MarketCatalogViewer;
  },
): Promise<{
  asOf: Date;
  epoch: PipelineEpoch | null;
  eligibleProductCount?: number;
}> {
  const clocks = await tx.$queryRaw<
    Array<{ asOf: Date; isolation: string; readOnly: string }>
  >`SELECT date_trunc('milliseconds',statement_timestamp()) AS "asOf",current_setting('transaction_isolation') AS isolation,current_setting('transaction_read_only') AS "readOnly"`;
  const capturedClock = clocks[0];
  if (
    !capturedClock ||
    capturedClock.isolation !== 'repeatable read' ||
    capturedClock.readOnly !== 'on' ||
    !(capturedClock.asOf instanceof Date) ||
    !Number.isFinite(capturedClock.asOf.getTime())
  )
    throw new Error('Catalogue read context is required');
  const now = Prisma.sql`clock."asOf"`;
  const rows = await tx.$queryRaw<
    Array<{
      asOf: Date;
      isolation: string;
      readOnly: string;
      epoch:
        | (Omit<PipelineEpoch, 'complete'> & {
            generation: string;
            rowCount: number;
          })
        | null;
      readSummary: string | null;
      eligibleProductCount?: number;
    }>
  >(
    marketPlanIf(
      !probe || isUnfilteredMarketRead(probe.filters),
      'page-epoch',
      Prisma.sql`
    WITH clock AS MATERIALIZED(SELECT ${capturedClock.asOf.toISOString()}::timestamptz AS "asOf",current_setting('transaction_isolation') AS isolation,current_setting('transaction_read_only') AS "readOnly"),
    epoch AS (SELECT jsonb_build_object('id',e.id,'generation',e.generation::text,'rowCount',e."rowCount",'epochStart',e."epochStart",'epochEnd',e."epochEnd",'sourceAsOf',e."sourceAsOf",'acceptUntil',e."acceptUntil",
      'featureSchemaVersion',e."featureSchemaVersion",'policyVersion',e."policyVersion",'stateKey',e."stateKey",'status',e.status,
      'intentProductCount',stats.intent_count) AS epoch
    FROM market_feature_state state JOIN market_feature_epochs e ON e.id=state."currentEpochId" AND e."stateKey"=state.key CROSS JOIN clock
    JOIN LATERAL(SELECT count(*)::int AS intent_count FROM (
      SELECT f."productId" FROM market_item_feature_snapshots f JOIN LATERAL(SELECT p.* FROM "Product" p WHERE p."_id"=f."productId" LIMIT 1) p ON true
      WHERE f."epochId"=e.id AND f."sourceFeatureSchemaVersion"=1 AND f."sourcePolicyVersion"=1 AND f."sourceAsOf"<=e."sourceAsOf"
        AND f."sourceAsOf">${now}-interval '2 hours' AND f."decayedPopularity">0 AND f."decayedPopularity"<'Infinity'::float8
        AND f.coverage->'decayedPopularity'->>'completeness'='COMPLETE'
        AND (f.coverage->'decayedPopularity'->>'requiredWindowEnd')::timestamptz=f."sourceAsOf"
        AND (f.coverage->'decayedPopularity'->>'requiredWindowStart')::timestamptz<=f."sourceAsOf"-interval '28 days'
        AND ${marketProductFiltersSql([{}], capturedClock.asOf)} ORDER BY f."decayedPopularity" DESC,f."productId" LIMIT 8) positive) stats ON true
    WHERE state.key='market.features.v1.r1' AND e.status='READY' AND e."featureSchemaVersion"=1 AND e."policyVersion"=1
      AND e.parameters=${JSON.stringify(MARKET_FEATURE_PARAMETERS)}::jsonb
      AND e."readyAt"<=${now} AND e."epochStart"<=${now}
      AND e."sourceAsOf" BETWEEN ${now}-interval '2 hours' AND ${now} AND e."acceptUntil">${now} LIMIT 1)
    SELECT clock.*,(SELECT epoch FROM epoch LIMIT 1) AS epoch,(SELECT value FROM system_config WHERE key='market.features.snapshot') AS "readSummary"
      ${probe ? Prisma.sql`,(SELECT count(*)::int FROM(SELECT 1 FROM "Product" p WHERE ${marketCatalogProductFiltersSql([probe.filters], capturedClock.asOf, 'p', createMarketCatalogScope({ key: 'pipeline', version: '1', viewer: probe.viewer }))} LIMIT 8) bounded) AS "eligibleProductCount"` : Prisma.empty}
      FROM clock`,
    ),
  );
  const clock = rows[0];
  if (
    !clock ||
    clock.isolation !== 'repeatable read' ||
    clock.readOnly !== 'on' ||
    !(clock.asOf instanceof Date) ||
    !Number.isFinite(clock.asOf.getTime())
  )
    throw new Error('Catalogue read context is required');
  if (
    probe &&
    (!Number.isSafeInteger(clock.eligibleProductCount) ||
      clock.eligibleProductCount! < 0 ||
      clock.eligibleProductCount! > 8)
  )
    throw new Error('Catalogue size proof unavailable');
  let summary: unknown = null;
  try {
    summary = clock.readSummary ? JSON.parse(clock.readSummary) : null;
  } catch {}
  const rawEpoch = clock.epoch;
  const verified = rawEpoch
    ? parseMarketSnapshotReadSummary(
        summary && typeof summary === 'object' && 'readSummary' in summary
          ? summary.readSummary
          : null,
        {
          epochId: rawEpoch.id,
          generation: rawEpoch.generation,
          sourceAsOf: rawEpoch.sourceAsOf,
          acceptUntil: rawEpoch.acceptUntil,
          rows: rawEpoch.rowCount,
        },
      )
    : null;
  const epoch: PipelineEpoch | null = rawEpoch
    ? {
        id: rawEpoch.id,
        epochStart: rawEpoch.epochStart,
        epochEnd: rawEpoch.epochEnd,
        sourceAsOf: rawEpoch.sourceAsOf,
        acceptUntil: rawEpoch.acceptUntil,
        featureSchemaVersion: rawEpoch.featureSchemaVersion,
        policyVersion: rawEpoch.policyVersion,
        stateKey: rawEpoch.stateKey,
        status: rawEpoch.status,
        intentProductCount: rawEpoch.intentProductCount,
        complete: verified?.complete ?? {
          popularity: false,
          trend: false,
          quality: false,
        },
      }
    : null;
  return {
    asOf: clock.asOf,
    epoch,
    ...(probe ? { eligibleProductCount: clock.eligibleProductCount } : {}),
  };
}

function requestsFor(
  specs: readonly PipelineSpec[],
  context: PipelineContext,
): Array<{ key: string; request: PipelineSourceRequest; spec: PipelineSpec }> {
  const byKey = new Map(specs.map((spec) => [spec.key, spec]));
  const result = new Map<
    string,
    { key: string; request: PipelineSourceRequest; spec: PipelineSpec }
  >();
  for (const original of specs) {
    if (
      original.status !== 'ACTIVE' ||
      original.placement.surface !== context.surface
    )
      continue;
    const queue = [{ spec: original, layers: [original.filters], depth: 0 }];
    const tried = new Set<string>();
    while (queue.length) {
      const current = queue.shift()!;
      const label = `${current.spec.key}:${current.spec.template}`;
      if (current.depth > 2 || tried.has(label)) continue;
      tried.add(label);
      const spec = current.spec;
      const unavailable = pipelineUnavailableReason(spec, context);
      if (!unavailable) {
        const windows =
          spec.template === 'NEW_RELEASES'
            ? [
                ...new Set([
                  spec.params.eligibilityWindowDays,
                  Math.max(spec.params.eligibilityWindowDays, 60),
                  90,
                ]),
              ]
            : [spec.params.eligibilityWindowDays];
        for (const days of windows) {
          const request: PipelineSourceRequest = {
            sectionKey: original.key,
            source: pipelineSource(spec, context, days),
            fixedFilterLayers: current.layers,
            filters: context.filters,
            epoch: context.epoch,
            asOf: context.asOf,
            limit: spec.params.candidateLimit,
            signal: context.signal ?? new AbortController().signal,
            suppressionMode: pipelineSuppressionMode(context),
          };
          const key = pipelineRequestKey(request);
          if (!result.has(key)) result.set(key, { key, request, spec });
        }
      }
      for (const key of defaultPipelineFallbacks(spec, unavailable)) {
        const fallback = resolvePipelineFallback(spec, key, byKey);
        if (fallback)
          queue.push({
            spec: fallback,
            depth: current.depth + 1,
            layers:
              fallback.key === spec.key
                ? current.layers
                : [...current.layers, fallback.filters],
          });
      }
    }
  }
  if (result.size > 48) throw new RangeError('Source batch capacity exceeded');
  return [...result.values()];
}

/** One request-scoped captured batch. No database connection survives into signing/composition. */
export async function captureMarketPipelinePage(
  tx: ReadTx,
  input: {
    readonly specs: readonly unknown[];
    readonly context: PipelineContext;
    readonly viewer: MarketCatalogViewer;
    readonly cache?: PipelineCandidateCache;
    readonly sectionLimit?: number;
  },
): Promise<CapturedPipelinePage> {
  const specs = input.specs.map(parsePipelineSpec);
  validatePipelineGraph(specs);
  encodeMarketFilters(input.context.filters);
  if (input.context.signal?.aborted) throw new Error('Request ended');
  // A real database deadline covers the combined source query; composition
  // below uses only memory and never abandons a still-running SQL operation.
  if (!Number.isFinite(input.context.deadline))
    await tx.$executeRaw`SET LOCAL statement_timeout='250ms'`;
  // Shared pools hold only {id, score} for unfiltered, nonpersonal HOME rails.
  // A hit narrows that source's SQL to the cached IDs; every predicate, current
  // eligibility and suppression still runs, so a hit never authorizes a card.
  const cacheKeys = new Map<string, string>();
  const registered = requestsFor(specs, input.context);
  if (input.cache)
    for (const entry of registered) {
      const key = pipelineCacheKey(entry.spec, input.context, entry.request);
      if (key) cacheKeys.set(entry.key, key);
    }
  const cacheHits = input.cache
    ? await readPipelineCandidateCache(
        input.cache,
        [...new Set(cacheKeys.values())].slice(0, PIPELINE_CACHE_MAX_BATCH),
        input.context.signal,
      )
    : new Map<string, readonly PipelineCachedCandidate[]>();
  const requests = registered.map((entry) => {
    const hit = cacheHits.get(cacheKeys.get(entry.key) ?? '');
    // An empty pool is never trusted: the first product of a new catalogue
    // must appear without waiting for a cached empty list to expire.
    return hit?.length && hit.length <= entry.request.limit
      ? {
          ...entry,
          request: { ...entry.request, cachedIds: hit.map((row) => row.id) },
        }
      : entry;
  });
  const dimensionEntries = requests.flatMap(({ request }) =>
    [request.filters, ...request.fixedFilterLayers].flatMap((layer) =>
      Object.entries(layer.dimensions ?? {}).map(
        ([slug, values]) =>
          [
            slug,
            values,
            request.source.kind === 'from_runway' ? 'COLLECTION' : 'PRODUCT',
          ] as const,
      ),
    ),
  );
  if (dimensionEntries.length) {
    const dimensions = await tx.$queryRaw<
      Array<{
        slug: string;
        isMulti: boolean;
        appliesTo: string[];
        values: Array<{ slug: string }>;
      }>
    >(Prisma.sql`
      SELECT dimension.slug,dimension."isMulti",dimension."appliesTo",COALESCE(jsonb_agg(jsonb_build_object('slug',value.slug)) FILTER(WHERE value."_id" IS NOT NULL),'[]'::jsonb) AS values
      FROM "FilterDimension" dimension LEFT JOIN "FilterValue" value ON value."dimensionId"=dimension."_id" AND value."isActive"
        AND value.slug IN (${Prisma.join([...new Set(dimensionEntries.flatMap(([, values]) => [...values]))])})
      WHERE dimension.slug IN (${Prisma.join([...new Set(dimensionEntries.map(([slug]) => slug))])}) AND dimension."isActive"
      GROUP BY dimension."_id",dimension.slug,dimension."isMulti",dimension."appliesTo"`);
    const bySlug = new Map(
      dimensions.map((dimension) => [dimension.slug, dimension]),
    );
    for (const [slug, values, entity] of dimensionEntries) {
      const dimension = bySlug.get(slug);
      if (
        !dimension ||
        !dimension.appliesTo.includes(entity) ||
        (!dimension.isMulti && values.length > 1) ||
        values.some(
          (value) => !dimension.values.some((option) => option.slug === value),
        )
      )
        throw new BadRequestException({
          code: 'INVALID_FILTER',
          message:
            'Select active product style details and their allowed values.',
        });
    }
  }
  const readBatch = () =>
    tx.$queryRaw<PipelineDatabaseRow[]>(
      marketPlanIf(
        isUnfilteredMarketRead(input.context.filters),
        'page-sources',
        pipelineBatchSourcesSql(requests, input.viewer),
      ),
    );
  const rows = !requests.length
    ? []
    : requests.every(({ request }) => request.suppressionMode === 'public_pool')
      ? await sharePublicPipelineBatch(
          publicPipelineBatchKey(requests),
          readBatch,
        )
      : await readBatch();
  if (rows.length > requests.length * 61)
    throw new RangeError('Source batch overflow');
  const rowsByRequest = new Map<string, PipelineDatabaseRow[]>();
  for (const row of rows) {
    const values = rowsByRequest.get(row.requestKey) ?? [];
    values.push(row);
    rowsByRequest.set(row.requestKey, values);
  }
  const preferences = await tx.$queryRaw<
    Array<{
      targets: string[];
      brands: string[];
      categories: string[];
      sections: string[];
      tenure: Record<
        string,
        {
          consecutive: number;
          lastEpochStart: string;
          entryTrendRatio: number | null;
        }
      >;
    }>
  >(
    marketPlan(
      'page-preferences',
      Prisma.sql`
    WITH candidates AS (SELECT * FROM jsonb_to_recordset(${JSON.stringify(rows.map((row) => ({ id: row.candidate.id, type: row.candidate.entityType, brand: row.candidate.brandId, category: row.candidate.categoryId })))}::jsonb)
      AS selected(id text,type text,brand text,category text)),
    suppressed AS (SELECT DISTINCT s.* FROM user_content_suppressions s WHERE ${marketCatalogOwnerSql(input.viewer)} AND (s."expiresAt" IS NULL OR s."expiresAt">${input.context.asOf.toISOString()}::timestamptz)
      AND (s."sectionKey" IN (${Prisma.join(specs.map((spec) => spec.key).length ? specs.map((spec) => spec.key) : ['__none__'])})
        OR ((s."targetType"='SECTION' OR s."suppressionType"='HIDE_SECTION') AND COALESCE(s."sectionKey",s."targetId") IN (${Prisma.join(specs.map((spec) => spec.key).length ? specs.map((spec) => spec.key) : ['__none__'])}))
        OR EXISTS(SELECT 1 FROM candidates c WHERE (s."targetType"::text=c.type AND s."targetId"=c.id)
          OR COALESCE(s."brandId"::text,s."targetId")=c.brand OR COALESCE(s."categoryId"::text,s."targetId")=c.category))),
    exposure AS (SELECT e."sectionKey",e."productId",e.epoch,
      row_number() OVER(PARTITION BY e."sectionKey",e."productId" ORDER BY e.epoch DESC) AS position,
      max(e.epoch) OVER(PARTITION BY e."sectionKey",e."productId") AS latest
      FROM market_section_exposure e WHERE e.epoch>=${input.context.asOf.toISOString()}::timestamptz-interval '4 days'
        AND e.epoch<${new Date(Math.floor(input.context.asOf.getTime() / 21600000) * 21600000).toISOString()}::timestamptz
        AND e."sectionKey" IN (${Prisma.join(specs.map((spec) => spec.key).length ? specs.map((spec) => spec.key) : ['__none__'])})
        AND EXISTS(SELECT 1 FROM candidates c WHERE c.type='PRODUCT' AND c.id=e."productId"::text)),
    tenure AS (SELECT "sectionKey", "productId", max(latest) AS latest,min(epoch) AS entered,count(*)::int AS consecutive FROM exposure
      WHERE epoch=latest-(position-1)*interval '6 hours' GROUP BY "sectionKey","productId"),
    tenure_evidence AS (SELECT tenure.*,CASE WHEN entry_epoch.id IS NOT NULL THEN ${pipelineTrendRatioSql('entry')} END AS "entryTrendRatio"
      FROM tenure LEFT JOIN market_section_exposure first_exposure ON first_exposure."sectionKey"=tenure."sectionKey" AND first_exposure."productId"=tenure."productId" AND first_exposure.epoch=tenure.entered
      LEFT JOIN market_feature_epochs entry_epoch ON entry_epoch.id=first_exposure."epochId" AND entry_epoch.status='READY' AND entry_epoch."stateKey"='market.features.v1.r1' AND entry_epoch."featureSchemaVersion"=1 AND entry_epoch."policyVersion"=1
      LEFT JOIN market_item_feature_snapshots entry ON entry."epochId"=entry_epoch.id AND entry."productId"=tenure."productId")
    SELECT ARRAY(SELECT s."targetType"::text||':'||s."targetId" FROM suppressed s WHERE s."targetId" IS NOT NULL) AS targets,
      ARRAY(SELECT COALESCE(s."brandId"::text,s."targetId") FROM suppressed s WHERE s."targetType"='BRAND' OR s."suppressionType"='HIDE_BRAND') AS brands,
      ARRAY(SELECT COALESCE(s."categoryId"::text,s."targetId") FROM suppressed s WHERE s."targetType"='CATEGORY' OR s."suppressionType"='HIDE_CATEGORY') AS categories,
      ARRAY(SELECT COALESCE(s."sectionKey",s."targetId") FROM suppressed s WHERE (s."targetType"='SECTION' OR s."suppressionType"='HIDE_SECTION') AND COALESCE(s."sectionKey",s."targetId") IS NOT NULL) AS sections,
      COALESCE((SELECT jsonb_object_agg("sectionKey"||':PRODUCT:'||"productId"::text,jsonb_build_object('consecutive',consecutive,'lastEpochStart',latest,'entryTrendRatio',"entryTrendRatio")) FROM tenure_evidence),'{}'::jsonb) AS tenure`,
    ),
  );
  if (!preferences[0]) throw new Error('Suppression context unavailable');
  const preference = preferences[0];
  const context: PipelineContext = {
    ...input.context,
    suppression: {
      targetKeys: new Set(preference.targets),
      brandIds: new Set(preference.brands),
      categoryIds: new Set(preference.categories),
      sectionKeys: new Set(preference.sections),
    },
    tenure: new Map(Object.entries(preference.tenure)),
  };
  // Plan with the real composer over the captured rows, so page-level dedupe,
  // fallbacks, windows, diversity and repeats decide which cards to capture.
  // Ranking a rail in isolation would capture cards a later rail cannot use.
  const planned = await new MarketPipelineComposer(
    {
      retrieve: capturedRetrieve(requests, rows, context.asOf),
      hydrate: async () => {
        throw new Error('Planning never hydrates');
      },
    },
    { planning: true, sectionLimit: input.sectionLimit },
  ).plan(specs, context);
  const captureIds = new Set([...planned].slice(0, PIPELINE_CAPTURE_LIMIT));
  const cacheWrites = new Map<string, PipelineCacheWrite>();
  for (const entry of requests) {
    const key = cacheKeys.get(entry.key);
    if (!key || entry.request.cachedIds || cacheWrites.has(key)) continue;
    const scored = scorePipelineCandidates(
      (rowsByRequest.get(entry.key) ?? []).map((row) => row.candidate),
      entry.spec,
      context,
    );
    if (scored.length)
      cacheWrites.set(key, {
        key,
        rows: scored.map((row) => ({ id: row.candidate.id, score: row.score })),
        ttlSeconds: entry.spec.cache.sharedTtlSeconds,
      });
  }
  const productRows = new Map(
    rows
      .filter(
        (row) =>
          row.candidate.entityType === 'PRODUCT' &&
          captureIds.has(`PRODUCT:${row.candidate.id}`),
      )
      .map((row) => [
        row.candidate.id,
        {
          id: row.candidate.id,
          ...(row.amount === null
            ? {}
            : { amount: new Prisma.Decimal(row.amount) }),
        },
      ]),
  );
  const products = await captureMarketCatalogCards(tx, {
    rows: [...productRows.values()],
    asOf: input.context.asOf,
  });
  return {
    context,
    specs,
    requests,
    rows,
    products,
    captureIds,
    cacheWrites: [...cacheWrites.values()],
    viewer: input.viewer,
  };
}

/** At most one original + one variant batch for all product and nonproduct cards. */
export async function resolveCapturedPipelinePorts(
  capture: CapturedPipelinePage,
  uploads: {
    getBatchPublicSignedUrls(ids: string[]): Promise<Map<string, string>>;
    getBatchVariantDisplayUrls(
      ids: string[],
      kind: string,
    ): Promise<Map<string, string>>;
  },
): Promise<PipelinePorts> {
  const otherRows = capture.rows.filter(
    (row) =>
      row.candidate.entityType !== 'PRODUCT' &&
      capture.captureIds.has(
        `${row.candidate.entityType}:${row.candidate.id}`,
      ) &&
      row.fileId,
  );
  const fileIds = [
    ...new Set([
      ...capture.products.flatMap((card) => [
        card.file.id,
        ...(card.logoFileId ? [card.logoFileId] : []),
      ]),
      ...otherRows.map((row) => row.fileId!),
    ]),
  ];
  let originals = new Map<string, string>();
  let variants = new Map<string, string>();
  if (fileIds.length) {
    try {
      originals = await uploads.getBatchPublicSignedUrls(fileIds);
    } catch {
      originals = new Map();
    }
    try {
      if (originals.size)
        variants = await uploads.getBatchVariantDisplayUrls(
          [...originals.keys()],
          'CARD',
        );
    } catch {
      variants = new Map();
    }
  }
  const productItems = await hydrateMarketCatalogCards(capture.products, {
    getBatchPublicSignedUrls: async () => originals,
    getBatchVariantDisplayUrls: async () => variants,
  });
  const hydrated = new Map<string, PipelineHydrated>();
  const products = new Map(
    capture.products.map((card) => [card.product.id, card.product]),
  );
  const sourceRows = new Map(
    capture.rows.map((row) => [
      `${row.candidate.entityType}:${row.candidate.id}`,
      row,
    ]),
  );
  for (const item of productItems)
    hydrated.set(`PRODUCT:${item.id}`, {
      item,
      product: products.get(item.id),
      scarcity: sourceRows.get(`PRODUCT:${item.id}`)?.scarcity,
    });
  for (const row of otherRows) {
    const url = variants.get(row.fileId!) ?? originals.get(row.fileId!);
    if (!url || !row.projection) continue;
    const item = {
      ...row.projection,
      media: {
        url,
        thumbnailUrl: url,
        fileId: row.fileId,
        type: 'IMAGE' as const,
        alt: row.projection.title,
      },
      tags: [...row.candidate.tags],
    };
    hydrated.set(`${item.entityType}:${item.id}`, { item });
  }
  return {
    retrieve: capturedRetrieve(
      capture.requests,
      capture.rows,
      capture.context.asOf,
    ),
    hydrate: async (candidates, asOf, signal) => {
      if (
        signal.aborted ||
        candidates.length > 24 ||
        asOf.getTime() !== capture.context.asOf.getTime()
      )
        throw new Error('Request context ended');
      return candidates.flatMap((candidate) => {
        const row = hydrated.get(`${candidate.entityType}:${candidate.id}`);
        return row ? [row] : [];
      });
    },
  };
}

/** Fresh MVCC gate, constrained to the globally bounded capture. Null when the
 * capture holds nothing to revalidate. */
export function currentPipelineSourcesSql(
  capture: CapturedPipelinePage,
): Prisma.Sql | null {
  const covers = new Map(
    capture.products.map((card) => [
      card.product.id,
      {
        productId: card.product.id,
        fileId: card.file.id,
        assetVersion: card.file.assetVersion,
      },
    ]),
  );
  const requests = capture.requests
    .map((entry) => {
      const capturedIds = capture.rows
        .filter(
          (row) =>
            row.requestKey === entry.key &&
            capture.captureIds.has(
              `${row.candidate.entityType}:${row.candidate.id}`,
            ),
        )
        .map((row) => row.candidate.id);
      return {
        key: entry.key,
        request: {
          ...entry.request,
          // Only this source's own captured covers: one source returns at most
          // 61 rows, so the proof list stays small for every request.
          ...(![
            'from_runway',
            'looks',
            'new_designers',
            'category_tiles',
          ].includes(entry.request.source.kind)
            ? {
                capturedCovers: capturedIds.flatMap((id) => {
                  const cover = covers.get(id);
                  return cover ? [cover] : [];
                }),
              }
            : {}),
          cachedIds: capturedIds,
        },
      };
    })
    .filter((entry) => entry.request.cachedIds.length);
  if (!requests.length) return null;
  // Always enforce this viewer's CURRENT suppression at the final public gate.
  return pipelineBatchSourcesSql(
    requests.map((entry) => ({
      ...entry,
      request: { ...entry.request, suppressionMode: 'viewer' },
    })),
    capture.viewer,
  );
}

export async function readCurrentPipelineSources(
  tx: Pick<Prisma.TransactionClient, '$queryRaw' | '$executeRaw'>,
  capture: CapturedPipelinePage,
): Promise<readonly PipelineDatabaseRow[]> {
  if (capture.context.signal?.aborted) throw new Error('Request ended');
  if (!Number.isFinite(capture.context.deadline))
    await tx.$executeRaw`SET LOCAL statement_timeout='250ms'`;
  const current = currentPipelineSourcesSql(capture);
  return current ? tx.$queryRaw<PipelineDatabaseRow[]>(current) : [];
}

export async function recheckPipelineSourceMembership(
  tx: Pick<Prisma.TransactionClient, '$queryRaw' | '$executeRaw'>,
  capture: CapturedPipelinePage,
): Promise<ReadonlySet<string>> {
  return new Set(
    (await readCurrentPipelineSources(tx, capture)).map(
      (row) =>
        `${row.requestKey}:${row.candidate.entityType}:${row.candidate.id}`,
    ),
  );
}

export function guardPipelineMembership(
  ports: PipelinePorts,
  allowed: ReadonlySet<string>,
): PipelinePorts {
  const ids = new Set([...allowed].map((key) => key.slice(65)));
  return {
    retrieve: async (request) => {
      const candidates = await ports.retrieve(request);
      // Shared candidates were captured from a global public query. A viewer's
      // current suppression may gate hydration, never rewrite this shared pool.
      return request.suppressionMode === 'public_pool'
        ? candidates
        : candidates.filter((candidate) =>
            allowed.has(
              `${pipelineRequestKey(request)}:${candidate.entityType}:${candidate.id}`,
            ),
          );
    },
    hydrate: async (candidates, asOf, signal, request) =>
      ports.hydrate(
        candidates.filter((candidate) =>
          request
            ? allowed.has(
                `${pipelineRequestKey(request)}:${candidate.entityType}:${candidate.id}`,
              )
            : ids.has(`${candidate.entityType}:${candidate.id}`),
        ),
        asOf,
        signal,
        request,
      ),
  };
}
