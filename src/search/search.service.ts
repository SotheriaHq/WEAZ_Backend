import { UploadService } from 'src/upload/upload.service';
import {
  eligibleProductSql,
  eligibleProductWhere,
  eligibleDesignSql,
  eligibleDesignWhere,
  usableProductImage,
  eligibleStoreCollectionSql,
  eligibleStoreCollectionWhere,
  eligibleBrandSql,
  eligibleBrandWhere,
  isEligibleProduct,
  PRODUCT_ELIGIBILITY_FIELDS,
  PRODUCT_ELIGIBILITY_BRAND_FIELDS,
} from 'src/market/eligibility/market-eligibility';
import {
  BadRequestException,
  ServiceUnavailableException,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import {
  ProfileVisibility,
  Prisma,
  TagStatus,
  UserStatus,
} from '@prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';
import { TagsService } from 'src/tags/tags.service';
import { createClient, type RedisClientType } from 'redis';
import type { SearchSyncJob } from 'src/queue/search.queue.service';
import { SearchQueueService } from 'src/queue/search.queue.service';
import { SearchCoreService } from './core/search-core.service';
import {
  SEARCH_RANKING_TIERS,
  type SearchQueryAnalysis,
} from './core/search-match.types';
import {
  SEARCH_ENTITY_TYPES,
  type SearchEntityType,
  type SearchHealthResponse,
  type SearchItem,
  type SearchResponse,
  type SearchSuggestionResponse,
} from './search.types';
import {
  parseSearchProductRequest,
  searchLexiconEnabled,
  SearchProductIntelligence,
  type SearchProductRequest,
} from './intelligence/search-product.intelligence';
import { SEARCH_PRODUCT_SORTS } from './intelligence/search-product.sql';
import type { SearchParsedQuery } from './lexicon/search-lexicon.parser';

interface SearchParams {
  query?: string;
  types?: SearchEntityType[];
  page?: number;
  limit?: number;
  brandId?: string;
  userId?: string;
  sort?: string;
  filters?: string;
  includeFacets?: string;
}

interface LexiconProductSearch {
  readonly request: SearchProductRequest;
  readonly parsed: SearchParsedQuery;
}

type ParsedSearchQuery = SearchQueryAnalysis;

const PRODUCT_SUGGESTION_SELECT = {
  ...PRODUCT_ELIGIBILITY_FIELDS,
  id: true,
  name: true,
  description: true,
  tags: true,
  thumbnail: true,
  images: true,
  price: true,
  salePrice: true,
  currency: true,
  slug: true,
  brandId: true,
  isActive: true,
  publicationStatus: true,
  publishAt: true,
  deletedAt: true,
  archivedAt: true,
  brand: {
    select: { ...PRODUCT_ELIGIBILITY_BRAND_FIELDS, ownerId: true, name: true },
  },
} satisfies Prisma.ProductSelect;
type ProductSuggestionSource = Prisma.ProductGetPayload<{ select: typeof PRODUCT_SUGGESTION_SELECT }>;
const SEARCH_SYNC_WRITE_CONCURRENCY = 8;

interface SuggestionPayload {
  id: string;
  type: SearchEntityType | 'recent' | 'trending';
  title: string;
  subtitle?: string | null;
  description?: string | null;
  imageUrl?: string | null;
  href: string;
  price?: number | null;
  salePrice?: number | null;
  currency?: string | null;
  metadata?: Record<string, unknown>;
  matchText: string;
}

interface ProductSearchRow {
  id: string;
  name: string;
  description: string | null;
  thumbnail: string | null;
  images: string[] | null;
  price: Prisma.Decimal | number | string | null;
  salePrice: Prisma.Decimal | number | string | null;
  currency: string | null;
  slug: string | null;
  brandId: string;
  brandName: string | null;
  brandOwnerId: string | null;
  score: number;
}

interface BrandSearchRow {
  id: string;
  ownerId: string;
  name: string;
  description: string | null;
  tagline: string | null;
  logo: string | null;
  isStoreOpen: boolean;
  score: number;
}

interface ProfileSearchRow {
  id: string;
  username: string | null;
  firstName: string | null;
  lastName: string | null;
  profileImage: string | null;
  showUsername: boolean;
  isBrand: boolean;
  brandId: string | null;
  brandName: string | null;
  brandDescription: string | null;
  brandTagline: string | null;
  brandLogo: string | null;
  brandTags: string[] | null;
  isStoreOpen: boolean | null;
  score: number;
}

interface CollectionSearchRow {
  id: string;
  ownerId: string;
  title: string | null;
  description: string | null;
  viewsCount: number;
  score: number;
}

interface SearchPageResult {
  items: SearchItem[];
  total: number;
}

const RECENT_LIMIT = 10;
export const RECENT_SEARCH_TTL_SECONDS = 60 * 60 * 24 * 30;
const PROFILE_SUGGEST_LIMIT = 3;
const PRODUCT_SUGGEST_LIMIT = 3;
const BRAND_SUGGEST_LIMIT = 2;
const DESIGN_SUGGEST_LIMIT = 2;
const COLLECTION_SUGGEST_LIMIT = 2;
const TAG_SUGGEST_LIMIT = 3;
const SEARCH_CACHE_TTL_SECONDS = 60;
const SEARCH_REDIS_TIMEOUT_MS = 100;
const SEARCH_REDIS_CIRCUIT_FAILURE_THRESHOLD = 5;
const SEARCH_REDIS_CIRCUIT_OPEN_MS = 10000;
const SEARCH_REBUILD_BATCH_SIZE = 250;
const SEARCH_SUGGEST_SCAN_BATCH = 24;
const SEARCH_SUGGEST_SCAN_CAP = 240;
const SEARCH_SUGGEST_DB_FALLBACK_MIN_LENGTH = 2;
const SEARCH_SIMILARITY_THRESHOLD = 0.3;
const SEARCH_TOKEN_COVERAGE_THRESHOLD = 0.6;
const SEARCH_TIER_EXACT_IDENTITY = SEARCH_RANKING_TIERS.EXACT_IDENTITY;
const SEARCH_TIER_IDENTITY_PREFIX = SEARCH_RANKING_TIERS.IDENTITY_PREFIX;
const SEARCH_TIER_IDENTITY_CONTAINS = SEARCH_RANKING_TIERS.IDENTITY_CONTAINS;
const SEARCH_TIER_IDENTITY_FUZZY = SEARCH_RANKING_TIERS.IDENTITY_FUZZY;
const SEARCH_TIER_CONTENT = SEARCH_RANKING_TIERS.CONTENT;
const SEARCH_TIER_COMMERCE = SEARCH_RANKING_TIERS.COMMERCE;
const SEARCH_TIER_TAG = SEARCH_RANKING_TIERS.TAG;
const SEARCH_MIXED_PREVIEW_LIMIT = 5;

const SEARCH_RESULT_CACHE_ALL_VERSION_KEY = 'search:results:version:all';
const SEARCH_RESULT_CACHE_VERSION_KEYS: Record<SearchEntityType, string> = {
  profile: 'search:results:version:profile',
  product: 'search:results:version:product',
  brand: 'search:results:version:brand',
  design: 'search:results:version:design',
  collection: 'search:results:version:collection',
  tag: 'search:results:version:tag',
};

const SEARCH_SUGGEST_KEYS = {
  products: 'search:suggest:index:products',
  brands: 'search:suggest:index:brands',
  designs: 'search:suggest:index:designs',
  collections: 'search:suggest:index:store-collections',
  tags: 'search:suggest:index:tags',
} as const;

@Injectable()
export class SearchService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(SearchService.name);
  private redis: RedisClientType | null = null;
  private redisCircuitOpenUntil = 0;
  private redisFailureCount = 0;
  private readonly searchFlights = new Map<string, Promise<SearchResponse>>();
  private isRebuildingSuggestions = false;
  private prismaSearchHooksRegistered = false;
  private readonly searchCore: SearchCoreService;

  constructor(
    private readonly prisma: PrismaService,
    private readonly tagsService: TagsService,
    @Optional() private readonly searchQueue?: SearchQueueService,
    @Optional() searchCore?: SearchCoreService,
    @Optional()
    private readonly productIntelligence?: SearchProductIntelligence,
    @Optional() private readonly uploadService?: UploadService,
  ) {
    this.searchCore = searchCore ?? new SearchCoreService();
  }

  async onModuleInit() {
    const redisUrl = String(process.env.REDIS_URL || '').trim();
    if (!redisUrl) {
      return;
    }

    const client = createClient({
      url: redisUrl,
      socket: {
        connectTimeout: SEARCH_REDIS_TIMEOUT_MS,
      },
    });

    client.on('error', (error) => {
      this.logger.warn(`Search Redis error: ${error?.message || error}`);
    });

    void client
      .connect()
      .then(() => {
        this.redis = client as RedisClientType;
        this.registerPrismaSearchHooks();
        void this.ensureSuggestionIndexes().catch((indexError: any) => {
          this.logger.warn(
            `Suggestion index bootstrap deferred failure: ${indexError?.message || indexError}`,
          );
        });
      })
      .catch((error: any) => {
        this.logger.warn(
          `Search Redis unavailable, continuing without viewer-scoped recent search persistence: ${error?.message || error}`,
        );
        this.redis = null;
        try {
          client.disconnect();
        } catch {
          // Ignore best-effort cleanup failures.
        }
      });
  }

  async onModuleDestroy() {
    this.searchFlights.clear();
    if (!this.redis) {
      return;
    }
    try {
      await this.redis.quit();
    } catch {
      // Ignore best-effort shutdown failures.
    } finally {
      this.redis = null;
    }
  }

  normalizeQuery(raw?: string | null): string {
    return this.searchCore.normalizeQuery(raw);
  }

  private tokenize(query: string): string[] {
    return this.searchCore.tokenize(query);
  }

  private compactHandleQuery(query: string): string {
    return this.searchCore.compactHandleQuery(query);
  }

  private parseSearchQuery(queryInput?: string | null): ParsedSearchQuery {
    return this.searchCore.analyzeQuery(queryInput);
  }

  private clampLimit(input?: number, fallback = 20, max = 50): number {
    const parsed = Number(input || fallback);
    if (!Number.isFinite(parsed)) {
      return fallback;
    }
    return Math.min(max, Math.max(1, Math.floor(parsed)));
  }

  private clampPage(input?: number): number {
    const parsed = Number(input || 1);
    if (!Number.isFinite(parsed)) {
      return 1;
    }
    return Math.max(1, Math.floor(parsed));
  }

  private resolveTypes(rawTypes?: SearchEntityType[]): SearchEntityType[] {
    if (!rawTypes || rawTypes.length === 0) {
      return ['profile', 'product', 'brand', 'design', 'collection', 'tag'];
    }
    const unique = Array.from(new Set(rawTypes));
    const invalid = unique.filter(
      (item) => !SEARCH_ENTITY_TYPES.includes(item),
    );
    if (invalid.length > 0) {
      throw new BadRequestException(
        `Unsupported search type(s): ${invalid.join(', ')}`,
      );
    }
    return unique;
  }

  private decimalToNumber(
    value: Prisma.Decimal | number | string | null | undefined,
  ) {
    if (value == null) {
      return null;
    }

    if (typeof value === 'number') {
      return Number.isFinite(value) ? value : null;
    }

    if (typeof value === 'string') {
      const parsed = Number(value);
      return Number.isFinite(parsed) ? parsed : null;
    }

    try {
      return Number(value);
    } catch {
      return null;
    }
  }

  private isRedisCircuitOpen() {
    return this.redisCircuitOpenUntil > Date.now();
  }

  private markRedisSuccess() {
    this.redisFailureCount = 0;
    this.redisCircuitOpenUntil = 0;
  }

  private markRedisFailure(error: unknown) {
    this.redisFailureCount += 1;
    if (this.redisFailureCount >= SEARCH_REDIS_CIRCUIT_FAILURE_THRESHOLD) {
      this.redisCircuitOpenUntil = Date.now() + SEARCH_REDIS_CIRCUIT_OPEN_MS;
    }
    this.logger.warn(
      `Search Redis degraded: ${String((error as any)?.message || error)}`,
    );
  }

  private async withRedisBudget<T>(
    label: string,
    operation: () => Promise<T>,
    fallback: T,
  ): Promise<T> {
    if (!this.redis || this.isRedisCircuitOpen()) {
      return fallback;
    }

    let timeoutHandle: NodeJS.Timeout | null = null;
    try {
      const result = await Promise.race([
        operation(),
        new Promise<T>((_, reject) => {
          timeoutHandle = setTimeout(() => {
            reject(
              new Error(
                `${label} timed out after ${SEARCH_REDIS_TIMEOUT_MS}ms`,
              ),
            );
          }, SEARCH_REDIS_TIMEOUT_MS);
        }),
      ]);
      this.markRedisSuccess();
      return result;
    } catch (error) {
      this.markRedisFailure(error);
      return fallback;
    } finally {
      if (timeoutHandle) {
        clearTimeout(timeoutHandle);
      }
    }
  }

  private buildSearchCacheKey(params: {
    query: string;
    types: SearchEntityType[];
    page: number;
    limit: number;
    brandId?: string;
    versionToken: string;
    variant?: string;
  }) {
    return [
      'search:results:v5',
      params.query,
      params.types.join(','),
      params.page,
      params.limit,
      params.brandId || 'all',
      params.versionToken,
      ...(params.variant ? [params.variant] : []),
    ].join(':');
  }

  private async understandProductQuery(
    params: SearchParams,
  ): Promise<LexiconProductSearch> {
    const request = parseSearchProductRequest(params);
    const parsed = await this.productIntelligence!.understand(
      params.query ?? '',
      request,
    );
    return { request, parsed };
  }

  private async searchProductsLexicon(
    lexicon: LexiconProductSearch,
    tokens: string[],
    limit: number,
    offset: number,
    brandId: string | undefined,
    facets: boolean,
  ): Promise<SearchPageResult & { facets: unknown }> {
    const result = await this.productIntelligence!.page(
      lexicon.parsed,
      lexicon.request,
      { limit, offset, brandId, facets },
    );
    const query = lexicon.parsed.normalizedQuery;
    return {
      total: result.total,
      facets: result.facets,
      items: result.items
        .filter((row) => usableProductImage(row))
        .map((row) => {
          const item = this.productToItem(
            {
              ...row,
              images: row.images || [],
              brand: { name: row.brandName, ownerId: row.brandOwnerId },
              viewsCount: 0,
            },
            query,
            tokens,
          );
          return {
            ...item,
            score: Number(row.score),
            effectivePrice:
              row.effectivePrice != null ? Number(row.effectivePrice) : null,
            metadata: {
              ...item.metadata,
              matchTier: row.tier,
              exact: row.exact,
              ...(row.lowStock ? { lowStock: row.lowStock } : {}),
            },
          };
        }),
    };
  }

  private suggestionWords(
    ...values: Array<string | string[] | null | undefined>
  ) {
    const tokens: string[] = [];

    for (const value of values) {
      if (Array.isArray(value)) {
        tokens.push(...this.suggestionWords(...value));
        continue;
      }

      const normalized = this.normalizeQuery(value);
      if (!normalized) {
        continue;
      }

      tokens.push(...this.tokenize(normalized));
    }

    return Array.from(new Set(tokens));
  }

  private buildDescriptionTerms(value: string | null | undefined) {
    return this.tokenize(this.normalizeQuery(value))
      .filter((token) => token.length > 2)
      .slice(0, 12);
  }

  private suggestionDocumentKey(type: SearchEntityType, id: string) {
    return `search:suggest:doc:${type}:${id}`;
  }

  private suggestionReverseKey(type: SearchEntityType, id: string) {
    return `search:suggest:entity:${type}:${id}`;
  }

  private suggestionRef(type: SearchEntityType, id: string) {
    return `${type}:${id}`;
  }

  private encodeSuggestionMember(word: string, ref: string) {
    return `${word}\u0000${ref}`;
  }

  private decodeSuggestionMember(
    member: string,
  ): { word: string; ref: string } | null {
    const separatorIndex = member.indexOf('\u0000');
    if (separatorIndex < 0) {
      return null;
    }

    return {
      word: member.slice(0, separatorIndex),
      ref: member.slice(separatorIndex + 1),
    };
  }

  private parseSuggestionDocument(document: string | null | undefined) {
    if (!document) {
      return null;
    }

    try {
      return JSON.parse(document) as SuggestionPayload;
    } catch {
      return null;
    }
  }

  private itemFromSuggestionPayload(
    payload: SuggestionPayload,
    query: string,
    tokens: string[],
  ): SearchItem {
    const isBrandIdentity = payload.type === 'brand';
    const resultKind =
      payload.type === 'design' || payload.type === 'collection'
        ? 'content'
        : 'commerce';
    const identity = isBrandIdentity
      ? this.identityTier(payload.title, query)
      : {
          tier:
            resultKind === 'content'
              ? SEARCH_TIER_CONTENT
              : SEARCH_TIER_COMMERCE,
          reason: resultKind === 'content' ? 'content-match' : 'commerce-match',
        };
    return {
      id: payload.id,
      type: payload.type as SearchEntityType,
      matchTier: identity.tier,
      matchReason: identity.reason,
      matchedTokens: this.searchCore.matchedTokens(
        tokens,
        payload.title,
        payload.subtitle,
        payload.description,
      ),
      resultKind,
      title: payload.title,
      subtitle: payload.subtitle ?? null,
      description: payload.description ?? null,
      imageUrl: payload.imageUrl ?? null,
      href: payload.href,
      score:
        this.scoreField(payload.title, query, tokens, 10) +
        this.scoreField(payload.subtitle, query, tokens, 4) +
        this.scoreField(payload.description, query, tokens, 3),
      price: payload.price ?? null,
      salePrice: payload.salePrice ?? null,
      currency: payload.currency ?? null,
      metadata: payload.metadata,
      highlights: {
        title: this.buildHighlightOffsets(payload.title, tokens),
        description: this.buildHighlightOffsets(payload.description, tokens),
      },
    };
  }

  private createProductSuggestionPayload(row: {
    id: string;
    name: string;
    description: string | null;
    tags?: string[] | null;
    thumbnail: string | null;
    images: string[];
    price: Prisma.Decimal | number | string;
    salePrice: Prisma.Decimal | number | string | null;
    currency: string;
    slug: string | null;
    brandId: string;
    brand: { ownerId: string; name: string | null };
  }): SuggestionPayload {
    return {
      id: row.id,
      type: 'product',
      title: row.name,
      subtitle: row.brand?.name || null,
      description: row.description || null,
      imageUrl: usableProductImage(row),
      href: row.slug ? `/p/${row.slug}` : `/products/${row.id}`,
      price: this.decimalToNumber(row.price),
      salePrice: this.decimalToNumber(row.salePrice),
      currency: row.currency || 'NGN',
      metadata: {
        brandId: row.brandId,
        brandOwnerId: row.brand?.ownerId || null,
      },
      matchText: this.normalizeQuery(
        `${row.name} ${row.brand?.name || ''} ${(row.tags || []).join(' ')} ${row.description || ''}`,
      ),
    };
  }

  private createBrandSuggestionPayload(row: {
    id: string;
    ownerId: string;
    name: string;
    description: string | null;
    tagline: string | null;
    tags?: string[] | null;
    logo: string | null;
    isStoreOpen: boolean;
  }): SuggestionPayload {
    return {
      id: row.id,
      type: 'brand',
      title: row.name,
      subtitle: row.tagline || null,
      description: row.description || null,
      imageUrl: row.logo || null,
      href: `/profile/${row.ownerId}`,
      metadata: {
        ownerId: row.ownerId,
        isStoreOpen: row.isStoreOpen,
      },
      matchText: this.normalizeQuery(
        `${row.name} ${row.tagline || ''} ${(row.tags || []).join(' ')} ${row.description || ''}`,
      ),
    };
  }

  private createDesignSuggestionPayload(row: {
    id: string;
    ownerId: string;
    title: string | null;
    description: string | null;
    tags?: string[] | null;
  }): SuggestionPayload {
    const title = row.title || 'Untitled design';
    return {
      id: row.id,
      type: 'design',
      title,
      subtitle: 'Design',
      description: row.description || null,
      href: `/collections/${row.id}`,
      metadata: {
        ownerId: row.ownerId,
      },
      matchText: this.normalizeQuery(
        `${title} ${(row.tags || []).join(' ')} ${row.description || ''}`,
      ),
    };
  }

  private createCollectionSuggestionPayload(row: {
    id: string;
    ownerId: string;
    title: string | null;
    description: string | null;
    tags?: string[] | null;
  }): SuggestionPayload {
    const title = row.title || 'Untitled collection';
    return {
      id: row.id,
      type: 'collection',
      title,
      subtitle: 'Store Collection',
      description: row.description || null,
      href: `/collections/${row.id}`,
      metadata: {
        ownerId: row.ownerId,
      },
      matchText: this.normalizeQuery(
        `${title} ${(row.tags || []).join(' ')} ${row.description || ''}`,
      ),
    };
  }

  private createTagSuggestionPayload(tag: {
    id: string;
    normalizedName: string;
    usageCount: number;
  }) {
    return {
      id: tag.id,
      type: 'tag' as const,
      title: tag.normalizedName,
      href: `/search?q=${encodeURIComponent(tag.normalizedName)}&type=tag`,
      score: Math.max(1, tag.usageCount || 0),
    };
  }

  private async resolveBrandOwnerId(brandId?: string) {
    if (!brandId) {
      return undefined;
    }

    const brand = await this.prisma.brand.findUnique({
      where: { id: brandId },
      select: { ownerId: true },
    });

    return brand?.ownerId;
  }

  private buildHighlightOffsets(
    value: string | null | undefined,
    tokens: string[],
  ) {
    if (!value) {
      return undefined;
    }

    const lowerValue = value.toLowerCase();
    const offsets: Array<{ start: number; end: number }> = [];

    for (const token of tokens) {
      const index = lowerValue.indexOf(token.toLowerCase());
      if (index >= 0) {
        offsets.push({ start: index, end: index + token.length });
      }
      if (offsets.length >= 3) {
        break;
      }
    }

    return offsets.length > 0 ? offsets : undefined;
  }

  private scoreField(
    value: string | null | undefined,
    query: string,
    tokens: string[],
    weight: number,
  ): number {
    if (!value) {
      return 0;
    }

    const normalizedValue = this.normalizeQuery(value);
    if (!normalizedValue) {
      return 0;
    }

    let score = 0;
    if (normalizedValue === query) {
      score += weight * 9;
    } else if (normalizedValue.startsWith(query)) {
      score += weight * 6;
    } else if (normalizedValue.includes(query)) {
      score += weight * 3;
    }

    for (const token of tokens) {
      if (normalizedValue === token) {
        score += weight * 5;
      } else if (normalizedValue.startsWith(token)) {
        score += weight * 2;
      } else if (normalizedValue.includes(token)) {
        score += weight;
      }
    }

    return score;
  }

  private scoreTagArray(
    tags: string[] | null | undefined,
    tokens: string[],
    weight: number,
  ): number {
    if (!Array.isArray(tags) || tags.length === 0) {
      return 0;
    }

    let score = 0;
    const normalizedTags = tags.map((tag) => this.normalizeQuery(tag));
    for (const token of tokens) {
      if (normalizedTags.some((tag) => tag === token)) {
        score += weight * 3;
      } else if (normalizedTags.some((tag) => tag.includes(token))) {
        score += weight;
      }
    }
    return score;
  }

  private significantTokens(tokens: string[]): string[] {
    return this.searchCore.significantTokens(tokens);
  }

  private buildTokenArraySql(tokens: string[]): Prisma.Sql {
    const significant = this.significantTokens(tokens);
    return significant.length > 0
      ? Prisma.sql`ARRAY[${Prisma.join(significant)}]::text[]`
      : Prisma.sql`ARRAY[]::text[]`;
  }

  private tokenCoverageGate(
    tokens: string[],
    combined: Prisma.Sql,
  ): Prisma.Sql {
    const coverageTokens = this.searchCore.commerceGateTokens(tokens);
    if (this.significantTokens(coverageTokens).length === 0) {
      return Prisma.empty;
    }
    return Prisma.sql`
          AND NOT EXISTS (
            SELECT 1 FROM unnest(sp.query_tokens) AS qt
            WHERE word_similarity(qt, ${combined}) < ${SEARCH_TOKEN_COVERAGE_THRESHOLD}
          )`;
  }

  private identityTier(
    value: string | null | undefined,
    query: string,
  ): { tier: number; reason: string } {
    return this.searchCore.identityTier(value, query);
  }

  private tierOf(item: SearchItem): number {
    return this.searchCore.tierOf(item);
  }

  private dedupeIdentity(items: SearchItem[]): SearchItem[] {
    const profileOwnerIds = new Set(
      items
        .filter((item) => item.type === 'profile')
        .map((item) => String(item.metadata?.ownerId ?? item.id)),
    );
    return items.filter((item) => {
      if (item.type !== 'brand') {
        return true;
      }
      const ownerId = item.metadata?.ownerId;
      return !(ownerId && profileOwnerIds.has(String(ownerId)));
    });
  }

  private productWhere(
    query: string,
    tokens: string[],
    brandId?: string,
  ): Prisma.ProductWhereInput {
    const orClauses: Prisma.ProductWhereInput[] = [
      { name: { contains: query, mode: 'insensitive' } },
      { description: { contains: query, mode: 'insensitive' } },
      { brand: { name: { contains: query, mode: 'insensitive' } } },
    ];

    if (tokens.length > 0) {
      orClauses.push({ tags: { hasSome: tokens } });
    }

    return {
      ...this.searchCore.visibility.publicProductWhere(brandId),
      OR: orClauses,
    };
  }

  private brandWhere(query: string, tokens: string[]): Prisma.BrandWhereInput {
    const orClauses: Prisma.BrandWhereInput[] = [
      { name: { contains: query, mode: 'insensitive' } },
      { description: { contains: query, mode: 'insensitive' } },
      { tagline: { contains: query, mode: 'insensitive' } },
    ];

    if (tokens.length > 0) {
      orClauses.push({ tags: { hasSome: tokens } });
    }

    return {
      ...this.searchCore.visibility.publicBrandCommerceWhere(),
      OR: orClauses,
    };
  }

  private designWhere(
    query: string,
    tokens: string[],
  ): Prisma.CollectionWhereInput {
    const orClauses: Prisma.CollectionWhereInput[] = [
      { title: { contains: query, mode: 'insensitive' } },
      { description: { contains: query, mode: 'insensitive' } },
    ];

    if (tokens.length > 0) {
      orClauses.push({ tags: { hasSome: tokens } });
    }

    return {
      ...this.searchCore.visibility.publicDesignWhere(),
      OR: orClauses,
    };
  }

  private collectionWhere(
    query: string,
    tokens: string[],
    ownerId?: string,
  ): Prisma.StoreCollectionWhereInput {
    const orClauses: Prisma.StoreCollectionWhereInput[] = [
      { title: { contains: query, mode: 'insensitive' } },
      { description: { contains: query, mode: 'insensitive' } },
    ];

    if (tokens.length > 0) {
      orClauses.push({ tags: { hasSome: tokens } });
    }

    return {
      ...this.searchCore.visibility.publicStoreCollectionWhere(ownerId),
      OR: orClauses,
    };
  }

  private productToItem(
    product: any,
    query: string,
    tokens: string[],
  ): SearchItem {
    const score =
      this.scoreField(product.name, query, tokens, 10) +
      this.scoreField(product.brand?.name, query, tokens, 5) +
      this.scoreField(product.description, query, tokens, 4) +
      this.scoreTagArray(product.tags, tokens, 4) +
      Math.min(10, Math.log10((Number(product.viewsCount) || 0) + 1));

    return {
      id: product.id,
      type: 'product',
      entityType: 'PRODUCT',
      matchTier: SEARCH_TIER_COMMERCE,
      matchReason: 'commerce-match',
      matchedTokens: this.searchCore.matchedTokens(
        tokens,
        product.name,
        product.brand?.name,
        product.description,
        product.tags,
      ),
      resultKind: 'commerce',
      title: product.name,
      subtitle: product.brand?.name || null,
      description: product.description || null,
      imageUrl: usableProductImage(product),
      href: product.slug ? `/p/${product.slug}` : `/products/${product.id}`,
      score,
      price: product.price != null ? Number(product.price) : null,
      salePrice: product.salePrice != null ? Number(product.salePrice) : null,
      currency: product.currency || 'NGN',
      metadata: {
        brandId: product.brandId,
        brandOwnerId: product.brand?.ownerId || null,
      },
      highlights: {
        title: this.buildHighlightOffsets(product.name, tokens),
        description: this.buildHighlightOffsets(product.description, tokens),
      },
    };
  }

  private brandToItem(brand: any, query: string, tokens: string[]): SearchItem {
    const score =
      this.scoreField(brand.name, query, tokens, 10) +
      this.scoreField(brand.tagline, query, tokens, 4) +
      this.scoreField(brand.description, query, tokens, 3) +
      this.scoreTagArray(brand.tags, tokens, 3);

    const identity = this.identityTier(brand.name, query);

    return {
      id: brand.id,
      type: 'brand',
      matchTier: identity.tier,
      matchReason: identity.reason,
      matchedTokens: this.searchCore.matchedTokens(
        tokens,
        brand.name,
        brand.tagline,
        brand.description,
        brand.tags,
      ),
      resultKind: 'commerce',
      title: brand.name,
      subtitle: brand.tagline || null,
      description: brand.description || null,
      imageUrl: brand.logo || null,
      href: `/profile/${brand.ownerId}`,
      score,
      metadata: {
        ownerId: brand.ownerId,
        isStoreOpen: brand.isStoreOpen,
      },
      highlights: {
        title: this.buildHighlightOffsets(brand.name, tokens),
        description: this.buildHighlightOffsets(brand.description, tokens),
      },
    };
  }

  private profileToItem(
    profile: ProfileSearchRow,
    query: string,
    tokens: string[],
  ): SearchItem {
    const isBrand = profile.isBrand === true || Boolean(profile.brandId);
    const username = (isBrand ? Boolean(profile.brandId) && profile.showUsername === true : profile.showUsername !== false)
      ? profile.username : null;
    const fullName = isBrand ? '' : [profile.firstName, profile.lastName]
      .map((part) => String(part || '').trim())
      .filter(Boolean)
      .join(' ');
    const title = isBrand ? profile.brandName?.trim() || 'Brand' :
      fullName || (username ? `@${username}` : 'Profile');
    const subtitle = username ? `@${username}` : null;
    const description = isBrand ? profile.brandTagline || profile.brandDescription || null : fullName || null;
    const computedScore =
      Number(profile.score || 0) +
      this.scoreField(username, this.compactHandleQuery(query), tokens, 14) +
      this.scoreField(title, query, tokens, 10) +
      this.scoreField(fullName, query, tokens, 8) +
      this.scoreTagArray(profile.brandTags, tokens, 2);

    let identity: { tier: number; reason: string } = {
      tier: SEARCH_TIER_IDENTITY_FUZZY,
      reason: 'identity-fuzzy',
    };
    const exactHandle = this.searchCore.exactHandleTier(username, query);
    if (exactHandle) identity = exactHandle;
    for (const candidate of [isBrand ? profile.brandName : fullName, username]) {
      const candidateTier = this.identityTier(candidate, query);
      if (candidateTier.tier < identity.tier) identity = candidateTier;
    }

    return {
      id: profile.id,
      type: 'profile',
      matchTier: identity.tier,
      matchReason: identity.reason,
      matchedTokens: this.searchCore.matchedTokens(
        tokens,
        title,
        fullName,
        username,
        profile.brandTags,
      ),
      resultKind: 'identity',
      title,
      subtitle,
      description,
      imageUrl: isBrand ? profile.brandLogo || null : profile.profileImage || null,
      href: `/profile/${profile.id}`,
      score: computedScore,
      metadata: {
        ownerId: profile.id,
        profileUserId: profile.id,
        username,
        isBrand,
        brandLogo: isBrand ? profile.brandLogo || null : null,
        brandId: profile.brandId,
        brandName: profile.brandName,
        isStoreOpen: Boolean(profile.isStoreOpen),
        resultKind: 'identity',
      },
      highlights: {
        title: this.buildHighlightOffsets(title, tokens),
        description: this.buildHighlightOffsets(description, tokens),
      },
    };
  }

  private designToItem(
    collection: any,
    query: string,
    tokens: string[],
  ): SearchItem {
    const score =
      this.scoreField(collection.title, query, tokens, 10) +
      this.scoreField(collection.description, query, tokens, 4) +
      this.scoreTagArray(collection.tags, tokens, 4) +
      Math.min(8, Math.log10((Number(collection.viewsCount) || 0) + 1));

    return {
      id: collection.id,
      type: 'design',
      entityType: 'DESIGN',
      matchTier: SEARCH_TIER_CONTENT,
      matchReason: 'content-match',
      matchedTokens: this.searchCore.matchedTokens(
        tokens,
        collection.title,
        collection.description,
        collection.tags,
      ),
      resultKind: 'content',
      title: collection.title || 'Untitled design',
      subtitle: 'Design',
      description: collection.description || null,
      imageUrl: null,
      href: `/collections/${collection.id}`,
      score,
      metadata: {
        ownerId: collection.ownerId,
      },
      highlights: {
        title: this.buildHighlightOffsets(collection.title, tokens),
        description: this.buildHighlightOffsets(collection.description, tokens),
      },
    };
  }

  private collectionToItem(
    collection: any,
    query: string,
    tokens: string[],
  ): SearchItem {
    const score =
      this.scoreField(collection.title, query, tokens, 10) +
      this.scoreField(collection.description, query, tokens, 4) +
      this.scoreTagArray(collection.tags, tokens, 4) +
      Math.min(8, Math.log10((Number(collection.viewsCount) || 0) + 1));

    return {
      id: collection.id,
      type: 'collection',
      entityType: 'COLLECTION',
      matchTier: SEARCH_TIER_CONTENT,
      matchReason: 'content-match',
      matchedTokens: this.searchCore.matchedTokens(
        tokens,
        collection.title,
        collection.description,
        collection.tags,
      ),
      resultKind: 'content',
      title: collection.title || 'Untitled collection',
      subtitle: 'Store Collection',
      description: collection.description || null,
      imageUrl: null,
      href: `/collections/${collection.id}`,
      score,
      metadata: {
        ownerId: collection.ownerId,
      },
      highlights: {
        title: this.buildHighlightOffsets(collection.title, tokens),
        description: this.buildHighlightOffsets(collection.description, tokens),
      },
    };
  }

  private tagToItem(
    tag: { tag: string; count: number },
    query: string,
    tokens: string[],
  ): SearchItem {
    const score =
      this.scoreField(tag.tag, query, tokens, 8) +
      Math.min(6, Math.log10((tag.count || 0) + 1));
    return {
      id: tag.tag,
      type: 'tag',
      matchTier: SEARCH_TIER_TAG,
      matchReason: 'tag-match',
      matchedTokens: this.searchCore.matchedTokens(tokens, tag.tag),
      resultKind: 'tag',
      title: tag.tag,
      subtitle: `${tag.count} uses`,
      description: null,
      imageUrl: null,
      href: `/search?q=${encodeURIComponent(tag.tag)}&type=tag`,
      score,
      metadata: { usageCount: tag.count },
      highlights: {
        title: this.buildHighlightOffsets(tag.tag, tokens),
      },
    };
  }

  private async getRecentSearches(userId?: string, prefix?: string) {
    if (!userId) {
      return [] as Array<{ query: string; href: string }>;
    }

    const rows = await this.withRedisBudget(
      'LRANGE recent',
      () => this.redis!.lRange(`search:recent:${userId}`, 0, RECENT_LIMIT - 1),
      [] as string[],
    );

    return rows
      .filter((row) => (prefix ? row.startsWith(prefix) : true))
      .slice(0, 5)
      .map((row) => ({
        query: row,
        href: `/search?q=${encodeURIComponent(row)}`,
      }));
  }

  private async getCachedSearchResult(key: string) {
    const cached = await this.withRedisBudget(
      `GET ${key}`,
      () => this.redis!.get(key),
      null as string | null,
    );

    if (!cached) {
      return null;
    }

    try {
      return JSON.parse(cached) as SearchResponse;
    } catch {
      return null;
    }
  }

  private async setCachedSearchResult(key: string, value: SearchResponse) {
    await this.withRedisBudget(
      `SET ${key}`,
      () =>
        this.redis!.set(key, JSON.stringify(value), {
          EX: SEARCH_CACHE_TTL_SECONDS,
        }),
      null,
    );
  }

  private async recordSearch(userId: string | undefined, query: string) {
    const normalizedQuery = this.normalizeQuery(query);
    if (!userId || !normalizedQuery) {
      return;
    }

    await this.withRedisBudget(
      'MULTI viewer recent search activity',
      async () => {
        const pipeline = this.redis!.multi();
        pipeline.lRem(`search:recent:${userId}`, 0, normalizedQuery);
        pipeline.lPush(`search:recent:${userId}`, normalizedQuery);
        pipeline.lTrim(`search:recent:${userId}`, 0, RECENT_LIMIT - 1);
        pipeline.expire(`search:recent:${userId}`, RECENT_SEARCH_TTL_SECONDS);
        await pipeline.exec();
        return true;
      },
      false,
    );
  }

  private async getSearchCacheVersionToken(types: SearchEntityType[]) {
    const versionKeys = [
      SEARCH_RESULT_CACHE_ALL_VERSION_KEY,
      ...Array.from(new Set(types)).map(
        (type) => SEARCH_RESULT_CACHE_VERSION_KEYS[type],
      ),
    ];

    const versions = await this.withRedisBudget(
      'MGET search cache versions',
      () => this.redis!.mGet(versionKeys),
      versionKeys.map(() => null as string | null),
    );

    return versions
      .map((value) => {
        const parsed = Number(value || 0);
        return Number.isFinite(parsed) ? parsed : 0;
      })
      .join('.');
  }

  private async invalidateSearchCaches(types: SearchEntityType[]) {
    if (!this.redis) {
      return;
    }

    const versionKeys = Array.from(
      new Set([
        SEARCH_RESULT_CACHE_ALL_VERSION_KEY,
        ...types.map((type) => SEARCH_RESULT_CACHE_VERSION_KEYS[type]),
      ]),
    );

    await this.withRedisBudget(
      'INCR search cache versions',
      async () => {
        const pipeline = this.redis!.multi();
        for (const key of versionKeys) {
          pipeline.incr(key);
        }
        await pipeline.exec();
        return true;
      },
      false,
    );
  }

  private async zRangeByPrefix(
    key: string,
    prefix: string,
    offset: number,
    count: number,
  ) {
    return this.withRedisBudget(
      `ZRANGEBYLEX ${key}`,
      () =>
        this.redis!.sendCommand<string[]>([
          'ZRANGEBYLEX',
          key,
          `[${prefix}`,
          `[${prefix}\xff`,
          'LIMIT',
          String(offset),
          String(count),
        ]),
      [],
    );
  }

  private async getSuggestionDocuments(refs: string[]) {
    if (refs.length === 0) {
      return new Map<string, SuggestionPayload>();
    }

    const documentKeys = refs.map((ref) => {
      const [type, ...idParts] = ref.split(':');
      return this.suggestionDocumentKey(
        type as SearchEntityType,
        idParts.join(':'),
      );
    });

    const documents = await this.withRedisBudget(
      'MGET suggestion docs',
      () => this.redis!.mGet(documentKeys),
      refs.map(() => null as string | null),
    );

    const parsed = new Map<string, SuggestionPayload>();
    refs.forEach((ref, index) => {
      const payload = this.parseSuggestionDocument(documents[index]);
      if (payload) {
        parsed.set(ref, payload);
      }
    });

    return parsed;
  }

  private async approvedDesignTagNames(rows: Array<{ tags?: string[] | null }>) {
    const names = [...new Set(rows.flatMap(row => row.tags ?? []))];
    if (!names.length) return new Set<string>();
    const approved = await this.prisma.tag.findMany({
      where: { normalizedName: { in: names }, status: TagStatus.APPROVED, isBanned: false, aliasOfTagId: null },
      select: { normalizedName: true },
    });
    return new Set(approved.map(tag => tag.normalizedName));
  }

  private async readPublicDesignPresentations(ids: string[], includeSearchTags = false) {
    const uniqueIds = [...new Set(ids)];
    if (uniqueIds.length === 0) return new Map<string, {
      title: string | null; description: string | null; ownerId: string; brandName: string | null; imageUrl: string | null; searchTags: string[];
    }>();
    const rows = await this.prisma.collection.findMany({
      where: { ...eligibleDesignWhere(), id: { in: uniqueIds } },
      select: {
        id: true,
        title: true,
        description: true,
        ownerId: true,
        coverMediaId: true,
        tags: true,
        owner: { select: { brand: { select: { name: true } } } },
        medias: {
          where: {
            file: { processingStatus: 'READY', originalDeletedAt: null, s3Url: { not: '' } },
          },
          select: { id: true, fileUploadId: true, mediaType: true },
          orderBy: [{ orderIndex: 'asc' }, { id: 'asc' }],
        },
      },
    });
    const approvedTags = includeSearchTags ? await this.approvedDesignTagNames(rows) : new Set<string>();
    const entries = rows.map(row => {
      const image = row.medias?.find(media => media.id === row.coverMediaId) ?? row.medias?.[0];
      return { row, cover: image?.fileUploadId ?? null, clip: /VIDEO/i.test(image?.mediaType ?? '') };
    });
    const approvals = entries.flatMap(({ row, cover }) => cover ? [{
      fileId: cover,
      source: { type: 'DESIGN' as const, id: row.id },
    }] : []);
    const fileIds = [...new Set(approvals.map(({ fileId }) => fileId))];
    const originals = this.uploadService && fileIds.length
      ? await this.uploadService.getBatchAuthorizedDisplayUrls(fileIds, approvals).catch(() => new Map<string, string>())
      : new Map<string, string>();
    const approved = fileIds.filter(id => originals.has(id));
    const variants = this.uploadService && approved.length
      ? await this.uploadService.getBatchVariantDisplayUrls(approved, 'CARD').catch(() => new Map<string, string>())
      : new Map<string, string>();
    return new Map(entries.map(({ row, cover, clip }) => [row.id, {
      title: row.title,
      description: row.description,
      ownerId: row.ownerId,
      searchTags: (row.tags ?? []).filter(tag => approvedTags.has(tag)),
      brandName: row.owner?.brand?.name?.trim() || null,
      imageUrl: cover ? variants.get(cover) ?? (clip ? null : originals.get(cover) ?? null) : null,
    }]));
  }

  private async revalidateCommerceItems(
    items: SearchItem[],
    designSuggestionQuery?: string,
  ): Promise<SearchItem[]> {
    const ids = (type: SearchEntityType) =>
      items.filter((item) => item.type === type).map((item) => item.id);
    const products = ids('product'),
      brands = ids('brand'),
      collections = ids('collection'), designs = ids('design');
    const [productRows, brandRows, collectionRows, designRows] = await Promise.all([
      products.length
        ? this.prisma.product.findMany({
            where: eligibleProductWhere(new Date(), [{ id: { in: products } }]),
            select: PRODUCT_SUGGESTION_SELECT,
          })
        : [],
      brands.length
        ? this.prisma.brand.findMany({
            where: { ...eligibleBrandWhere(), id: { in: brands } },
            select: { id: true },
          })
        : [],
      collections.length
        ? this.prisma.storeCollection.findMany({
            where: {
              ...eligibleStoreCollectionWhere(),
              id: { in: collections },
            },
            select: { id: true },
          })
        : [],
      this.readPublicDesignPresentations(designs, Boolean(designSuggestionQuery)),
    ]);
    const productMap = new Map(
      productRows
        .filter((row) => isEligibleProduct(row))
        .map((row) => [row.id, this.createProductSuggestionPayload(row)]),
    );
    const brandIds = new Set(brandRows.map((row) => row.id));
    const collectionIds = new Set(collectionRows.map((row) => row.id));
    return items.flatMap((item) => {
      if (item.type === 'brand') return brandIds.has(item.id) ? [item] : [];
      if (item.type === 'collection')
        return collectionIds.has(item.id) ? [item] : [];
      if (item.type === 'design') {
        const design = designRows.get(item.id);
        if (design && designSuggestionQuery) {
          const tokens = this.tokenize(designSuggestionQuery);
          const prefix = tokens[tokens.length - 1];
          const title = design.title || 'Untitled design';
          const matchText = this.normalizeQuery(`${title} ${design.searchTags.join(' ')} ${design.description ?? ''}`);
          if (!tokens.slice(0, -1).every(token => matchText.includes(token)) ||
              !this.suggestionWords(title, design.searchTags, this.buildDescriptionTerms(design.description)).some(word => word.startsWith(prefix))) {
            return [];
          }
        }
        return design ? [{
          ...item, title: design.title || 'Untitled design', description: design.description,
          subtitle: design.brandName, imageUrl: design.imageUrl, metadata: { ownerId: design.ownerId, brandName: design.brandName, publicCover: Boolean(design.imageUrl) },
        }] : [];
      }
      if (item.type !== 'product') return [item];
      const current = productMap.get(item.id);
      if (!current || !current.imageUrl?.trim()) return [];
      const lexiconItem = item.effectivePrice !== undefined;
      if (
        lexiconItem &&
        (item.price !== current.price || item.salePrice !== current.salePrice)
      )
        return [];
      return [
        {
          ...item,
          title: current.title,
          subtitle: current.subtitle,
          description: current.description,
          imageUrl: current.imageUrl,
          price: current.price,
          salePrice: current.salePrice,
          currency: current.currency,
          metadata: lexiconItem
            ? { ...item.metadata, ...current.metadata }
            : current.metadata,
        },
      ];
    });
  }

  private async fetchSuggestionItems(
    key: string,
    normalizedQuery: string,
    limit: number,
    filter?: (payload: SuggestionPayload) => boolean,
  ) {
    const tokens = this.tokenize(normalizedQuery);
    const prefix = tokens[tokens.length - 1];
    const requiredTokens = tokens.slice(0, -1);
    const items: SearchItem[] = [];
    const seenRefs = new Set<string>();
    let offset = 0;

    while (items.length < limit && offset < SEARCH_SUGGEST_SCAN_CAP) {
      const batch = await this.zRangeByPrefix(
        key,
        prefix,
        offset,
        SEARCH_SUGGEST_SCAN_BATCH,
      );

      if (batch.length === 0) {
        break;
      }

      const refs = batch
        .map((member) => this.decodeSuggestionMember(member))
        .filter((entry): entry is { word: string; ref: string } =>
          Boolean(entry),
        )
        .map((entry) => entry.ref)
        .filter((ref) => {
          if (seenRefs.has(ref)) {
            return false;
          }
          seenRefs.add(ref);
          return true;
        });

      const documents = await this.getSuggestionDocuments(refs);

      for (const ref of refs) {
        const payload = documents.get(ref);
        if (!payload) {
          continue;
        }
        if (
          !requiredTokens.every((token) => payload.matchText.includes(token))
        ) {
          continue;
        }
        if (filter && !filter(payload)) {
          continue;
        }

        items.push(
          this.itemFromSuggestionPayload(payload, normalizedQuery, tokens),
        );
        if (items.length >= limit) {
          break;
        }
      }

      offset += batch.length;
      if (batch.length < SEARCH_SUGGEST_SCAN_BATCH) {
        break;
      }
    }

    return this.revalidateCommerceItems(items, key === SEARCH_SUGGEST_KEYS.designs ? normalizedQuery : undefined);
  }

  private async fetchSuggestionItemsWithFallback(
    key: string,
    normalizedQuery: string,
    limit: number,
    fallback: () => Promise<SearchPageResult>,
    filter?: (payload: SuggestionPayload) => boolean,
  ): Promise<SearchPageResult> {
    const redisItems = await this.fetchSuggestionItems(
      key,
      normalizedQuery,
      limit,
      filter,
    );
    if (
      redisItems.length > 0 ||
      normalizedQuery.length < SEARCH_SUGGEST_DB_FALLBACK_MIN_LENGTH
    ) {
      return {
        items: redisItems,
        total: redisItems.length,
      };
    }

    try {
      const dbResult = await fallback();
      return {
        items: dbResult.items.slice(0, limit),
        total: dbResult.total,
      };
    } catch (error: any) {
      this.logger.warn(
        `Suggestion database fallback failed for ${key}: ${error?.message || error}`,
      );
      return {
        items: redisItems,
        total: redisItems.length,
      };
    }
  }

  private async getSearchResultCount(sql: Prisma.Sql) {
    const rows =
      await this.prisma.$queryRaw<Array<{ total: bigint | number }>>(sql);
    return Number(rows?.[0]?.total ?? 0);
  }

  private async searchProfilesPage(
    query: string,
    tokens: string[],
    limit: number,
    offset: number,
  ): Promise<SearchPageResult> {
    const compactQuery = this.compactHandleQuery(query);
    const ilikePat = `%${query}%`;
    const prefixPat = `${query}%`;
    const compactIlikePat = `%${compactQuery}%`;
    const compactPrefixPat = `${compactQuery}%`;

    const rows = await this.prisma.$queryRaw<ProfileSearchRow[]>(Prisma.sql`
      WITH public_profiles AS (
        SELECT
          u."_id" AS id,
          CASE WHEN (NOT (b."_id" IS NOT NULL OR u."type"::text = 'BRAND') AND up."showUsername" IS NOT FALSE) OR (b."_id" IS NOT NULL AND up."showUsername" IS TRUE) THEN u.username ELSE NULL END AS username,
          CASE WHEN (b."_id" IS NOT NULL OR u."type"::text = 'BRAND') THEN NULL ELSE up."firstName" END AS "firstName",
          CASE WHEN (b."_id" IS NOT NULL OR u."type"::text = 'BRAND') THEN NULL ELSE up."lastName" END AS "lastName",
          CASE WHEN (b."_id" IS NOT NULL OR u."type"::text = 'BRAND') THEN NULL ELSE up."profileImage" END AS "profileImage",
          up."showUsername" AS "showUsername",
          (b."_id" IS NOT NULL OR u."type"::text = 'BRAND') AS "isBrand",
          b."_id" AS "brandId",
          b.name AS "brandName",
          b.description AS "brandDescription",
          b.tagline AS "brandTagline",
          b.logo AS "brandLogo",
          b.tags AS "brandTags",
          b."isStoreOpen" AS "isStoreOpen",
          lower(regexp_replace(immutable_unaccent(COALESCE(CASE WHEN (NOT (b."_id" IS NOT NULL OR u."type"::text = 'BRAND') AND up."showUsername" IS NOT FALSE) OR (b."_id" IS NOT NULL AND up."showUsername" IS TRUE) THEN u.username ELSE NULL END, '')), '[^[:alnum:]]+', '', 'g')) AS compact_username,
          immutable_unaccent(COALESCE(b.name, '')) AS normalized_brand_name,
          immutable_unaccent(CASE WHEN (b."_id" IS NOT NULL OR u."type"::text = 'BRAND') THEN '' ELSE CONCAT_WS(' ', up."firstName", up."lastName") END) AS normalized_full_name
        FROM "User" u
        INNER JOIN "UserProfile" up ON up."userId" = u."_id"
        LEFT JOIN "Brand" b ON b."ownerId" = u."_id"
        WHERE u.status = ${UserStatus.ACTIVE}
          AND u."isActive" = 'Active'
          AND u.role = 'User'
          AND up."profileVisibility" = ${ProfileVisibility.UNLOCKED}
      )
      SELECT
        id,
        username,
        "firstName",
        "lastName",
        "profileImage",
        "showUsername",
        "isBrand",
        "brandId",
        "brandName",
        "brandDescription",
        "brandTagline",
        "brandLogo",
        "brandTags",
        "isStoreOpen",
        CASE
          WHEN compact_username = ${compactQuery} THEN 1000
          WHEN normalized_brand_name ILIKE immutable_unaccent(${query})
            OR normalized_full_name ILIKE immutable_unaccent(${query}) THEN 900
          WHEN compact_username LIKE ${compactPrefixPat} THEN 800
          WHEN normalized_brand_name ILIKE immutable_unaccent(${prefixPat}) THEN 760
          WHEN normalized_full_name ILIKE immutable_unaccent(${prefixPat}) THEN 740
          WHEN compact_username LIKE ${compactIlikePat} THEN 650
          WHEN normalized_brand_name ILIKE immutable_unaccent(${ilikePat}) THEN 620
          WHEN normalized_full_name ILIKE immutable_unaccent(${ilikePat}) THEN 600
          WHEN EXISTS (
            SELECT 1 FROM unnest(COALESCE("brandTags", ARRAY[]::text[])) tag
            WHERE immutable_unaccent(tag) ILIKE immutable_unaccent(${ilikePat})
          ) THEN 320
          ELSE GREATEST(
            similarity(normalized_brand_name, immutable_unaccent(${query})),
            similarity(normalized_full_name, immutable_unaccent(${query})),
            similarity(compact_username, ${compactQuery})
          ) * 100
        END + CASE WHEN "isStoreOpen" = true THEN 5 ELSE 0 END AS score
      FROM public_profiles
      WHERE
        compact_username LIKE ${compactIlikePat}
        OR normalized_brand_name ILIKE immutable_unaccent(${ilikePat})
        OR normalized_full_name ILIKE immutable_unaccent(${ilikePat})
        OR EXISTS (
          SELECT 1 FROM unnest(COALESCE("brandTags", ARRAY[]::text[])) tag
          WHERE immutable_unaccent(tag) ILIKE immutable_unaccent(${ilikePat})
        )
        OR GREATEST(
          similarity(normalized_brand_name, immutable_unaccent(${query})),
          similarity(normalized_full_name, immutable_unaccent(${query})),
          similarity(compact_username, ${compactQuery})
        ) >= ${SEARCH_SIMILARITY_THRESHOLD}
      ORDER BY score DESC, username ASC, id ASC
      LIMIT ${limit} OFFSET ${offset}
    `);

    const total = await this.getSearchResultCount(Prisma.sql`
      WITH public_profiles AS (
        SELECT
          u."_id" AS id,
          lower(regexp_replace(immutable_unaccent(COALESCE(CASE WHEN (NOT (b."_id" IS NOT NULL OR u."type"::text = 'BRAND') AND up."showUsername" IS NOT FALSE) OR (b."_id" IS NOT NULL AND up."showUsername" IS TRUE) THEN u.username ELSE NULL END, '')), '[^[:alnum:]]+', '', 'g')) AS compact_username,
          immutable_unaccent(COALESCE(b.name, '')) AS normalized_brand_name,
          immutable_unaccent(CASE WHEN (b."_id" IS NOT NULL OR u."type"::text = 'BRAND') THEN '' ELSE CONCAT_WS(' ', up."firstName", up."lastName") END) AS normalized_full_name,
          b.tags AS "brandTags"
        FROM "User" u
        INNER JOIN "UserProfile" up ON up."userId" = u."_id"
        LEFT JOIN "Brand" b ON b."ownerId" = u."_id"
        WHERE u.status = ${UserStatus.ACTIVE}
          AND u."isActive" = 'Active'
          AND u.role = 'User'
          AND up."profileVisibility" = ${ProfileVisibility.UNLOCKED}
      )
      SELECT COUNT(*)::bigint AS total
      FROM public_profiles
      WHERE
        compact_username LIKE ${compactIlikePat}
        OR normalized_brand_name ILIKE immutable_unaccent(${ilikePat})
        OR normalized_full_name ILIKE immutable_unaccent(${ilikePat})
        OR EXISTS (
          SELECT 1 FROM unnest(COALESCE("brandTags", ARRAY[]::text[])) tag
          WHERE immutable_unaccent(tag) ILIKE immutable_unaccent(${ilikePat})
        )
        OR GREATEST(
          similarity(normalized_brand_name, immutable_unaccent(${query})),
          similarity(normalized_full_name, immutable_unaccent(${query})),
          similarity(compact_username, ${compactQuery})
        ) >= ${SEARCH_SIMILARITY_THRESHOLD}
    `);

    return {
      items: rows.map((row) => this.profileToItem(row, query, tokens)),
      total,
    };
  }

  private publicCommerceTagVector(tags: Prisma.Sql, weight: 'B' | 'C') {
    return Prisma.sql`setweight(to_tsvector('english', immutable_unaccent(COALESCE((
      SELECT string_agg(source.name, ' ' ORDER BY source.pos)
      FROM unnest(${tags}) WITH ORDINALITY AS source(name, pos)
      LEFT JOIN "Tag" tag ON tag."normalizedName" = source.name
      WHERE tag."normalizedName" IS NULL OR (tag.status = 'APPROVED' AND NOT tag."isBanned")
    ), ''))), ${weight}::"char")`;
  }

  private async searchProductsPage(
    query: string,
    tokens: string[],
    limit: number,
    offset: number,
    brandId?: string,
  ): Promise<SearchPageResult> {
    const eligibility = eligibleProductSql(new Date());
    const brandFilter = brandId
      ? Prisma.sql`AND p."brandId" = ${brandId}`
      : Prisma.empty;
    const prodIlikePat = `%${query}%`;
    const coverageTokens = this.searchCore.commerceGateTokens(tokens);
    const tokenArray = this.buildTokenArraySql(coverageTokens);
    const productCoverage = this.tokenCoverageGate(
      coverageTokens,
      Prisma.sql`immutable_unaccent(COALESCE(p.name, '') || ' ' || COALESCE(p."brandNameCache", '') || ' ' || COALESCE(p.description, ''))`,
    );

    const cleanVector = Prisma.sql`
      setweight(to_tsvector('english', immutable_unaccent(COALESCE(p.name, ''))), 'A')
      || setweight(to_tsvector('english', immutable_unaccent(COALESCE(p.description, ''))), 'B')
      || setweight(to_tsvector('english', immutable_unaccent(COALESCE(p."brandNameCache", ''))), 'C')
      || setweight(to_tsvector('english', immutable_unaccent(COALESCE(p.materials, ''))), 'D')
      || ${this.publicCommerceTagVector(Prisma.sql`p.tags`, 'B')}
    `;
    const visibleVector = Prisma.sql`
      CASE WHEN EXISTS (
        SELECT 1
        FROM unnest(p.tags) AS source(name)
        JOIN "Tag" tag ON tag."normalizedName" = source.name
        WHERE tag.status <> 'APPROVED' OR tag."isBanned"
      ) THEN (${cleanVector}) ELSE COALESCE(p.search_vector, ''::tsvector) END
    `;
    const rows = await this.prisma.$queryRaw<ProductSearchRow[]>(Prisma.sql`
      WITH search_params AS (
        SELECT
          websearch_to_tsquery('english', immutable_unaccent(${query})) AS tsq,
          immutable_unaccent(${query}) AS normalized_query,
          ${tokenArray} AS query_tokens
      ),
      fts AS (
        SELECT
          p."_id" AS id,
          p.name,
          p.description,
          p.thumbnail,
          p.images,
          p.price,
          p."salePrice" AS "salePrice",
          p.currency,
          p.slug,
          p."brandId" AS "brandId",
          b.name AS "brandName",
          b."ownerId" AS "brandOwnerId",
          ts_rank_cd((${visibleVector}), sp.tsq) * 100
            + LEAST(10, LN(GREATEST(p."viewsCount", 0) + 1)) AS score,
          0 AS source_rank
        FROM "Product" p
        INNER JOIN "Brand" b ON b."_id" = p."brandId"
        CROSS JOIN search_params sp
        WHERE ${eligibility}
          ${brandFilter}
          AND p.search_vector @@ sp.tsq
          AND (${visibleVector}) @@ sp.tsq${productCoverage}
      ),
      trgm AS (
        SELECT
          p."_id" AS id,
          p.name,
          p.description,
          p.thumbnail,
          p.images,
          p.price,
          p."salePrice" AS "salePrice",
          p.currency,
          p.slug,
          p."brandId" AS "brandId",
          b.name AS "brandName",
          b."ownerId" AS "brandOwnerId",
          GREATEST(
            similarity(immutable_unaccent(COALESCE(p.name, '')), sp.normalized_query),
            similarity(immutable_unaccent(COALESCE(p."brandNameCache", '')), sp.normalized_query)
          ) * 100
            + LEAST(10, LN(GREATEST(p."viewsCount", 0) + 1)) AS score,
          1 AS source_rank
        FROM "Product" p
        INNER JOIN "Brand" b ON b."_id" = p."brandId"
        CROSS JOIN search_params sp
        WHERE ${eligibility}
          ${brandFilter}
          AND NOT EXISTS (SELECT 1 FROM fts WHERE fts.id = p."_id")
          AND GREATEST(
            similarity(immutable_unaccent(COALESCE(p.name, '')), sp.normalized_query),
            similarity(immutable_unaccent(COALESCE(p."brandNameCache", '')), sp.normalized_query)
          ) >= ${SEARCH_SIMILARITY_THRESHOLD}${productCoverage}
      ),
      ilike_fallback AS (
        SELECT
          p."_id" AS id,
          p.name,
          p.description,
          p.thumbnail,
          p.images,
          p.price,
          p."salePrice" AS "salePrice",
          p.currency,
          p.slug,
          p."brandId" AS "brandId",
          b.name AS "brandName",
          b."ownerId" AS "brandOwnerId",
          LEAST(10, LN(GREATEST(p."viewsCount", 0) + 1)) + 1 AS score,
          2 AS source_rank
        FROM "Product" p
        INNER JOIN "Brand" b ON b."_id" = p."brandId"
        CROSS JOIN search_params sp
        WHERE ${eligibility}
          ${brandFilter}
          AND NOT EXISTS (SELECT 1 FROM fts WHERE fts.id = p."_id")
          AND NOT EXISTS (SELECT 1 FROM trgm WHERE trgm.id = p."_id")
          AND (
            immutable_unaccent(COALESCE(p.name, '')) ILIKE immutable_unaccent(${prodIlikePat})
            OR immutable_unaccent(COALESCE(p.description, '')) ILIKE immutable_unaccent(${prodIlikePat})
            OR immutable_unaccent(COALESCE(p."brandNameCache", '')) ILIKE immutable_unaccent(${prodIlikePat})
          )${productCoverage}
      )
      SELECT id, name, description, thumbnail, images, price, "salePrice", currency, slug, "brandId", "brandName", "brandOwnerId", score
      FROM (
        SELECT * FROM fts
        UNION ALL
        SELECT * FROM trgm
        UNION ALL
        SELECT * FROM ilike_fallback
      ) ranked
      ORDER BY source_rank ASC, score DESC, id ASC
      LIMIT ${limit} OFFSET ${offset}
    `);

    const total = await this.getSearchResultCount(Prisma.sql`
      WITH search_params AS (
        SELECT
          websearch_to_tsquery('english', immutable_unaccent(${query})) AS tsq,
          immutable_unaccent(${query}) AS normalized_query,
          ${tokenArray} AS query_tokens
      ),
      fts AS (
        SELECT p."_id" AS id
        FROM "Product" p
        INNER JOIN "Brand" b ON b."_id" = p."brandId"
        CROSS JOIN search_params sp
        WHERE ${eligibility}
          ${brandFilter}
          AND p.search_vector @@ sp.tsq
          AND (${visibleVector}) @@ sp.tsq${productCoverage}
      ),
      trgm AS (
        SELECT p."_id" AS id
        FROM "Product" p
        INNER JOIN "Brand" b ON b."_id" = p."brandId"
        CROSS JOIN search_params sp
        WHERE ${eligibility}
          ${brandFilter}
          AND NOT EXISTS (SELECT 1 FROM fts WHERE fts.id = p."_id")
          AND GREATEST(
            similarity(immutable_unaccent(COALESCE(p.name, '')), sp.normalized_query),
            similarity(immutable_unaccent(COALESCE(p."brandNameCache", '')), sp.normalized_query)
          ) >= ${SEARCH_SIMILARITY_THRESHOLD}${productCoverage}
      ),
      ilike_fallback AS (
        SELECT p."_id" AS id
        FROM "Product" p
        INNER JOIN "Brand" b ON b."_id" = p."brandId"
        CROSS JOIN search_params sp
        WHERE ${eligibility}
          ${brandFilter}
          AND NOT EXISTS (SELECT 1 FROM fts WHERE fts.id = p."_id")
          AND NOT EXISTS (SELECT 1 FROM trgm WHERE trgm.id = p."_id")
          AND (
            immutable_unaccent(COALESCE(p.name, '')) ILIKE immutable_unaccent(${prodIlikePat})
            OR immutable_unaccent(COALESCE(p.description, '')) ILIKE immutable_unaccent(${prodIlikePat})
            OR immutable_unaccent(COALESCE(p."brandNameCache", '')) ILIKE immutable_unaccent(${prodIlikePat})
          )${productCoverage}
      )
      SELECT COUNT(*)::bigint AS total
      FROM (
        SELECT id FROM fts
        UNION ALL
        SELECT id FROM trgm
        UNION ALL
        SELECT id FROM ilike_fallback
      ) ranked
    `);

    return {
      items: rows
        .filter((row) => usableProductImage(row))
        .map((row) =>
          this.productToItem(
            {
              id: row.id,
              name: row.name,
              description: row.description,
              thumbnail: row.thumbnail,
              images: row.images || [],
              price: row.price,
              salePrice: row.salePrice,
              currency: row.currency,
              slug: row.slug,
              brandId: row.brandId,
              brand: {
                name: row.brandName,
                ownerId: row.brandOwnerId,
              },
              viewsCount: 0,
              tags: [],
            },
            query,
            tokens,
          ),
        ),
      total,
    };
  }

  private async searchBrandsPage(
    query: string,
    tokens: string[],
    limit: number,
    offset: number,
  ): Promise<SearchPageResult> {
    const coverageTokens = this.searchCore.commerceGateTokens(tokens);
    const tokenArray = this.buildTokenArraySql(coverageTokens);
    const brandCoverage = this.tokenCoverageGate(
      coverageTokens,
      Prisma.sql`immutable_unaccent(COALESCE(b.name, '') || ' ' || COALESCE(b.tagline, '') || ' ' || COALESCE(b.description, ''))`,
    );
    const cleanVector = Prisma.sql`
      setweight(to_tsvector('english', immutable_unaccent(COALESCE(b.name, ''))), 'A')
      || setweight(to_tsvector('english', immutable_unaccent(COALESCE(b.description, ''))), 'B')
      || setweight(to_tsvector('english', immutable_unaccent(COALESCE(b.tagline, ''))), 'B')
      || ${this.publicCommerceTagVector(Prisma.sql`b.tags`, 'C')}
    `;
    const visibleVector = Prisma.sql`
      CASE WHEN EXISTS (
        SELECT 1
        FROM unnest(b.tags) AS source(name)
        JOIN "Tag" tag ON tag."normalizedName" = source.name
        WHERE tag.status <> 'APPROVED' OR tag."isBanned"
      ) THEN (${cleanVector}) ELSE COALESCE(b.search_vector, ''::tsvector) END
    `;
    const rows = await this.prisma.$queryRaw<BrandSearchRow[]>(Prisma.sql`
      WITH search_params AS (
        SELECT
          websearch_to_tsquery('english', immutable_unaccent(${query})) AS tsq,
          immutable_unaccent(${query}) AS normalized_query,
          ${tokenArray} AS query_tokens
      ),
      fts AS (
        SELECT
          b."_id" AS id,
          b."ownerId" AS "ownerId",
          b.name,
          b.description,
          b.tagline,
          b.logo,
          b."isStoreOpen" AS "isStoreOpen",
          ts_rank_cd((${visibleVector}), sp.tsq) * 100 AS score,
          0 AS source_rank
        FROM "Brand" b
        CROSS JOIN search_params sp
        WHERE ${eligibleBrandSql()}
          AND b.search_vector @@ sp.tsq
          AND (${visibleVector}) @@ sp.tsq${brandCoverage}
      ),
      trgm AS (
        SELECT
          b."_id" AS id,
          b."ownerId" AS "ownerId",
          b.name,
          b.description,
          b.tagline,
          b.logo,
          b."isStoreOpen" AS "isStoreOpen",
          similarity(immutable_unaccent(COALESCE(b.name, '')), sp.normalized_query) * 100 AS score,
          1 AS source_rank
        FROM "Brand" b
        CROSS JOIN search_params sp
        WHERE ${eligibleBrandSql()}
          AND NOT EXISTS (SELECT 1 FROM fts WHERE fts.id = b."_id")
          AND similarity(immutable_unaccent(COALESCE(b.name, '')), sp.normalized_query) >= ${SEARCH_SIMILARITY_THRESHOLD}${brandCoverage}
      )
      SELECT id, "ownerId", name, description, tagline, logo, "isStoreOpen", score
      FROM (
        SELECT * FROM fts
        UNION ALL
        SELECT * FROM trgm
      ) ranked
      ORDER BY source_rank ASC, score DESC, id ASC
      LIMIT ${limit} OFFSET ${offset}
    `);

    const total = await this.getSearchResultCount(Prisma.sql`
      WITH search_params AS (
        SELECT
          websearch_to_tsquery('english', immutable_unaccent(${query})) AS tsq,
          immutable_unaccent(${query}) AS normalized_query,
          ${tokenArray} AS query_tokens
      ),
      fts AS (
        SELECT b."_id" AS id
        FROM "Brand" b
        CROSS JOIN search_params sp
        WHERE ${eligibleBrandSql()}
          AND b.search_vector @@ sp.tsq
          AND (${visibleVector}) @@ sp.tsq${brandCoverage}
      ),
      trgm AS (
        SELECT b."_id" AS id
        FROM "Brand" b
        CROSS JOIN search_params sp
        WHERE ${eligibleBrandSql()}
          AND NOT EXISTS (SELECT 1 FROM fts WHERE fts.id = b."_id")
          AND similarity(immutable_unaccent(COALESCE(b.name, '')), sp.normalized_query) >= ${SEARCH_SIMILARITY_THRESHOLD}${brandCoverage}
      )
      SELECT COUNT(*)::bigint AS total
      FROM (
        SELECT id FROM fts
        UNION ALL
        SELECT id FROM trgm
      ) ranked
    `);

    return {
      items: rows.map((row) => this.brandToItem(row, query, tokens)),
      total,
    };
  }

  private async searchDesignsPage(
    query: string,
    tokens: string[],
    limit: number,
    offset: number,
  ): Promise<SearchPageResult> {
    const ilikePat = `%${query}%`;
    const coverageTokens = this.searchCore.commerceGateTokens(tokens);
    const tokenArray = this.buildTokenArraySql(coverageTokens);
    const approvedTagText = Prisma.sql`COALESCE((
        SELECT string_agg(tag."normalizedName", ' ' ORDER BY source.pos)
        FROM unnest(c.tags) WITH ORDINALITY AS source(name, pos)
        JOIN "Tag" tag ON tag."normalizedName" = source.name
        WHERE tag.status = 'APPROVED' AND NOT tag."isBanned" AND tag."aliasOfTagId" IS NULL
      ), '')`;
    const designCoverage = this.tokenCoverageGate(
      coverageTokens,
      Prisma.sql`immutable_unaccent(COALESCE(c.title, '') || ' ' || COALESCE(c.description, '') || ' ' || (${approvedTagText}))`,
    );
    const cleanVector = Prisma.sql`
      setweight(to_tsvector('english', immutable_unaccent(COALESCE(c.title, ''))), 'A')
      || setweight(to_tsvector('english', immutable_unaccent(COALESCE(c.description, ''))), 'B')
      || setweight(to_tsvector('english', immutable_unaccent(${approvedTagText})), 'B')
    `;
    const visibleVector = Prisma.sql`
      CASE WHEN EXISTS (
        SELECT 1
        FROM unnest(c.tags) AS source(name)
        LEFT JOIN "Tag" tag ON tag."normalizedName" = source.name
        WHERE tag."normalizedName" IS NULL OR tag."aliasOfTagId" IS NOT NULL OR tag.status <> 'APPROVED' OR tag."isBanned"
      ) THEN (${cleanVector}) ELSE COALESCE(c.search_vector, ''::tsvector) END
    `;
    const rows = await this.prisma.$queryRaw<CollectionSearchRow[]>(Prisma.sql`
      WITH search_params AS (
        SELECT
          websearch_to_tsquery('english', immutable_unaccent(${query})) AS tsq,
          immutable_unaccent(${query}) AS normalized_query,
          ${tokenArray} AS query_tokens
      ),
      fts AS (
        SELECT
          c."_id" AS id,
          c."ownerId" AS "ownerId",
          c.title,
          c.description,
          c."viewsCount" AS "viewsCount",
          ts_rank_cd((${visibleVector}), sp.tsq) * 100
            + LEAST(8, LN(GREATEST(c."viewsCount", 0) + 1)) AS score,
          0 AS source_rank
        FROM "Collection" c
        CROSS JOIN search_params sp
        WHERE ${eligibleDesignSql()}
          AND c.search_vector @@ sp.tsq
          AND (${visibleVector}) @@ sp.tsq${designCoverage}
      ),
      trgm AS (
        SELECT
          c."_id" AS id,
          c."ownerId" AS "ownerId",
          c.title,
          c.description,
          c."viewsCount" AS "viewsCount",
          similarity(immutable_unaccent(COALESCE(c.title, '')), sp.normalized_query) * 100
            + LEAST(8, LN(GREATEST(c."viewsCount", 0) + 1)) AS score,
          1 AS source_rank
        FROM "Collection" c
        CROSS JOIN search_params sp
        WHERE ${eligibleDesignSql()}
          AND NOT EXISTS (SELECT 1 FROM fts WHERE fts.id = c."_id")
          AND similarity(immutable_unaccent(COALESCE(c.title, '')), sp.normalized_query) >= ${SEARCH_SIMILARITY_THRESHOLD}${designCoverage}
      ),
      ilike_fallback AS (
        SELECT
          c."_id" AS id,
          c."ownerId" AS "ownerId",
          c.title,
          c.description,
          c."viewsCount" AS "viewsCount",
          LEAST(8, LN(GREATEST(c."viewsCount", 0) + 1)) + 1 AS score,
          2 AS source_rank
        FROM "Collection" c
        CROSS JOIN search_params sp
        WHERE ${eligibleDesignSql()}
          AND NOT EXISTS (SELECT 1 FROM fts WHERE fts.id = c."_id")
          AND NOT EXISTS (SELECT 1 FROM trgm WHERE trgm.id = c."_id")
          AND (
            immutable_unaccent(COALESCE(c.title, '')) ILIKE immutable_unaccent(${ilikePat})
            OR immutable_unaccent(COALESCE(c.description, '')) ILIKE immutable_unaccent(${ilikePat})
            OR immutable_unaccent(${approvedTagText}) ILIKE immutable_unaccent(${ilikePat})
          )${designCoverage}
      )
      SELECT id, "ownerId", title, description, "viewsCount", score
      FROM (
        SELECT * FROM fts
        UNION ALL
        SELECT * FROM trgm
        UNION ALL
        SELECT * FROM ilike_fallback
      ) ranked
      ORDER BY source_rank ASC, score DESC, id ASC
      LIMIT ${limit} OFFSET ${offset}
    `);

    const total = await this.getSearchResultCount(Prisma.sql`
      WITH search_params AS (
        SELECT
          websearch_to_tsquery('english', immutable_unaccent(${query})) AS tsq,
          immutable_unaccent(${query}) AS normalized_query,
          ${tokenArray} AS query_tokens
      ),
      fts AS (
        SELECT c."_id" AS id
        FROM "Collection" c
        CROSS JOIN search_params sp
        WHERE ${eligibleDesignSql()}
          AND c.search_vector @@ sp.tsq
          AND (${visibleVector}) @@ sp.tsq${designCoverage}
      ),
      trgm AS (
        SELECT c."_id" AS id
        FROM "Collection" c
        CROSS JOIN search_params sp
        WHERE ${eligibleDesignSql()}
          AND NOT EXISTS (SELECT 1 FROM fts WHERE fts.id = c."_id")
          AND similarity(immutable_unaccent(COALESCE(c.title, '')), sp.normalized_query) >= ${SEARCH_SIMILARITY_THRESHOLD}${designCoverage}
      ),
      ilike_fallback AS (
        SELECT c."_id" AS id
        FROM "Collection" c
        CROSS JOIN search_params sp
        WHERE ${eligibleDesignSql()}
          AND NOT EXISTS (SELECT 1 FROM fts WHERE fts.id = c."_id")
          AND NOT EXISTS (SELECT 1 FROM trgm WHERE trgm.id = c."_id")
          AND (
            immutable_unaccent(COALESCE(c.title, '')) ILIKE immutable_unaccent(${ilikePat})
            OR immutable_unaccent(COALESCE(c.description, '')) ILIKE immutable_unaccent(${ilikePat})
            OR immutable_unaccent(${approvedTagText}) ILIKE immutable_unaccent(${ilikePat})
          )${designCoverage}
      )
      SELECT COUNT(*)::bigint AS total
      FROM (
        SELECT id FROM fts
        UNION ALL
        SELECT id FROM trgm
        UNION ALL
        SELECT id FROM ilike_fallback
      ) ranked
    `);

    const designs = await this.readPublicDesignPresentations(rows.map(row => row.id));
    return {
      items: rows.flatMap(row => {
        const display = designs.get(row.id);
        return display ? [{
          ...this.designToItem(row, query, tokens),
          title: display.title || 'Untitled design',
          description: display.description,
          subtitle: display.brandName,
          imageUrl: display.imageUrl,
          metadata: { ownerId: display.ownerId, brandName: display.brandName, publicCover: Boolean(display.imageUrl) },
        }] : [];
      }),
      total,
    };
  }

  private async searchCollectionsPage(
    query: string,
    tokens: string[],
    limit: number,
    offset: number,
    ownerId?: string,
  ): Promise<SearchPageResult> {
    const eligibility = eligibleStoreCollectionSql(new Date());
    const ownerFilter = ownerId
      ? Prisma.sql`AND sc."ownerId" = ${ownerId}`
      : Prisma.empty;
    const coverageTokens = this.searchCore.commerceGateTokens(tokens);
    const tokenArray = this.buildTokenArraySql(coverageTokens);
    const collectionCoverage = this.tokenCoverageGate(
      coverageTokens,
      Prisma.sql`immutable_unaccent(COALESCE(sc.title, '') || ' ' || COALESCE(sc.description, ''))`,
    );

    const cleanVector = Prisma.sql`
      setweight(to_tsvector('english', immutable_unaccent(COALESCE(sc.title, ''))), 'A')
      || setweight(to_tsvector('english', immutable_unaccent(COALESCE(sc.description, ''))), 'B')
      || ${this.publicCommerceTagVector(Prisma.sql`sc.tags`, 'B')}
    `;
    const visibleVector = Prisma.sql`
      CASE WHEN EXISTS (
        SELECT 1
        FROM unnest(sc.tags) AS source(name)
        JOIN "Tag" tag ON tag."normalizedName" = source.name
        WHERE tag.status <> 'APPROVED' OR tag."isBanned"
      ) THEN (${cleanVector}) ELSE COALESCE(sc.search_vector, ''::tsvector) END
    `;
    const rows = await this.prisma.$queryRaw<CollectionSearchRow[]>(Prisma.sql`
      WITH search_params AS (
        SELECT
          websearch_to_tsquery('english', immutable_unaccent(${query})) AS tsq,
          immutable_unaccent(${query}) AS normalized_query,
          ${tokenArray} AS query_tokens
      ),
      fts AS (
        SELECT
          sc."_id" AS id,
          sc."ownerId" AS "ownerId",
          sc.title,
          sc.description,
          sc."viewsCount" AS "viewsCount",
          ts_rank_cd((${visibleVector}), sp.tsq) * 100
            + LEAST(8, LN(GREATEST(sc."viewsCount", 0) + 1)) AS score,
          0 AS source_rank
        FROM "StoreCollection" sc
        CROSS JOIN search_params sp
        WHERE ${eligibility}
          ${ownerFilter}
          AND sc.search_vector @@ sp.tsq
          AND (${visibleVector}) @@ sp.tsq${collectionCoverage}
      ),
      trgm AS (
        SELECT
          sc."_id" AS id,
          sc."ownerId" AS "ownerId",
          sc.title,
          sc.description,
          sc."viewsCount" AS "viewsCount",
          similarity(immutable_unaccent(COALESCE(sc.title, '')), sp.normalized_query) * 100
            + LEAST(8, LN(GREATEST(sc."viewsCount", 0) + 1)) AS score,
          1 AS source_rank
        FROM "StoreCollection" sc
        CROSS JOIN search_params sp
        WHERE ${eligibility}
          ${ownerFilter}
          AND NOT EXISTS (SELECT 1 FROM fts WHERE fts.id = sc."_id")
          AND similarity(immutable_unaccent(COALESCE(sc.title, '')), sp.normalized_query) >= ${SEARCH_SIMILARITY_THRESHOLD}${collectionCoverage}
      )
      SELECT id, "ownerId", title, description, "viewsCount", score
      FROM (
        SELECT * FROM fts
        UNION ALL
        SELECT * FROM trgm
      ) ranked
      ORDER BY source_rank ASC, score DESC, id ASC
      LIMIT ${limit} OFFSET ${offset}
    `);

    const total = await this.getSearchResultCount(Prisma.sql`
      WITH search_params AS (
        SELECT
          websearch_to_tsquery('english', immutable_unaccent(${query})) AS tsq,
          immutable_unaccent(${query}) AS normalized_query,
          ${tokenArray} AS query_tokens
      ),
      fts AS (
        SELECT sc."_id" AS id
        FROM "StoreCollection" sc
        CROSS JOIN search_params sp
        WHERE ${eligibility}
          ${ownerFilter}
          AND sc.search_vector @@ sp.tsq
          AND (${visibleVector}) @@ sp.tsq${collectionCoverage}
      ),
      trgm AS (
        SELECT sc."_id" AS id
        FROM "StoreCollection" sc
        CROSS JOIN search_params sp
        WHERE ${eligibility}
          ${ownerFilter}
          AND NOT EXISTS (SELECT 1 FROM fts WHERE fts.id = sc."_id")
          AND similarity(immutable_unaccent(COALESCE(sc.title, '')), sp.normalized_query) >= ${SEARCH_SIMILARITY_THRESHOLD}${collectionCoverage}
      )
      SELECT COUNT(*)::bigint AS total
      FROM (
        SELECT id FROM fts
        UNION ALL
        SELECT id FROM trgm
      ) ranked
    `);

    const covers = await this.readStoreCollectionCovers(rows.map((row) => row.id));
    return {
      items: rows.map((row) => ({
        ...this.collectionToItem(row, query, tokens),
        imageUrl: covers.get(row.id) ?? null,
      })),
      total,
    };
  }

  /** First usable picture of a public product in each store collection, primary product first. */
  private async readStoreCollectionCovers(ids: string[]): Promise<Map<string, string>> {
    const covers = new Map<string, string>();
    const uniqueIds = [...new Set(ids)];
    if (!uniqueIds.length || !this.prisma.storeCollectionProduct?.findMany) return covers;
    const links = await this.prisma.storeCollectionProduct
      .findMany({
        where: { collectionId: { in: uniqueIds }, product: eligibleProductWhere() },
        select: { collectionId: true, product: { select: { thumbnail: true, images: true } } },
        orderBy: [{ isPrimary: 'desc' }, { orderIndex: 'asc' }, { id: 'asc' }],
      })
      .catch(() => []);
    for (const link of links) {
      if (covers.has(link.collectionId)) continue;
      const image = usableProductImage(link.product);
      if (image) covers.set(link.collectionId, image);
    }
    return covers;
  }

  private async searchTagsPage(
    query: string,
    tokens: string[],
    limit: number,
    offset: number,
  ): Promise<SearchPageResult> {
    const total = await this.prisma.tag.count({
      where: {
        ...this.searchCore.visibility.publicTagWhere(),
        normalizedName: { startsWith: query },
      },
    });

    const rows = await this.prisma.tag.findMany({
      where: {
        ...this.searchCore.visibility.publicTagWhere(),
        normalizedName: { startsWith: query },
      },
      orderBy: [
        { usageCount: 'desc' },
        { lastUsedAt: 'desc' },
        { normalizedName: 'asc' },
      ],
      take: limit,
      skip: offset,
      select: {
        normalizedName: true,
        usageCount: true,
      },
    });

    return {
      items: rows.map((row) =>
        this.tagToItem(
          { tag: row.normalizedName, count: row.usageCount },
          query,
          tokens,
        ),
      ),
      total,
    };
  }

  private emptyCounts(): Record<SearchEntityType, number> {
    return {
      profile: 0,
      product: 0,
      brand: 0,
      design: 0,
      collection: 0,
      tag: 0,
    };
  }

  private scheduleSearchSync(task: () => Promise<void>) {
    void task().catch((error: any) => {
      this.logger.warn(`Search sync failed: ${error?.message || error}`);
    });
  }

  private async dispatchSearchSyncJob(job: SearchSyncJob) {
    if (this.searchQueue) {
      await this.searchQueue.enqueueSync(job);
      return;
    }

    this.scheduleSearchSync(() => this.processSearchSyncJob(job));
  }

  async processSearchSyncJob(job: SearchSyncJob) {
    switch (job.target) {
      case 'profile':
        await this.invalidateSearchCaches(['profile']);
        return;
      case 'product':
        await this.invalidateSearchCaches(['product']);
        if (job.mode === 'entity' && job.id) {
          await this.syncProductSuggestionById(job.id);
        } else {
          await this.rebuildProductSuggestions();
        }
        return;
      case 'brand':
        await this.invalidateSearchCaches(['profile', 'brand', 'product']);
        if (job.mode === 'entity' && job.id) {
          await Promise.all([
            this.syncBrandSuggestionById(job.id),
            this.syncProductsForBrand(job.id),
          ]);
        } else {
          await Promise.all([
            this.rebuildBrandSuggestions(),
            this.rebuildProductSuggestions(),
          ]);
        }
        return;
      case 'design':
        await this.invalidateSearchCaches(['design']);
        if (job.mode === 'entity' && job.id) {
          await this.syncDesignSuggestionById(job.id);
        } else {
          await this.rebuildDesignSuggestions();
        }
        return;
      case 'collection':
        await this.invalidateSearchCaches(['collection']);
        if (job.mode === 'entity' && job.id) {
          await this.syncStoreCollectionSuggestionById(job.id);
        } else {
          await this.rebuildStoreCollectionSuggestions();
        }
        return;
      case 'tag':
        await this.invalidateSearchCaches(['tag']);
        if (job.mode === 'entity' && job.id) {
          await this.syncTagSuggestionById(job.id);
        } else {
          await this.rebuildTagSuggestions();
        }
        return;
      default:
        return;
    }
  }

  private logSearchEvent(
    event: 'search' | 'suggest',
    payload: Record<string, unknown>,
  ) {
    this.logger.log(
      JSON.stringify({
        event: `search.${event}`,
        ...payload,
      }),
    );
  }

  private registerPrismaSearchHooks() {
    if (this.prismaSearchHooksRegistered) {
      return;
    }

    const prismaWithMiddleware = this.prisma as PrismaService & {
      $use?: (
        middleware: (
          params: any,
          next: (params: any) => Promise<any>,
        ) => Promise<any>,
      ) => void;
    };

    if (typeof prismaWithMiddleware.$use !== 'function') {
      this.logger.warn(
        'Prisma middleware is unavailable; search cache invalidation falls back to recovery rebuilds.',
      );
      return;
    }

    prismaWithMiddleware.$use(
      async (params: any, next: (args: any) => Promise<any>) => {
        const result = await next(params);
        this.handlePrismaMutation(params, result);
        return result;
      },
    );

    this.prismaSearchHooksRegistered = true;
  }

  private extractMutationId(
    params: any,
    result: Record<string, unknown> | null | undefined,
  ) {
    const resultId = typeof result?.id === 'string' ? result.id : undefined;
    if (resultId) {
      return resultId;
    }

    const where = params.args?.where as { id?: string } | undefined;
    return typeof where?.id === 'string' ? where.id : undefined;
  }

  private handlePrismaMutation(params: any, result: unknown) {
    const action = params.action;
    const isSingleMutation = ['create', 'update', 'upsert', 'delete'].includes(
      action,
    );
    const isBulkMutation = ['createMany', 'updateMany', 'deleteMany'].includes(
      action,
    );
    if (!isSingleMutation && !isBulkMutation) {
      return;
    }

    const entity =
      result && typeof result === 'object'
        ? (result as Record<string, unknown>)
        : null;
    const id = this.extractMutationId(params, entity);

    switch (params.model) {
      case 'User':
      case 'UserProfile':
        void this.dispatchSearchSyncJob({
          target: 'profile',
          mode: 'rebuild',
          reason: `${params.model}.${action}`,
        });
        break;
      case 'Product':
        void this.dispatchSearchSyncJob({
          target: 'product',
          mode: id ? 'entity' : 'rebuild',
          id,
          reason: `${params.model}.${action}`,
        });
        break;
      case 'Brand':
        void this.dispatchSearchSyncJob({
          target: 'brand',
          mode: id ? 'entity' : 'rebuild',
          id,
          reason: `${params.model}.${action}`,
        });
        break;
      case 'Collection':
        void this.dispatchSearchSyncJob({
          target: 'design',
          mode: id ? 'entity' : 'rebuild',
          id,
          reason: `${params.model}.${action}`,
        });
        break;
      case 'StoreCollection':
        void this.dispatchSearchSyncJob({
          target: 'collection',
          mode: id ? 'entity' : 'rebuild',
          id,
          reason: `${params.model}.${action}`,
        });
        break;
      case 'Tag':
        void this.dispatchSearchSyncJob({
          target: 'tag',
          mode: id ? 'entity' : 'rebuild',
          id,
          reason: `${params.model}.${action}`,
        });
        break;
      default:
        break;
    }
  }

  private async clearSuggestionNamespace() {
    if (!this.redis) {
      return;
    }

    const keys: string[] = [];
    for await (const key of this.redis.scanIterator({
      MATCH: 'search:suggest:*',
      COUNT: 200,
    })) {
      keys.push(String(key));
    }

    if (keys.length === 0) {
      return;
    }

    await this.withRedisBudget(
      'DEL suggestion namespace',
      () => this.redis!.del(keys),
      0,
    );
  }

  private async upsertSuggestion(
    type: SearchEntityType,
    indexKey: string,
    payload: SuggestionPayload,
    searchTerms: string[],
  ) {
    if (!this.redis) {
      return;
    }

    const ref = this.suggestionRef(type, payload.id);
    const reverseKey = this.suggestionReverseKey(type, payload.id);
    const existingTokens = await this.withRedisBudget(
      `SMEMBERS ${reverseKey}`,
      () => this.redis!.sMembers(reverseKey),
      [] as string[],
    );

    await this.withRedisBudget(
      `MULTI upsert ${ref}`,
      async () => {
        const pipeline = this.redis!.multi();
        if (existingTokens.length > 0) {
          pipeline.zRem(
            indexKey,
            existingTokens.map((token) =>
              this.encodeSuggestionMember(token, ref),
            ),
          );
        }
        pipeline.del(reverseKey);
        pipeline.set(
          this.suggestionDocumentKey(type, payload.id),
          JSON.stringify(payload),
        );
        if (searchTerms.length > 0) {
          pipeline.sAdd(reverseKey, searchTerms);
          pipeline.zAdd(
            indexKey,
            searchTerms.map((token) => ({
              score: 0,
              value: this.encodeSuggestionMember(token, ref),
            })),
          );
        }
        await pipeline.exec();
        return true;
      },
      false,
    );
  }

  private async removeSuggestion(
    type: SearchEntityType,
    indexKey: string,
    id: string,
  ) {
    if (!this.redis) {
      return;
    }

    const ref = this.suggestionRef(type, id);
    const reverseKey = this.suggestionReverseKey(type, id);
    const existingTokens = await this.withRedisBudget(
      `SMEMBERS ${reverseKey}`,
      () => this.redis!.sMembers(reverseKey),
      [] as string[],
    );

    await this.withRedisBudget(
      `MULTI delete ${ref}`,
      async () => {
        const pipeline = this.redis!.multi();
        if (existingTokens.length > 0) {
          pipeline.zRem(
            indexKey,
            existingTokens.map((token) =>
              this.encodeSuggestionMember(token, ref),
            ),
          );
        }
        pipeline.del(reverseKey);
        pipeline.del(this.suggestionDocumentKey(type, id));
        await pipeline.exec();
        return true;
      },
      false,
    );
  }

  private async ensureSuggestionIndexes() {
    if (!this.redis) {
      return;
    }

    const [productCount, brandCount] = await Promise.all([
      this.withRedisBudget(
        'ZCARD products',
        () => this.redis!.zCard(SEARCH_SUGGEST_KEYS.products),
        0,
      ),
      this.withRedisBudget(
        'ZCARD brands',
        () => this.redis!.zCard(SEARCH_SUGGEST_KEYS.brands),
        0,
      ),
    ]);

    if (productCount === 0 && brandCount === 0) {
      await this.rebuildSuggestionIndexes('startup');
    }
  }

  @Cron(CronExpression.EVERY_DAY_AT_4AM)
  async rebuildSuggestionIndexesCron() {
    await this.rebuildSuggestionIndexes('daily-recovery');
  }

  private async rebuildSuggestionIndexes(reason: string) {
    void reason;
    if (!this.redis || this.isRebuildingSuggestions) {
      return;
    }

    this.isRebuildingSuggestions = true;
    try {
      await this.clearSuggestionNamespace();

      await Promise.all([
        this.rebuildProductSuggestions(),
        this.rebuildBrandSuggestions(),
        this.rebuildDesignSuggestions(),
        this.rebuildStoreCollectionSuggestions(),
        this.rebuildTagSuggestions(),
      ]);
    } catch (error: any) {
      this.logger.warn(`Suggestion rebuild failed: ${error?.message || error}`);
    } finally {
      this.isRebuildingSuggestions = false;
    }
  }

  private async rebuildProductSuggestions() {
    let cursor: string | undefined;

    for (;;) {
      const rows = await this.prisma.product.findMany({
        where: this.searchCore.visibility.publicProductWhere(),
        select: PRODUCT_SUGGESTION_SELECT,
        take: SEARCH_REBUILD_BATCH_SIZE,
        orderBy: { id: 'asc' },
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      });

      if (rows.length === 0) {
        break;
      }

      const members = rows.flatMap((row) => {
        const payload = this.createProductSuggestionPayload(row);
        const searchTerms = this.suggestionWords(
          payload.title,
          payload.subtitle,
          row.tags,
          this.buildDescriptionTerms(row.description),
        );
        return [{ payload, searchTerms }];
      });

      if (members.length > 0) {
        await Promise.all(
          members.map(({ payload, searchTerms }) =>
            this.upsertSuggestion(
              'product',
              SEARCH_SUGGEST_KEYS.products,
              payload,
              searchTerms,
            ),
          ),
        );
      }

      cursor = rows[rows.length - 1].id;
    }
  }

  private async rebuildBrandSuggestions() {
    let cursor: string | undefined;

    for (;;) {
      const rows = await this.prisma.brand.findMany({
        where: this.searchCore.visibility.publicBrandCommerceWhere(),
        select: {
          id: true,
          ownerId: true,
          name: true,
          description: true,
          tagline: true,
          tags: true,
          logo: true,
          isStoreOpen: true,
        },
        take: SEARCH_REBUILD_BATCH_SIZE,
        orderBy: { id: 'asc' },
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      });

      if (rows.length === 0) {
        break;
      }

      const members = rows.flatMap((row) => {
        const payload = this.createBrandSuggestionPayload(row);
        const searchTerms = this.suggestionWords(
          payload.title,
          payload.subtitle,
          row.tags,
          this.buildDescriptionTerms(row.description),
        );
        return [{ payload, searchTerms }];
      });

      if (members.length > 0) {
        await Promise.all(
          members.map(({ payload, searchTerms }) =>
            this.upsertSuggestion(
              'brand',
              SEARCH_SUGGEST_KEYS.brands,
              payload,
              searchTerms,
            ),
          ),
        );
      }

      cursor = rows[rows.length - 1].id;
    }
  }

  private async rebuildDesignSuggestions() {
    let cursor: string | undefined;

    for (;;) {
      const rows = await this.prisma.collection.findMany({
        where: eligibleDesignWhere(),
        select: {
          id: true,
          ownerId: true,
          title: true,
          description: true,
          tags: true,
        },
        take: SEARCH_REBUILD_BATCH_SIZE,
        orderBy: { id: 'asc' },
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      });

      if (rows.length === 0) {
        break;
      }

      const approvedTags = await this.approvedDesignTagNames(rows);
      const members = rows.flatMap((row) => {
        const tags = (row.tags ?? []).filter(tag => approvedTags.has(tag));
        const payload = this.createDesignSuggestionPayload({ ...row, tags });
        const searchTerms = this.suggestionWords(
          payload.title,
          tags,
          this.buildDescriptionTerms(row.description),
        );
        return [{ payload, searchTerms }];
      });

      if (members.length > 0) {
        await Promise.all(
          members.map(({ payload, searchTerms }) =>
            this.upsertSuggestion(
              'design',
              SEARCH_SUGGEST_KEYS.designs,
              payload,
              searchTerms,
            ),
          ),
        );
      }

      cursor = rows[rows.length - 1].id;
    }
  }

  private async rebuildStoreCollectionSuggestions() {
    let cursor: string | undefined;

    for (;;) {
      const rows = await this.prisma.storeCollection.findMany({
        where: this.searchCore.visibility.publicStoreCollectionWhere(),
        select: {
          id: true,
          ownerId: true,
          title: true,
          description: true,
          tags: true,
        },
        take: SEARCH_REBUILD_BATCH_SIZE,
        orderBy: { id: 'asc' },
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      });

      if (rows.length === 0) {
        break;
      }

      const members = rows.flatMap((row) => {
        const payload = this.createCollectionSuggestionPayload(row);
        const searchTerms = this.suggestionWords(
          payload.title,
          row.tags,
          this.buildDescriptionTerms(row.description),
        );
        return [{ payload, searchTerms }];
      });

      if (members.length > 0) {
        await Promise.all(
          members.map(({ payload, searchTerms }) =>
            this.upsertSuggestion(
              'collection',
              SEARCH_SUGGEST_KEYS.collections,
              payload,
              searchTerms,
            ),
          ),
        );
      }

      cursor = rows[rows.length - 1].id;
    }
  }

  private async rebuildTagSuggestions() {
    let cursor: string | undefined;

    for (;;) {
      const rows = await this.prisma.tag.findMany({
        where: this.searchCore.visibility.publicSuggestionTagWhere(),
        select: {
          id: true,
          normalizedName: true,
          usageCount: true,
        },
        take: SEARCH_REBUILD_BATCH_SIZE,
        orderBy: { id: 'asc' },
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      });

      if (rows.length === 0) {
        break;
      }

      const members = rows.flatMap((row) => {
        const normalized = this.normalizeQuery(row.normalizedName);
        if (!normalized) {
          return [] as Array<{
            payload: SuggestionPayload;
            searchTerms: string[];
          }>;
        }
        return [
          {
            payload: {
              id: row.id,
              type: 'tag' as const,
              title: row.normalizedName,
              href: `/search?q=${encodeURIComponent(row.normalizedName)}&type=tag`,
              matchText: normalized,
            },
            searchTerms: [normalized],
          },
        ];
      });

      if (members.length > 0) {
        await Promise.all(
          members.map(({ payload, searchTerms }) =>
            this.upsertSuggestion(
              'tag',
              SEARCH_SUGGEST_KEYS.tags,
              payload,
              searchTerms,
            ),
          ),
        );
      }

      cursor = rows[rows.length - 1].id;
    }
  }

  private async syncProductSuggestionById(id: string) {
    const row = await this.prisma.product.findUnique({
      where: { id },
      select: PRODUCT_SUGGESTION_SELECT,
    });
    await this.syncProductSuggestionRow(id, row);
  }

  private async syncProductSuggestionRow(
    id: string,
    row: ProductSuggestionSource | null,
  ) {
    if (!isEligibleProduct(row)) {
      await this.removeSuggestion('product', SEARCH_SUGGEST_KEYS.products, id);
      return;
    }

    const payload = this.createProductSuggestionPayload(row);
    const searchTerms = this.suggestionWords(
      payload.title,
      payload.subtitle,
      row.tags,
      this.buildDescriptionTerms(row.description),
    );
    await this.upsertSuggestion(
      'product',
      SEARCH_SUGGEST_KEYS.products,
      payload,
      searchTerms,
    );
  }

  private async syncProductsForBrand(brandId: string) {
    let afterId: string | undefined;
    for (;;) {
      const rows = await this.prisma.product.findMany({
        where: { brandId, ...(afterId ? { id: { gt: afterId } } : {}) },
        select: PRODUCT_SUGGESTION_SELECT,
        orderBy: { id: 'asc' },
        take: SEARCH_REBUILD_BATCH_SIZE,
      });
      if (!rows.length) return;
      for (let offset = 0; offset < rows.length; offset += SEARCH_SYNC_WRITE_CONCURRENCY) {
        await Promise.all(rows.slice(offset, offset + SEARCH_SYNC_WRITE_CONCURRENCY)
          .map((row) => this.syncProductSuggestionRow(row.id, row)));
      }
      if (rows.length < SEARCH_REBUILD_BATCH_SIZE) return;
      afterId = rows[rows.length - 1].id;
    }
  }

  private async syncBrandSuggestionById(id: string) {
    const row = await this.prisma.brand.findFirst({
      where: { ...eligibleBrandWhere(), id },
      select: {
        id: true,
        ownerId: true,
        name: true,
        description: true,
        tagline: true,
        tags: true,
        logo: true,
        isStoreOpen: true,
      },
    });

    if (!row || !row.isStoreOpen) {
      await this.removeSuggestion('brand', SEARCH_SUGGEST_KEYS.brands, id);
      return;
    }

    const payload = this.createBrandSuggestionPayload(row);
    const searchTerms = this.suggestionWords(
      payload.title,
      payload.subtitle,
      row.tags,
      this.buildDescriptionTerms(row.description),
    );
    await this.upsertSuggestion(
      'brand',
      SEARCH_SUGGEST_KEYS.brands,
      payload,
      searchTerms,
    );
  }

  private async syncDesignSuggestionById(id: string) {
    const row = await this.prisma.collection.findFirst({
      where: { ...eligibleDesignWhere(), id },
      select: { id: true, ownerId: true, title: true, description: true, tags: true },
    });
    if (!row) {
      await this.removeSuggestion('design', SEARCH_SUGGEST_KEYS.designs, id);
      return;
    }

    const approvedTags = await this.approvedDesignTagNames([row]);
    const tags = (row.tags ?? []).filter(tag => approvedTags.has(tag));
    const payload = this.createDesignSuggestionPayload({ ...row, tags });
    const searchTerms = this.suggestionWords(
      payload.title,
      tags,
      this.buildDescriptionTerms(row.description),
    );
    await this.upsertSuggestion(
      'design',
      SEARCH_SUGGEST_KEYS.designs,
      payload,
      searchTerms,
    );
  }

  private async syncStoreCollectionSuggestionById(id: string) {
    const row = await this.prisma.storeCollection.findFirst({
      where: { ...eligibleStoreCollectionWhere(), id },
      select: {
        id: true,
        ownerId: true,
        title: true,
        description: true,
        tags: true,
        status: true,
        visibility: true,
        deletedAt: true,
      },
    });

    if (!row) {
      await this.removeSuggestion(
        'collection',
        SEARCH_SUGGEST_KEYS.collections,
        id,
      );
      return;
    }

    const payload = this.createCollectionSuggestionPayload(row);
    const searchTerms = this.suggestionWords(
      payload.title,
      row.tags,
      this.buildDescriptionTerms(row.description),
    );
    await this.upsertSuggestion(
      'collection',
      SEARCH_SUGGEST_KEYS.collections,
      payload,
      searchTerms,
    );
  }

  private async syncTagSuggestionById(id: string) {
    const row = await this.prisma.tag.findUnique({
      where: { id },
      select: {
        id: true,
        normalizedName: true,
        usageCount: true,
        status: true,
        isBanned: true,
        aliasOfTagId: true,
      },
    });

    if (
      !row ||
      row.status !== TagStatus.APPROVED ||
      row.isBanned ||
      row.aliasOfTagId ||
      row.usageCount <= 0
    ) {
      await this.removeSuggestion('tag', SEARCH_SUGGEST_KEYS.tags, id);
      return;
    }

    const normalized = this.normalizeQuery(row.normalizedName);
    await this.upsertSuggestion(
      'tag',
      SEARCH_SUGGEST_KEYS.tags,
      {
        id: row.id,
        type: 'tag',
        title: row.normalizedName,
        href: `/search?q=${encodeURIComponent(row.normalizedName)}&type=tag`,
        matchText: normalized,
      },
      [normalized],
    );
  }

  async suggest(
    queryInput?: string,
    userId?: string,
    brandId?: string,
  ): Promise<SearchSuggestionResponse> {
    const startedAt = Date.now();
    const parsedQuery = this.parseSearchQuery(queryInput);
    const normalizedQuery = parsedQuery.normalizedQuery;
    const tokens = parsedQuery.tokens;
    const recent = await this.getRecentSearches(
      userId,
      normalizedQuery || undefined,
    );
    const brandOwnerId = await this.resolveBrandOwnerId(brandId);

    if (!normalizedQuery) {
      const response = {
        query: queryInput || '',
        normalizedQuery,
        recent,
        trending: [],
        profiles: { items: [], total: 0 },
        products: { items: [], total: 0 },
        brands: { items: [], total: 0 },
        designs: { items: [], total: 0 },
        storeCollections: { items: [], total: 0 },
        tags: [],
      };
      this.logSearchEvent('suggest', {
        mode: parsedQuery.mode,
        normalizedQueryLength: normalizedQuery.length,
        durationMs: Date.now() - startedAt,
        resultCount: 0,
      });
      return response;
    }

    if (normalizedQuery.length < 1) {
      const response = {
        query: queryInput || '',
        normalizedQuery,
        recent,
        trending: [],
        profiles: { items: [], total: 0 },
        products: { items: [], total: 0 },
        brands: { items: [], total: 0 },
        designs: { items: [], total: 0 },
        storeCollections: { items: [], total: 0 },
        tags: [],
      };
      this.logSearchEvent('suggest', {
        mode: parsedQuery.mode,
        normalizedQueryLength: normalizedQuery.length,
        durationMs: Date.now() - startedAt,
        resultCount: 0,
      });
      return response;
    }

    const profileMode = parsedQuery.mode === 'profile';
    const tagMode = parsedQuery.mode === 'tag';

    const [profiles, products, brands, designs, storeCollections, tagItems] =
      await Promise.all([
        tagMode
          ? Promise.resolve({ items: [], total: 0 })
          : this.searchProfilesPage(
              normalizedQuery,
              tokens,
              profileMode
                ? Math.max(PROFILE_SUGGEST_LIMIT + 2, 5)
                : PROFILE_SUGGEST_LIMIT,
              0,
            ),
        profileMode || tagMode
          ? Promise.resolve({ items: [], total: 0 })
          : this.fetchSuggestionItemsWithFallback(
              SEARCH_SUGGEST_KEYS.products,
              normalizedQuery,
              PRODUCT_SUGGEST_LIMIT,
              () =>
                this.searchProductsPage(
                  normalizedQuery,
                  tokens,
                  PRODUCT_SUGGEST_LIMIT,
                  0,
                  brandId,
                ),
            ),
        profileMode || tagMode
          ? Promise.resolve({ items: [], total: 0 })
          : this.fetchSuggestionItemsWithFallback(
              SEARCH_SUGGEST_KEYS.brands,
              normalizedQuery,
              BRAND_SUGGEST_LIMIT,
              () =>
                this.searchBrandsPage(
                  normalizedQuery,
                  tokens,
                  BRAND_SUGGEST_LIMIT,
                  0,
                ),
            ),
        profileMode || tagMode
          ? Promise.resolve({ items: [], total: 0 })
          : this.fetchSuggestionItemsWithFallback(
              SEARCH_SUGGEST_KEYS.designs,
              normalizedQuery,
              DESIGN_SUGGEST_LIMIT,
              () =>
                this.searchDesignsPage(
                  normalizedQuery,
                  tokens,
                  DESIGN_SUGGEST_LIMIT,
                  0,
                ),
            ),
        profileMode || tagMode
          ? Promise.resolve({ items: [], total: 0 })
          : this.fetchSuggestionItemsWithFallback(
              SEARCH_SUGGEST_KEYS.collections,
              normalizedQuery,
              COLLECTION_SUGGEST_LIMIT,
              () =>
                this.searchCollectionsPage(
                  normalizedQuery,
                  tokens,
                  COLLECTION_SUGGEST_LIMIT,
                  0,
                  brandOwnerId,
                ),
              brandOwnerId
                ? (payload) => payload.metadata?.ownerId === brandOwnerId
                : undefined,
            ),
        profileMode
          ? Promise.resolve({ items: [], total: 0 })
          : this.fetchSuggestionItemsWithFallback(
              SEARCH_SUGGEST_KEYS.tags,
              normalizedQuery,
              tagMode ? Math.max(TAG_SUGGEST_LIMIT + 3, 4) : TAG_SUGGEST_LIMIT,
              () =>
                this.searchTagsPage(
                  normalizedQuery,
                  tokens,
                  tagMode
                    ? Math.max(TAG_SUGGEST_LIMIT + 3, 4)
                    : TAG_SUGGEST_LIMIT,
                  0,
                ),
            ),
      ]);

    const suggestProfileOwnerIds = new Set(
      profiles.items.map((item) => String(item.metadata?.ownerId ?? item.id)),
    );
    const dedupedBrandItems = brands.items.filter((item) => {
      const ownerId = item.metadata?.ownerId;
      return !(ownerId && suggestProfileOwnerIds.has(String(ownerId)));
    });

    const response = {
      query: queryInput || '',
      normalizedQuery,
      recent,
      trending: [],
      profiles: { items: profiles.items, total: profiles.total },
      products: { items: products.items, total: products.total },
      brands: { items: dedupedBrandItems, total: dedupedBrandItems.length },
      designs: { items: designs.items, total: designs.total },
      storeCollections: {
        items: storeCollections.items,
        total: storeCollections.total,
      },
      tags: tagItems.items.map((item) => ({
        id: item.id,
        type: 'tag' as const,
        title: item.title,
        href: item.href,
        score: item.score,
      })),
    };
    this.logSearchEvent('suggest', {
      mode: parsedQuery.mode,
      normalizedQueryLength: normalizedQuery.length,
      durationMs: Date.now() - startedAt,
      resultCount:
        response.products.total +
        response.profiles.total +
        response.brands.total +
        response.designs.total +
        response.storeCollections.total +
        response.tags.length,
    });
    return response;
  }

  async search(params: SearchParams): Promise<SearchResponse> {
    const parsed = this.parseSearchQuery(params.query);
    const key = JSON.stringify([parsed.normalizedQuery, parsed.mode, [...(params.types ?? [])].sort(), params.brandId, params.page ?? 1, params.limit ?? 20, params.sort, params.filters, params.includeFacets]);
    let flight = this.searchFlights.get(key);
    if (!flight) {
      if (this.searchFlights.size >= 16) throw new ServiceUnavailableException('Search is busy. Please try again.');
      flight = this.executeSearch(params);
      this.searchFlights.set(key, flight);
      void flight.finally(() => { if (this.searchFlights.get(key) === flight) this.searchFlights.delete(key); }).catch(() => undefined);
    }
    const result = await flight;
    await this.recordSearch(params.userId, parsed.normalizedQuery);
    return { ...result, query: params.query || '' };
  }

  private async executeSearch(params: SearchParams): Promise<SearchResponse> {
    const startedAt = Date.now();
    const parsedQuery = this.parseSearchQuery(params.query);
    const normalizedQuery = parsedQuery.normalizedQuery;
    if (!normalizedQuery) {
      throw new BadRequestException('Search query is required');
    }

    const page = this.clampPage(params.page);
    const limit = this.clampLimit(params.limit, 20, 50);
    const tokens = parsedQuery.tokens;
    const types = this.resolveTypes(parsedQuery.forcedTypes ?? params.types);
    if (types.length > 1 && page > 1) {
      throw new BadRequestException(
        'Mixed-result pagination is not supported beyond the first page',
      );
    }

    const lexicon =
      searchLexiconEnabled() &&
      this.productIntelligence &&
      types.includes('product')
        ? await this.understandProductQuery(params)
        : null;
    const [versionToken, moderationVersion] = await Promise.all([
      this.getSearchCacheVersionToken(types),
      this.prisma.tag?.findFirst?.({
        orderBy: { updatedAt: 'desc' },
        select: { updatedAt: true },
      }),
    ]);

    const cacheKey = this.buildSearchCacheKey({
      query: normalizedQuery,
      types,
      page,
      limit,
      brandId: params.brandId,
      versionToken: `public-tag-policy.${moderationVersion?.updatedAt?.getTime() ?? 0}.${versionToken}${types.includes('design') ? '.approved-design-tags-v2' : ''}`,
      variant: lexicon
        ? [
            'lexicon',
            lexicon.parsed.lexiconVersion ?? 'none',
            lexicon.request.sort,
            lexicon.request.filterKey,
            lexicon.request.includeFacets && types.length === 1 ? 1 : 0,
          ].join(':')
        : undefined,
    });

    const cacheable = !types.includes('profile');
    let cached = cacheable ? await this.getCachedSearchResult(cacheKey) : null;
    if (cached) {
      const currentItems = await this.revalidateCommerceItems(cached.items);
      cached =
        currentItems.length === cached.items.length
          ? { ...cached, items: currentItems }
          : null;
    }
    if (cached) {
      this.logSearchEvent('search', {
        mode: parsedQuery.mode,
        normalizedQueryLength: normalizedQuery.length,
        types,
        page,
        limit,
        cacheHit: true,
        durationMs: Date.now() - startedAt,
        resultCount: cached.items.length,
      });
      return cached;
    }

    const offset = (page - 1) * limit;
    const brandOwnerId = await this.resolveBrandOwnerId(params.brandId);
    const counts = this.emptyCounts();
    let items: SearchItem[] = [];
    let hasNextPage = false;
    let paginationMode: 'single' | 'mixed' = 'mixed';
    let productFacets: unknown = null;

    if (types.length === 1) {
      paginationMode = 'single';
      const activeType = types[0];
      let result: SearchPageResult;

      switch (activeType) {
        case 'profile':
          result = await this.searchProfilesPage(
            normalizedQuery,
            tokens,
            limit,
            offset,
          );
          break;
        case 'product':
          if (lexicon) {
            const lexiconPage = await this.searchProductsLexicon(
              lexicon,
              tokens,
              limit,
              offset,
              params.brandId,
              lexicon.request.includeFacets,
            );
            result = lexiconPage;
            productFacets = lexiconPage.facets;
          } else {
            result = await this.searchProductsPage(
              normalizedQuery,
              tokens,
              limit,
              offset,
              params.brandId,
            );
          }
          break;
        case 'brand':
          result = await this.searchBrandsPage(
            normalizedQuery,
            tokens,
            limit,
            offset,
          );
          break;
        case 'design':
          result = await this.searchDesignsPage(
            normalizedQuery,
            tokens,
            limit,
            offset,
          );
          break;
        case 'collection':
          result = await this.searchCollectionsPage(
            normalizedQuery,
            tokens,
            limit,
            offset,
            brandOwnerId,
          );
          break;
        case 'tag':
          result = await this.searchTagsPage(
            normalizedQuery,
            tokens,
            limit,
            offset,
          );
          break;
        default:
          result = { items: [], total: 0 };
      }

      counts[activeType] = result.total;
      items = result.items;
      hasNextPage = offset + result.items.length < result.total;
    } else {
      const mixedLimit = Math.min(limit, SEARCH_MIXED_PREVIEW_LIMIT);
      const [profiles, products, brands, designs, collections, tags] =
        await Promise.all([
          types.includes('profile')
            ? this.searchProfilesPage(normalizedQuery, tokens, mixedLimit, 0)
            : Promise.resolve({ items: [], total: 0 }),
          !types.includes('product')
            ? Promise.resolve({ items: [], total: 0 })
            : lexicon
              ? this.searchProductsLexicon(
                  lexicon,
                  tokens,
                  mixedLimit,
                  0,
                  params.brandId,
                  false,
                )
              : this.searchProductsPage(
                  normalizedQuery,
                  tokens,
                  mixedLimit,
                  0,
                  params.brandId,
                ),
          types.includes('brand')
            ? this.searchBrandsPage(normalizedQuery, tokens, mixedLimit, 0)
            : Promise.resolve({ items: [], total: 0 }),
          types.includes('design')
            ? this.searchDesignsPage(normalizedQuery, tokens, mixedLimit, 0)
            : Promise.resolve({ items: [], total: 0 }),
          types.includes('collection')
            ? this.searchCollectionsPage(
                normalizedQuery,
                tokens,
                mixedLimit,
                0,
                brandOwnerId,
              )
            : Promise.resolve({ items: [], total: 0 }),
          types.includes('tag')
            ? this.searchTagsPage(normalizedQuery, tokens, mixedLimit, 0)
            : Promise.resolve({ items: [], total: 0 }),
        ]);

      counts.profile = profiles.total;
      counts.product = products.total;
      counts.brand = brands.total;
      counts.design = designs.total;
      counts.collection = collections.total;
      counts.tag = tags.total;

      const combined = [
        ...profiles.items,
        ...products.items,
        ...brands.items,
        ...designs.items,
        ...collections.items,
        ...tags.items,
      ];

      items = this.dedupeIdentity(combined)
        .sort(
          (left, right) =>
            this.tierOf(left) - this.tierOf(right) ||
            right.score - left.score ||
            left.title.localeCompare(right.title),
        )
        .slice(0, limit);
      hasNextPage = false;
    }

    const response: SearchResponse = {
      query: params.query || '',
      normalizedQuery,
      types,
      items,
      counts,
      meta: {
        page,
        limit,
        hasNextPage,
        paginationMode,
      },
      ...(lexicon
        ? {
            parsed: {
              attributes: lexicon.parsed.attributes.map((attribute) => ({
                type: attribute.type,
                value: attribute.value,
                label: attribute.label,
                confidence: attribute.confidence,
                applied: attribute.applied,
              })),
              residual: lexicon.parsed.residual,
              corrections: lexicon.parsed.corrections.map((correction) => ({
                from: correction.from,
                to: correction.to,
                applied: correction.applied,
              })),
            },
            availableSorts: SEARCH_PRODUCT_SORTS,
            ...(productFacets ? { facets: productFacets } : {}),
          }
        : {}),
    };

    if (cacheable) await this.setCachedSearchResult(cacheKey, response);
    this.logSearchEvent('search', {
      mode: parsedQuery.mode,
      normalizedQueryLength: normalizedQuery.length,
      types,
      page,
      limit,
      cacheHit: false,
      durationMs: Date.now() - startedAt,
      resultCount: response.items.length,
      hasNextPage: response.meta.hasNextPage,
      paginationMode: response.meta.paginationMode,
    });

    return response;
  }

  async health(includeIndexCounts = true): Promise<SearchHealthResponse> {
    let postgresReady = false;
    let redisReady = false;
    const suggestionIndexCounts: Record<string, number> = {};

    try {
      await this.prisma.$queryRaw`SELECT 1`;
      postgresReady = true;
    } catch {
      postgresReady = false;
    }

    if (this.redis) {
      try {
        const pong = await this.withRedisBudget(
          'PING',
          () => this.redis!.ping(),
          '',
        );
        redisReady = pong === 'PONG';
        if (redisReady && includeIndexCounts) {
          const [products, brands, designs, collections, tags] =
            await Promise.all([
              this.withRedisBudget(
                'ZCARD products',
                () => this.redis!.zCard(SEARCH_SUGGEST_KEYS.products),
                0,
              ),
              this.withRedisBudget(
                'ZCARD brands',
                () => this.redis!.zCard(SEARCH_SUGGEST_KEYS.brands),
                0,
              ),
              this.withRedisBudget(
                'ZCARD designs',
                () => this.redis!.zCard(SEARCH_SUGGEST_KEYS.designs),
                0,
              ),
              this.withRedisBudget(
                'ZCARD collections',
                () => this.redis!.zCard(SEARCH_SUGGEST_KEYS.collections),
                0,
              ),
              this.withRedisBudget(
                'ZCARD tags',
                () => this.redis!.zCard(SEARCH_SUGGEST_KEYS.tags),
                0,
              ),
            ]);
          suggestionIndexCounts.products = products;
          suggestionIndexCounts.brands = brands;
          suggestionIndexCounts.designs = designs;
          suggestionIndexCounts.storeCollections = collections;
          suggestionIndexCounts.tags = tags;
        }
      } catch {
        redisReady = false;
      }
    }

    return {
      postgres: { ready: postgresReady },
      redis: {
        ready: redisReady,
        degraded: !redisReady,
        circuitOpen: this.isRedisCircuitOpen(),
        suggestionIndexCounts,
      },
      mode: redisReady ? 'database-and-redis' : 'database-only',
    };
  }
}
