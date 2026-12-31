import { lockForTransaction } from 'src/common/transaction-lock.util';
import {
  loadReviewBrands,
  readReviewRows,
  REVIEW_COLLECTION_SELECT,
  REVIEW_FILE_SELECT,
  REVIEW_PRODUCT_SELECT,
} from './content-review-prefetch';
import { lockContentReviewTarget } from './content-review-lock';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import {
  BrandContentReviewMode,
  BrandTrustEventType,
  BrandTrustTier,
  BrandVerificationStatus,
  CollectionStatus,
  ContentEntityType,
  ContentMediaPurpose,
  ContentMediaReviewStatus,
  ContentMediaViewSlot,
  ContentReportReasonCode,
  ContentReportStatus,
  ContentReportTargetType,
  ContentReviewReasonCode,
  ContentSubmissionStatus,
  FileType,
  LegalAcceptanceSource,
  LegalDocumentKey,
  NotificationType,
  Prisma,
} from '@prisma/client';
import { v4 as uuidv4, v5 as uuidv5 } from 'uuid';
import type { NotificationEvent } from 'src/notifications/notification-batch-query';
import { MonitoringService } from 'src/monitoring/monitoring.service';
import { NotificationsService } from 'src/notifications/notifications.service';
import { dispatchFollowedBrandLaunches } from 'src/notifications/followed-brand-launch';
import { PrismaService } from 'src/prisma/prisma.service';
import { LegalAcceptancePayload, LegalService } from 'src/legal/legal.service';
import { UploadService } from 'src/upload/upload.service';
import { Request } from 'express';
import {
  CONTENT_MEDIA_ORDER_SLOTS,
  CONTENT_REPORT_REASON_LABELS,
  CONTENT_REVIEW_REASON_LABELS,
  HIGH_SEVERITY_CONTENT_REPORT_REASONS,
  REQUIRED_CONTENT_MEDIA_VIEW_SLOTS,
} from './content-integrity.constants';
import { contentReviewInboxMessage } from './content-review-copy';
import {
  LiveDesignRevision,
  LiveRevisionSnapshot,
  readLiveRevision,
} from './live-design-revision';
import {
  buildSnapshot,
  evaluateRequiredChange,
  fingerprintSnapshot,
  REQUIRED_CHANGE_BY_REASON,
  summariseChanges,
  type ReviewableSnapshot,
} from './content-change-detection';

type BrandReviewSnapshot = {
  id: string;
  name: string | null;
  trustTier: BrandTrustTier | null;
  reviewMode: BrandContentReviewMode | null;
  latestTrustEvent: BrandTrustEventType | null;
  latestTrustEventAt: Date | null;
  verificationStatus: BrandVerificationStatus | null;
  isVerified: boolean;
  emailVerified: boolean;
} | null;
type UserSnapshot = { id: string; username: string | null } | null;

type ReviewSources = {
  products: Map<string, any>;
  collections: Map<string, any>;
  brands?: Map<string, any>;
};

type SubmissionMapOptions = {
  sources?: ReviewSources;
  mediaRows?: Map<string, any[]>;
  thumbUrls?: Map<string, string>;
  cardUrls?: Map<string, string>;
  includeReports?: boolean;
  mode?: 'list' | 'detail';
  brandCache?: Map<string, Promise<BrandReviewSnapshot>>;
  userCache?: Map<string, Promise<UserSnapshot>>;
};

type ProductMediaInput = {
  fileUploadId?: string;
  fileId?: string;
  viewSlot?: ContentMediaViewSlot | string | null;
  orderIndex?: number | null;
};

type NormalizedMediaInput = {
  fileUploadId: string;
  viewSlot: ContentMediaViewSlot;
  mediaPurpose: ContentMediaPurpose;
  orderIndex: number;
  url: string;
};

type ReviewGate = {
  brandId: string;
  tier: BrandTrustTier;
  reviewMode: BrandContentReviewMode;
  requiresPreReview: boolean;
  publishDisabled: boolean;
  approvedListingCount: number;
};

type SubmissionTarget = {
  entityType: ContentEntityType;
  productId?: string | null;
  designId?: string | null;
  legacyCollectionId?: string | null;
  brandId?: string | null;
  submittedById: string;
  previousStatus?: CollectionStatus | null;
};

type SubmissionListFilters = {
  status?: ContentSubmissionStatus | string;
  entityType?: ContentEntityType | string;
  brandId?: string | null;
  trustTier?: BrandTrustTier | string | null;
  reviewMode?: BrandContentReviewMode | string | null;
  from?: string | null;
  to?: string | null;
  q?: string | null;
  cursor?: string | null;
  take?: number;
};

type ReportListFilters = {
  status?: ContentReportStatus | string;
  targetType?: ContentReportTargetType | string;
  targetId?: string | null;
  mediaId?: string | null;
  reasonCode?: ContentReportReasonCode | string;
  from?: string | null;
  to?: string | null;
  take?: number;
};

@Injectable()
export class ContentIntegrityService {
  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly notifications?: NotificationsService,
    @Optional() private readonly monitoring?: MonitoringService,
    @Optional() private readonly legalService?: LegalService,
    @Optional() private readonly uploadService?: UploadService,
  ) {}

  getRequiredViewSlots(): ContentMediaViewSlot[] {
    return [...REQUIRED_CONTENT_MEDIA_VIEW_SLOTS];
  }

  getReasonCodes() {
    return Object.entries(CONTENT_REVIEW_REASON_LABELS).map(
      ([code, label]) => ({ code, label }),
    );
  }

  getOrderedViewSlots(): ContentMediaViewSlot[] {
    return [...CONTENT_MEDIA_ORDER_SLOTS];
  }

  firstAvailableViewSlot(
    takenSlots: Iterable<ContentMediaViewSlot | string>,
  ): ContentMediaViewSlot | null {
    const taken = new Set(Array.from(takenSlots, (slot) => String(slot)));
    return (
      CONTENT_MEDIA_ORDER_SLOTS.find((slot) => !taken.has(String(slot))) ?? null
    );
  }

  slotForOrderIndex(orderIndex: number | null | undefined) {
    const index = Number.isFinite(Number(orderIndex))
      ? Math.max(0, Number(orderIndex))
      : 0;
    return CONTENT_MEDIA_ORDER_SLOTS[index] ?? ContentMediaViewSlot.OTHER;
  }

  normalizeViewSlot(
    value: ContentMediaViewSlot | string | null | undefined,
    fallbackOrderIndex?: number | null,
  ): ContentMediaViewSlot {
    const raw = String(value ?? '')
      .trim()
      .toUpperCase()
      .replace(/[\s-]+/g, '_');
    const aliases: Record<string, ContentMediaViewSlot> = {
      FRONT: ContentMediaViewSlot.FRONT,
      FRONT_VIEW: ContentMediaViewSlot.FRONT,
      BACK: ContentMediaViewSlot.BACK,
      BACK_VIEW: ContentMediaViewSlot.BACK,
      LEFT: ContentMediaViewSlot.LEFT_SIDE,
      LEFT_SIDE: ContentMediaViewSlot.LEFT_SIDE,
      LEFT_VIEW: ContentMediaViewSlot.LEFT_SIDE,
      RIGHT: ContentMediaViewSlot.RIGHT_SIDE,
      RIGHT_SIDE: ContentMediaViewSlot.RIGHT_SIDE,
      RIGHT_VIEW: ContentMediaViewSlot.RIGHT_SIDE,
      DETAIL: ContentMediaViewSlot.DETAIL,
      DETAILS: ContentMediaViewSlot.DETAIL,
      DETAIL_VIEW: ContentMediaViewSlot.DETAIL,
      ON_MODEL: ContentMediaViewSlot.ON_MODEL,
      MODEL: ContentMediaViewSlot.ON_MODEL,
      FABRIC: ContentMediaViewSlot.FABRIC_DETAIL,
      FABRIC_DETAIL: ContentMediaViewSlot.FABRIC_DETAIL,
      OTHER: ContentMediaViewSlot.OTHER,
    };
    return aliases[raw] ?? this.slotForOrderIndex(fallbackOrderIndex);
  }

  mediaPurposeForSlot(slot: ContentMediaViewSlot): ContentMediaPurpose {
    return REQUIRED_CONTENT_MEDIA_VIEW_SLOTS.includes(slot)
      ? ContentMediaPurpose.REQUIRED_VIEW
      : ContentMediaPurpose.OPTIONAL_VIEW;
  }

  assertCompleteSlotSet(
    slots: Array<ContentMediaViewSlot | null | undefined>,
    entityLabel: string,
  ) {
    const present = new Set(slots.filter(Boolean) as ContentMediaViewSlot[]);
    const missing = REQUIRED_CONTENT_MEDIA_VIEW_SLOTS.filter(
      (slot) => !present.has(slot),
    );
    if (missing.length > 0) {
      throw new BadRequestException(
        `${entityLabel} requires front, back, left side, and right side media before publishing.`,
      );
    }
  }

  private assertNoDuplicateSlots(slots: ContentMediaViewSlot[]) {
    const seen = new Set<ContentMediaViewSlot>();
    for (const slot of slots) {
      if (seen.has(slot)) {
        throw new BadRequestException(
          `Duplicate media view slot: ${slot}. Each required and optional slot can be used once.`,
        );
      }
      seen.add(slot);
    }
  }

  async validateProductMediaInputs(args: {
    actorUserId: string;
    ownerUserId: string;
    entries?: ProductMediaInput[] | null;
    requireComplete: boolean;
  }): Promise<NormalizedMediaInput[]> {
    const entries = Array.isArray(args.entries) ? args.entries : [];
    if (args.requireComplete && entries.length === 0) {
      this.emitIntegrityAlert('product_publish_missing_structured_media', {
        actorId: args.actorUserId,
      });
      throw new BadRequestException(
        'Publishing requires structured product media slots. Upload front, back, left side, and right side media with fileUploadId values.',
      );
    }
    if (entries.length > 6) {
      throw new BadRequestException('You can upload up to 6 product images.');
    }

    const normalizedSlots = entries.map((entry, index) =>
      this.normalizeViewSlot(entry.viewSlot, entry.orderIndex ?? index),
    );
    this.assertNoDuplicateSlots(normalizedSlots);
    if (args.requireComplete) {
      this.assertCompleteSlotSet(normalizedSlots, 'A product');
    }

    const ids = entries
      .map((entry) => String(entry.fileUploadId ?? entry.fileId ?? '').trim())
      .filter(Boolean);
    if (ids.length !== entries.length) {
      throw new BadRequestException(
        'Every media item must include fileUploadId.',
      );
    }

    const files = await this.prisma.fileUpload.findMany({
      where: { id: { in: ids }, productAttachmentPendingAt: null },
      select: {
        id: true,
        userId: true,
        s3Url: true,
        fileType: true,
        processingStatus: true,
        originalDeletedAt: true,
      },
    });
    const fileById = new Map(files.map((file) => [file.id, file]));

    return entries.map((entry, index) => {
      const fileUploadId = String(entry.fileUploadId ?? entry.fileId).trim();
      const file = fileById.get(fileUploadId);
      if (!file) {
        throw new BadRequestException(
          'One or more media files were not found.',
        );
      }
      if (![args.actorUserId, args.ownerUserId].includes(file.userId)) {
        throw new ForbiddenException(
          'One or more media files do not belong to this brand session.',
        );
      }
      if (file.originalDeletedAt || file.processingStatus !== 'READY') {
        throw new BadRequestException(
          'All product media must be fully processed before publishing.',
        );
      }
      if (file.fileType !== FileType.POST_IMAGE) {
        throw new BadRequestException(
          'Product publish media must use image uploads.',
        );
      }
      const viewSlot = normalizedSlots[index];
      return {
        fileUploadId,
        viewSlot,
        mediaPurpose: this.mediaPurposeForSlot(viewSlot),
        orderIndex:
          typeof entry.orderIndex === 'number' ? entry.orderIndex : index,
        url: file.s3Url,
      };
    });
  }

  async replaceProductMedia(
    tx: Prisma.TransactionClient,
    args: {
      productId: string;
      brandId: string;
      actorUserId: string;
      media: NormalizedMediaInput[];
    },
  ) {
    await (tx as any).productMedia.deleteMany({
      where: { productId: args.productId },
    });
    if (args.media.length === 0) {
      return;
    }
    await (tx as any).productMedia.createMany({
      data: args.media.map((media) => ({
        id: uuidv4(),
        productId: args.productId,
        fileUploadId: media.fileUploadId,
        brandId: args.brandId,
        createdById: args.actorUserId,
        viewSlot: media.viewSlot,
        mediaPurpose: media.mediaPurpose,
        reviewStatus: ContentMediaReviewStatus.APPROVED,
        orderIndex: media.orderIndex,
      })),
    });
  }

  async getProductMediaRows(tx: Prisma.TransactionClient, productId: string) {
    return (tx as any).productMedia.findMany({
      where: { productId },
      include: { file: true },
      orderBy: [{ orderIndex: 'asc' }, { createdAt: 'asc' }],
    });
  }

  validatePublishableMediaRows(
    rows: any[],
    entityLabel: string,
  ): { urls: string[]; thumbnail: string | null } {
    if (!Array.isArray(rows) || rows.length === 0) {
      throw new BadRequestException(
        `${entityLabel} publish requires structured media slots.`,
      );
    }
    if (rows.length > 6) {
      throw new BadRequestException(
        `${entityLabel} can publish up to 6 media.`,
      );
    }

    const slots = rows.map((row) =>
      this.normalizeViewSlot(row.viewSlot, row.orderIndex),
    );
    this.assertNoDuplicateSlots(slots);
    this.assertCompleteSlotSet(slots, entityLabel);

    const urls: string[] = [];
    for (const row of rows) {
      const slot = this.normalizeViewSlot(row.viewSlot, row.orderIndex);
      const file = row.file;
      if (
        !file ||
        file.originalDeletedAt ||
        file.processingStatus !== 'READY'
      ) {
        throw new BadRequestException(
          `${entityLabel} media must be fully processed before publishing.`,
        );
      }
      if (
        REQUIRED_CONTENT_MEDIA_VIEW_SLOTS.includes(slot) &&
        file.fileType !== FileType.POST_IMAGE
      ) {
        throw new BadRequestException(
          `${entityLabel} required front, back, left, and right views must be images.`,
        );
      }
      if (
        row.reviewStatus === ContentMediaReviewStatus.REJECTED ||
        row.reviewStatus === ContentMediaReviewStatus.REMOVED
      ) {
        throw new BadRequestException(
          `${entityLabel} contains rejected or removed media.`,
        );
      }
      urls.push(file.s3Url);
    }

    return { urls, thumbnail: urls[0] ?? null };
  }

  async assertProductHasPublishableMedia(
    tx: Prisma.TransactionClient,
    productId: string,
  ) {
    const rows = await this.getProductMediaRows(tx, productId);
    return this.validatePublishableMediaRows(rows, 'A product');
  }

  /** A moderation restore is not a first approval or a new submission. */
  async assertApprovedDesignRepublish(tx: Prisma.TransactionClient, collectionId: string) {
    const where = {
      entityType: ContentEntityType.DESIGN,
      OR: [{ legacyCollectionId: collectionId }, { designId: collectionId }],
    };
    const orderBy = [
      { submittedAt: 'desc' as const },
      { createdAt: 'desc' as const },
      { id: 'desc' as const },
    ];
    const select = {
      status: true,
      targetStatus: true,
      submittedById: true,
      reviewedById: true,
      reviewedAt: true,
      contentFingerprint: true,
      contentSnapshot: true,
    };
    let latest = await tx.contentSubmission.findFirst({
      where,
      orderBy,
      select,
    });
    // A staged text edit that was never approved did not change the design,
    // so the approval that stands is the last approved one.
    if (
      latest &&
      latest.status !== ContentSubmissionStatus.APPROVED &&
      readLiveRevision(latest.contentSnapshot)
    ) {
      latest = await tx.contentSubmission.findFirst({
        where: { ...where, status: ContentSubmissionStatus.APPROVED },
        orderBy,
        select,
      });
    }
    if (
      latest?.status !== ContentSubmissionStatus.APPROVED ||
      latest.targetStatus !== CollectionStatus.PUBLISHED ||
      !latest.reviewedById || !latest.reviewedAt ||
      latest.reviewedById === latest.submittedById ||
      !latest.contentFingerprint
    ) {
      throw new ConflictException(
        'The current design approval cannot be verified. Keep it archived for content review.',
      );
    }
    const snapshot = await this.buildReviewableSnapshot(tx, { legacyCollectionId: collectionId });
    if (!snapshot || fingerprintSnapshot(snapshot) !== latest.contentFingerprint) {
      throw new ConflictException(
        'This design changed after approval. Keep it archived for content review.',
      );
    }
    await this.assertCollectionHasPublishableMedia(tx, collectionId);
    const unapprovedMedia = await tx.collectionMedia.count({
      where: { collectionId, reviewStatus: { not: ContentMediaReviewStatus.APPROVED } },
    });
    if (unapprovedMedia > 0) {
      throw new ConflictException('Current design media approval cannot be verified. Keep it archived for content review.');
    }
  }

  async assertCollectionHasPublishableMedia(
    tx: Prisma.TransactionClient,
    collectionId: string,
    options: {
      ownerUserId?: string | null;
      brandId?: string | null;
      backfillMissingSlots?: boolean;
    } = {},
  ) {
    const rows = await (tx as any).collectionMedia.findMany({
      where: { collectionId },
      include: { file: true },
      orderBy: [{ orderIndex: 'asc' }],
    });
    if (!Array.isArray(rows) || rows.length === 0) {
      throw new BadRequestException(
        'A design requires front, back, left side, and right side media before publishing.',
      );
    }

    if (options.backfillMissingSlots) {
      for (const row of rows) {
        const viewSlot = this.normalizeViewSlot(row.viewSlot, row.orderIndex);
        if (!row.viewSlot) {
          await (tx as any).collectionMedia.update({
            where: { id: row.id },
            data: {
              viewSlot,
              mediaPurpose: this.mediaPurposeForSlot(viewSlot),
              reviewStatus:
                row.reviewStatus ?? ContentMediaReviewStatus.APPROVED,
              createdById: row.createdById ?? options.ownerUserId ?? undefined,
              brandId: row.brandId ?? options.brandId ?? undefined,
            },
          });
          row.viewSlot = viewSlot;
        }
      }
    }

    return this.validatePublishableMediaRows(rows, 'A design');
  }

  async blockRequiredDesignMediaDeletion(
    collectionId: string,
    mediaId: string,
    client: Pick<Prisma.TransactionClient, 'collectionMedia'> = this.prisma,
  ) {
    const media = await client.collectionMedia.findFirst({
      where: { id: mediaId, collectionId },
      select: {
        id: true,
        orderIndex: true,
        viewSlot: true,
        collection: { select: { status: true } },
      },
    });
    if (!media || media.collection?.status !== CollectionStatus.PUBLISHED) {
      return;
    }
    const slot = this.normalizeViewSlot(media.viewSlot, media.orderIndex);
    if (REQUIRED_CONTENT_MEDIA_VIEW_SLOTS.includes(slot)) {
      throw new BadRequestException(
        'Published designs cannot remove required front, back, left side, or right side media until replacement media is uploaded and reviewed.',
      );
    }
  }

  async evaluateBrandGate(brandId: string, tx?: Prisma.TransactionClient): Promise<ReviewGate> {
    const client=tx??this.prisma;
    // Explicit manifest publication already holds the design row; keep policy immutable until commit.
    // Existing admin review-mode setters update this row directly, without a design row lock.
    if(tx)await tx.$queryRaw`SELECT "_id" FROM "Brand" WHERE "_id"=${brandId}::uuid FOR SHARE`;
    const brand = await client.brand.findUnique({
      where: { id: brandId },
      select: {
        id: true,
        ownerId: true,
        createdAt: true,
        verificationStatus: true,
        contentMediaPolicyAcknowledgedAt: true,
        contentTrustTierOverride: true,
        contentReviewModeOverride: true,
      },
    });
    if (!brand) {
      throw new NotFoundException('Brand not found');
    }

    const [publishedProducts, publishedDesigns] = await Promise.all([
      client.product.count({
        where: {
          brandId,
          publicationStatus: CollectionStatus.PUBLISHED,
          deletedAt: null,
        },
      }),
      client.collection.count({
        where: {
          ownerId: brand.ownerId,
          domain: 'DESIGN',
          status: CollectionStatus.PUBLISHED,
          deletedAt: null,
        } as any,
      }),
    ]);

    const approvedListingCount = publishedProducts + publishedDesigns;
    const ageDays = Math.floor(
      (Date.now() - brand.createdAt.getTime()) / (24 * 60 * 60 * 1000),
    );
    const tier =
      brand.contentTrustTierOverride ??
      this.deriveTrustTier({
        ageDays,
        approvedListingCount,
        verificationStatus: brand.verificationStatus,
        acknowledgedPolicy: Boolean(brand.contentMediaPolicyAcknowledgedAt),
      });
    const reviewMode = this.effectiveBrandReviewMode(
      brand.contentReviewModeOverride,
      tier,
    );

    const event = {
      brandId,
      eventType: BrandTrustEventType.TRUST_EVALUATED,
      tier,
      reviewMode,
      metadata: {
        approvedListingCount,
        ageDays,
        verificationStatus: brand.verificationStatus,
        acknowledgedPolicy: Boolean(brand.contentMediaPolicyAcknowledgedAt),
      },
    };
    if(tx)await this.recordBrandTrustEvent(event,tx);
    else await this.recordBrandTrustEvent(event);

    const publishDisabled =
      reviewMode === BrandContentReviewMode.PUBLISH_DISABLED;
    const adminAllowsUnreviewedPublish = this.isAutoPublishMode(
      brand.contentReviewModeOverride,
    );

    return {
      brandId,
      tier,
      reviewMode,
      approvedListingCount,
      requiresPreReview: !publishDisabled && !adminAllowsUnreviewedPublish,
      publishDisabled,
    };
  }

  private deriveTrustTier(args: {
    ageDays: number;
    approvedListingCount: number;
    verificationStatus: BrandVerificationStatus;
    acknowledgedPolicy: boolean;
  }): BrandTrustTier {
    if (!args.acknowledgedPolicy) return BrandTrustTier.NEW;
    if (args.verificationStatus !== BrandVerificationStatus.APPROVED) {
      return BrandTrustTier.NEW;
    }
    if (args.ageDays < 14 || args.approvedListingCount < 3) {
      return BrandTrustTier.NEW;
    }
    return BrandTrustTier.NORMAL;
  }

  private effectiveBrandReviewMode(
    override: BrandContentReviewMode | null,
    tier: BrandTrustTier | null,
  ): BrandContentReviewMode {
    if (override && override !== BrandContentReviewMode.POST_REVIEW_ALLOWED) {
      return override;
    }
    return tier === BrandTrustTier.RESTRICTED
      ? BrandContentReviewMode.PUBLISH_DISABLED
      : BrandContentReviewMode.PRE_REVIEW_REQUIRED;
  }

  async resolvePublicationDecision(brandId?: string | null, tx?: Prisma.TransactionClient) {
    if (!brandId) {
      return {
        publicationStatus: CollectionStatus.IN_REVIEW,
        isActive: false,
        reviewMode: null,
        requiresPreReview: true,
        publishDisabled: false,
      };
    }
    const gate = tx ? await this.evaluateBrandGate(brandId, tx) : await this.evaluateBrandGate(brandId);
    if (gate.publishDisabled) {
      this.emitIntegrityAlert('content_publish_disabled_attempt', {
        brandId,
        reviewMode: gate.reviewMode,
      });
      throw new ForbiddenException(
        'Publishing is disabled for this brand pending admin review.',
      );
    }
    if (gate.requiresPreReview) {
      return {
        publicationStatus: CollectionStatus.IN_REVIEW,
        isActive: false,
        reviewMode: gate.reviewMode,
        requiresPreReview: true,
        publishDisabled: false,
      };
    }
    return {
      publicationStatus: CollectionStatus.PUBLISHED,
      isActive: true,
      reviewMode: gate.reviewMode,
      requiresPreReview: false,
      publishDisabled: false,
    };
  }

  async createSubmission(
    tx: Prisma.TransactionClient,
    target: SubmissionTarget,
  ) {
    await lockContentReviewTarget(tx, target);
    const OPEN_SUBMISSION_STATUSES = [
      ContentSubmissionStatus.IN_REVIEW,
      ContentSubmissionStatus.CHANGES_REQUESTED,
    ];

    const where: Record<string, unknown> = {
      entityType: target.entityType,
      status: { in: OPEN_SUBMISSION_STATUSES },
    };
    if (target.productId) where.productId = target.productId;
    if (target.designId) where.designId = target.designId;
    if (target.legacyCollectionId) {
      where.legacyCollectionId = target.legacyCollectionId;
    }

    const snapshot = await this.buildReviewableSnapshot(tx, target);

    const openRequest = await (tx as any).contentSubmission.findFirst({
      where: { ...where, status: ContentSubmissionStatus.CHANGES_REQUESTED },
      orderBy: { reviewedAt: 'desc' },
      select: {
        id: true,
        reasonCode: true,
        contentSnapshot: true,
      },
    });

    const previousSnapshot = this.readSnapshot(openRequest?.contentSnapshot);

    if (openRequest && previousSnapshot && snapshot) {
      const requirement =
        REQUIRED_CHANGE_BY_REASON[
          openRequest.reasonCode as ContentReviewReasonCode
        ] ?? 'ANYTHING';
      const verdict = evaluateRequiredChange({
        requirement,
        before: previousSnapshot,
        after: snapshot,
        requiredSlotCount: REQUIRED_CONTENT_MEDIA_VIEW_SLOTS.length,
      });
      if (!verdict.satisfied) {
        throw new BadRequestException(verdict.message);
      }
    }

    await (tx as any).contentSubmission.updateMany({
      where,
      data: { status: ContentSubmissionStatus.SUPERSEDED },
    });

    const submission = await (tx as any).contentSubmission.create({
      data: {
        id: uuidv4(),
        entityType: target.entityType,
        productId: target.productId ?? null,
        designId: target.designId ?? null,
        legacyCollectionId: target.legacyCollectionId ?? null,
        brandId: target.brandId ?? null,
        submittedById: target.submittedById,
        previousStatus: target.previousStatus ?? CollectionStatus.DRAFT,
        targetStatus: CollectionStatus.PUBLISHED,
        status: ContentSubmissionStatus.IN_REVIEW,
        contentFingerprint: snapshot ? fingerprintSnapshot(snapshot) : null,
        contentSnapshot: (snapshot as any) ?? null,
        changeSummary: snapshot
          ? (summariseChanges(previousSnapshot, snapshot) as any)
          : null,
      },
    });

    await this.recordBrandTrustEvent(
      {
        brandId: target.brandId,
        actorUserId: target.submittedById,
        eventType: BrandTrustEventType.CONTENT_SUBMITTED,
        metadata: {
          submissionId: submission.id,
          entityType: target.entityType,
          productId: target.productId,
          designId: target.designId,
          legacyCollectionId: target.legacyCollectionId,
        },
      },
      tx,
    );

    return submission;
  }

  /**
   * Puts a brand's text edit of a live design into review without touching
   * the live design. The proposed text is the content under review: its
   * fingerprint is checked again when the admin decides.
   */
  async stageLiveDesignRevision(
    tx: Prisma.TransactionClient,
    target: {
      collectionId: string;
      brandId?: string | null;
      submittedById: string;
    },
    revision: LiveDesignRevision,
  ) {
    await lockContentReviewTarget(tx, {
      legacyCollectionId: target.collectionId,
    });
    const live = await this.buildReviewableSnapshot(tx, {
      legacyCollectionId: target.collectionId,
    });
    if (!live) throw new NotFoundException('Design not found');
    const proposed = this.buildRevisionSnapshot(live, revision);
    await (tx as any).contentSubmission.updateMany({
      where: {
        entityType: ContentEntityType.DESIGN,
        OR: [
          { legacyCollectionId: target.collectionId },
          { designId: target.collectionId },
        ],
        status: {
          in: [
            ContentSubmissionStatus.IN_REVIEW,
            ContentSubmissionStatus.CHANGES_REQUESTED,
          ],
        },
      },
      data: { status: ContentSubmissionStatus.SUPERSEDED },
    });
    const contentSnapshot: LiveRevisionSnapshot = {
      ...proposed,
      liveRevision: revision,
    };
    const submission = await (tx as any).contentSubmission.create({
      data: {
        id: uuidv4(),
        entityType: ContentEntityType.DESIGN,
        productId: null,
        designId: null,
        legacyCollectionId: target.collectionId,
        brandId: target.brandId ?? null,
        submittedById: target.submittedById,
        previousStatus: CollectionStatus.PUBLISHED,
        targetStatus: CollectionStatus.PUBLISHED,
        status: ContentSubmissionStatus.IN_REVIEW,
        contentFingerprint: fingerprintSnapshot(proposed),
        contentSnapshot: contentSnapshot as any,
        changeSummary: summariseChanges(live, proposed) as any,
      },
    });
    await this.recordBrandTrustEvent(
      {
        brandId: target.brandId,
        actorUserId: target.submittedById,
        eventType: BrandTrustEventType.CONTENT_SUBMITTED,
        metadata: {
          submissionId: submission.id,
          entityType: ContentEntityType.DESIGN,
          legacyCollectionId: target.collectionId,
          liveRevision: true,
        },
      },
      tx,
    );
    return submission;
  }

  /** The live design's snapshot with the staged text in place of its own. */
  private buildRevisionSnapshot(
    live: ReviewableSnapshot,
    revision: LiveDesignRevision,
  ): ReviewableSnapshot {
    const text = buildSnapshot({
      title: revision.title,
      description: revision.description,
      audience: revision.type,
      media: [],
      requiredSlots: [],
    });
    return {
      ...live,
      title: text.title,
      description: text.description,
      audience: text.audience,
    };
  }

  private async buildReviewableSnapshot(
    tx: Prisma.TransactionClient,
    target: Pick<SubmissionTarget, 'productId' | 'legacyCollectionId' | 'designId'>,
  ): Promise<ReviewableSnapshot | null> {
    if (target.productId) {
      const [product, media] = await Promise.all([
        tx.product.findUnique({
          where: { id: target.productId },
          select: { name: true, description: true, gender: true },
        }),
        (tx as any).productMedia.findMany({
          where: { productId: target.productId },
          select: { fileUploadId: true, viewSlot: true },
          orderBy: [{ orderIndex: 'asc' }, { createdAt: 'asc' }],
        }),
      ]);
      if (!product) return null;
      return buildSnapshot({
        title: product.name,
        description: product.description,
        audience: product.gender,
        media,
        requiredSlots: REQUIRED_CONTENT_MEDIA_VIEW_SLOTS,
      });
    }

    const collectionId = target.legacyCollectionId ?? target.designId;
    if (!collectionId) return null;

    const [collection, media] = await Promise.all([
      tx.collection.findUnique({
        where: { id: collectionId },
        select: { title: true, description: true, type: true },
      }),
      (tx as any).collectionMedia.findMany({
        where: { collectionId },
        select: { fileUploadId: true, viewSlot: true },
        orderBy: [{ orderIndex: 'asc' }],
      }),
    ]);
    if (!collection) return null;
    return buildSnapshot({
      title: collection.title,
      description: collection.description,
      audience: collection.type,
      media,
      requiredSlots: REQUIRED_CONTENT_MEDIA_VIEW_SLOTS,
    });
  }

  private readSnapshot(value: unknown): ReviewableSnapshot | null {
    if (!value || typeof value !== 'object' || Array.isArray(value))
      return null;
    const candidate = value as Partial<ReviewableSnapshot>;
    if (!Array.isArray(candidate.mediaIds)) return null;
    return {
      title: String(candidate.title ?? ''),
      description: String(candidate.description ?? ''),
      audience: String(candidate.audience ?? ''),
      mediaOrder: Array.isArray(candidate.mediaOrder)
        ? candidate.mediaOrder.map(String)
        : [],
      mediaIds: candidate.mediaIds.map(String),
      filledRequiredSlots: Array.isArray(candidate.filledRequiredSlots)
        ? candidate.filledRequiredSlots.map(String)
        : [],
    };
  }

  async acknowledgeBrandContentPolicy(
    actorUserId: string,
    legalAcceptances?: LegalAcceptancePayload[] | null,
    req?: Request | null,
    evidence?: { locale?: string | null; appVersion?: string | null },
  ) {
    await this.legalService?.ensureCurrentAcceptancesForUser({
      userId: actorUserId,
      requiredKeys: [
        LegalDocumentKey.CONTENT_POLICY,
        LegalDocumentKey.COMMUNITY_GUIDELINES,
        LegalDocumentKey.COPYRIGHT_POLICY,
      ],
      acceptances: legalAcceptances,
      source: LegalAcceptanceSource.CONTENT_PUBLISH,
      surface: 'content-policy-acknowledgement',
      req,
      locale: evidence?.locale,
      appVersion: evidence?.appVersion,
    });

    const brand = await this.prisma.brand.findFirst({
      where: { ownerId: actorUserId },
      select: { id: true },
    });
    if (!brand) {
      throw new NotFoundException('Brand not found');
    }
    const acknowledgedAt = new Date();
    await this.prisma.brand.update({
      where: { id: brand.id },
      data: { contentMediaPolicyAcknowledgedAt: acknowledgedAt },
    });
    return {
      brandId: brand.id,
      contentMediaPolicyAcknowledgedAt: acknowledgedAt,
      requiredViewSlots: this.getRequiredViewSlots(),
    };
  }

  async listSubmissions(filters: SubmissionListFilters) {
    const take = Math.min(Math.max(Number(filters.take) || 50, 1), 100);
    const where: Record<string, unknown> = {};
    if (filters.status) where.status = filters.status;
    if (filters.entityType) where.entityType = filters.entityType;
    if (filters.brandId) where.brandId = filters.brandId;
    if (filters.from || filters.to) {
      where.submittedAt = {
        ...(filters.from ? { gte: new Date(filters.from) } : {}),
        ...(filters.to ? { lte: new Date(filters.to) } : {}),
      };
    }

    const [rows, summary] = await Promise.all([
      (this.prisma as any).contentSubmission.findMany({
        where,
        orderBy: [{ submittedAt: 'asc' }, { id: 'asc' }],
        ...(filters.cursor ? { cursor: { id: filters.cursor }, skip: 1 } : {}),
        take: take + 1,
      }),
      this.buildSubmissionSummary(where),
    ]);

    const pageRows = rows.slice(0, take);
    const pageOptions = await this.prefetchSubmissionPage(pageRows);
    const enriched = await Promise.all(
      pageRows.map((row) => this.mapSubmissionDetail(row, pageOptions)),
    );
    const q = String(filters.q ?? '')
      .trim()
      .toLowerCase();
    const items = enriched.filter((item) => {
      const matchesTrust =
        !filters.trustTier || item.brand?.trustTier === filters.trustTier;
      const matchesReviewMode =
        !filters.reviewMode || item.brand?.reviewMode === filters.reviewMode;
      const matchesSearch =
        !q ||
        [
          item.target?.title,
          item.brand?.name,
          item.submittedBy?.username,
          item.id,
        ]
          .filter(Boolean)
          .some((value) => String(value).toLowerCase().includes(q));
      return matchesTrust && matchesReviewMode && matchesSearch;
    });

    return {
      items,
      summary,
      nextCursor: rows.length > take ? rows[take].id : null,
    };
  }

  private async getSubmissionRow(id: string) {
    const submission = await (this.prisma as any).contentSubmission.findUnique({
      where: { id },
    });
    if (!submission) {
      throw new NotFoundException('Submission not found');
    }
    return submission;
  }

  async getSubmission(id: string) {
    return this.mapSubmissionDetail(await this.getSubmissionRow(id));
  }

  async getOwnerSubmission(id: string, actorUserId: string) {
    const submission = await this.getSubmissionRow(id);
    if (submission.submittedById !== actorUserId) {
      const brand = submission.brandId
        ? await this.prisma.brand.findUnique({
            where: { id: submission.brandId },
            select: { ownerId: true },
          })
        : null;
      if (brand?.ownerId !== actorUserId) {
        throw new ForbiddenException('You cannot view this review decision.');
      }
    }
    return this.mapSubmissionDetail(submission, { includeReports: false });
  }

  async getOwnerReviewHistory(
    actorUserId: string,
    target: {
      productId?: string | null;
      designId?: string | null;
      legacyCollectionId?: string | null;
    },
  ) {
    const productId = target.productId?.trim() || null;
    const designId = target.designId?.trim() || null;
    const legacyCollectionId = target.legacyCollectionId?.trim() || null;
    const designTarget = designId ?? legacyCollectionId;
    if ((!productId && !designTarget) || (productId && designTarget) ||
      (designId && legacyCollectionId && designId !== legacyCollectionId)) {
      throw new BadRequestException('Provide one product or design review target.');
    }

    const rows = await (this.prisma as any).contentSubmission.findMany({
      where: productId
        ? { entityType: ContentEntityType.PRODUCT, productId }
        : { entityType: ContentEntityType.DESIGN, OR: [
            { designId: designTarget }, { legacyCollectionId: designTarget },
          ] },
      orderBy: [{ submittedAt: 'desc' }],
      take: 25,
      select: {
        id: true,
        entityType: true,
        status: true,
        reasonCode: true,
        reasonNote: true,
        submittedAt: true,
        reviewedAt: true,
        submittedById: true,
        brandId: true,
      },
    });

    if (rows.length === 0) return { items: [] };

    const brandIds = [...new Set<string>(rows.flatMap(
      (row: { brandId: string | null }) => row.brandId ? [row.brandId] : [],
    ))];
    const [owned, memberships] = brandIds.length ? await Promise.all([
      this.prisma.brand.findMany({
        where: { id: { in: brandIds }, ownerId: actorUserId },
        select: { id: true },
      }),
      this.prisma.brandMember.findMany({
        where: { brandId: { in: brandIds }, userId: actorUserId, status: 'ACTIVE' },
        select: { brandId: true },
      }),
    ]) : [[], []];
    const ownerBrands = new Set(owned.map(({ id }) => id));
    const activeBrands = new Set(memberships.map(({ brandId }) => brandId));
    const visibleRows = rows.filter((row: { brandId: string | null; submittedById: string }) =>
      (row.brandId !== null && ownerBrands.has(row.brandId)) ||
      (row.submittedById === actorUserId &&
        (row.brandId === null || activeBrands.has(row.brandId))),
    );
    if (!visibleRows.length) throw new ForbiddenException('You cannot view this review history.');

    return {
      items: visibleRows.map(
        (row: {
          id: string;
          entityType: string;
          status: string;
          reasonCode: string | null;
          reasonNote: string | null;
          submittedAt: Date;
          reviewedAt: Date | null;
        }) => ({
          id: row.id,
          entityType: String(row.entityType),
          status: String(row.status),
          reasonCode: row.reasonCode,
          reasonLabel: row.reasonCode
            ? (CONTENT_REVIEW_REASON_LABELS[
                row.reasonCode as ContentReviewReasonCode
              ] ?? null)
            : null,
          reasonNote: row.reasonNote,
          submittedAt: row.submittedAt,
          reviewedAt: row.reviewedAt,
        }),
      ),
    };
  }

  getReportReasonCodes() {
    return Object.entries(CONTENT_REPORT_REASON_LABELS).map(
      ([code, label]) => ({ code, label }),
    );
  }

  async listReports(filters: ReportListFilters) {
    const take = Math.min(Math.max(Number(filters.take) || 50, 1), 100);
    const where: Record<string, unknown> = {};
    if (filters.status) where.status = filters.status;
    if (filters.targetType) where.targetType = filters.targetType;
    if (filters.targetId) where.targetId = filters.targetId;
    if (filters.mediaId) where.mediaId = filters.mediaId;
    if (filters.reasonCode) where.reasonCode = filters.reasonCode;
    if (filters.from || filters.to) {
      where.createdAt = {
        ...(filters.from ? { gte: new Date(filters.from) } : {}),
        ...(filters.to ? { lte: new Date(filters.to) } : {}),
      };
    }

    const [rows, summary] = await Promise.all([
      (this.prisma as any).contentReport.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
        take,
      }),
      this.buildReportSummary(where),
    ]);

    return {
      items: await this.mapReports(rows),
      summary,
    };
  }

  async getReport(id: string) {
    const report = await (this.prisma as any).contentReport.findUnique({
      where: { id },
    });
    if (!report) {
      throw new NotFoundException('Report not found');
    }
    return this.mapReport(report);
  }

  async reportContent(args: {
    reporterId: string;
    targetType: ContentReportTargetType | string;
    targetId: string;
    mediaId?: string | null;
    reasonCode: ContentReportReasonCode | string;
    note?: string | null;
  }) {
    const target = await this.resolveReportTarget(args);
    const note = String(args.note ?? '').trim() || null;
    const { report, duplicate } = await this.prisma.$transaction(async (tx) => {
      await lockForTransaction(
        tx,
        `content-report-${args.reporterId}-${target.targetId}`,
      );
      const existing = await (tx as any).contentReport.findFirst({
        where: {
          reporterId: args.reporterId,
          targetType: target.targetType,
          targetId: target.targetId,
          mediaId: target.mediaId ?? null,
          reasonCode: args.reasonCode,
          status: {
            in: [ContentReportStatus.OPEN, ContentReportStatus.REVIEWED],
          },
        },
        orderBy: { createdAt: 'desc' },
      });
      if (existing) return { report: existing, duplicate: true };

      const created = await (tx as any).contentReport.create({
        data: {
          id: uuidv4(),
          reporterId: args.reporterId,
          targetType: target.targetType,
          targetId: target.targetId,
          mediaId: target.mediaId ?? null,
          reasonCode: args.reasonCode,
          note,
        },
      });
      return { report: created, duplicate: false };
    });

    if (!duplicate) this.emitReportAlert(report, target);
    return {
      ...(await this.mapReport(report)),
      duplicate,
    };
  }

  async resolveReport(args: {
    reportId: string;
    adminUserId: string;
    status: ContentReportStatus | string;
    resolution?: string | null;
    ipAddress?: string | null;
    userAgent?: string | null;
  }) {
    if (args.status === ContentReportStatus.OPEN) {
      throw new BadRequestException(
        'Report resolution cannot reopen a report.',
      );
    }
    const current = await (this.prisma as any).contentReport.findUnique({
      where: { id: args.reportId },
    });
    if (!current) {
      throw new NotFoundException('Report not found');
    }

    const report = await (this.prisma as any).contentReport.update({
      where: { id: args.reportId },
      data: {
        status: args.status,
        resolution: String(args.resolution ?? '').trim() || null,
        reviewedById: args.adminUserId,
        reviewedAt: new Date(),
      },
    });

    await (this.prisma as any).adminAuditLog.create({
      data: {
        id: uuidv4(),
        actorUserId: args.adminUserId,
        action: 'ADMIN_CONTENT_REVIEW_ACTION',
        targetType: 'ContentReport',
        targetId: args.reportId,
        previousState: {
          status: current.status,
          resolution: current.resolution,
        },
        newState: {
          status: report.status,
          resolution: report.resolution,
        },
        metadata: {
          targetType: report.targetType,
          reportedTargetId: report.targetId,
          mediaId: report.mediaId,
          reasonCode: report.reasonCode,
        },
        ipAddress: args.ipAddress ?? null,
        userAgent: args.userAgent ?? null,
      },
    });

    this.monitoring?.emitMetric('content_report_resolved', {
      reportId: report.id,
      targetType: report.targetType,
      targetId: report.targetId,
      mediaId: report.mediaId,
      status: report.status,
    });

    return this.mapReport(report);
  }

  private async buildSubmissionSummary(where: Record<string, unknown>) {
    const baseWhere = { ...where };
    delete baseWhere.status;
    const [pending, changesRequested, rejected, approved] = await Promise.all([
      (this.prisma as any).contentSubmission.count({
        where: { ...baseWhere, status: ContentSubmissionStatus.IN_REVIEW },
      }),
      (this.prisma as any).contentSubmission.count({
        where: {
          ...baseWhere,
          status: ContentSubmissionStatus.CHANGES_REQUESTED,
        },
      }),
      (this.prisma as any).contentSubmission.count({
        where: { ...baseWhere, status: ContentSubmissionStatus.REJECTED },
      }),
      (this.prisma as any).contentSubmission.count({
        where: { ...baseWhere, status: ContentSubmissionStatus.APPROVED },
      }),
    ]);
    return {
      pending,
      changesRequested,
      rejected,
      approvedPublished: approved,
    };
  }

  private async buildReportSummary(where: Record<string, unknown>) {
    const baseWhere = { ...where };
    delete baseWhere.status;
    const [open, reviewed, resolved, dismissed] = await Promise.all([
      (this.prisma as any).contentReport.count({
        where: { ...baseWhere, status: ContentReportStatus.OPEN },
      }),
      (this.prisma as any).contentReport.count({
        where: { ...baseWhere, status: ContentReportStatus.REVIEWED },
      }),
      (this.prisma as any).contentReport.count({
        where: { ...baseWhere, status: ContentReportStatus.RESOLVED },
      }),
      (this.prisma as any).contentReport.count({
        where: { ...baseWhere, status: ContentReportStatus.DISMISSED },
      }),
    ]);
    return { open, reviewed, resolved, dismissed };
  }

  private async mapSubmissionDetail(
    submission: any,
    options: SubmissionMapOptions = {},
  ) {
    const listMode = options.mode === 'list';
    const target = await this.getSubmissionTarget(submission, options.sources);
    const media = await this.getSubmissionMedia(submission, {
      previewLimit: listMode ? 1 : undefined,
      prefetchedRows: options.mediaRows?.get(
        this.submissionMediaKey(submission),
      ),
      thumbUrls: options.thumbUrls,
      cardUrls: options.cardUrls,
    });
    const [brand, submittedBy, reviewedBy, history, reports] =
      await Promise.all([
        this.getBrandReviewSnapshot(
          submission.brandId ?? target.brandId,
          options.brandCache,
        ),
        this.getUserSnapshot(submission.submittedById, options.userCache),
        submission.reviewedById
          ? this.getUserSnapshot(submission.reviewedById, options.userCache)
          : Promise.resolve(null),
        listMode ? Promise.resolve([]) : this.getSubmissionHistory(submission),
        listMode || options.includeReports === false
          ? Promise.resolve([])
          : this.getReportsForSubmission(target, media),
      ]);

    const checklist = this.buildRequiredSlotChecklist(media);
    return {
      id: submission.id,
      entityType: submission.entityType,
      status: submission.status,
      previousStatus: submission.previousStatus,
      targetStatus: submission.targetStatus,
      reasonCode: submission.reasonCode,
      reasonLabel: submission.reasonCode
        ? CONTENT_REVIEW_REASON_LABELS[
            submission.reasonCode as ContentReviewReasonCode
          ]
        : null,
      reasonNote: submission.reasonNote,
      changeSummary: Array.isArray(submission.changeSummary)
        ? (submission.changeSummary as string[])
        : [],
      submittedAt: submission.submittedAt,
      reviewedAt: submission.reviewedAt,
      target,
      brand,
      submittedBy,
      reviewedBy,
      media,
      requiredSlotChecklist: checklist,
      slotCompleteness: {
        required: checklist.length,
        present: checklist.filter((slot) => slot.present).length,
        missing: checklist
          .filter((slot) => !slot.present)
          .map((slot) => slot.slot),
      },
      reviewHistory: history,
      reports,
    };
  }

  private submissionMediaKey(submission: any): string {
    return submission.productId
      ? `PRODUCT:${submission.productId}`
      : `COLLECTION:${submission.legacyCollectionId ?? ''}`;
  }

  private async prefetchSubmissionPage(
    rows: any[],
  ): Promise<SubmissionMapOptions> {
    const productIds = rows.map((row) => row.productId).filter(Boolean);
    const collectionIds = rows
      .map((row) => row.legacyCollectionId)
      .filter(Boolean);
    const [products, collections, productMedia, collectionMedia, users] =
      await Promise.all([
        readReviewRows<any>(productIds, (ids) =>
          this.prisma.product.findMany({
            where: { id: { in: ids } },
            select: REVIEW_PRODUCT_SELECT,
          }),
        ),
        readReviewRows<any>(collectionIds, (ids) =>
          this.prisma.collection.findMany({
            where: { id: { in: ids } },
            select: REVIEW_COLLECTION_SELECT,
          }),
        ),
        readReviewRows<any>(productIds, (ids) =>
          this.prisma.productMedia.findMany({
            where: { productId: { in: ids } },
            include: { file: { select: REVIEW_FILE_SELECT } },
            orderBy: [{ orderIndex: 'asc' }, { createdAt: 'asc' }],
          }),
        ),
        readReviewRows<any>(collectionIds, (ids) =>
          this.prisma.collectionMedia.findMany({
            where: { collectionId: { in: ids } },
            include: { file: { select: REVIEW_FILE_SELECT } },
            orderBy: [{ orderIndex: 'asc' }],
          }),
        ),
        readReviewRows<any>(
          rows.flatMap((row) => [row.submittedById, row.reviewedById]),
          (ids) =>
            this.prisma.user.findMany({
              where: { id: { in: ids } },
              select: { id: true, username: true },
            }),
        ),
      ]);
    const sources = {
      products: new Map(products.map((row) => [row.id, row])),
      collections: new Map(collections.map((row) => [row.id, row])),
    };
    const mediaRows = new Map<string, any[]>();
    for (const row of rows) mediaRows.set(this.submissionMediaKey(row), []);
    for (const row of productMedia)
      mediaRows.get(`PRODUCT:${row.productId}`)?.push(row);
    for (const row of collectionMedia)
      mediaRows.get(`COLLECTION:${row.collectionId}`)?.push(row);
    const fileIds = [
      ...new Set(
        [...mediaRows.values()]
          .map((media) => media[0]?.fileUploadId)
          .filter(Boolean),
      ),
    ] as string[];
    const [brands, thumbUrls, cardUrls] = await Promise.all([
      loadReviewBrands(
        this.prisma,
        [
          ...rows.map((row) => row.brandId),
          ...products.map((row) => row.brandId),
        ].filter(Boolean),
      ),
      fileIds.length
        ? (this.uploadService?.getBatchVariantDisplayUrls(fileIds, 'THUMB') ??
          Promise.resolve(new Map<string, string>()))
        : Promise.resolve(new Map<string, string>()),
      fileIds.length
        ? (this.uploadService?.getBatchVariantDisplayUrls(fileIds, 'CARD') ??
          Promise.resolve(new Map<string, string>()))
        : Promise.resolve(new Map<string, string>()),
    ]);
    const brandById = new Map(brands.map((row) => [row.id, row]));
    const userById = new Map(users.map((row) => [row.id, row]));
    const brandCache = new Map<string, Promise<BrandReviewSnapshot>>();
    const userCache = new Map<string, Promise<UserSnapshot>>();
    for (const id of [
      ...rows.map((row) => row.brandId),
      ...products.map((row) => row.brandId),
    ].filter(Boolean))
      brandCache.set(id, Promise.resolve(brandById.get(id) ?? null));
    for (const id of rows
      .flatMap((row) => [row.submittedById, row.reviewedById])
      .filter(Boolean))
      userCache.set(id, Promise.resolve(userById.get(id) ?? null));
    return {
      mode: 'list',
      sources,
      mediaRows,
      thumbUrls,
      cardUrls,
      brandCache,
      userCache,
    };
  }

  private async mapReports(rows: any[]) {
    if (!rows.length) return [];
    const [products, collections, brands, users] = await Promise.all([
      readReviewRows<any>(
        rows
          .filter((row) => row.targetType === ContentReportTargetType.PRODUCT)
          .map((row) => row.targetId),
        (ids) =>
          this.prisma.product.findMany({
            where: { id: { in: ids } },
            select: {
              id: true,
              name: true,
              brandId: true,
              publicationStatus: true,
            },
          }),
      ),
      readReviewRows<any>(
        rows
          .filter((row) =>
            [
              ContentReportTargetType.DESIGN,
              ContentReportTargetType.COLLECTION,
            ].includes(row.targetType),
          )
          .map((row) => row.targetId),
        (ids) =>
          this.prisma.collection.findMany({
            where: { id: { in: ids } },
            select: REVIEW_COLLECTION_SELECT,
          }),
      ),
      readReviewRows<any>(
        rows
          .filter((row) => row.targetType === ContentReportTargetType.BRAND)
          .map((row) => row.targetId),
        (ids) =>
          this.prisma.brand.findMany({
            where: { id: { in: ids } },
            select: { id: true, name: true },
          }),
      ),
      readReviewRows<any>(
        rows.flatMap((row) => [row.reporterId, row.reviewedById]),
        (ids) =>
          this.prisma.user.findMany({
            where: { id: { in: ids } },
            select: { id: true, username: true },
          }),
      ),
    ]);
    const sources = {
      products: new Map(products.map((row) => [row.id, row])),
      collections: new Map(collections.map((row) => [row.id, row])),
      brands: new Map(brands.map((row) => [row.id, row])),
    };
    const userById = new Map(users.map((row) => [row.id, row]));
    const userCache = new Map<string, Promise<UserSnapshot>>();
    for (const id of rows
      .flatMap((row) => [row.reporterId, row.reviewedById])
      .filter(Boolean))
      userCache.set(id, Promise.resolve(userById.get(id) ?? null));
    return Promise.all(
      rows.map((row) => this.mapReport(row, sources, userCache)),
    );
  }

  private async getSubmissionTarget(submission: any, sources?: ReviewSources) {
    if (submission.productId) {
      const product = sources
        ? sources.products.get(submission.productId)
        : await this.prisma.product.findUnique({
            where: { id: submission.productId },
            select: {
              id: true,
              name: true,
              description: true,
              brandId: true,
              publicationStatus: true,
              isActive: true,
              createdAt: true,
              updatedAt: true,
              price: true,
              salePrice: true,
              currency: true,
              customOrderEnabled: true,
              standardCheckoutEnabled: true,
            },
          });
      const toAmount = (value: Prisma.Decimal | null | undefined) =>
        value === null || value === undefined ? null : Number(value);
      return {
        id: submission.productId,
        type: ContentEntityType.PRODUCT,
        reportTargetType: ContentReportTargetType.PRODUCT,
        title: product?.name ?? 'Deleted product',
        description: product?.description ?? null,
        brandId: product?.brandId ?? submission.brandId ?? null,
        status: product?.publicationStatus ?? null,
        isActive: product?.isActive ?? false,
        createdAt: product?.createdAt ?? null,
        updatedAt: product?.updatedAt ?? null,
        price: toAmount(product?.price),
        salePrice: toAmount(product?.salePrice),
        currency: product?.currency ?? null,
        customOrderEnabled: product?.customOrderEnabled ?? null,
        standardCheckoutEnabled: product?.standardCheckoutEnabled ?? null,
      };
    }

    const collection = submission.legacyCollectionId
      ? sources
        ? sources.collections.get(submission.legacyCollectionId)
        : await this.prisma.collection.findUnique({
            where: { id: submission.legacyCollectionId },
            select: {
              id: true,
              title: true,
              description: true,
              status: true,
              ownerId: true,
              createdAt: true,
              updatedAt: true,
            },
          })
      : null;
    // For a staged edit of a live design the reviewer reads the proposed
    // text; the live text stays beside it.
    const liveRevision = readLiveRevision(submission.contentSnapshot);
    return {
      id: submission.legacyCollectionId ?? submission.id,
      type: ContentEntityType.DESIGN,
      reportTargetType: ContentReportTargetType.COLLECTION,
      title: liveRevision
        ? (liveRevision.title ?? collection?.title ?? 'Deleted design')
        : (collection?.title ?? 'Deleted design'),
      description: liveRevision
        ? liveRevision.description
        : (collection?.description ?? null),
      liveRevision: liveRevision
        ? {
            liveTitle: collection?.title ?? null,
            liveDescription: collection?.description ?? null,
          }
        : null,
      brandId: submission.brandId ?? null,
      ownerId: collection?.ownerId ?? null,
      status: collection?.status ?? null,
      isActive: collection?.status === CollectionStatus.PUBLISHED,
      createdAt: collection?.createdAt ?? null,
      updatedAt: collection?.updatedAt ?? null,
      price: null,
      salePrice: null,
      currency: null,
      customOrderEnabled: null,
      standardCheckoutEnabled: null,
    };
  }

  private async getSubmissionMedia(
    submission: any,
    options: {
      previewLimit?: number;
      prefetchedRows?: any[];
      thumbUrls?: Map<string, string>;
      cardUrls?: Map<string, string>;
    } = {},
  ) {
    const rows =
      options.prefetchedRows ??
      (submission.productId
        ? await (this.prisma as any).productMedia.findMany({
            where: { productId: submission.productId },
            include: { file: true },
            orderBy: [{ orderIndex: 'asc' }, { createdAt: 'asc' }],
          })
        : submission.legacyCollectionId
          ? await (this.prisma as any).collectionMedia.findMany({
              where: { collectionId: submission.legacyCollectionId },
              include: { file: true },
              orderBy: [{ orderIndex: 'asc' }],
            })
          : []);

    const previewRows =
      typeof options.previewLimit === 'number'
        ? rows.slice(0, Math.max(0, options.previewLimit))
        : rows;
    const fileIds: string[] = Array.from(
      new Set<string>(
        previewRows
          .map((row: any) => row?.fileUploadId)
          .filter(
            (id: unknown): id is string => typeof id === 'string' && !!id,
          ),
      ),
    );
    const [thumbUrls, cardUrls] =
      options.thumbUrls && options.cardUrls
        ? [options.thumbUrls, options.cardUrls]
        : await Promise.all([
            this.uploadService?.getBatchVariantDisplayUrls(fileIds, 'THUMB') ??
              Promise.resolve(new Map<string, string>()),
            this.uploadService?.getBatchVariantDisplayUrls(fileIds, 'CARD') ??
              Promise.resolve(new Map<string, string>()),
          ]);

    const previewRowIds = new Set(previewRows.map((row: any) => row?.id));
    return Promise.all(
      rows.map((row) =>
        this.mapMediaRow(row, thumbUrls, cardUrls, previewRowIds.has(row?.id)),
      ),
    );
  }

  private async mapMediaRow(
    row: any,
    thumbUrls?: Map<string, string>,
    cardUrls?: Map<string, string>,
    resolvePreview = true,
  ) {
    const slot = this.normalizeViewSlot(row.viewSlot, row.orderIndex);
    const reasonCode = row.reviewReasonCode as ContentReviewReasonCode | null;
    const originalUrl = resolvePreview
      ? await this.getReviewMediaPreviewUrl(row.file)
      : null;
    const fileId =
      typeof row.fileUploadId === 'string' ? row.fileUploadId : null;
    const cardUrl = (fileId ? cardUrls?.get(fileId) : null) ?? null;
    const thumbnailUrl =
      (fileId ? thumbUrls?.get(fileId) : null) ?? cardUrl ?? originalUrl;
    return {
      id: row.id,
      fileId: row.fileUploadId,
      mediaType: row.mediaType ?? row.file?.fileType ?? null,
      mimeType: row.file?.mimeType ?? null,
      slot,
      slotLabel: this.slotLabel(slot),
      mediaPurpose: row.mediaPurpose,
      reviewStatus: row.reviewStatus,
      reviewReasonCode: reasonCode,
      reviewReasonLabel: reasonCode
        ? CONTENT_REVIEW_REASON_LABELS[reasonCode]
        : null,
      reviewReason: row.reviewReason ?? null,
      orderIndex: row.orderIndex,
      canPreview: Boolean(originalUrl ?? thumbnailUrl),
      previewUrl: cardUrl ?? originalUrl,
      url: originalUrl,
      thumbnailUrl,
    };
  }

  private async getReviewMediaPreviewUrl(file?: any): Promise<string | null> {
    if (!file || file.productAttachmentPendingAt || file.originalDeletedAt || file.processingStatus !== 'READY') {
      return null;
    }

    const stableUrl = this.uploadService?.getPublicDisplayUrl(file) ?? null;
    if (stableUrl) return stableUrl;

    return (
      (await this.uploadService?.getTemporarySignedDisplayUrl(file, 15 * 60)) ??
      null
    );
  }

  private buildRequiredSlotChecklist(media: any[]) {
    return REQUIRED_CONTENT_MEDIA_VIEW_SLOTS.map((slot) => {
      const mediaItem = media.find((item) => item.slot === slot);
      return {
        slot,
        label: this.slotLabel(slot),
        present: Boolean(mediaItem),
        mediaId: mediaItem?.id ?? null,
        reviewStatus: mediaItem?.reviewStatus ?? null,
      };
    });
  }

  private slotLabel(slot: ContentMediaViewSlot | string) {
    const labels: Record<string, string> = {
      FRONT: 'Front',
      BACK: 'Back',
      LEFT_SIDE: 'Left Side',
      RIGHT_SIDE: 'Right Side',
      DETAIL: 'Detail',
      ON_MODEL: 'On Model',
      FABRIC_DETAIL: 'Fabric Detail',
      OTHER: 'Other',
    };
    return labels[String(slot)] ?? 'Other';
  }

  private async getBrandReviewSnapshot(
    brandId?: string | null,
    cache?: Map<string, Promise<BrandReviewSnapshot>>,
  ): Promise<BrandReviewSnapshot> {
    if (!brandId) return null;
    if (cache) {
      const cached = cache.get(brandId);
      if (cached) return cached;
      const pending = this.loadBrandReviewSnapshot(brandId);
      cache.set(brandId, pending);
      return pending;
    }
    return this.loadBrandReviewSnapshot(brandId);
  }

  private async loadBrandReviewSnapshot(
    brandId: string,
  ): Promise<BrandReviewSnapshot> {
    const [brand, latestEvent] = await Promise.all([
      this.prisma.brand.findUnique({
        where: { id: brandId },
        select: {
          id: true,
          name: true,
          contentTrustTierOverride: true,
          contentReviewModeOverride: true,
          verificationStatus: true,
          owner: { select: { isEmailVerified: true } },
        },
      }),
      (this.prisma as any).brandTrustEvent.findFirst({
        where: { brandId, tier: { not: null } },
        orderBy: { createdAt: 'desc' },
        select: {
          tier: true,
          reviewMode: true,
          eventType: true,
          createdAt: true,
        },
      }),
    ]);
    if (!brand) return null;
    return {
      id: brand.id,
      name: brand.name,
      trustTier: brand.contentTrustTierOverride ?? latestEvent?.tier ?? null,
      reviewMode: this.effectiveBrandReviewMode(
        brand.contentReviewModeOverride,
        brand.contentTrustTierOverride ?? latestEvent?.tier ?? null,
      ),
      latestTrustEvent: latestEvent?.eventType ?? null,
      latestTrustEventAt: latestEvent?.createdAt ?? null,
      verificationStatus: brand.verificationStatus ?? null,
      isVerified: brand.verificationStatus === BrandVerificationStatus.APPROVED,
      emailVerified: Boolean(brand.owner?.isEmailVerified),
    };
  }

  private async getUserSnapshot(
    userId?: string | null,
    cache?: Map<string, Promise<UserSnapshot>>,
  ): Promise<UserSnapshot> {
    if (!userId) return null;
    if (cache) {
      const cached = cache.get(userId);
      if (cached) return cached;
      const pending = this.loadUserSnapshot(userId);
      cache.set(userId, pending);
      return pending;
    }
    return this.loadUserSnapshot(userId);
  }

  private async loadUserSnapshot(userId: string): Promise<UserSnapshot> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, username: true },
    });
    return user ? { id: user.id, username: user.username } : null;
  }

  private async getSubmissionHistory(submission: any) {
    const where: Record<string, unknown> = {
      entityType: submission.entityType,
    };
    if (submission.productId) where.productId = submission.productId;
    if (submission.designId) where.designId = submission.designId;
    if (submission.legacyCollectionId) {
      where.legacyCollectionId = submission.legacyCollectionId;
    }
    const rows = await (this.prisma as any).contentSubmission.findMany({
      where,
      orderBy: [{ submittedAt: 'desc' }],
      take: 10,
      select: {
        id: true,
        status: true,
        reasonCode: true,
        reasonNote: true,
        submittedAt: true,
        reviewedAt: true,
        reviewedById: true,
      },
    });
    const reviewerIds: string[] = Array.from(
      new Set<string>(
        rows
          .map((row: any) => row.reviewedById)
          .filter(
            (id: unknown): id is string => typeof id === 'string' && !!id,
          ),
      ),
    );
    const users = await readReviewRows<any>(reviewerIds, (ids) =>
      this.prisma.user.findMany({
        where: { id: { in: ids } },
        select: { id: true, username: true },
      }),
    );
    const reviewers = new Map(users.map((user) => [user.id, user]));

    return rows.map((row) => ({
      ...row,
      reviewedBy: row.reviewedById
        ? (reviewers.get(row.reviewedById) ?? null)
        : null,
      reasonLabel: row.reasonCode
        ? CONTENT_REVIEW_REASON_LABELS[
            row.reasonCode as ContentReviewReasonCode
          ]
        : null,
    }));
  }

  private async getReportsForSubmission(target: any, media: any[]) {
    const mediaIds = media.map((item) => item.id).filter(Boolean);
    const orConditions = [
      {
        targetType: target.reportTargetType,
        targetId: target.id,
      },
      ...mediaIds.map((mediaId) => ({ mediaId })),
    ];
    if (!target.id && mediaIds.length === 0) return [];
    const reports = await (this.prisma as any).contentReport.findMany({
      where: { OR: orConditions },
      orderBy: [{ createdAt: 'desc' }],
      take: 20,
    });
    return this.mapReports(reports);
  }

  private async mapReport(
    report: any,
    sources?: ReviewSources,
    userCache?: Map<string, Promise<UserSnapshot>>,
  ) {
    const [reporter, reviewer, target] = await Promise.all([
      this.getUserSnapshot(report.reporterId, userCache),
      report.reviewedById
        ? this.getUserSnapshot(report.reviewedById, userCache)
        : Promise.resolve(null),
      this.getReportTargetSummary(report.targetType, report.targetId, sources),
    ]);
    return {
      id: report.id,
      reporter,
      targetType: report.targetType,
      targetId: report.targetId,
      mediaId: report.mediaId,
      target,
      reasonCode: report.reasonCode,
      reasonLabel:
        CONTENT_REPORT_REASON_LABELS[
          report.reasonCode as ContentReportReasonCode
        ],
      note: report.note,
      status: report.status,
      reviewedBy: reviewer,
      reviewedAt: report.reviewedAt,
      resolution: report.resolution,
      createdAt: report.createdAt,
      updatedAt: report.updatedAt,
    };
  }

  private async getReportTargetSummary(
    targetType: ContentReportTargetType | string,
    targetId: string,
    sources?: ReviewSources,
  ) {
    if (targetType === ContentReportTargetType.PRODUCT) {
      const product = sources
        ? sources.products.get(targetId)
        : await this.prisma.product.findUnique({
            where: { id: targetId },
            select: {
              id: true,
              name: true,
              brandId: true,
              publicationStatus: true,
            },
          });
      return product
        ? {
            id: product.id,
            type: targetType,
            title: product.name,
            brandId: product.brandId,
            status: product.publicationStatus,
          }
        : { id: targetId, type: targetType, title: 'Deleted product' };
    }
    if (targetType === ContentReportTargetType.DESIGN) {
      const cached = sources?.collections.get(targetId);
      const design = sources
        ? cached?.domain === 'DESIGN'
          ? cached
          : null
        : await this.prisma.collection.findFirst({
            where: { id: targetId, domain: 'DESIGN' },
            select: {
              id: true,
              title: true,
              status: true,
              owner: { select: { brand: { select: { id: true } } } },
            },
          });
      return design
        ? {
            id: design.id,
            type: targetType,
            title: design.title,
            brandId: design.owner?.brand?.id ?? null,
            status: design.status,
          }
        : { id: targetId, type: targetType, title: 'Deleted design' };
    }
    if (targetType === ContentReportTargetType.COLLECTION) {
      const collection = sources
        ? sources.collections.get(targetId)
        : await this.prisma.collection.findUnique({
            where: { id: targetId },
            select: { id: true, title: true, status: true, ownerId: true },
          });
      return collection
        ? {
            id: collection.id,
            type: targetType,
            title: collection.title,
            ownerId: collection.ownerId,
            status: collection.status,
          }
        : { id: targetId, type: targetType, title: 'Deleted design' };
    }
    if (targetType === ContentReportTargetType.BRAND) {
      const brand = sources
        ? sources.brands?.get(targetId)
        : await this.prisma.brand.findUnique({
            where: { id: targetId },
            select: { id: true, name: true },
          });
      return brand
        ? {
            id: brand.id,
            type: targetType,
            title: brand.name,
            brandId: brand.id,
          }
        : { id: targetId, type: targetType, title: 'Deleted brand' };
    }
    return { id: targetId, type: targetType, title: 'Media item' };
  }

  private async resolveReportTarget(args: {
    targetType: ContentReportTargetType | string;
    targetId: string;
    mediaId?: string | null;
  }) {
    if (args.targetType === ContentReportTargetType.PRODUCT) {
      const product = await this.prisma.product.findFirst({
        where: {
          id: args.targetId,
          deletedAt: null,
          publicationStatus: CollectionStatus.PUBLISHED,
          isActive: true,
        },
        select: { id: true, brandId: true, name: true },
      });
      if (!product) throw new NotFoundException('Report target not found');
      if (args.mediaId) {
        await this.assertMediaBelongsToTarget('productMedia', args.mediaId, {
          productId: product.id,
        });
      }
      return {
        targetType: ContentReportTargetType.PRODUCT,
        targetId: product.id,
        mediaId: args.mediaId ?? null,
        title: product.name,
        brandId: product.brandId,
      };
    }

    if (args.targetType === ContentReportTargetType.DESIGN) {
      const design = await this.prisma.collection.findFirst({
        where: {
          id: args.targetId,
          domain: 'DESIGN',
          deletedAt: null,
          status: CollectionStatus.PUBLISHED,
        },
        select: {
          id: true,
          title: true,
          owner: { select: { brand: { select: { id: true } } } },
        },
      });
      if (!design) throw new NotFoundException('Report target not found');
      if (args.mediaId) {
        await this.assertMediaBelongsToTarget('collectionMedia', args.mediaId, {
          collectionId: design.id,
        });
      }
      return {
        targetType: ContentReportTargetType.DESIGN,
        targetId: design.id,
        mediaId: args.mediaId ?? null,
        title: design.title,
        brandId: design.owner?.brand?.id ?? null,
      };
    }

    if (args.targetType === ContentReportTargetType.COLLECTION) {
      const collection = await this.prisma.collection.findFirst({
        where: {
          id: args.targetId,
          deletedAt: null,
          status: CollectionStatus.PUBLISHED,
        },
        select: { id: true, ownerId: true, title: true },
      });
      if (!collection) throw new NotFoundException('Report target not found');
      if (args.mediaId) {
        await this.assertMediaBelongsToTarget('collectionMedia', args.mediaId, {
          collectionId: collection.id,
        });
      }
      return {
        targetType: ContentReportTargetType.COLLECTION,
        targetId: collection.id,
        mediaId: args.mediaId ?? null,
        title: collection.title,
      };
    }

    if (args.targetType === ContentReportTargetType.MEDIA) {
      const media =
        (await this.findReportMediaTarget('productMedia', args.targetId)) ??
        (await this.findReportMediaTarget('designMedia', args.targetId)) ??
        (await this.findReportMediaTarget('collectionMedia', args.targetId));
      if (!media) throw new NotFoundException('Report target not found');
      return {
        targetType: ContentReportTargetType.MEDIA,
        targetId: media.id,
        mediaId: media.id,
        title: 'Media item',
      };
    }

    if (args.targetType === ContentReportTargetType.BRAND) {
      const brand = await this.prisma.brand.findUnique({
        where: { id: args.targetId },
        select: { id: true, name: true },
      });
      if (!brand) throw new NotFoundException('Report target not found');
      return {
        targetType: ContentReportTargetType.BRAND,
        targetId: brand.id,
        mediaId: null,
        title: brand.name,
        brandId: brand.id,
      };
    }

    throw new BadRequestException('Unsupported report target type.');
  }

  private async assertMediaBelongsToTarget(
    modelName: 'productMedia' | 'designMedia' | 'collectionMedia',
    mediaId: string,
    where: Record<string, unknown>,
  ) {
    const media = await (this.prisma as any)[modelName].findFirst({
      where: { id: mediaId, ...where },
      select: { id: true },
    });
    if (!media) {
      throw new BadRequestException(
        'Reported media does not belong to target.',
      );
    }
  }

  private async findReportMediaTarget(
    modelName: 'productMedia' | 'designMedia' | 'collectionMedia',
    mediaId: string,
  ) {
    const visibilityWhere =
      modelName === 'productMedia'
        ? {
            product: {
              publicationStatus: CollectionStatus.PUBLISHED,
              isActive: true,
              deletedAt: null,
            },
          }
        : modelName === 'designMedia'
          ? { design: { status: CollectionStatus.PUBLISHED, deletedAt: null } }
          : {
              collection: {
                status: CollectionStatus.PUBLISHED,
                deletedAt: null,
              },
            };
    const media = await (this.prisma as any)[modelName].findFirst({
      where: { id: mediaId, ...visibilityWhere },
      select: { id: true },
    });
    return media ?? null;
  }

  private emitReportAlert(report: any, target: any) {
    const highSeverity = HIGH_SEVERITY_CONTENT_REPORT_REASONS.includes(
      report.reasonCode,
    );
    this.monitoring?.emitAlert({
      category: 'ADMIN',
      severity: highSeverity ? 'warning' : 'info',
      event: highSeverity
        ? 'content_report_high_severity'
        : 'content_report_received',
      message: highSeverity
        ? 'High-severity content report received.'
        : 'Content report received.',
      actorId: report.reporterId,
      entityType: String(report.targetType),
      entityId: report.targetId,
      metadata: {
        reportId: report.id,
        targetType: report.targetType,
        targetId: report.targetId,
        mediaId: report.mediaId,
        reasonCode: report.reasonCode,
        title: target.title,
      },
    });
  }

  async reviewSubmission(args: {
    submissionId: string;
    adminUserId: string;
    action: 'approve' | 'reject' | 'request_changes';
    reasonCode?: ContentReviewReasonCode | string | null;
    reasonNote?: string | null;
    ipAddress?: string | null;
    userAgent?: string | null;
  }) {
    let submission = await this.getSubmissionRow(args.submissionId);
    const now = new Date();
    const nextSubmissionStatus =
      args.action === 'approve'
        ? ContentSubmissionStatus.APPROVED
        : args.action === 'reject'
          ? ContentSubmissionStatus.REJECTED
          : ContentSubmissionStatus.CHANGES_REQUESTED;
    const nextEntityStatus =
      args.action === 'approve'
        ? CollectionStatus.PUBLISHED
        : args.action === 'reject'
          ? CollectionStatus.REJECTED
          : CollectionStatus.CHANGES_REQUESTED;
    const nextMediaStatus =
      args.action === 'approve'
        ? ContentMediaReviewStatus.APPROVED
        : args.action === 'reject'
          ? ContentMediaReviewStatus.REJECTED
          : ContentMediaReviewStatus.CHANGES_REQUESTED;

    if (args.action !== 'approve' && !args.reasonCode) {
      throw new BadRequestException(
        'A rejection or change-request reason code is required.',
      );
    }
    if (
      args.action !== 'approve' &&
      args.reasonCode === ContentReviewReasonCode.OTHER &&
      !String(args.reasonNote ?? '').trim()
    ) {
      throw new BadRequestException(
        'Admin note is required when reason is Other.',
      );
    }
    if (submission.submittedById === args.adminUserId) {
      throw new ForbiddenException('Admins cannot review their own content.');
    }

    await this.prisma.$transaction(
      async (tx) => {
        await lockContentReviewTarget(tx, submission);
        await tx.$queryRaw(
          Prisma.sql`SELECT "_id" FROM "ContentSubmission" WHERE "_id"=${args.submissionId}::uuid FOR UPDATE`,
        );
        const fresh = await tx.contentSubmission.findUnique({
          where: { id: args.submissionId },
        });
        if (!fresh) throw new NotFoundException('Submission not found');
        if (
          fresh.productId !== submission.productId ||
          fresh.designId !== submission.designId ||
          fresh.legacyCollectionId !== submission.legacyCollectionId
        )
          throw new ConflictException(
            'The review source changed. Refresh the queue.',
          );
        submission = fresh;
        if (submission.status !== ContentSubmissionStatus.IN_REVIEW)
          throw new ConflictException(
            'This submission is no longer awaiting review. Refresh the queue.',
          );
        if (submission.submittedById === args.adminUserId)
          throw new ForbiddenException(
            'Admins cannot review their own content.',
          );
        const collectionId =
          submission.legacyCollectionId ?? submission.designId;
        // A staged edit of a live design is reviewed while the design stays
        // live with its last approved text.
        const liveRevision = submission.productId
          ? null
          : readLiveRevision(submission.contentSnapshot);
        if (submission.productId) {
          const source = await tx.product.findUnique({
            where: { id: submission.productId },
            select: {
              publicationStatus: true,
              deletedAt: true,
              archivedAt: true,
            },
          });
          if (
            !source ||
            source.deletedAt ||
            source.archivedAt ||
            source.publicationStatus !== CollectionStatus.IN_REVIEW
          )
            throw new ConflictException(
              'This product was withdrawn, changed or already reviewed. Refresh the queue.',
            );
        } else {
          const source = await tx.collection.findUnique({
            where: { id: collectionId! },
            select: { status: true, deletedAt: true },
          });
          if (
            !source ||
            source.deletedAt ||
            source.status !==
              (liveRevision
                ? CollectionStatus.PUBLISHED
                : CollectionStatus.IN_REVIEW)
          )
            throw new ConflictException(
              'This design was withdrawn, changed or already reviewed. Refresh the queue.',
            );
        }
        const liveSnapshot = await this.buildReviewableSnapshot(tx, submission);
        const snapshot =
          liveRevision && liveSnapshot
            ? this.buildRevisionSnapshot(liveSnapshot, liveRevision)
            : liveSnapshot;
        if (
          submission.contentFingerprint &&
          (!snapshot ||
            fingerprintSnapshot(snapshot) !== submission.contentFingerprint)
        )
          throw new ConflictException(
            'Content changed after submission. The brand must submit the current version for review.',
          );
        if (args.action === 'approve') {
          if (submission.productId)
            await this.assertProductHasPublishableMedia(
              tx,
              submission.productId,
            );
          else
            await this.assertCollectionHasPublishableMedia(tx, collectionId!);
        }
        await (tx as any).contentSubmission.update({
          where: { id: submission.id },
          data: {
            status: nextSubmissionStatus,
            reviewedById: args.adminUserId,
            reviewedAt: now,
            reasonCode: args.reasonCode ?? null,
            reasonNote: args.reasonNote?.trim() || null,
          },
        });

        let ownerId: string | null = null;
        let targetTitle: string | null = null;
        let targetIsPrivate = false;
        let targetType = String(submission.entityType);
        let targetId =
          submission.productId ??
          submission.designId ??
          submission.legacyCollectionId ??
          submission.id;

        if (submission.productId) {
          const product = await tx.product.update({
            where: { id: submission.productId },
            data: {
              publicationStatus: nextEntityStatus,
              isActive: args.action === 'approve',
            } as any,
            select: {
              id: true,
              name: true,
              brand: { select: { ownerId: true } },
            },
          });
          targetTitle = product.name ?? null;
          ownerId = product.brand?.ownerId ?? null;
          targetType = 'Product';
          targetId = product.id;
          await (tx as any).productMedia.updateMany({
            where: { productId: product.id },
            data: {
              reviewStatus: nextMediaStatus,
              reviewReasonCode: args.reasonCode ?? null,
              reviewReason: args.reasonNote?.trim() || null,
            },
          });
        }

        if (collectionId && liveRevision) {
          // Approval writes the staged text to the live design; any other
          // decision leaves the live design, its status and media as they are.
          const select = {
            id: true,
            ownerId: true,
            title: true,
            visibility: true,
          } as const;
          const collection =
            args.action === 'approve'
              ? await tx.collection.update({
                  where: { id: collectionId },
                  data: {
                    title: liveRevision.title,
                    description: liveRevision.description,
                    ...(liveRevision.type
                      ? { type: liveRevision.type as any }
                      : {}),
                    metadataEditedAt: now,
                  },
                  select,
                })
              : await tx.collection.findUniqueOrThrow({
                  where: { id: collectionId },
                  select,
                });
          targetTitle =
            (args.action === 'approve' ? null : liveRevision.title) ??
            collection.title ??
            null;
          targetIsPrivate = collection.visibility === 'PRIVATE';
          ownerId = collection.ownerId;
          targetType = 'Collection';
          targetId = collection.id;
        } else if (collectionId) {
          const collection = await tx.collection.update({
            where: { id: collectionId },
            data: { status: nextEntityStatus } as any,
            select: { id: true, ownerId: true, title: true, visibility: true },
          });
          targetTitle = targetTitle ?? collection.title ?? null;
          targetIsPrivate = collection.visibility === 'PRIVATE';
          ownerId = collection.ownerId;
          targetType = 'Collection';
          targetId = collection.id;
          await (tx as any).collectionMedia.updateMany({
            where: { collectionId: collection.id },
            data: {
              reviewStatus: nextMediaStatus,
              reviewReasonCode: args.reasonCode ?? null,
              reviewReason: args.reasonNote?.trim() || null,
            },
          });
        }

        await (tx as any).adminAuditLog.create({
          data: {
            id: uuidv4(),
            actorUserId: args.adminUserId,
            action: 'ADMIN_CONTENT_REVIEW_ACTION',
            targetType,
            targetId,
            previousState: {
              submissionStatus: submission.status,
              targetStatus: submission.previousStatus,
            },
            newState: {
              action: args.action,
              submissionStatus: nextSubmissionStatus,
              targetStatus: liveRevision
                ? CollectionStatus.PUBLISHED
                : nextEntityStatus,
              reasonCode: args.reasonCode ?? null,
            },
            metadata: {
              submissionId: submission.id,
              reasonNote: args.reasonNote?.trim() || null,
              ...(liveRevision ? { liveRevision: true } : {}),
            },
            ipAddress: args.ipAddress ?? null,
            userAgent: args.userAgent ?? null,
          },
        });

        await this.recordBrandTrustEvent(
          {
            brandId: submission.brandId,
            actorUserId: args.adminUserId,
            eventType:
              args.action === 'approve'
                ? BrandTrustEventType.CONTENT_APPROVED
                : args.action === 'reject'
                  ? BrandTrustEventType.CONTENT_REJECTED
                  : BrandTrustEventType.CONTENT_CHANGES_REQUESTED,
            metadata: {
              submissionId: submission.id,
              reasonCode: args.reasonCode ?? null,
            },
          },
          tx,
        );

        if (ownerId) {
          if (!this.notifications)
            throw new Error('Content review notification service unavailable');
          const recipient = await tx.user.findUnique({
            where: { id: ownerId },
            select: {
              username: true,
              type: true,
              brand: { select: { name: true } },
              userProfile: { select: { firstName: true } },
            },
          });
          const recipientName =
            (recipient?.type === 'BRAND'
              ? recipient.brand?.name?.trim()
              : recipient?.userProfile?.firstName?.trim()) ||
            recipient?.username?.trim() ||
            null;
          const type =
            args.action === 'approve'
              ? NotificationType.CONTENT_REVIEW_APPROVED
              : args.action === 'reject'
                ? NotificationType.CONTENT_REVIEW_REJECTED
                : NotificationType.CONTENT_CHANGES_REQUESTED;
          await this.notifications.stageContentReviewEvents(tx, [
            {
              recipientId: ownerId,
              type,
              opts: {
                notificationId: uuidv5(
                  `content-reviewed:${submission.id}:${ownerId}`,
                  uuidv5.URL,
                ),
                payload: {
                  message: this.reviewOutcomeMessage(
                    args.action,
                    args.reasonCode,
                    targetTitle,
                    args.reasonNote,
                    recipientName,
                    targetIsPrivate,
                    String(submission.entityType ?? ''),
                  ),
                  title: targetTitle,
                  contentTitle: targetTitle,
                  submissionId: submission.id,
                  reasonCode: args.reasonCode ?? null,
                  recipientName,
                  isPrivate: Boolean(targetIsPrivate),
                  reasonLabel: args.reasonCode
                    ? (CONTENT_REVIEW_REASON_LABELS[
                        args.reasonCode as ContentReviewReasonCode
                      ] ?? null)
                    : null,
                  reasonNote: args.reasonNote?.trim() || null,
                  entityType: String(submission.entityType ?? ''),
                  ...(submission.productId
                    ? { productId: submission.productId }
                    : {}),
                  ...(collectionId
                    ? { collectionId, designId: collectionId }
                    : {}),
                  ...(submission.legacyCollectionId
                    ? { legacyCollectionId: submission.legacyCollectionId }
                    : {}),
                },
              },
            },
          ]);
        }
        return { ownerId, targetTitle };
      },
      { timeout: 15000 },
    );

    if (args.action === 'approve' && this.notifications) {
      const target = submission.productId
        ? { kind: 'PRODUCT' as const, entityId: submission.productId }
        : submission.designId
          ? { kind: 'DESIGN' as const, entityId: submission.designId }
          : null;
      if (target) {
        try {
          await dispatchFollowedBrandLaunches(this.prisma, this.notifications, new Date(), target);
        } catch (error) {
          Logger.warn('Approved launch handoff deferred to scheduled retry', error, ContentIntegrityService.name);
        }
      }
    }
    return this.getSubmission(submission.id);
  }

  async setBrandTrustOverride(args: {
    brandId: string;
    adminUserId: string;
    trustTier?: BrandTrustTier | string | null;
    reviewMode?: BrandContentReviewMode | string | null;
    reason?: string | null;
    ipAddress?: string | null;
    userAgent?: string | null;
  }) {
    if (args.reviewMode === BrandContentReviewMode.POST_REVIEW_ALLOWED) {
      throw new BadRequestException('Post-review is no longer supported.');
    }
    if (this.isAutoPublishMode(args.reviewMode)) {
      throw new BadRequestException(
        'Auto-publish is set from the brand auto-publish control, which needs its own permission.',
      );
    }
    const current = await this.prisma.brand.findUnique({
      where: { id: args.brandId },
      select: { contentReviewModeOverride: true },
    });
    if (!current) {
      throw new NotFoundException('Brand not found');
    }
    const autoPublishOn = this.isAutoPublishMode(
      current.contentReviewModeOverride,
    );
    if (autoPublishOn && args.reviewMode) {
      throw new ForbiddenException(
        'This brand has auto-publish on. Turn it off from the auto-publish control first.',
      );
    }
    const nextReviewMode = autoPublishOn
      ? current.contentReviewModeOverride
      : args.reviewMode || null;

    const brand = await this.prisma.brand.update({
      where: { id: args.brandId },
      data: {
        contentTrustTierOverride: args.trustTier || null,
        contentReviewModeOverride: nextReviewMode,
      } as any,
      select: {
        id: true,
        contentTrustTierOverride: true,
        contentReviewModeOverride: true,
      },
    });

    await (this.prisma as any).adminAuditLog.create({
      data: {
        id: uuidv4(),
        actorUserId: args.adminUserId,
        action: 'ADMIN_BRAND_TRUST_OVERRIDE',
        targetType: 'Brand',
        targetId: args.brandId,
        newState: {
          trustTier: brand.contentTrustTierOverride,
          reviewMode: brand.contentReviewModeOverride,
          reason: args.reason ?? null,
        },
        ipAddress: args.ipAddress ?? null,
        userAgent: args.userAgent ?? null,
      },
    });

    await this.recordBrandTrustEvent({
      brandId: args.brandId,
      actorUserId: args.adminUserId,
      eventType:
        args.trustTier || args.reviewMode
          ? BrandTrustEventType.TRUST_OVERRIDE_SET
          : BrandTrustEventType.TRUST_OVERRIDE_CLEARED,
      tier: (args.trustTier as BrandTrustTier) ?? null,
      reviewMode: (args.reviewMode as BrandContentReviewMode) ?? null,
      reason: args.reason ?? null,
    });

    return brand;
  }

  private isAutoPublishMode(mode: unknown): boolean {
    return mode === BrandContentReviewMode.AUTO_PUBLISH_ALLOWED;
  }

  async getBrandAutoPublish(brandId: string) {
    const brand = await this.prisma.brand.findUnique({
      where: { id: brandId },
      select: { id: true, name: true, contentReviewModeOverride: true },
    });
    if (!brand) {
      throw new NotFoundException('Brand not found');
    }
    return {
      brandId: brand.id,
      brandName: brand.name,
      enabled: this.isAutoPublishMode(brand.contentReviewModeOverride),
    };
  }

  async setBrandAutoPublish(args: {
    brandId: string;
    adminUserId: string;
    enabled: boolean;
    reason: string;
    ipAddress?: string | null;
    userAgent?: string | null;
  }) {
    const reason = args.reason?.trim();
    if (!reason) {
      throw new BadRequestException('Give a reason for changing auto-publish.');
    }
    const current = await this.prisma.brand.findUnique({
      where: { id: args.brandId },
      select: {
        id: true,
        name: true,
        contentReviewModeOverride: true,
        contentTrustTierOverride: true,
      },
    });
    if (!current) {
      throw new NotFoundException('Brand not found');
    }
    const wasEnabled = this.isAutoPublishMode(
      current.contentReviewModeOverride,
    );
    if (wasEnabled === args.enabled) {
      return {
        brandId: current.id,
        brandName: current.name,
        enabled: wasEnabled,
      };
    }

    const nextReviewMode = args.enabled
      ? BrandContentReviewMode.AUTO_PUBLISH_ALLOWED
      : null;
    await this.prisma.brand.update({
      where: { id: args.brandId },
      data: { contentReviewModeOverride: nextReviewMode } as any,
    });

    await (this.prisma as any).adminAuditLog.create({
      data: {
        id: uuidv4(),
        actorUserId: args.adminUserId,
        action: 'ADMIN_BRAND_TRUST_OVERRIDE',
        targetType: 'Brand',
        targetId: args.brandId,
        previousState: {
          autoPublish: wasEnabled,
          reviewMode: current.contentReviewModeOverride,
        },
        newState: {
          autoPublish: args.enabled,
          reviewMode: nextReviewMode,
          reason,
        },
        ipAddress: args.ipAddress ?? null,
        userAgent: args.userAgent ?? null,
      },
    });

    await this.recordBrandTrustEvent({
      brandId: args.brandId,
      actorUserId: args.adminUserId,
      eventType: args.enabled
        ? BrandTrustEventType.TRUST_OVERRIDE_SET
        : BrandTrustEventType.TRUST_OVERRIDE_CLEARED,
      tier: (current.contentTrustTierOverride as BrandTrustTier) ?? null,
      reviewMode: nextReviewMode,
      reason,
    });

    return {
      brandId: current.id,
      brandName: current.name,
      enabled: args.enabled,
    };
  }

  async recordBrandTrustEvent(
    args: {
      brandId?: string | null;
      actorUserId?: string | null;
      eventType: BrandTrustEventType;
      tier?: BrandTrustTier | null;
      reviewMode?: BrandContentReviewMode | null;
      reason?: string | null;
      metadata?: Record<string, unknown> | null;
    },
    tx?: Prisma.TransactionClient,
  ) {
    if (!args.brandId) return null;
    const client: Pick<Prisma.TransactionClient, 'brandTrustEvent'> =
      tx ?? this.prisma;
    try {
      return await client.brandTrustEvent.create({
        data: {
          id: uuidv4(),
          brandId: args.brandId,
          actorUserId: args.actorUserId ?? null,
          eventType: args.eventType,
          tier: args.tier ?? null,
          reviewMode: args.reviewMode ?? null,
          reason: args.reason ?? null,
          metadata: (args.metadata as Prisma.InputJsonValue) ?? undefined,
        },
      });
    } catch (error) {
      if (tx) throw error;
      return null;
    }
  }

  private formatUserFacingTime(date = new Date()): string {
    try {
      return new Intl.DateTimeFormat('en-NG', {
        dateStyle: 'medium',
        timeStyle: 'short',
        timeZone: 'Africa/Lagos',
      }).format(date);
    } catch {
      return date.toISOString();
    }
  }

  private async resolveContentTitleForNotification(
    payload: Record<string, unknown>,
  ): Promise<string | null> {
    const fromPayload =
      (typeof payload.title === 'string' && payload.title.trim()) ||
      (typeof payload.contentTitle === 'string' &&
        payload.contentTitle.trim()) ||
      (typeof payload.productName === 'string' && payload.productName.trim()) ||
      (typeof payload.collectionTitle === 'string' &&
        payload.collectionTitle.trim()) ||
      null;
    if (fromPayload) return fromPayload;

    try {
      const collectionId =
        (payload.collectionId as string | undefined) ??
        (payload.legacyCollectionId as string | undefined);
      if (collectionId) {
        const row = await this.prisma.collection.findUnique({
          where: { id: collectionId },
          select: { title: true },
        });
        if (row?.title?.trim()) return row.title.trim();
      }
      const productId = payload.productId as string | undefined;
      if (productId) {
        const row = await this.prisma.product.findUnique({
          where: { id: productId },
          select: { name: true },
        });
        if (row?.name?.trim()) return row.name.trim();
      }
      const designId = payload.designId as string | undefined;
      if (designId) {
        const legacy = await this.prisma.collection.findUnique({
          where: { id: designId },
          select: { title: true },
        });
        if (legacy?.title?.trim()) return legacy.title.trim();
      }
    } catch {
      // Title is a nice-to-have; never block the notification on it.
    }
    return null;
  }

  async notifyContentSubmitted(
    ownerId: string,
    payload: Record<string, unknown>,
    deferredEvents?: NotificationEvent[],
    tx?: Prisma.TransactionClient,
  ) {
    const title = await this.resolveContentTitleForNotification(payload);
    const when = this.formatUserFacingTime();
    const message = contentReviewInboxMessage('CONTENT_SUBMITTED_FOR_REVIEW', {
      title,
      entityType: String(payload.entityType ?? payload.contentType ?? ''),
      when,
    });
    if (deferredEvents || tx) {
      const event: NotificationEvent = {
        recipientId: ownerId,
        type: NotificationType.CONTENT_SUBMITTED_FOR_REVIEW,
        opts: {
          notificationId: uuidv5(
            `content-submitted:${String(payload.submissionId)}:${ownerId}`,
            uuidv5.URL,
          ),
          payload: { ...payload, title, contentTitle: title, message },
        },
      };
      if (deferredEvents) deferredEvents.push(event);
      else {
        if (!this.notifications)
          throw new Error('Content review notification service unavailable');
        await this.notifications.stageContentReviewEvents(tx!, [event]);
      }
      return;
    }
    await this.notifyContentReviewOutcome(ownerId, {
      type: NotificationType.CONTENT_SUBMITTED_FOR_REVIEW,
      ...payload,
      title,
      contentTitle: title,
      message,
    });
  }

  async flushContentSubmittedNotifications(events: NotificationEvent[]) {
    if (!events.length) return;
    if (!this.notifications)
      throw new Error('Content review notification service unavailable');
    const pending = events.splice(0);
    let results: Awaited<ReturnType<NotificationsService['createEvents']>>;
    try {
      results = await this.notifications.createEvents(pending);
    } catch (error) {
      events.push(...pending);
      for (const event of pending)
        this.emitIntegrityAlert('content_review_notification_failed', {
          ownerId: event.recipientId,
          notificationType: event.type,
          submissionId: event.opts?.payload?.submissionId,
        });
      throw error;
    }
    const failed = pending.filter(
      (_, index) => results[index]?.status !== 'fulfilled',
    );
    if (!failed.length) return;
    events.push(...failed);
    for (const event of failed)
      this.emitIntegrityAlert('content_review_notification_failed', {
        ownerId: event.recipientId,
        notificationType: event.type,
        submissionId: event.opts?.payload?.submissionId,
      });
    throw new Error('Content review notification handoff incomplete');
  }
  private async notifyContentReviewOutcome(
    ownerId: string,
    payload: {
      type: NotificationType;
      message: string;
      submissionId?: string;
      reasonCode?: string | null;
      [key: string]: unknown;
    },
  ) {
    if (!this.notifications) return;
    try {
      const { type, ...rest } = payload;
      await this.notifications.create(ownerId, type, {
        payload: rest,
      });
    } catch {
      this.emitIntegrityAlert('content_review_notification_failed', {
        ownerId,
        notificationType: payload.type,
        submissionId: payload.submissionId,
      });
    }
  }

  private reviewOutcomeMessage(
    action: 'approve' | 'reject' | 'request_changes',
    reasonCode?: ContentReviewReasonCode | string | null,
    title?: string | null,
    reasonNote?: string | null,
    recipientName?: string | null,
    isPrivate = false,
    entityType?: string | null,
  ) {
    const event =
      action === 'approve'
        ? 'CONTENT_REVIEW_APPROVED'
        : action === 'reject'
          ? 'CONTENT_REVIEW_REJECTED'
          : 'CONTENT_CHANGES_REQUESTED';
    return contentReviewInboxMessage(event, {
      title,
      entityType,
      recipientName,
      isPrivate,
      reasonLabel: reasonCode
        ? (CONTENT_REVIEW_REASON_LABELS[reasonCode as ContentReviewReasonCode] ??
          null)
        : null,
      reasonNote,
      when: this.formatUserFacingTime(),
    });
  }

  emitIntegrityAlert(event: string, metadata: Record<string, unknown>) {
    this.monitoring?.emitAlert({
      category: 'SYSTEM',
      severity: 'warning',
      event,
      message: event,
      actorId:
        typeof metadata.actorId === 'string' ? metadata.actorId : undefined,
      entityType:
        typeof metadata.entityType === 'string'
          ? metadata.entityType
          : undefined,
      entityId:
        typeof metadata.entityId === 'string' ? metadata.entityId : undefined,
      metadata,
    });
  }
}
