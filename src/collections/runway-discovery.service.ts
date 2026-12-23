import { BadRequestException, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { createHash, randomUUID } from 'node:crypto';
import { PrismaService } from '../prisma/prisma.service';
import { ownerInGoodStandingSqlFor } from '../brands/permissions/owner-standing';
import { DISCOVERY_POLICY, rankDiscovery, type DiscoveryCandidate } from './runway-discovery-ranking';
import { RUNWAY_SESSION_MS, RUNWAY_BEHAVIOR_RETENTION_MS } from './runway-affinity-retention';

const SOURCE_LIMIT = 120;
const MAX_ACTIVE = 12;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TAG = /^[\p{L}\p{N}][\p{L}\p{N}_ -]{0,79}$/u;
const SLUG = /^[a-z0-9][a-z0-9_-]{0,79}$/;
const SORTS = ['recommended','newest','random'] as const;
export type DiscoverySort = typeof SORTS[number];
export type DiscoveryRequest = {
  anchorDesignId: string;
  query: string;
  tag: string;
  category: string;
  sort: DiscoverySort;
  limit: number;
  cursor?: string;
  requesterId?: string;
};
export type DiscoveryPage = {
  ids: string[];
  hasNextPage: boolean;
  nextCursor: string | null;
};
type Row = {id:string;ownerId:string;createdAt:Date;publishedAt?:Date;categoryId:string|null;tags:string[]};
type ExplicitCursor = {scope:string;seed:string;id:string;key:string};

function stringParam(value: unknown, name: string, max: number) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string' || value.length > max || /[\u0000-\u001f\u007f]/.test(value))
    throw new BadRequestException(`Invalid discovery ${name}`);
  return value.trim();
}
export function parseDiscoveryRequest(input: Record<string, unknown>): DiscoveryRequest {
  const anchorDesignId = stringParam(input.anchorDesignId,'anchor',36).toLowerCase();
  const query = stringParam(input.query,'query',100);
  const tag = stringParam(input.tag,'tag',80).toLowerCase();
  const category = stringParam(input.category,'category',80).toLowerCase();
  const sort = stringParam(input.sort,'sort',20) || 'recommended';
  const rawLimit = input.limit ?? '6';
  const limit = typeof rawLimit === 'string' && /^\d{1,2}$/.test(rawLimit) ? Number(rawLimit) : NaN;
  const cursor = stringParam(input.cursor,'cursor',450);
  const requesterId = stringParam(input.requesterId,'viewer',36) || undefined;
  if (!UUID.test(anchorDesignId) || (requesterId && !UUID.test(requesterId)) ||
      (tag && !TAG.test(tag)) || (category && !SLUG.test(category)) ||
      !SORTS.includes(sort as DiscoverySort) || !Number.isInteger(limit) || limit < 1 || limit > 24)
    throw new BadRequestException('Invalid discovery filters');
  return {anchorDesignId,query,tag,category,sort:sort as DiscoverySort,limit,cursor:cursor||undefined,requesterId};
}
function scopeOf(req: DiscoveryRequest) {
  return 'discovery:' + createHash('sha256').update(JSON.stringify([
    DISCOVERY_POLICY,req.anchorDesignId,req.query,req.tag,req.category,req.sort,req.requesterId ?? null,
  ])).digest('hex');
}
function idsSql(ids: readonly string[]) {
  return Prisma.join(ids.map(id=>Prisma.sql`${id}::uuid`));
}
function escapedLike(query: string) {
  return '%' + query.replace(/[\\%_]/g, value => '\\' + value) + '%';
}
function decodeExplicit(cursor: string, scope: string, sort: DiscoverySort): ExplicitCursor {
  try {
    if (!cursor.startsWith('rdx_') || !/^[a-zA-Z0-9_-]+$/.test(cursor.slice(4))) throw Error();
    const value = JSON.parse(Buffer.from(cursor.slice(4),'base64url').toString('utf8')) as ExplicitCursor;
    if (value.scope !== scope || !UUID.test(value.id) || !UUID.test(value.seed) ||
        (sort === 'random' ? !/^[0-9a-f]{32}$/.test(value.key)
          : !Number.isFinite(Date.parse(value.key)) || new Date(value.key).toISOString() !== value.key)) throw Error();
    return value;
  } catch { throw new BadRequestException('Invalid discovery cursor'); }
}

@Injectable()
export class RunwayDiscoveryService {
  private active = 0;
  constructor(private readonly prisma: PrismaService) {}

  private where(req: DiscoveryRequest, anchor = false) {
    const query = escapedLike(req.query);
    return Prisma.sql`c.domain='DESIGN' AND c.status='PUBLISHED' AND c.visibility='PUBLIC'
      AND c."deletedAt" IS NULL AND c."isFeaturedBlocked"=false
      AND ${ownerInGoodStandingSqlFor('u')} AND u."deactivatedAt" IS NULL
      AND coalesce(b."isFeaturedBlocked",false)=false
      AND EXISTS (SELECT 1 FROM "CollectionMedia" m JOIN "FileUpload" f ON f."_id"=m."fileUploadId"
        WHERE m."collectionId"=c."_id" AND f."processingStatus"='READY' AND f."originalDeletedAt" IS NULL AND f."s3Url"<>'')
      AND c."_id" ${anchor ? Prisma.sql`=${req.anchorDesignId}::uuid` : Prisma.sql`<>${req.anchorDesignId}::uuid`}
      ${!anchor && req.tag ? Prisma.sql`AND c.tags @> ARRAY[${req.tag}]::text[] AND EXISTS (
        SELECT 1 FROM "Tag" t WHERE t."normalizedName"=${req.tag} AND t.status='APPROVED' AND NOT t."isBanned" AND t."aliasOfTagId" IS NULL)` : Prisma.empty}
      ${!anchor && req.category ? Prisma.sql`AND cat.slug=${req.category} AND cat."isActive"` : Prisma.empty}
      ${!anchor && req.query ? Prisma.sql`AND (
        c.title ILIKE ${query} OR c.description ILIKE ${query} OR b.name ILIKE ${query} OR u.username ILIKE ${query}
        OR (cat."isActive" AND (cat.name ILIKE ${query} OR cat.slug ILIKE ${query}))
        OR EXISTS (SELECT 1 FROM "Tag" t WHERE t."normalizedName"=ANY(c.tags) AND t.status='APPROVED' AND NOT t."isBanned" AND t."aliasOfTagId" IS NULL
          AND (t."normalizedName" ILIKE ${query} OR t."displayName" ILIKE ${query}))
        OR EXISTS (SELECT 1 FROM "EntityFilter" ef JOIN "FilterValue" fv ON fv."_id"=ef."filterValueId"
          JOIN "FilterDimension" fd ON fd."_id"=fv."dimensionId"
          WHERE ef."entityId"=c."_id" AND ef."entityType" IN ('DESIGN','COLLECTION') AND fv."isActive" AND fd."isActive"
          AND (fv.name ILIKE ${query} OR fv.slug ILIKE ${query}))
      )` : Prisma.empty}
      ${req.requesterId ? Prisma.sql`AND NOT EXISTS (
        SELECT 1 FROM user_content_suppressions s
        WHERE s."userId"=${req.requesterId}::uuid AND (s."expiresAt" IS NULL OR s."expiresAt">CURRENT_TIMESTAMP)
        AND s."suppressionType" IN ('HIDE_ITEM','HIDE_BRAND','HIDE_CATEGORY','NOT_INTERESTED')
        AND ((s."targetType" IN ('DESIGN','COLLECTION') AND s."targetId"=c."_id"::text)
          OR (s."suppressionType"='HIDE_BRAND' AND (s."brandId"=b."_id" OR s."targetId" IN (b."_id"::text,c."ownerId"::text)))
          OR (s."suppressionType"='HIDE_CATEGORY' AND (s."categoryId"=c."categoryId" OR s."targetId"=c."categoryId"::text))))
      AND NOT EXISTS (SELECT 1 FROM user_feed_signals s WHERE s."userId"=${req.requesterId}::uuid
        AND s."targetType"='DESIGN' AND s."targetId"=c."_id"::text AND s."signalType"='NOT_INTERESTED'
        AND s."createdAt">= GREATEST(${new Date(Date.now()-RUNWAY_BEHAVIOR_RETENTION_MS)}, COALESCE((SELECT max(pr."resetAt") FROM personalization_resets pr WHERE pr."userId"=${req.requesterId}::uuid AND pr."resetType" IN (\'FEED\',\'ALL\')), ${new Date(0)})))` : Prisma.empty}`;
  }
  // Earliest trustworthy publishing approval, never last edit or latest
  // approval. A prior already-live/archive review indicates legacy publication
  // before the recorded approval; use conservative creation time in that case.
  private readonly publicationJoin = Prisma.sql`LEFT JOIN LATERAL (
    SELECT min(s."reviewedAt") FILTER (WHERE s.status='APPROVED'
             AND s."targetStatus"='PUBLISHED' AND s."reviewedAt">=c."createdAt"
             AND s."reviewedAt"<=CURRENT_TIMESTAMP) AS "firstApproved",
           min(s."submittedAt") FILTER (WHERE s."previousStatus" IN ('PUBLISHED','ARCHIVED')
             AND s."submittedAt"<=CURRENT_TIMESTAMP) AS "alreadyLive"
    FROM "ContentSubmission" s
    WHERE s."entityType"='DESIGN' AND (s."designId"=c."_id" OR s."legacyCollectionId"=c."_id")
  ) publication ON TRUE`;
  private readonly publicationDate = Prisma.sql`CASE WHEN publication."firstApproved" IS NOT NULL
    AND (publication."alreadyLive" IS NULL OR publication."alreadyLive">publication."firstApproved")
    THEN publication."firstApproved" ELSE c."createdAt" END`;
  private from(req: DiscoveryRequest, anchor = false, includePublication = true) {
    return Prisma.sql`FROM "Collection" c JOIN "User" u ON u."_id"=c."ownerId"
      LEFT JOIN "Brand" b ON b."ownerId"=c."ownerId"
      LEFT JOIN "CollectionCategory" cat ON cat."_id"=c."categoryId"
      ${includePublication ? this.publicationJoin : Prisma.empty}
      WHERE ${this.where(req,anchor)}`;
  }
  private readonly baseSelect = Prisma.sql`c."_id" AS id,c."ownerId",c."createdAt",c."categoryId",c.tags`;
  private readonly select = Prisma.sql`${this.baseSelect},${this.publicationDate} AS "publishedAt"`;
  private empty(): DiscoveryPage {return {ids:[],hasNextPage:false,nextCursor:null};}
  async page(req: DiscoveryRequest): Promise<DiscoveryPage> {
    if (this.active >= MAX_ACTIVE) throw new ServiceUnavailableException('Discovery is busy. Please retry.');
    this.active++;
    try {
      if (req.requesterId) {
        const actor=await this.prisma.user.findUnique({where:{id:req.requesterId},select:{status:true,deactivatedAt:true}});
        if (!actor || actor.status!=='ACTIVE' || actor.deactivatedAt!==null) return this.empty();
      }
      const [anchor] = await this.prisma.$queryRaw<Row[]>(Prisma.sql`SELECT ${this.baseSelect} ${this.from(req,true,false)} LIMIT 1`);
      if (!anchor) return this.empty();
      const scope = scopeOf(req);
      return req.sort==='recommended' ? this.recommended(req,anchor,scope) : this.explicit(req,scope);
    } finally {this.active--;}
  }

  async revalidate(req: DiscoveryRequest, ids: string[]): Promise<Set<string>> {
    if (!ids.length) return new Set();
    if (req.requesterId) {
      const actor=await this.prisma.user.findUnique({where:{id:req.requesterId},select:{status:true,deactivatedAt:true}});
      if (!actor || actor.status!=='ACTIVE' || actor.deactivatedAt!==null) return new Set();
    }
    const [anchor] = await this.prisma.$queryRaw<Array<{id:string}>>(Prisma.sql`
      SELECT c."_id" AS id ${this.from(req,true,false)} LIMIT 1`);
    if (!anchor) return new Set();
    const rows=await this.prisma.$queryRaw<Array<{id:string}>>(Prisma.sql`
      SELECT c."_id" AS id ${this.from(req,false,false)} AND c."_id" IN (${idsSql(ids)})`);
    return new Set(rows.map(row=>row.id));
  }

  private async explicit(req: DiscoveryRequest, scope: string): Promise<DiscoveryPage> {
    const prior = req.cursor ? decodeExplicit(req.cursor,scope,req.sort) : null;
    const seed = prior?.seed ?? randomUUID();
    const rank = Prisma.sql`md5(${seed} || c."_id"::text)`;
    const after = !prior ? Prisma.empty : req.sort==='random'
      ? Prisma.sql`AND (${rank}>${prior.key} OR (${rank}=${prior.key} AND c."_id">${prior.id}::uuid))`
      : Prisma.sql`AND (${this.publicationDate}<${new Date(prior.key)} OR (${this.publicationDate}=${new Date(prior.key)} AND c."_id">${prior.id}::uuid))`;
    const rows=await this.prisma.$queryRaw<Array<Row & {randomKey:string}>>(Prisma.sql`
      SELECT ${req.sort==='random'?this.baseSelect:this.select},${rank} AS "randomKey" ${this.from(req,false,req.sort!=='random')} ${after}
      ORDER BY ${req.sort==='random' ? Prisma.sql`${rank} ASC` : Prisma.sql`${this.publicationDate} DESC`},c."_id" ASC LIMIT ${req.limit+1}`);
    const page=rows.slice(0,req.limit), last=page[page.length-1], hasNextPage=rows.length>req.limit;
    return {ids:page.map(row=>row.id),hasNextPage,nextCursor:hasNextPage && last
      ? 'rdx_'+Buffer.from(JSON.stringify({scope,seed,id:last.id,key:req.sort==='random'?last.randomKey:(last.publishedAt??last.createdAt).toISOString()})).toString('base64url') : null};
  }

  private async featureRows(ids: string[]) {
    if (!ids.length) return [];
    return this.prisma.entityFilter.findMany({where:{
      entityId:{in:ids},entityType:{in:['DESIGN','COLLECTION']},
      filterValue:{isActive:true,dimension:{isActive:true}},
    },select:{entityId:true,filterValueId:true}});
  }

  private async recommended(req: DiscoveryRequest, anchor: Row, scope: string): Promise<DiscoveryPage> {
    let ids: string[], offset=0, sessionId: string;
    if (req.cursor) {
      const match=/^rd_([0-9a-f-]{36})_(\d{1,4})$/.exec(req.cursor);
      if (!match || !UUID.test(match[1])) throw new BadRequestException('Invalid discovery cursor');
      sessionId=match[1];offset=Number(match[2]);
      const session=await this.prisma.runwayFeedSession.findFirst({where:{
        id:sessionId,userId:req.requesterId??null,categoryKey:scope,expiresAt:{gt:new Date()},
      }});
      if (!session) return this.empty();
      if (req.requesterId && await this.prisma.personalizationReset.findFirst({where:{
        userId:req.requesterId,resetType:{in:['FEED','ALL']},resetAt:{gt:session.createdAt},
      },select:{id:true}})) return this.empty();
      ids=session.designIds;
    } else {
      sessionId=randomUUID();
      const anchorFeatures=(await this.featureRows([anchor.id])).map(row=>row.filterValueId);
      const related: Prisma.Sql[]=[];
      if (anchor.categoryId) related.push(Prisma.sql`c."categoryId"=${anchor.categoryId}::uuid`);
      if (anchor.tags.length) related.push(Prisma.sql`EXISTS (SELECT 1 FROM "Tag" t
        WHERE t."normalizedName"=ANY(c.tags) AND t."normalizedName"=ANY(ARRAY[${Prisma.join(anchor.tags)}]::text[])
        AND t.status='APPROVED' AND NOT t."isBanned" AND t."aliasOfTagId" IS NULL)`);
      if (anchorFeatures.length) related.push(Prisma.sql`EXISTS (SELECT 1 FROM "EntityFilter" ef
        WHERE ef."entityType" IN ('DESIGN','COLLECTION') AND ef."entityId"=c."_id"
        AND ef."filterValueId" IN (${idsSql(anchorFeatures)}))`);
      const [fresh,similar,diverse]=await Promise.all([
        this.prisma.$queryRaw<Row[]>(Prisma.sql`SELECT ${this.select} ${this.from(req)}
          ORDER BY ${this.publicationDate} DESC,c."_id" ASC LIMIT ${SOURCE_LIMIT}`),
        related.length ? this.prisma.$queryRaw<Row[]>(Prisma.sql`SELECT ${this.select} ${this.from(req)}
          AND (${Prisma.join(related,' OR ')}) ORDER BY ${this.publicationDate} DESC,c."_id" ASC LIMIT ${SOURCE_LIMIT}`) : [],
        this.prisma.$queryRaw<Row[]>(Prisma.sql`SELECT * FROM (
          SELECT DISTINCT ON (c."ownerId") ${this.select} ${this.from(req)}
          ORDER BY c."ownerId",${this.publicationDate} DESC,c."_id" ASC
        ) d ORDER BY md5(${sessionId}||d."ownerId"::text),d.id ASC LIMIT ${SOURCE_LIMIT}`),
      ]);
      const rows=[...new Map([...fresh,...similar,...diverse].map(row=>[row.id,row])).values()];
      if (!rows.length) return this.empty();
      const allTags=[...new Set([anchor,...rows].flatMap(row=>row.tags))];
      const owners=[...new Set(rows.map(row=>row.ownerId))];
      const cutoff=new Date();cutoff.setUTCDate(cutoff.getUTCDate()-6);cutoff.setUTCHours(0,0,0,0);
      const [features,approved,exposures,brandExposures]=await Promise.all([
        this.featureRows(rows.map(row=>row.id)),
        allTags.length ? this.prisma.tag.findMany({where:{normalizedName:{in:allTags},status:'APPROVED',isBanned:false,aliasOfTagId:null},select:{normalizedName:true}}) : [],
        this.prisma.marketSignalAggregateDaily.groupBy({by:['targetId'],where:{
          surface:'DESIGN_FEED',targetType:'DESIGN',targetId:{in:rows.map(row=>row.id)},bucketDate:{gte:cutoff,lte:new Date()},
          userId:null,anonymousSessionId:null,
        },_sum:{itemImpressions:true,itemOpens:true,clicks:true}}),
        this.prisma.$queryRaw<Array<{ownerId:string;impressions:bigint|null;firstEligible:Date|null}>>(Prisma.sql`
          SELECT c."ownerId",sum(s."itemImpressions") AS impressions,
            min(${this.publicationDate}) FILTER (WHERE c.status='PUBLISHED' AND c.visibility='PUBLIC'
              AND c."deletedAt" IS NULL AND NOT c."isFeaturedBlocked" AND EXISTS (
                SELECT 1 FROM "CollectionMedia" m JOIN "FileUpload" f ON f."_id"=m."fileUploadId"
                WHERE m."collectionId"=c."_id" AND f."processingStatus"='READY' AND f."originalDeletedAt" IS NULL AND f."s3Url"<>''
              )) AS "firstEligible"
          FROM "Collection" c ${this.publicationJoin} LEFT JOIN market_signal_aggregate_daily s ON s."targetId"=c."_id"::text
            AND s."targetType"='DESIGN' AND s.surface='DESIGN_FEED' AND s."bucketDate">=${cutoff}
            AND s."bucketDate"<=CURRENT_TIMESTAMP AND s."userId" IS NULL AND s."anonymousSessionId" IS NULL
          WHERE c."ownerId" IN (${idsSql(owners)}) AND c.domain='DESIGN'
          GROUP BY c."ownerId"`),
      ]);
      const approvedTags=new Set(approved.map(row=>row.normalizedName));
      const byFeatures=new Map<string,string[]>();
      for (const item of features) byFeatures.set(item.entityId,[...(byFeatures.get(item.entityId)??[]),item.filterValueId]);
      const itemExposure=new Map(exposures.map(row=>[row.targetId,row._sum]));
      const brandExposure=new Map(brandExposures.map(row=>[row.ownerId,row]));
      const candidates: DiscoveryCandidate[]=rows.map(row=>{
        const measured=itemExposure.get(row.id);
        return {...row,tags:row.tags.filter(tag=>approvedTags.has(tag)),features:byFeatures.get(row.id)??[],
          impressions:measured?.itemImpressions??null,engagements:measured && (measured.itemOpens!==null||measured.clicks!==null)
            ? (measured.itemOpens??0)+(measured.clicks??0):null,
          brandImpressions:brandExposure.get(row.ownerId)?.impressions==null ? null : Number(brandExposure.get(row.ownerId)!.impressions),
          brandFirstEligiblePublishedAt:brandExposure.get(row.ownerId)?.firstEligible??null};
      });
      ids=rankDiscovery(candidates,{categoryId:anchor.categoryId,tags:anchor.tags.filter(tag=>approvedTags.has(tag)),features:anchorFeatures},Date.now()).map(row=>row.id);
      await this.prisma.runwayFeedSession.create({data:{id:sessionId,userId:req.requesterId??null,categoryKey:scope,designIds:ids,
        expiresAt:new Date(Date.now()+RUNWAY_SESSION_MS)}});
    }
    if (!ids.length || offset>=ids.length) return this.empty();
    const remaining=ids.slice(offset);
    const eligible=await this.prisma.$queryRaw<Array<{id:string}>>(Prisma.sql`
      SELECT c."_id" AS id ${this.from(req,false,false)} AND c."_id" IN (${idsSql(remaining)})`);
    const visible=new Set(eligible.map(row=>row.id));
    const page:string[]=[];
    while (offset<ids.length && page.length<req.limit) {
      const id=ids[offset++];
      if (visible.has(id)) page.push(id);
    }
    while (offset<ids.length && !visible.has(ids[offset])) offset++;
    const hasNextPage=offset<ids.length;
    return {ids:page,hasNextPage,nextCursor:hasNextPage?`rd_${sessionId}_${offset}`:null};
  }
}
