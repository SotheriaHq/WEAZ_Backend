import {
  BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException,
} from '@nestjs/common';
import {
  AdminAuditAction, Prisma, Role, SponsoredPlacementStatus,
} from '@prisma/client';
import { createHash, randomUUID } from 'node:crypto';
import { AdminAuditService } from 'src/admin/services/admin-audit.service';
import { lockForTransaction } from 'src/common/transaction-lock.util';
import { eligibleProductWhere } from 'src/market/eligibility/market-eligibility';
import { PrismaService } from 'src/prisma/prisma.service';
import {
  ApproveSponsoredPlacementDto, CreateSponsoredPlacementDto, RevokeSponsoredPlacementDto,
  SponsoredContextDto, SponsoredEvent, SponsoredEventDto,
} from './sponsored-placements.dto';
import {
  MAX_CAMPAIGN_MILLISECONDS, SPONSORSHIP_LABEL, sponsoredDeliveryEnabled,
  sponsoredMeasurementEnabled, sponsoredReport,
} from './sponsored-placements.policy';

const PUBLIC_IMAGE = {
  processingStatus: 'READY',
  isPublic: true,
  originalDeletedAt: null,
  mimeType: { in: ['image/jpeg', 'image/png', 'image/webp'] },
} satisfies Prisma.FileUploadWhereInput;

const ADMIN_FIELDS = {
  id: true,
  productId: true,
  categoryId: true,
  mediaId: true,
  headline: true,
  status: true,
  startsAt: true,
  endsAt: true,
  approvalReference: true,
  approvalExpiresAt: true,
  approvedAt: true,
  revokedAt: true,
  revokeReason: true,
} satisfies Prisma.SponsoredPlacementSelect;

const LANDING_FIELDS = {
  brandId: true,
  categoryId: true,
  name: true,
  slug: true,
  description: true,
  currency: true,
  price: true,
  salePrice: true,
  saleStartAt: true,
  saleEndAt: true,
  images: true,
  thumbnail: true,
  materials: true,
  careInstructions: true,
  colors: true,
  standardCheckoutEnabled: true,
  customOrderEnabled: true,
} satisfies Prisma.ProductSelect;

type Landing = Prisma.ProductGetPayload<{ select: typeof LANDING_FIELDS }>;

const PUBLIC_COLLECTION_MEMBERSHIP = {
  OR: [
    { collections: { none: {} } },
    { collections: { some: { collection: {
      status: 'PUBLISHED',
      visibility: 'PUBLIC',
      isAvailableInStore: true,
      deletedAt: null,
    } } } },
  ],
} satisfies Prisma.ProductWhereInput;

export function sponsoredLandingRevision(landing: Landing) {
  const fields = Object.keys(LANDING_FIELDS) as Array<keyof Landing>;
  return createHash('sha256').update(JSON.stringify(fields.map((key) => landing[key]))).digest('hex');
}

function landingWhere(landing: Landing): Prisma.ProductWhereInput {
  const { images, colors, ...scalar } = landing;
  return { ...scalar, images: { equals: images }, colors: { equals: colors } };
}

const CANDIDATE_FIELDS = {
  id: true,
  productId: true,
  mediaId: true,
  categoryId: true,
  headline: true,
  landingRevision: true,
  endsAt: true,
  approvalExpiresAt: true,
  assetVersion: true,
  assetUrl: true,
  media: { select: { productId: true, file: { select: { s3Url: true, assetVersion: true } } } },
  product: { select: LANDING_FIELDS },
} satisfies Prisma.SponsoredPlacementSelect;

type Candidate = Prisma.SponsoredPlacementGetPayload<{ select: typeof CANDIDATE_FIELDS }>;

function suitablePublicUrl(value: string) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash;
  } catch {
    return false;
  }
}

function sameApprovedAsset(row: Candidate) {
  return Boolean(
    row.productId &&
      row.mediaId &&
      row.product &&
      sponsoredLandingRevision(row.product) === row.landingRevision &&
      row.media?.productId === row.productId &&
      row.media?.file.assetVersion === row.assetVersion &&
      row.media?.file.s3Url === row.assetUrl &&
      suitablePublicUrl(row.assetUrl),
  );
}

function currentPlacementWhere(categoryId: string, now: Date): Prisma.SponsoredPlacementWhereInput {
  return {
    categoryId,
    status: SponsoredPlacementStatus.APPROVED,
    approvedAt: { not: null },
    startsAt: { lte: now },
    endsAt: { gt: now },
    approvalExpiresAt: { gt: now },
    approvalReference: { not: null },
    product: {
      is: eligibleProductWhere(now, [{ categoryId, category: { isActive: true } }, PUBLIC_COLLECTION_MEMBERSHIP]),
    },
    media: { is: { reviewStatus: 'APPROVED', file: PUBLIC_IMAGE } },
  };
}

@Injectable()
export class SponsoredPlacementsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AdminAuditService,
  ) {}

  async listPublic(context: SponsoredContextDto) {
    if (context.market !== 'NG' || !sponsoredDeliveryEnabled()) return { items: [] };
    const now = new Date();
    const candidates = await this.prisma.sponsoredPlacement.findMany({
      where: currentPlacementWhere(context.categoryId, now),
      select: CANDIDATE_FIELDS,
      orderBy: [{ startsAt: 'asc' }, { id: 'asc' }],
      take: 4,
    });
    const row = candidates.find(sameApprovedAsset);
    return {
      items: row && row.productId && row.approvalExpiresAt ? [{
        id: row.id,
        productId: row.productId,
        headline: row.headline,
        imageUrl: row.assetUrl,
        label: SPONSORSHIP_LABEL,
        measurementAllowed: sponsoredMeasurementEnabled(),
        validUntil: new Date(Math.min(now.getTime() + 30_000, row.endsAt.getTime(), row.approvalExpiresAt.getTime())).toISOString(),
      }] : [],
    };
  }

  async record(id: string, dto: SponsoredEventDto) {
    if (dto.market !== 'NG' || !sponsoredMeasurementEnabled()) return;
    const now = new Date();
    const where = currentPlacementWhere(dto.categoryId, now);
    const row = await this.prisma.sponsoredPlacement.findFirst({
      where: { ...where, id },
      select: CANDIDATE_FIELDS,
    });
    if (!row || !sameApprovedAsset(row) || !row.productId || !row.mediaId || !row.product) return;
    const counter = dto.event === SponsoredEvent.CLICK ? 'clicks' : 'impressions';
    await this.prisma.sponsoredPlacement.updateMany({
      where: {
        ...where,
        id,
        productId: row.productId,
        mediaId: row.mediaId,
        [counter]: { lt: 2_000_000_000 },
        product: {
          is: eligibleProductWhere(now, [
            { categoryId: dto.categoryId, category: { isActive: true } },
            PUBLIC_COLLECTION_MEMBERSHIP,
            landingWhere(row.product),
          ]),
        },
        media: {
          is: {
            productId: row.productId,
            reviewStatus: 'APPROVED',
            file: { ...PUBLIC_IMAGE, assetVersion: row.assetVersion, s3Url: row.assetUrl },
          },
        },
      },
      data: { [counter]: { increment: 1 } },
    });
  }

  async listAdmin(cursor?: string) {
    const rows = await this.prisma.sponsoredPlacement.findMany({
      select: ADMIN_FIELDS,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      take: 51,
    });
    const items = rows.slice(0, 50);
    return { items, nextCursor: rows.length > 50 ? items[49].id : null };
  }

  async create(dto: CreateSponsoredPlacementDto, actorId: string) {
    const headline = dto.headline.trim();
    const startsAt = new Date(dto.startsAt);
    const endsAt = new Date(dto.endsAt);
    const now = new Date();
    const duration = endsAt.getTime() - startsAt.getTime();
    if (!headline || !Number.isFinite(duration) || duration <= 0 ||
        duration > MAX_CAMPAIGN_MILLISECONDS || startsAt < now) {
      throw new BadRequestException('Use a headline and a future placement of at most 30 days');
    }
    return this.prisma.$transaction(async (tx) => {
      const snapshot = await this.currentSnapshot(tx, dto, now);
      const row = await tx.sponsoredPlacement.create({
        data: {
          id: randomUUID(),
          productId: dto.productId,
          categoryId: dto.categoryId,
          mediaId: dto.mediaId,
          headline,
          startsAt,
          endsAt,
          landingRevision: snapshot.landingRevision,
          assetVersion: snapshot.assetVersion,
          assetUrl: snapshot.assetUrl,
          creatorActorId: actorId,
        },
        select: ADMIN_FIELDS,
      });
      await this.audit.logInTransaction(tx, {
        actorUserId: actorId,
        action: AdminAuditAction.ADMIN_SPONSORSHIP_CREATE,
        targetType: 'SponsoredPlacement',
        targetId: row.id,
        newState: { productId: dto.productId, mediaId: dto.mediaId, categoryId: dto.categoryId, status: row.status },
      });
      return row;
    });
  }

  async approve(id: string, dto: ApproveSponsoredPlacementDto, actorId: string) {
    const approvalExpiresAt = new Date(dto.approvalExpiresAt);
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "_id" FROM "User" WHERE "_id" = ${actorId}::uuid FOR UPDATE`;
      const actor = await tx.user.findFirst({ where: { id: actorId, role: Role.SuperAdmin, status: 'ACTIVE' }, select: { id: true } });
      if (!actor) throw new ForbiddenException('Current sponsorship approver required');
      const row = await tx.sponsoredPlacement.findUnique({ where: { id } });
      if (!row) throw new NotFoundException('Placement not found');
      if (row.creatorActorId === actorId) throw new ForbiddenException('A different approver is required');
      if (row.status !== SponsoredPlacementStatus.DRAFT || !row.productId || !row.mediaId) {
        throw new ConflictException('Only an intact draft can be approved');
      }
      await lockForTransaction(tx, `sponsored-placement-category:${row.categoryId}`);
      const now = new Date();
      if (row.startsAt <= now || !Number.isFinite(approvalExpiresAt.getTime()) ||
          approvalExpiresAt < row.endsAt) {
        throw new BadRequestException('The campaign must be upcoming and covered by the approval dates');
      }
      const snapshot = await this.currentSnapshot(tx, {
        productId: row.productId,
        mediaId: row.mediaId,
        categoryId: row.categoryId,
      }, now);
      if (snapshot.landingRevision !== row.landingRevision ||
          snapshot.assetVersion !== row.assetVersion || snapshot.assetUrl !== row.assetUrl) {
        throw new ConflictException('The product or creative changed; submit a new draft');
      }
      const overlap = await tx.sponsoredPlacement.findFirst({
        where: {
          categoryId: row.categoryId,
          status: SponsoredPlacementStatus.APPROVED,
          startsAt: { lt: row.endsAt },
          endsAt: { gt: row.startsAt },
        },
        select: { id: true },
      });
      if (overlap) throw new ConflictException('Another approved campaign overlaps this category');
      const transition = await tx.sponsoredPlacement.updateMany({
        where: { id, status: SponsoredPlacementStatus.DRAFT },
        data: {
          status: SponsoredPlacementStatus.APPROVED,
          approvalReference: dto.approvalReference,
          approvalExpiresAt,
          approvedAt: now,
        },
      });
      if (transition.count !== 1) throw new ConflictException('The placement was already updated');
      await this.audit.logInTransaction(tx, {
        actorUserId: actorId,
        action: AdminAuditAction.ADMIN_SPONSORSHIP_APPROVE,
        targetType: 'SponsoredPlacement',
        targetId: id,
        previousState: { status: SponsoredPlacementStatus.DRAFT },
        newState: { status: SponsoredPlacementStatus.APPROVED, approvalReference: dto.approvalReference, approvalExpiresAt: approvalExpiresAt.toISOString() },
      });
      return tx.sponsoredPlacement.findUniqueOrThrow({ where: { id }, select: ADMIN_FIELDS });
    });
  }

  async revoke(id: string, dto: RevokeSponsoredPlacementDto, actorId: string) {
    const reason = dto.reason.trim();
    if (!reason) throw new BadRequestException('A revocation reason is required');
    return this.prisma.$transaction(async (tx) => {
      const row = await tx.sponsoredPlacement.findUnique({ where: { id }, select: { status: true } });
      if (!row) throw new NotFoundException('Placement not found');
      if (row.status === SponsoredPlacementStatus.REVOKED) {
        return tx.sponsoredPlacement.findUniqueOrThrow({ where: { id }, select: ADMIN_FIELDS });
      }
      const transition = await tx.sponsoredPlacement.updateMany({
        where: { id, status: row.status },
        data: { status: SponsoredPlacementStatus.REVOKED, revokedAt: new Date(), revokeReason: reason },
      });
      if (transition.count !== 1) throw new ConflictException('The placement changed; try again');
      await this.audit.logInTransaction(tx, {
        actorUserId: actorId,
        action: AdminAuditAction.ADMIN_SPONSORSHIP_REVOKE,
        targetType: 'SponsoredPlacement',
        targetId: id,
        previousState: { status: row.status },
        newState: { status: SponsoredPlacementStatus.REVOKED },
      });
      return tx.sponsoredPlacement.findUniqueOrThrow({ where: { id }, select: ADMIN_FIELDS });
    });
  }

  async report(id: string) {
    const row = await this.prisma.sponsoredPlacement.findUnique({
      where: { id },
      select: { status: true, endsAt: true, impressions: true, clicks: true },
    });
    if (!row) throw new NotFoundException('Placement not found');
    return sponsoredReport(row, new Date());
  }

  private async currentSnapshot(
    tx: Prisma.TransactionClient,
    dto: Pick<CreateSponsoredPlacementDto, 'productId' | 'categoryId' | 'mediaId'>,
    now: Date,
  ) {
    const row = await tx.product.findFirst({
      where: eligibleProductWhere(now, [{ id: dto.productId, categoryId: dto.categoryId, category: { isActive: true } }, PUBLIC_COLLECTION_MEMBERSHIP]),
      select: {
        ...LANDING_FIELDS,
        media: {
          where: { id: dto.mediaId, reviewStatus: 'APPROVED', file: PUBLIC_IMAGE },
          take: 1,
          select: { file: { select: { s3Url: true, assetVersion: true } } },
        },
      },
    });
    const asset = row?.media[0]?.file;
    if (!row || !asset || !suitablePublicUrl(asset.s3Url)) {
      throw new BadRequestException('Select a public eligible product and its approved public image');
    }
    return { landingRevision: sponsoredLandingRevision(row), assetVersion: asset.assetVersion, assetUrl: asset.s3Url };
  }
}
