import {
  BadRequestException,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import { createHash, randomUUID } from 'crypto';
import { PrismaService } from '../prisma/prisma.service';
import { ownerInGoodStandingSqlFor, ownerInGoodStandingWhere } from '../brands/permissions/owner-standing';
import {
  RUNWAY_BEHAVIOR_RETENTION_MS,
  RUNWAY_BEHAVIOR_CACHE_VERSION,
  RUNWAY_BEHAVIOR_USABLE_WINDOW_MS,
  RUNWAY_SESSION_MS,
  earliestRunwayBehaviorSource,
  readableRunwayBehaviorCache,
} from './runway-affinity-retention';
import {
  RUNWAY_CASUAL_TERMS,
  RUNWAY_AFRICAN_TERMS,
  emptyRunwayAffinity,
  matchesRunwayLane,
  rankRunwayCandidates,
  runwayKey,
  type RunwayAffinity,
  type RunwayKey,
} from './runway-ranking.util';

const isUuid = (value: string) =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
const WINDOW_MS = RUNWAY_BEHAVIOR_RETENTION_MS;
const SESSION_MS = RUNWAY_SESSION_MS;
const EXPIRY_BATCH_SIZE = 500;
const MAX_ACTIVE_PAGES = 16;
const AFRICAN_COUNTRIES = new Set([
  'ng',
  'nigeria',
  'gh',
  'ghana',
  'ke',
  'kenya',
  'za',
  'south-africa',
  'sn',
  'senegal',
  'ci',
  'côte-d’ivoire',
  'cote-divoire',
  'ivory-coast',
  'rw',
  'rwanda',
  'tz',
  'tanzania',
  'ug',
  'uganda',
  'cm',
  'cameroon',
  'et',
  'ethiopia',
  'ma',
  'morocco',
  'eg',
  'egypt',
  'tn',
  'tunisia',
  'dz',
  'algeria',
  'bj',
  'benin',
  'tg',
  'togo',
  'bf',
  'burkina-faso',
  'ml',
  'mali',
  'ne',
  'niger',
  'ao',
  'angola',
  'zm',
  'zambia',
  'zw',
  'zimbabwe',
  'bw',
  'botswana',
  'mw',
  'malawi',
  'mz',
  'mozambique',
  'na',
  'namibia',
  'mu',
  'mauritius',
  'ga',
  'gabon',
  'gm',
  'gambia',
  'gn',
  'guinea',
  'sl',
  'sierra-leone',
  'lr',
  'liberia',
  'ls',
  'lesotho',
  'sz',
  'eswatini',
  'sd',
  'sudan',
  'ss',
  'south-sudan',
  'so',
  'somalia',
  'dj',
  'djibouti',
  'er',
  'eritrea',
  'cd',
  'democratic-republic-of-the-congo',
  'cg',
  'congo',
  'cf',
  'central-african-republic',
  'td',
  'chad',
  'gq',
  'equatorial-guinea',
  'mg',
  'madagascar',
  'sc',
  'seychelles',
  'km',
  'comoros',
  'st',
  'sao-tome-and-principe',
  'cv',
  'cabo-verde',
  'gw',
  'guinea-bissau',
  'bi',
  'burundi',
  'mr',
  'mauritania',
  'ly',
  'libya',
]);
const normalized = (value: string) =>
  value
    .toLowerCase()
    .trim()
    .replace(/[\s_]+/g, '-');

@Injectable()
export class RunwayFeedService {
  private readonly logger = new Logger(RunwayFeedService.name);
  private activePages = 0;
  private expiring = false;
  private readonly affinityLoads = new Map<string, Promise<RunwayAffinity>>();
  private readonly affinitySourceDeadlines = new WeakMap<
    RunwayAffinity,
    number
  >();
  private readonly candidateCache = new Map<
    string,
    { expiresAt: number; promise: Promise<unknown> }
  >();
  private readonly sourceCache = new Map<
    string,
    { expiresAt: number; promise: Promise<unknown> }
  >();
  constructor(private readonly prisma: PrismaService) {}

  private async candidateIds(
    where: Prisma.CollectionWhereInput,
    take: number,
    popular = false,
    related?: {
      owners?: string[];
      tags?: string[];
      categories?: string[];
      ids?: string[];
      lane?: RunwayKey;
    },
  ) {
    const tag =
      typeof where.tags === 'object' &&
      where.tags &&
      'has' in where.tags &&
      typeof where.tags.has === 'string'
        ? where.tags.has
        : null;
    const category =
      typeof where.category === 'object' &&
      where.category &&
      'slug' in where.category &&
      typeof where.category.slug === 'string'
        ? where.category.slug
        : null;
    const clauses: Prisma.Sql[] = [];
    if (related?.owners?.length)
      clauses.push(
        Prisma.sql`c."ownerId" IN (${Prisma.join(related.owners.map((id) => Prisma.sql`${id}::uuid`))})`,
      );
    if (related?.tags?.length)
      clauses.push(
        Prisma.sql`c.tags && ARRAY[${Prisma.join(related.tags)}]::text[]`,
      );
    if (related?.categories?.length)
      clauses.push(
        Prisma.sql`c."categoryId" IN (${Prisma.join(related.categories.map((id) => Prisma.sql`${id}::uuid`))})`,
      );
    if (related?.ids?.length)
      clauses.push(
        Prisma.sql`c."_id" IN (${Prisma.join(related.ids.map((id) => Prisma.sql`${id}::uuid`))})`,
      );
    if (related?.lane)
      clauses.push(
        Prisma.sql`EXISTS (SELECT 1 FROM "EntityFilter" ef JOIN "FilterValue" fv ON fv."_id" = ef."filterValueId" JOIN "FilterDimension" fd ON fd."_id" = fv."dimensionId" WHERE ef."entityId" = c."_id" AND ef."entityType" IN ('DESIGN','COLLECTION') AND fv."isActive" AND fd."isActive" AND fv.slug IN (${Prisma.join(RUNWAY_CASUAL_TERMS)}))`,
      );
    return this.prisma.$queryRaw<Array<{ id: string }>>(Prisma.sql`
      SELECT c."_id" AS id FROM "Collection" c
      WHERE c.domain = 'DESIGN' AND c.status = 'PUBLISHED' AND c.visibility = 'PUBLIC' AND c."deletedAt" IS NULL
        AND EXISTS (SELECT 1 FROM "User" u WHERE u."_id" = c."ownerId" AND ${ownerInGoodStandingSqlFor('u')})
        ${tag ? Prisma.sql`AND c.tags @> ARRAY[${tag}]::text[]` : Prisma.empty}
        ${category ? Prisma.sql`AND EXISTS (SELECT 1 FROM "CollectionCategory" cat WHERE cat."_id" = c."categoryId" AND cat.slug = ${category})` : Prisma.empty}
        ${related ? Prisma.sql`AND (${clauses.length ? Prisma.join(clauses, ' OR ') : Prisma.sql`FALSE`})` : Prisma.empty}
        ${
          related?.lane === 'african-casual'
            ? Prisma.sql`AND (
          c.tags && ARRAY[${Prisma.join(RUNWAY_AFRICAN_TERMS)}]::text[]
          OR EXISTS (SELECT 1 FROM "Brand" b WHERE b."ownerId" = c."ownerId" AND regexp_replace(lower(trim(b.country)), '[[:space:]_]+', '-', 'g') IN (${Prisma.join([...AFRICAN_COUNTRIES])}))
          OR EXISTS (SELECT 1 FROM "EntityFilter" ef JOIN "FilterValue" fv ON fv."_id" = ef."filterValueId" JOIN "FilterDimension" fd ON fd."_id" = fv."dimensionId" WHERE ef."entityId" = c."_id" AND ef."entityType" IN ('DESIGN','COLLECTION') AND fv."isActive" AND fd."isActive" AND fv.slug IN (${Prisma.join(RUNWAY_AFRICAN_TERMS)}))
        )`
            : Prisma.empty
        }
        AND (SELECT 1 FROM "CollectionMedia" m JOIN "FileUpload" f ON f."_id" = m."fileUploadId"
             WHERE m."collectionId" = c."_id" AND f."processingStatus" = 'READY'
               AND f."originalDeletedAt" IS NULL AND f."s3Url" <> '' LIMIT 1) IS NOT NULL
      ORDER BY ${popular ? Prisma.sql`c."likesCount" DESC` : Prisma.sql`c."createdAt" DESC`}, c."_id" ASC LIMIT ${take}
    `);
  }

  private publicCandidates<T>(
    key: string,
    load: () => Promise<T>,
    cache = this.candidateCache,
  ): Promise<T> {
    const now = Date.now();
    const existing = cache.get(key);
    if (existing && existing.expiresAt > now)
      return existing.promise as Promise<T>;
    for (const [cacheKey, entry] of cache)
      if (entry.expiresAt <= now) cache.delete(cacheKey);
    if (cache.size >= 32) cache.delete(cache.keys().next().value!);
    const promise = load();
    cache.set(key, { expiresAt: now + 10000, promise });
    void promise.catch(() => {
      if (cache.get(key)?.promise === promise) cache.delete(key);
    });
    return promise;
  }

  @Cron(CronExpression.EVERY_MINUTE)
  async expireSessions() {
    if (this.expiring) return;
    this.expiring = true;
    try {
      const sessions = await this.prisma.$executeRaw(Prisma.sql`
        WITH expired AS (
          SELECT id FROM "RunwayFeedSession"
          WHERE "expiresAt" < CURRENT_TIMESTAMP
          ORDER BY "expiresAt", id LIMIT ${EXPIRY_BATCH_SIZE}
          FOR UPDATE SKIP LOCKED
        )
        DELETE FROM "RunwayFeedSession" s USING expired
        WHERE s.id = expired.id
      `);
      const affinities = await this.prisma.$executeRaw(Prisma.sql`
        WITH expired AS (
          SELECT "userId" FROM "RunwayAffinityCache"
          WHERE "expiresAt" < CURRENT_TIMESTAMP
          ORDER BY "expiresAt", "userId" LIMIT ${EXPIRY_BATCH_SIZE}
          FOR UPDATE SKIP LOCKED
        )
        DELETE FROM "RunwayAffinityCache" a USING expired
        WHERE a."userId" = expired."userId"
      `);
      const event = JSON.stringify({
        event: 'runway.expiry',
        sessions,
        affinities,
        batchLimit: EXPIRY_BATCH_SIZE,
        batchFull:
          sessions === EXPIRY_BATCH_SIZE || affinities === EXPIRY_BATCH_SIZE,
      });
      if (sessions === EXPIRY_BATCH_SIZE || affinities === EXPIRY_BATCH_SIZE)
        this.logger.warn(event);
      else this.logger.log(event);
    } finally {
      this.expiring = false;
    }
  }

  private async affinity(
    userId: string | undefined,
    key: RunwayKey,
    now: Date,
    actorActive = false,
  ): Promise<RunwayAffinity> {
    const result = emptyRunwayAffinity();
    if (!userId) return result;
    const [reset, cached, actor] = await Promise.all([
      this.prisma.personalizationReset.findFirst({
        where: { userId, resetType: { in: ['FEED', 'ALL'] } },
        orderBy: { resetAt: 'desc' },
      }),
      this.prisma.runwayAffinityCache.findUnique({ where: { userId } }),
      actorActive
        ? { status: 'ACTIVE', deactivatedAt: null }
        : this.prisma.user.findUnique({
            where: { id: userId },
            select: { status: true, deactivatedAt: true },
          }),
    ]);
    if (!actor || actor.status !== 'ACTIVE' || actor.deactivatedAt !== null)
      return result;
    const readAt = new Date(Math.max(now.getTime(), Date.now()));
    if (
      cached &&
      readableRunwayBehaviorCache(cached, readAt, reset?.resetAt) &&
      Date.parse(
        (cached.payload as Record<string, unknown>).sourceWindowStart as string,
      ) +
        WINDOW_MS >=
        readAt.getTime() + SESSION_MS
    ) {
      const payload = cached.payload as Record<string, unknown>;
      for (const name of ['brands', 'tags', 'categories', 'fashion'] as const)
        result[name] = new Map(payload[name] as Array<[string, number]>);
      result.seen = new Set(payload.seen as string[]);
      result.negative = new Set(payload.negative as string[]);
      this.affinitySourceDeadlines.set(
        result,
        Date.parse(payload.sourceWindowStart as string) + WINDOW_MS,
      );
      return result;
    }
    const loadKey = `${userId}:${reset?.resetAt.toISOString() ?? 'initial'}`;
    const existing = this.affinityLoads.get(loadKey);
    if (existing) {
      const resolved = await existing;
      return (this.affinitySourceDeadlines.get(resolved) ?? Infinity) <=
        Date.now()
        ? emptyRunwayAffinity()
        : resolved;
    }
    const pending = this.buildAffinity(userId, readAt, reset?.resetAt, true);
    this.affinityLoads.set(loadKey, pending);
    try {
      const resolved = await pending;
      return (this.affinitySourceDeadlines.get(resolved) ?? Infinity) <=
        Date.now()
        ? emptyRunwayAffinity()
        : resolved;
    } finally {
      if (this.affinityLoads.get(loadKey) === pending)
        this.affinityLoads.delete(loadKey);
    }
  }

  private async buildAffinity(
    userId: string,
    now: Date,
    resetAt?: Date,
    actorVerified = false,
  ) {
    const result = emptyRunwayAffinity();
    const signalActor = actorVerified
      ? { status: 'ACTIVE', deactivatedAt: null }
      : await this.prisma.user.findUnique({
          where: { id: userId },
          select: { status: true, deactivatedAt: true },
        });
    if (
      !signalActor ||
      signalActor.status !== 'ACTIVE' ||
      signalActor.deactivatedAt !== null
    )
      return result;
    now = new Date(Math.max(now.getTime(), Date.now()));
    const since = new Date(
      Math.max(
        now.getTime() - RUNWAY_BEHAVIOR_USABLE_WINDOW_MS,
        resetAt?.getTime() ?? 0,
      ),
    );
    const [
      reactions,
      comments,
      saved,
      signals,
      purchases,
      patches,
      designReactions,
      standardPurchases,
    ] = await Promise.all([
      this.prisma.collectionMediaReaction.findMany({
        where: { userId, type: 'THREAD', createdAt: { gte: since, lte: now } },
        orderBy: { createdAt: 'desc' },
        take: 150,
        select: { createdAt: true, media: { select: { collectionId: true } } },
      }),
      this.prisma.commentV2.findMany({
        where: {
          userId,
          deletedAt: null,
          targetType: { in: ['DESIGN', 'COLLECTION', 'COLLECTION_MEDIA'] },
          createdAt: { gte: since, lte: now },
        },
        orderBy: { createdAt: 'desc' },
        take: 150,
        select: { targetId: true, targetType: true, createdAt: true },
      }),
      this.prisma.savedItem.findMany({
        where: {
          userId,
          targetType: { in: ['DESIGN', 'COLLECTION', 'COLLECTION_MEDIA'] },
          createdAt: { gte: since, lte: now },
        },
        orderBy: { createdAt: 'desc' },
        take: 150,
        select: { targetId: true, targetType: true, createdAt: true },
      }),
      this.prisma.userFeedSignal.findMany({
        where: {
          userId,
          targetType: 'DESIGN',
          createdAt: { gte: since, lte: now },
          signalType: {
            in: [
              'DWELL_MEDIUM',
              'DWELL_LONG',
              'SHARE',
              'PROFILE_TAP',
              'SCROLL_SKIP',
              'NOT_INTERESTED',
              'IMPRESSION',
              'ITEM_IMPRESSION',
            ],
          },
        },
        orderBy: { createdAt: 'desc' },
        take: 400,
        select: { targetId: true, signalType: true, createdAt: true },
      }),
      this.prisma.customOrder.findMany({
        where: {
          buyerId: userId,
          paymentStatus: 'PAID',
          cancelledAt: null,
          status: {
            notIn: ['REJECTED_BY_BRAND', 'CANCELLED_BY_BUYER_PRE_ACCEPTANCE'],
          },
          sourceType: 'DESIGN',
          createdAt: { gte: since, lte: now },
        },
        orderBy: { createdAt: 'desc' },
        take: 100,
        select: { sourceId: true, createdAt: true },
      }),
      this.prisma.patchConnection.findMany({
        where: {
          requesterId: userId,
          status: 'ACCEPTED',
          createdAt: { gte: since, lte: now },
        },
        take: 100,
        orderBy: { createdAt: 'desc' },
        select: { targetId: true, createdAt: true },
      }),
      this.prisma.collectionReaction.findMany({
        where: { userId, type: 'THREAD', createdAt: { gte: since, lte: now } },
        orderBy: { createdAt: 'desc' },
        take: 150,
        select: { collectionId: true, createdAt: true },
      }),
      this.prisma.order.findMany({
        where: {
          buyerId: userId,
          paymentStatus: 'PAID',
          status: { not: 'CANCELLED' },
          createdAt: { gte: since, lte: now },
        },
        orderBy: { createdAt: 'desc' },
        take: 100,
        select: { createdAt: true, brand: { select: { ownerId: true } } },
      }),
    ]);
    const mediaTargets = [...comments, ...saved]
      .filter(
        (row) => row.targetType === 'COLLECTION_MEDIA' && isUuid(row.targetId),
      )
      .map((row) => row.targetId);
    const medias = mediaTargets.length
      ? await this.prisma.collectionMedia.findMany({
          where: { id: { in: mediaTargets } },
          select: { id: true, collectionId: true },
        })
      : [];
    const mediaMap = new Map(medias.map((row) => [row.id, row.collectionId]));
    const votes = new Map<string, number>();
    const voted = new Set<string>();
    const add = (
      id: string | undefined,
      kind: string,
      weight: number,
      at: Date,
    ) => {
      if (
        !id ||
        !isUuid(id) ||
        voted.has(`${kind}:${id}`) ||
        at < since ||
        at > now
      )
        return;
      voted.add(`${kind}:${id}`);
      votes.set(
        id,
        (votes.get(id) ?? 0) +
          weight *
            (0.65 * Math.exp(-(now.getTime() - at.getTime()) / (7 * 86400000)) +
              0.35 *
                Math.exp(-(now.getTime() - at.getTime()) / (45 * 86400000))),
      );
    };
    reactions.forEach((row) =>
      add(row.media.collectionId, 'thread', 2, row.createdAt),
    );
    designReactions.forEach((row) =>
      add(row.collectionId, 'thread', 2, row.createdAt),
    );
    comments.forEach((row) =>
      add(
        row.targetType === 'COLLECTION_MEDIA'
          ? mediaMap.get(row.targetId)
          : row.targetId,
        'comment',
        3,
        row.createdAt,
      ),
    );
    saved.forEach((row) =>
      add(
        row.targetType === 'COLLECTION_MEDIA'
          ? mediaMap.get(row.targetId)
          : row.targetId,
        'save',
        4,
        row.createdAt,
      ),
    );
    purchases.forEach((row) => add(row.sourceId, 'purchase', 5, row.createdAt));
    for (const row of signals) {
      if (row.createdAt < since || row.createdAt > now) continue;
      if (!isUuid(row.targetId)) continue;
      if (['IMPRESSION', 'ITEM_IMPRESSION'].includes(row.signalType))
        result.seen.add(row.targetId);
      else if (['SCROLL_SKIP', 'NOT_INTERESTED'].includes(row.signalType)) {
        if (row.signalType === 'NOT_INTERESTED')
          result.negative.add(row.targetId);
        add(
          row.targetId,
          row.signalType,
          row.signalType === 'NOT_INTERESTED' ? -4 : -0.5,
          row.createdAt,
        );
      } else
        add(
          row.targetId,
          row.signalType,
          row.signalType === 'SHARE' ? 3 : 1,
          row.createdAt,
        );
    }
    const designs = votes.size
      ? await this.prisma.collection.findMany({
          where: {
            id: { in: [...votes.keys()] },
            domain: 'DESIGN',
            deletedAt: null,
          },
          select: { id: true, ownerId: true, tags: true, categoryId: true },
        })
      : [];
    const fashionRows = designs.length
      ? await this.prisma.entityFilter.findMany({
          where: {
            entityType: { in: ['DESIGN', 'COLLECTION'] },
            entityId: { in: designs.map((row) => row.id) },
            filterValue: { isActive: true, dimension: { isActive: true } },
          },
          select: { entityId: true, filterValue: { select: { id: true } } },
        })
      : [];
    const bump = (map: Map<string, number>, id: string, weight: number) =>
      map.set(id, (map.get(id) ?? 0) + weight);
    for (const design of designs) {
      const weight = Math.min(12, votes.get(design.id) ?? 0);
      if (design.ownerId === userId) continue;
      bump(result.brands, design.ownerId, weight);
      if (design.categoryId) bump(result.categories, design.categoryId, weight);
      design.tags.forEach((tag) => bump(result.tags, normalized(tag), weight));
    }
    patches.forEach((row) => {
      if (row.createdAt >= since && row.createdAt <= now)
        bump(result.brands, row.targetId, 8);
    });
    standardPurchases.forEach((row) => {
      if (
        row.brand.ownerId !== userId &&
        row.createdAt >= since &&
        row.createdAt <= now
      )
        bump(
          result.brands,
          row.brand.ownerId,
          5 *
            Math.exp(
              -(now.getTime() - row.createdAt.getTime()) / (45 * 86400000),
            ),
        );
    });
    for (const row of fashionRows)
      bump(
        result.fashion,
        row.filterValue.id,
        Math.min(12, votes.get(row.entityId) ?? 0),
      );
    const trim = (map: Map<string, number>) =>
      [...map].sort((a, b) => Math.abs(b[1]) - Math.abs(a[1])).slice(0, 64);
    for (const name of ['brands', 'tags', 'categories', 'fashion'] as const)
      result[name] = new Map(trim(result[name]));
    const sourceWindowStart = earliestRunwayBehaviorSource(
      now,
      [
        ...reactions,
        ...comments,
        ...saved,
        ...signals,
        ...purchases,
        ...patches,
        ...designReactions,
        ...standardPurchases,
      ],
      since,
    );
    const expiresAt = new Date(
      Math.min(now.getTime() + 30_000, sourceWindowStart.getTime() + WINDOW_MS),
    );
    const completedActor = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { status: true, deactivatedAt: true },
    });
    if (
      expiresAt.getTime() <= Date.now() ||
      !completedActor ||
      completedActor.status !== 'ACTIVE' ||
      completedActor.deactivatedAt !== null
    )
      return emptyRunwayAffinity();
    const payload = {
      version: RUNWAY_BEHAVIOR_CACHE_VERSION,
      retentionHours: 24,
      sourceWindowStart: sourceWindowStart.toISOString(),
      sourceWindowEnd: now.toISOString(),
      brands: [...result.brands],
      tags: [...result.tags],
      categories: [...result.categories],
      fashion: [...result.fashion],
      seen: [...result.seen],
      negative: [...result.negative],
    };
    const snapshot = {
      payload,
      builtAt: now,
      expiresAt,
    };
    await this.prisma.runwayAffinityCache.upsert({
      where: { userId },
      create: { userId, ...snapshot },
      update: snapshot,
    });
    if (expiresAt.getTime() <= Date.now()) return emptyRunwayAffinity();
    this.affinitySourceDeadlines.set(
      result,
      sourceWindowStart.getTime() + WINDOW_MS,
    );
    return result;
  }


  /** Opt-in first-page checkpoint validation. No cached candidate can authorize the anchor. */
  async resumeAnchorEligible(where: Prisma.CollectionWhereInput, userId: string | undefined,
    category: string | undefined, anchorId: string): Promise<boolean> {
    if (!isUuid(anchorId)) return false;
    if (userId) {
      const actor = await this.prisma.user.findUnique({where:{id:userId},select:{status:true,deactivatedAt:true}});
      if (actor?.status !== 'ACTIVE' || actor.deactivatedAt !== null) return false;
    }
    const anchor = await this.prisma.collection.findFirst({
      where:{AND:[where,{id:anchorId,domain:'DESIGN',status:'PUBLISHED',visibility:'PUBLIC',deletedAt:null,isFeaturedBlocked:false,
        medias:{some:{file:{processingStatus:'READY',originalDeletedAt:null,s3Url:{not:''}}}},
        owner:{AND:[ownerInGoodStandingWhere(),{deactivatedAt:null,OR:[{brand:{is:null}},{brand:{is:{isFeaturedBlocked:false}}}]}]}}]},
      select:{id:true,tags:true,owner:{select:{brand:{select:{country:true}}}}},
    });
    if (!anchor) return false;
    const key = runwayKey(category);
    if (key === 'african-casual' || key === 'casual-style') {
      const filters = await this.prisma.entityFilter.findMany({where:{
        entityId:anchor.id, entityType:{in:['DESIGN','COLLECTION']},
        filterValue:{isActive:true,dimension:{isActive:true}},
      },select:{filterValue:{select:{slug:true}}}});
      const terms = [...anchor.tags,...filters.map(filter=>filter.filterValue.slug)];
      if (AFRICAN_COUNTRIES.has(normalized(anchor.owner.brand?.country ?? ''))) terms.push('african');
      if (!matchesRunwayLane(key,terms)) return false;
    }
    if (userId) {
      const hidden = await this.prisma.$queryRaw<Array<{id:string}>>(Prisma.sql`
        SELECT c."_id" AS id FROM "Collection" c LEFT JOIN "Brand" b ON b."ownerId"=c."ownerId"
        WHERE c."_id"=${anchorId}::uuid AND (EXISTS (
          SELECT 1 FROM user_content_suppressions s
          WHERE s."userId"=${userId}::uuid AND (s."expiresAt" IS NULL OR s."expiresAt">CURRENT_TIMESTAMP)
          AND s."suppressionType" IN ('HIDE_ITEM','HIDE_BRAND','HIDE_CATEGORY','NOT_INTERESTED')
          AND ((s."targetType" IN ('DESIGN','COLLECTION') AND s."targetId"=c."_id"::text)
            OR (s."suppressionType"='HIDE_BRAND' AND (s."brandId"=b."_id" OR s."targetId" IN (b."_id"::text,c."ownerId"::text)))
            OR (s."suppressionType"='HIDE_CATEGORY' AND (s."categoryId"=c."categoryId" OR s."targetId"=c."categoryId"::text)))
        ) OR EXISTS (
          SELECT 1 FROM user_feed_signals s WHERE s."userId"=${userId}::uuid AND s."targetType"='DESIGN'
          AND s."targetId"=c."_id"::text AND s."signalType"='NOT_INTERESTED'
          AND s."createdAt">=GREATEST(${new Date(Date.now()-RUNWAY_BEHAVIOR_RETENTION_MS)},COALESCE((
            SELECT max(pr."resetAt") FROM personalization_resets pr
            WHERE pr."userId"=${userId}::uuid AND pr."resetType" IN ('FEED','ALL')
          ),${new Date(0)}))
        ))
      `);
      if (hidden.length) return false;
    }
    return true;
  }

  async page(
    where: Prisma.CollectionWhereInput,
    userId: string | undefined,
    category: string | undefined,
    cursor: string | undefined,
    take: number,
    resumeAnchorId?: string,
  ) {
    if (resumeAnchorId && (cursor || !isUuid(resumeAnchorId))) throw new BadRequestException('Invalid Runway resume request');
    if (this.activePages >= MAX_ACTIVE_PAGES) {
      this.logger.warn(
        JSON.stringify({ event: 'runway.busy', limit: MAX_ACTIVE_PAGES }),
      );
      throw new ServiceUnavailableException('Runway is busy. Please retry.');
    }
    this.activePages++;
    try {
      return resumeAnchorId
        ? await this.buildPage(where, userId, category, cursor, take, resumeAnchorId)
        : await this.buildPage(where, userId, category, cursor, take);
    } finally {
      this.activePages--;
    }
  }

  private async buildPage(
    where: Prisma.CollectionWhereInput,
    userId: string | undefined,
    category: string | undefined,
    cursor: string | undefined,
    take: number,
    resumeAnchorId?: string,
  ) {
    const startedAt = performance.now();
    const key = runwayKey(category);
    const now = new Date();
    const emptyPage = () => ({
      ids: [] as string[],
      hasNextPage: false,
      nextCursor: null,
    });
    const activeActor = async () => {
      if (!userId) return true;
      const actor = await this.prisma.user.findUnique({
        where: { id: userId },
        select: { status: true, deactivatedAt: true },
      });
      return actor?.status === 'ACTIVE' && actor.deactivatedAt === null;
    };
    if (!(await activeActor())) return emptyPage();
    let recheckActor = false;
    const scope =
      RUNWAY_BEHAVIOR_CACHE_VERSION +
      ':' +
      key +
      ':' +
      createHash('sha256')
        .update(JSON.stringify(where))
        .digest('hex')
        .slice(0, 32);
    let ids: string[];
    let sessionId: string;
    let behaviorDeadline = Infinity;
    let offset = 0;
    if (cursor?.startsWith('rw_')) {
      const match =
        /^rw_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})_(\d+)$/.exec(
          cursor,
        );
      if (!match || !Number.isSafeInteger(Number(match[2])))
        throw new BadRequestException('Invalid Runway cursor');
      sessionId = match[1];
      offset = Number(match[2]);
      const session = await this.prisma.runwayFeedSession.findFirst({
        where: {
          id: sessionId,
          userId: userId ?? null,
          categoryKey: scope,
          expiresAt: { gt: now },
        },
      });
      if (!session) return { ids: [], hasNextPage: false, nextCursor: null };
      behaviorDeadline = session.expiresAt.getTime();
      if (userId) {
        const reset = await this.prisma.personalizationReset.findFirst({
          where: {
            userId,
            resetType: { in: ['FEED', 'ALL'] },
            resetAt: { gt: session.createdAt },
          },
          select: { id: true },
        });
        if (reset) return { ids: [], hasNextPage: false, nextCursor: null };
      }
      ids = session.designIds;
    } else {
      const select = {
        id: true,
        ownerId: true,
        tags: true,
        categoryId: true,
        createdAt: true,
        updatedAt: true,
        threadsCount: true,
        commentsCount: true,
        viewsCount: true,
        collectionCollabsCount: true,
        owner: { select: { brand: { select: { id: true, country: true } } } },
      } as const;
      const read = async (
        take: number,
        popular = false,
        related?: Parameters<RunwayFeedService['candidateIds']>[3],
      ) => {
        const load = async () => {
          const ids = await this.candidateIds(where, take, popular, related);
          return ids.length
            ? this.prisma.collection.findMany({
                where: {
                  AND: [where, { id: { in: ids.map((row) => row.id) } }],
                },
                select,
              })
            : [];
        };
        return related
          ? this.publicCandidates(
              'source:' + JSON.stringify([where, take, popular, related]),
              load,
              this.sourceCache,
            )
          : load();
      };
      const [[fresh, popular], loaded] = await Promise.all([
        this.publicCandidates(JSON.stringify(where), () =>
          Promise.all([read(160), read(80, true)]),
        ),
        this.affinity(userId, key, now, true),
      ]);
      recheckActor = Boolean(userId);
      const loadedDeadline =
        this.affinitySourceDeadlines.get(loaded) ?? Infinity;
      const coversSession =
        loadedDeadline >= now.getTime() + SESSION_MS &&
        loadedDeadline > Date.now();
      let affinity = coversSession ? loaded : emptyRunwayAffinity();
      behaviorDeadline = coversSession ? loadedDeadline : Infinity;
      const top = (map: Map<string, number>) =>
        [...map]
          .filter(([, weight]) => weight > 0)
          .sort((a, b) => b[1] - a[1])
          .slice(0, 12)
          .map((entry) => entry[0]);
      const fashionIds = top(affinity.fashion);
      const fashionMatches = fashionIds.length
        ? await this.prisma.$queryRaw<Array<{ entityId: string }>>(Prisma.sql`
        SELECT matches."entityId" FROM unnest(ARRAY[${Prisma.join(fashionIds.map((id) => Prisma.sql`${id}::uuid`))}]::uuid[]) feature(id)
        CROSS JOIN LATERAL (
          SELECT ef."entityId" FROM "EntityFilter" ef
          WHERE ef."filterValueId" = feature.id AND ef."entityType" IN ('DESIGN','COLLECTION')
          ORDER BY ef."createdAt" DESC, ef."entityId" ASC LIMIT ${Math.ceil(160 / fashionIds.length)}
        ) matches LIMIT 160
      `)
        : [];
      const owners = top(affinity.brands).sort();
      const tags = top(affinity.tags).sort();
      const categories = top(affinity.categories).sort();
      const fashionDesignIds = [
        ...new Set(fashionMatches.map((row) => row.entityId)),
      ].sort();
      const [brandRows, tagRows, categoryRows, fashionRows, laneRows] =
        await Promise.all([
          owners.length ? read(40, false, { owners }) : [],
          tags.length ? read(32, false, { tags }) : [],
          categories.length ? read(24, false, { categories }) : [],
          fashionDesignIds.length
            ? read(24, false, { ids: fashionDesignIds })
            : [],
          ['african-casual', 'casual-style'].includes(key)
            ? read(120, false, { tags: RUNWAY_CASUAL_TERMS, lane: key })
            : [],
        ]);
      const personal = [
        ...brandRows,
        ...tagRows,
        ...categoryRows,
        ...fashionRows,
      ];
      const pool = [
        ...new Map(
          [...laneRows, ...personal, ...fresh, ...popular].map((row) => [
            row.id,
            row,
          ]),
        ).values(),
      ];
      const publicIds = new Set(
        [...laneRows, ...fresh, ...popular].map((row) => row.id),
      );
      const metadataKey =
        'metadata:' +
        createHash('sha256')
          .update(
            pool
              .map((row) => row.id)
              .sort()
              .join(','),
          )
          .digest('hex');
      const [mediaCounts, filters] = pool.length
        ? await this.publicCandidates(
            metadataKey,
            () =>
              Promise.all([
                this.prisma.collectionMedia.groupBy({
                  by: ['collectionId'],
                  where: {
                    collectionId: { in: pool.map((row) => row.id) },
                    file: {
                      processingStatus: 'READY',
                      originalDeletedAt: null,
                      s3Url: { not: '' },
                    },
                  },
                  _count: { _all: true },
                }),
                this.prisma.entityFilter.findMany({
                  where: {
                    entityType: { in: ['DESIGN', 'COLLECTION'] },
                    entityId: { in: pool.map((row) => row.id) },
                    filterValue: {
                      isActive: true,
                      dimension: { isActive: true },
                    },
                  },
                  select: {
                    entityId: true,
                    filterValue: { select: { id: true, slug: true } },
                  },
                }),
              ]),
            this.sourceCache,
          )
        : [[], []];
      const countById = new Map(
        mediaCounts.map((row) => [row.collectionId, row._count._all]),
      );
      const features = new Map<string, string[]>();
      for (const filter of filters)
        features.set(filter.entityId, [
          ...(features.get(filter.entityId) ?? []),
          filter.filterValue.id,
        ]);
      const classifications = new Map<string, string[]>();
      for (const filter of filters)
        classifications.set(filter.entityId, [
          ...(classifications.get(filter.entityId) ?? []),
          filter.filterValue.slug,
        ]);
      let candidates = pool
        .filter((row) => {
          const terms = [...row.tags, ...(classifications.get(row.id) ?? [])];
          if (AFRICAN_COUNTRIES.has(normalized(row.owner.brand?.country ?? '')))
            terms.push('african');
          return matchesRunwayLane(key, terms);
        })
        .map((row) => ({
          ...row,
          mediaCount: countById.get(row.id) ?? 0,
          fashionFeatures: features.get(row.id) ?? [],
        }));
      sessionId = randomUUID();
      if (behaviorDeadline <= Date.now()) {
        affinity = emptyRunwayAffinity();
        behaviorDeadline = Infinity;
        candidates = candidates.filter((row) => publicIds.has(row.id));
      }
      ids = rankRunwayCandidates(
        candidates,
        key,
        sessionId,
        affinity,
        now.getTime(),
      ).map((row) => row.id);
      if (resumeAnchorId) {
        const eligible = await this.resumeAnchorEligible(where,userId,category,resumeAnchorId);
        // A fresh ranking remains the authority; only the requested current anchor is pinned.
        ids = ids.filter(id=>id!==resumeAnchorId);
        if (eligible) ids.unshift(resumeAnchorId);
      }
      if (ids.length)
        await this.prisma.runwayFeedSession.create({
          data: {
            id: sessionId,
            userId: userId ?? null,
            categoryKey: scope,
            designIds: ids,
            createdAt: now,
            expiresAt: new Date(
              Math.min(now.getTime() + SESSION_MS, behaviorDeadline),
            ),
          },
        });
    }
    const hidden =
      userId && ids.length
        ? await this.prisma.$queryRaw<Array<{ id: string }>>(Prisma.sql`
      SELECT c."_id" AS id FROM "Collection" c
      LEFT JOIN "Brand" b ON b."ownerId" = c."ownerId"
      WHERE c."_id" IN (${Prisma.join(ids.map((id) => Prisma.sql`${id}::uuid`))})
      AND EXISTS (
        SELECT 1 FROM user_content_suppressions s
        WHERE s."userId" = ${userId}::uuid AND (s."expiresAt" IS NULL OR s."expiresAt" > ${now})
          AND s."suppressionType" IN ('HIDE_ITEM', 'HIDE_BRAND', 'HIDE_CATEGORY', 'NOT_INTERESTED')
          AND ((s."targetType" IN ('DESIGN', 'COLLECTION') AND s."targetId" = c."_id"::text)
            OR (s."suppressionType" = 'HIDE_BRAND' AND (s."brandId" = b."_id" OR s."targetId" IN (b."_id"::text, c."ownerId"::text)))
            OR (s."suppressionType" = 'HIDE_CATEGORY' AND (s."categoryId" = c."categoryId" OR s."targetId" = c."categoryId"::text)))
      )
    `)
        : [];
    const hiddenIds = new Set(hidden.map((row) => row.id));
    if (behaviorDeadline <= Date.now()) return emptyPage();
    if (recheckActor && !(await activeActor())) return emptyPage();
    const page: string[] = [];
    while (offset < ids.length && page.length < take) {
      const id = ids[offset++];
      if (!hiddenIds.has(id)) page.push(id);
    }
    this.logger.log(
      JSON.stringify({
        event: 'runway.page',
        version: 'runway-v2',
        lane: key,
        sessionPage: Boolean(cursor),
        candidates: ids.length,
        served: page.length,
        durationMs: Math.round(performance.now() - startedAt),
      }),
    );
    return {
      ids: page,
      hasNextPage: offset < ids.length,
      nextCursor: offset < ids.length ? `rw_${sessionId}_${offset}` : null,
    };
  }
}
