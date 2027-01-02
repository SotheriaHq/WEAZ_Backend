import { assertStoreCustomOrderCapability } from 'src/store/store-custom-order-capabilities';
import {
  eligibleProductWhere,
  eligibleStoreCollectionWhere,
  blocksStoreCollectionPublication,
  storeCollectionPublicationProjection,
  isEligibleProduct,
  isProductReadyForDraftCollection,
  usableProductImage,
  isPublicStoreCollectionMembership,
  PRODUCT_ELIGIBILITY_FIELDS,
  PRODUCT_ELIGIBILITY_BRAND_FIELDS,
} from 'src/market/eligibility/market-eligibility';
import { lockForTransaction } from 'src/common/transaction-lock.util';
import { ownerInGoodStandingWhere } from 'src/brands/permissions/owner-standing';
import { isBrandStoreVerified } from 'src/brand-verification/verification-truth.util';
import { draftListPage, draftListCursor, type DraftListOptions } from './draft-list-query';
import { canViewContent, canViewStoreContent } from 'src/common/content-audience';
import { rememberReadResource, type AuthorizedDisplayFile } from 'src/auth/access/read-resource-context';
import {
  BULK_IMPORT_BATCH_SIZE,
  claimBulkImport,
  renewBulkImport,
  lockBulkImportCheckpoint,
  finishBulkImport,
} from './bulk-import-query';
import {
  deleteDetachedContentFiles,
  deleteOwnedFile,
} from '../upload/file-deletion-query';
import { lockContentReviewTarget } from '../content-integrity/content-review-lock';
import { assertMediaAdditionAllowed } from '../content-integrity/published-media-policy';
import { applyCategoryDecisionPage } from './category-moderation-query';
import {
  resolveDesignTaxonomy,
  type DesignTaxonomyState,
} from '../designs/design-taxonomy';
import type { NotificationEvent } from '../notifications/notification-batch-query';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { refreshCollectionPriceRanges } from '../store/collection-price-range.util';
import { attachFinalizedMedia } from './finalized-media-query';
import { assertDesignManifestAuthority, assertDesignManifestInitialization, assertEmptyDraftMetadataState, isEmptyDraftMetadataManifest, reconcileDesignMediaManifest, validateDesignManifestShape } from './design-media-manifest';
import { DesignMediaEditDto } from './dto/create-collection.dto';
import { assertBrandPermissionInTransaction } from '../brands/permissions/brand-permission-tx';
import {
  clearUploadIncomplete,
  designSizingFields,
  DRAFT_REASON_UPLOAD_INCOMPLETE,
} from './design-sizing';
import {
  lockMembershipProducts,
  readProductMemberships,
  synchronizePrimaryMemberships,
} from './collection-membership-query';
import {
  assertStoreCollectionProductsPublished,
  storeCollectionPublicationConflict,
} from './store-collection-publication';
import { privateCollectionCountsForOwners } from './collection-counts.util';
import { retryDatabaseTransaction } from 'src/common/transaction-retry.util';
import {
  Injectable,
  BadRequestException,
  NotFoundException,
  ForbiddenException,
  ConflictException,
  GoneException,
  Optional,
  InternalServerErrorException,
  ServiceUnavailableException,
  Logger,
  Inject,
  forwardRef,
} from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectQueue } from '@nestjs/bullmq';
import type { Queue } from 'bullmq';
import { PrismaService } from 'src/prisma/prisma.service';
import { SystemConfigService } from 'src/admin/system-config/system-config.service';
import { v4 as uuidv4, validate as isUuid } from 'uuid';
import {
  ReactionType,
  UserType,
  Prisma,
  ContentTarget,
  CustomOrderSourceType,
  NotificationType,
  CollectionStatus,
  CollectionVisibility,
  CollectionType,
  ContentEntityType,
  ContentSubmissionStatus,
  MessageConversationType,
  MessageContextType,
  MessageKind,
  MessageParticipantRole,
  PatchStatus,
  PatchMode,
  OrderStatus,
} from '@prisma/client';
import { NotificationsService } from 'src/notifications/notifications.service';
import { AnalyticsService } from 'src/analytics/analytics.service';
import {
  CreateCollectionDto,
  DESIGN_MAX_MEDIA_COUNT,
  DESIGN_REQUIRED_MEDIA_COUNT,
  FileSpecDto,
  FinalizeCollectionDto,
} from './dto/create-collection.dto';
import { HelperService } from './helper/Helper.service';
import { ViewCountingService } from '../view-counting/view-counting.service';
import type { ViewRequestContext } from '../view-counting/request-context';
import {
  createFeedSeed,
  encodeMixCursor,
  parseMixCursor,
  rankFeedRows,
} from './feed-ranking.util';
import { UploadService } from 'src/upload/upload.service';
import type { PublicBrandLogoAsset } from 'src/upload/public-brand-logo';
import { StoreService } from 'src/store/store.service';
import { CreateProductDto } from 'src/store/dto/create-product.dto';
import { validateProductCommercialInput } from 'src/store/product-commercial-input';
import * as crypto from 'crypto';
import { sanitizeTags } from 'src/common/utils/tag-validator';
import { UpdateCollectionDto } from './dto/update-collection.dto';
import { COLLECTION_INVITE_MAX_TTL_SECONDS } from './dto/collection-request-input.dto';
import { parse } from 'csv-parse/sync';
import { SystemTagsService } from 'src/tags/system-tags.service';
import { TagIndexService } from 'src/tags/tag-index.service';
import { NotificationsQueueService } from 'src/queue/notifications.queue.service';
import {
  BULK_UPLOAD_QUEUE,
  BULK_UPLOAD_PROCESS_JOB,
  BULK_UPLOAD_RETRY_JOB,
} from 'src/queue/queue.constants';
import { TAG_ENTITY_TYPE } from 'src/tags/tag-entity-type';
import { CategoriesService } from 'src/categories/categories.service';
import { BrandAccessService } from 'src/brands/brand-access.service';
import {
  BRAND_PERMISSIONS,
  BrandPermissionCode,
} from 'src/brands/permissions/brand-permissions';
import {
  publicUserProfileSelect,
  resolveProfileImage,
  resolveRequiredProfileField,
} from 'src/common/user-profile-source.helper';
import {
  publicBrandProfileSelect,
  resolveRequiredBrandField,
  toPublicBrandProfile,
} from 'src/common/brand-profile-source.helper';
import { ContentIntegrityService } from 'src/content-integrity/content-integrity.service';
import { SearchCoreService } from 'src/search/core/search-core.service';

import { RunwayDiscoveryService, type DiscoveryRequest } from './runway-discovery.service';
import { DISCOVERY_POLICY } from './runway-discovery-ranking';
import { RunwayFeedService } from './runway-feed.service';
import { RUNWAY_KEYS } from './runway-ranking.util';
import {
  LiveDesignRevision,
  readLiveRevision,
} from 'src/content-integrity/live-design-revision';

type CollectionScope = 'design' | 'store' | 'all';

export type RunwayExhaustedReason =
  | 'NONE'
  | 'NO_MORE_MATCHES'
  | 'EMPTY_QUERY'
  | 'ANCHOR_NOT_VISIBLE'
  | 'INVALID_CURSOR';

type RunwayAnchorStatus = 'NONE' | 'INCLUDED' | 'NOT_VISIBLE';

export interface RunwayPinnedFeedResult {
  feedMode: 'searchPinned';
  query: string;
  items: any[];
  nextCursor: string | null;
  hasMore: boolean;
  anchorIncluded: boolean;
  exhaustedReason: RunwayExhaustedReason;
  searchContext: {
    normalizedQuery: string;
    matchedTokens: string[];
    anchorDesignId: string | null;
    anchorStatus: RunwayAnchorStatus;
  };
  routeHints: {
    defaultFeedAvailable: boolean;
    broadenAvailable: boolean;
  };
}
type CollectionDomainValue = 'DESIGN' | 'STORE';
type CatalogFilterEntityType =
  | 'COLLECTION'
  | 'STORE_COLLECTION'
  | 'DESIGN'
  | 'PRODUCT';
type FeedMediaAssetDto = {
  id: string;
  fileId: string | null;
  type: 'IMAGE' | 'VIDEO';
  displayUrl: string;
  thumbnailUrl: string | null;
  previewUrl: string | null;
  blurHash: string | null;
  dominantColor: string | null;
  width: number | null;
  height: number | null;
  aspectRatio: number | null;
  status: 'READY';
  orderIndex: number;
};

const RESUBMITTABLE_COLLECTION_STATUSES = new Set<CollectionStatus>([
  CollectionStatus.CHANGES_REQUESTED,
  CollectionStatus.REJECTED,
  CollectionStatus.FAILED,
  CollectionStatus.IN_REVIEW,
]);

function describeCollectionStatus(status: CollectionStatus): string {
  switch (status) {
    case CollectionStatus.ARCHIVED:
      return 'archived';
    case CollectionStatus.REMOVED:
      return 'removed';
    case CollectionStatus.PROCESSING:
      return 'still processing its media';
    default:
      return String(status).toLowerCase().replace(/_/g, ' ');
  }
}

@Injectable()
export class CollectionsService {
  private readonly logger = new Logger(CollectionsService.name);
  private readonly defaultCollectionScope: CollectionScope = 'all';

  constructor(
    private readonly prisma: PrismaService,
    private readonly helperservice: HelperService,
    private readonly viewCounting: ViewCountingService,
    private readonly uploadService: UploadService,
    @Inject(forwardRef(() => StoreService))
    private readonly storeService: StoreService,
    private readonly analytics?: AnalyticsService,
    private readonly notifications?: NotificationsService,
    private readonly systemTags?: SystemTagsService,
    private readonly tagIndex?: TagIndexService,
    @Optional()
    private readonly categoriesService?: CategoriesService,
    private readonly notificationsQueue?: NotificationsQueueService,
    @InjectQueue(BULK_UPLOAD_QUEUE) private readonly bulkUploadQueue?: Queue,
    private readonly systemConfigService?: SystemConfigService,
    @Optional()
    private readonly brandAccessService?: BrandAccessService,
    @Optional()
    private readonly contentIntegrity?: ContentIntegrityService,
    @Optional() searchCore?: SearchCoreService,
    @Optional() private readonly runwayFeed?: RunwayFeedService,
    @Optional() private readonly runwayDiscovery?: RunwayDiscoveryService,
  ) {
    this.searchCore = searchCore ?? new SearchCoreService();
  }

  private readonly searchCore: SearchCoreService;

  private mapCollectionOwner(owner: any) {
    if (!owner) return null;
    const profileImage = resolveProfileImage(owner);
    return {
      id: owner.id,
      username: owner.username,
      firstName: resolveRequiredProfileField(owner, 'firstName'),
      lastName: resolveRequiredProfileField(owner, 'lastName'),
      brandFullName: resolveRequiredBrandField(owner, 'brandFullName') || null,
      profileImage: owner.brand?.logo ?? profileImage.url,
      profileImageId: profileImage.fileId,
      profileImageFile: profileImage.file,
      brand: toPublicBrandProfile(owner.brand),
      acceptsOrders: owner.brand?.verificationStatus
        ? isBrandStoreVerified(owner.brand.verificationStatus)
        : undefined,
    };
  }

  private isCollectionBrandOwner(owner: any): boolean {
    return Boolean(owner?.brand || owner?.type === 'BRAND');
  }

  private mapPublicCollectionOwner(owner: any) {
    const display = this.mapCollectionOwner(owner);
    if (!display || !this.isCollectionBrandOwner(owner)) return display;
    return {
      ...display,
      username: owner.userProfile?.showUsername === true ? display.username : null,
      firstName: '',
      lastName: '',
      isBrand: true,
      brandFullName: owner.brand?.name?.trim() || 'Brand',
      brandLogo: owner.brand?.logo?.trim() || null,
      profileImage: owner.brand?.logo?.trim() || null,
      profileImageId: null,
      profileImageFile: null,
      brand: display.brand && owner.userProfile?.showLocation !== true
        ? { ...display.brand, country: null, state: null, city: null }
        : display.brand,
    };
  }

  private selectPublicCollectionOwnerDisplay() {
    return {
      ...this.selectCollectionOwnerDisplay(),
      userProfile: { select: { ...publicUserProfileSelect, showUsername: true, showLocation: true } },
    } as const;
  }

  private selectCollectionOwnerDisplay() {
    return {
      id: true,
      username: true,
      type: true,
      userProfile: { select: publicUserProfileSelect },
      brand: { select: publicBrandProfileSelect },
    } as const;
  }

  private readonly maxProductsPerCollection = Math.max(
    1,
    parseInt(process.env.MAX_PRODUCTS_PER_COLLECTION || '5', 10),
  );
  private readonly collectionDeleteWindowMs = 30 * 24 * 60 * 60 * 1000;

  async assertDesignCreationAllowed(userId: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        type: true,
        isEmailVerified: true,
      },
    });

    if (!user) {
      throw new ForbiddenException('Only brands can create designs');
    }

    if (!user.isEmailVerified) {
      throw new ForbiddenException(
        'Verify your email before creating designs.',
      );
    }

    if (this.brandAccessService) {
      const context =
        await this.brandAccessService.getPrimaryBrandContext(userId);
      if (context.activeBrandId) {
        await this.brandAccessService.assertCanManageCatalog(
          userId,
          context.activeBrandId,
          BRAND_PERMISSIONS.CATALOG_WRITE,
        );
        return user;
      }
    }

    if (user.type !== UserType.BRAND) {
      throw new ForbiddenException('Only brands can create designs');
    }

    return user;
  }

  private async resolveCatalogOwnerContext(actorUserId: string): Promise<{
    actorUserId: string;
    ownerId: string;
    brandId: string;
  }> {
    const user = await this.prisma.user.findUnique({
      where: { id: actorUserId },
      select: { id: true, type: true, isEmailVerified: true },
    });

    if (!user) {
      throw new ForbiddenException('Only brands can create collections');
    }

    if (!user.isEmailVerified) {
      throw new ForbiddenException(
        'Verify your email before creating designs.',
      );
    }

    if (this.brandAccessService) {
      const context =
        await this.brandAccessService.getPrimaryBrandContext(actorUserId);
      if (context.activeBrandId) {
        await this.brandAccessService.assertCanManageCatalog(
          actorUserId,
          context.activeBrandId,
          BRAND_PERMISSIONS.CATALOG_WRITE,
        );
        const brand = await this.prisma.brand.findUnique({
          where: { id: context.activeBrandId },
          select: { id: true, ownerId: true },
        });
        if (brand) {
          return {
            actorUserId,
            ownerId: brand.ownerId,
            brandId: brand.id,
          };
        }
      }
    }

    if (user.type !== UserType.BRAND) {
      throw new ForbiddenException('Only brands can create collections');
    }

    const brand = await this.prisma.brand.findUnique({
      where: { ownerId: actorUserId },
      select: { id: true, ownerId: true },
    });
    if (!brand) {
      throw new ForbiddenException('Only brands can create collections');
    }

    return { actorUserId, ownerId: brand.ownerId, brandId: brand.id };
  }

  private async assertActorCanManageLegacyOwnerCatalog(
    actorUserId: string,
    legacyOwnerId: string,
    permission: BrandPermissionCode = BRAND_PERMISSIONS.CATALOG_WRITE,
  ) {
    if (legacyOwnerId === actorUserId) {
      return;
    }

    if (!this.brandAccessService) {
      throw new ForbiddenException('Not owner');
    }

    const brandId =
      await this.brandAccessService.resolveBrandIdFromBrandOrOwnerId(
        legacyOwnerId,
      );
    await this.brandAccessService.assertCanManageCatalog(
      actorUserId,
      brandId,
      permission,
    );
  }

  private normalizeMeasurementKeys(raw?: string[] | null): string[] {
    if (!Array.isArray(raw)) return [];
    return Array.from(
      new Set(
        raw
          .map((key) => (typeof key === 'string' ? key.trim() : ''))
          .filter((key) => key.length > 0)
          .map((key) => key.toUpperCase()),
      ),
    );
  }

  private normalizeFilterValueIds(raw?: string[] | null): string[] {
    if (!Array.isArray(raw)) return [];
    const unique = Array.from(
      new Set(
        raw
          .map((value) => (typeof value === 'string' ? value.trim() : ''))
          .filter((value) => value.length > 0),
      ),
    );
    return unique;
  }

  private async assertDesignCustomOrderPublishReady(
    sourceId: string,
    ownerId: string,
    tx?: Prisma.TransactionClient,
  ) {
    const prismaClient = tx ?? this.prisma;
    const activeConfiguration =
      await prismaClient.customOrderConfiguration.findFirst({
        where: {
          sourceType: CustomOrderSourceType.DESIGN,
          sourceId,
          isActive: true,
          brand: { ownerId },
        },
        select: { id: true, brand: { select: { policy: { select: { shippingRules: true } } } } },
      });

    if (!activeConfiguration) {
      throw new BadRequestException(
        'Finish the custom-order setup for this design before publishing.',
      );
    }
    assertStoreCustomOrderCapability(activeConfiguration.brand?.policy?.shippingRules);
  }

  private async collectStoreCollectionFilterValueIds(
    collectionId: string,
    client: Prisma.TransactionClient = this.prisma,
  ): Promise<string[]> {
    const links = await client.storeCollectionProduct.findMany({
      where: { collectionId },
      select: { productId: true },
    });
    const productIds = Array.from(
      new Set(links.map((link) => link.productId).filter(Boolean)),
    );
    if (productIds.length === 0) return [];

    const rows = await client.entityFilter.findMany({
      where: {
        entityType: 'PRODUCT',
        entityId: { in: productIds },
      },
      select: { filterValueId: true },
    });

    return Array.from(new Set(rows.map((row) => row.filterValueId)));
  }

  private async getEntityFilterValueIds(
    entityType: CatalogFilterEntityType,
    entityId: string,
  ): Promise<string[]> {
    const rows = await this.prisma.entityFilter.findMany({
      where: { entityType, entityId },
      select: { filterValueId: true },
    });
    return Array.from(new Set(rows.map((row) => row.filterValueId)));
  }

  private async assertStructuredFiltersForPublish(
    entityType: CatalogFilterEntityType,
    entityId: string,
    providedFilterValueIds?: string[] | null,
  ): Promise<string[]> {
    if (!this.categoriesService) {
      throw new BadRequestException('Add at least one style detail.');
    }
    const filterValueIds = Array.isArray(providedFilterValueIds)
      ? this.normalizeFilterValueIds(providedFilterValueIds)
      : await this.getEntityFilterValueIds(entityType, entityId);
    const validFilterValueIds =
      await this.categoriesService.validateEntityFilterValues(
        entityType,
        filterValueIds,
      );
    if (validFilterValueIds.length === 0) {
      throw new BadRequestException('Add at least one style detail.');
    }
    return validFilterValueIds;
  }

  private assertAudienceForPublish(type?: CollectionType | string | null) {
    const normalizedType = String(type ?? '').toUpperCase();
    if (!['MALE', 'FEMALE', 'EVERYBODY'].includes(normalizedType)) {
      throw new BadRequestException('Choose who this item is for.');
    }
  }

  private async syncStoreCollectionFiltersFromProducts(collectionId: string, tx?: Prisma.TransactionClient) {
    if (!this.categoriesService) return;
    const productFilterValueIds =
      await this.collectStoreCollectionFilterValueIds(collectionId, tx);
    await this.categoriesService.setEntityFilters(
      'STORE_COLLECTION',
      collectionId,
      this.normalizeFilterValueIds(productFilterValueIds),
      tx,
    );
  }

  private async deriveMembershipClassification(tx: Prisma.TransactionClient, collectionId: string, preserveClassification: boolean) {
    if (preserveClassification) return;
    try {
      await this.syncStoreCollectionFiltersFromProducts(collectionId, tx);
    } catch (error) {
      if (!(error instanceof BadRequestException)) throw error;
    }
  }

  private normalizeCollectionScope(scope?: string): CollectionScope {
    if (scope === 'store') return 'store';
    if (scope === 'all') return 'all';
    return 'design';
  }

  private static readonly DRAFT_UPDATE_WINDOW_MS = 24 * 60 * 60 * 1000;
  private static readonly DRAFT_UPDATES_PER_WINDOW = 5;

  private assertDraftUpdateRateLimit(existing: {
    draftUpdatesInWindow?: number | null;
    draftUpdateWindowStart?: Date | null;
  }) {
    const now = Date.now();
    const windowStart = existing.draftUpdateWindowStart
      ? new Date(existing.draftUpdateWindowStart).getTime()
      : 0;
    const inWindow =
      windowStart > 0 &&
      now - windowStart < CollectionsService.DRAFT_UPDATE_WINDOW_MS;
    const updatesUsed = inWindow ? (existing.draftUpdatesInWindow ?? 0) : 0;
    if (updatesUsed >= CollectionsService.DRAFT_UPDATES_PER_WINDOW) {
      const nextEditDate = new Date(
        windowStart + CollectionsService.DRAFT_UPDATE_WINDOW_MS,
      );
      throw new BadRequestException(
        `Draft can only be updated ${CollectionsService.DRAFT_UPDATES_PER_WINDOW} times every 24 hours. Next edit available on ${nextEditDate.toLocaleString('en-US', { year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}.`,
      );
    }
  }

  private nextDraftUpdateRateLimitFields(existing: {
    draftUpdatesInWindow?: number | null;
    draftUpdateWindowStart?: Date | null;
  }) {
    const now = new Date();
    const windowStart = existing.draftUpdateWindowStart
      ? new Date(existing.draftUpdateWindowStart)
      : null;
    const inWindow =
      windowStart &&
      now.getTime() - windowStart.getTime() <
        CollectionsService.DRAFT_UPDATE_WINDOW_MS;
    if (!inWindow) {
      return {
        draftUpdateWindowStart: now,
        draftUpdatesInWindow: 1,
      };
    }
    return {
      draftUpdateWindowStart: windowStart,
      draftUpdatesInWindow: (existing.draftUpdatesInWindow ?? 0) + 1,
    };
  }

  private async enforceDraftSessionLock(
    collectionId: string,
    ownerId: string,
    draftSessionToken?: string,
  ) {
    const now = new Date();
    const activeSession = await this.prisma.collectionDraftSession.findFirst({
      where: {
        collectionId,
        ownerId,
        isActive: true,
        expiresAt: { gt: now },
      },
      orderBy: { lastHeartbeatAt: 'desc' },
      select: {
        id: true,
        sessionToken: true,
        deviceName: true,
        deviceType: true,
        startedAt: true,
        lastHeartbeatAt: true,
      },
    });

    if (!activeSession) return;

    const staleAfterMinutes = Math.max(
      1,
      parseInt(process.env.DRAFT_SESSION_STALE_MINUTES || '3', 10),
    );
    if (
      now.getTime() - new Date(activeSession.lastHeartbeatAt).getTime() >
      staleAfterMinutes * 60 * 1000
    ) {
      return;
    }

    if (!draftSessionToken) {
      throw new ConflictException({
        code: 'DRAFT_SESSION_REQUIRED',
        message:
          'An active draft editing session exists. Provide draftSessionToken to continue.',
        conflictDetails: {
          deviceName: activeSession.deviceName ?? 'Unknown device',
          deviceType: (activeSession.deviceType as any) ?? 'desktop',
          startedAt: activeSession.startedAt.toISOString(),
          userId: ownerId,
        },
      } as any);
    }

    if (activeSession.sessionToken !== draftSessionToken) {
      throw new ConflictException({
        code: 'DRAFT_SESSION_CONFLICT',
        message: 'Another active draft session currently holds the lock.',
        conflictDetails: {
          deviceName: activeSession.deviceName ?? 'Unknown device',
          deviceType: (activeSession.deviceType as any) ?? 'desktop',
          startedAt: activeSession.startedAt.toISOString(),
          userId: ownerId,
        },
      } as any);
    }

    const ttlMinutes = Math.max(
      5,
      parseInt(process.env.DRAFT_SESSION_TTL_MINUTES || '30', 10),
    );
    const nextExpiresAt = new Date(now.getTime() + ttlMinutes * 60 * 1000);
    await this.prisma.collectionDraftSession.update({
      where: { id: activeSession.id },
      data: { lastHeartbeatAt: now, expiresAt: nextExpiresAt },
    });
  }

  private async holdsActiveDraftSession(
    collectionId: string,
    ownerId: string,
    draftSessionToken?: string,
  ): Promise<boolean> {
    if (!draftSessionToken) return false;
    const session = await this.prisma.collectionDraftSession.findFirst({
      where: {
        collectionId,
        ownerId,
        sessionToken: draftSessionToken,
        isActive: true,
        expiresAt: { gt: new Date() },
      },
      select: { id: true },
    });
    return Boolean(session);
  }

  private async assertDraftVersionUnchanged(params: {
    collectionId: string;
    ownerId: string;
    clientVersion?: number | null;
    serverVersion?: number | null;
    draftSessionToken?: string;
  }): Promise<void> {
    const { clientVersion, serverVersion } = params;
    if (typeof clientVersion !== 'number') return;
    if (clientVersion === serverVersion) return;

    if (
      await this.holdsActiveDraftSession(
        params.collectionId,
        params.ownerId,
        params.draftSessionToken,
      )
    ) {
      return;
    }

    throw new ConflictException({
      code: 'DRAFT_VERSION_CONFLICT',
      message: 'Draft was modified by another session.',
      serverVersion,
    } as any);
  }

  private scopeToDomain(scope: CollectionScope): CollectionDomainValue | null {
    if (scope === 'design') return 'DESIGN';
    if (scope === 'store') return 'STORE';
    return null;
  }

  private resolveCoverMedia<T extends { id: string }>(
    medias: T[] | null | undefined,
    coverMediaId?: string | null,
  ): T | null {
    if (!Array.isArray(medias) || medias.length === 0) return null;
    if (coverMediaId) {
      const cover = medias.find((media) => media.id === coverMediaId);
      if (cover) return cover;
    }
    return medias[0] ?? null;
  }

  private toCoverOnlyMediaList<T extends { id: string }>(
    medias: T[] | null | undefined,
    coverMediaId?: string | null,
  ): T[] {
    const cover = this.resolveCoverMedia(medias, coverMediaId);
    return cover ? [cover] : [];
  }

  private async assertActiveCategory(categoryId: string) {
    const category = await this.prisma.collectionCategory.findUnique({
      where: { id: categoryId },
      select: { id: true, isActive: true },
    });
    if (!category) throw new NotFoundException('Category not found');
    if (!category.isActive) {
      throw new BadRequestException('This category is not active');
    }
    return category;
  }

  private assertValidPriceRange(
    min: number | null | undefined,
    max: number | null | undefined,
  ): void {
    if (
      typeof min === 'number' &&
      Number.isFinite(min) &&
      typeof max === 'number' &&
      Number.isFinite(max) &&
      min > max
    ) {
      throw new BadRequestException({
        message: 'Minimum price cannot exceed maximum price',
        field: 'maxPrice',
        code: 'PRICE_RANGE_INVALID',
      });
    }
  }


  // Explicit manifest finalization replaces the editor's old PATCH+finalize pair.
  // Preserve that PATCH's omitted/null/zero semantics, but validate and write
  // only against the current locked design in the single manifest transaction.
  private resolveDesignManifestPrices(
    metadata: FinalizeCollectionDto['collectionMetadata'],
    current: { minPrice: number | null; maxPrice: number | null },
  ): { minPrice: number | null; maxPrice: number | null } {
    // DesignMetadataDto already validates these fields and the design adapter
    // forwards them. Do not broaden the generic collection-finalize DTO.
    const submitted = (metadata ?? {}) as { minPrice?: unknown; maxPrice?: unknown };
    const value = (field: 'minPrice' | 'maxPrice') => {
      const proposed = submitted[field];
      if (proposed === undefined) return current[field];
      if (proposed === null) return null;
      if (typeof proposed !== 'number' || !Number.isFinite(proposed) || proposed < 0) {
        throw new BadRequestException({ message: 'Price must be a non-negative number or null', field, code: 'PRICE_RANGE_INVALID' });
      }
      return proposed;
    };
    const minPrice = value('minPrice');
    const maxPrice = value('maxPrice');
    this.assertValidPriceRange(minPrice,maxPrice);
    return { minPrice,maxPrice };
  }

  private isReadyFeedFile(file: any): boolean {
    if (!file) return false;
    if (file.originalDeletedAt) return false;
    if (file.processingStatus && file.processingStatus !== 'READY')
      return false;
    return typeof file.s3Url === 'string' && file.s3Url.trim().length > 0;
  }

  private isVideoFileType(fileType?: string | null): boolean {
    return String(fileType ?? '')
      .toUpperCase()
      .includes('VIDEO');
  }

  private summarizeDisplayUrl(value?: string | null) {
    const url = typeof value === 'string' ? value.trim() : '';
    if (!url) {
      return {
        displayHost: null,
        pathPrefix: null,
        isS3: false,
        isSigned: false,
        hasDisplayUrl: false,
      };
    }
    try {
      const parsed = new URL(url);
      const isSigned = Boolean(
        parsed.searchParams.get('X-Amz-Signature') ||
          parsed.searchParams.get('Signature') ||
          parsed.searchParams.get('Expires') ||
          parsed.searchParams.get('token'),
      );
      return {
        displayHost: parsed.hostname,
        pathPrefix: parsed.pathname.split('/').slice(0, 3).join('/'),
        isS3:
          parsed.hostname.includes('amazonaws.com') ||
          parsed.hostname.includes('.s3.'),
        isSigned,
        hasDisplayUrl: true,
      };
    } catch {
      return {
        displayHost: 'invalid-url',
        pathPrefix: null,
        isS3: false,
        isSigned: false,
        hasDisplayUrl: true,
      };
    }
  }

  private async getPreferredVariantUrl(
    file: any,
    kinds: string[],
  ): Promise<string | null> {
    const variants = Array.isArray(file?.variants) ? file.variants : [];
    for (const kind of kinds) {
      const match =
        variants.find(
          (variant: any) =>
            String(variant?.variantKind ?? '').toUpperCase() === kind &&
            String(variant?.format ?? '').toUpperCase() === 'WEBP',
        ) ??
        variants.find(
          (variant: any) =>
            String(variant?.variantKind ?? '').toUpperCase() === kind,
        );
      if (
        match &&
        ((typeof match?.s3Key === 'string' && match.s3Key.trim().length > 0) ||
          (typeof match?.s3Url === 'string' && match.s3Url.trim().length > 0))
      ) {
        return (
          this.uploadService.getPublicDisplayUrl(match) ??
          (typeof (this.uploadService as any).getTemporarySignedDisplayUrl ===
          'function'
            ? await (this.uploadService as any).getTemporarySignedDisplayUrl(
                match,
              )
            : null)
        );
      }
    }
    return null;
  }

  private async buildFeedMediaAsset(args: {
    id: string | null | undefined;
    file: any;
    mediaType?: string | null;
    orderIndex?: number | null;
  }): Promise<FeedMediaAssetDto | null> {
    const file = args.file;
    if (!this.isReadyFeedFile(file)) {
      this.logger.debug(
        `[feed-contract] media excluded not-ready-or-deleted fileId=${file?.id ?? 'unknown'} status=${file?.processingStatus ?? 'unknown'}`,
      );
      return null;
    }

    const displayUrl =
      (await this.getPreferredVariantUrl(file, ['DETAIL', 'ZOOM', 'CARD'])) ??
      this.uploadService.getPublicDisplayUrl(file) ??
      (typeof (this.uploadService as any).getTemporarySignedDisplayUrl ===
      'function'
        ? await (this.uploadService as any).getTemporarySignedDisplayUrl(file)
        : null);
    if (!displayUrl) {
      this.logger.debug(
        `[feed-contract] media excluded missing-display-url fileId=${file?.id ?? 'unknown'}`,
      );
      return null;
    }

    const width =
      typeof file.width === 'number' && Number.isFinite(file.width)
        ? file.width
        : null;
    const height =
      typeof file.height === 'number' && Number.isFinite(file.height)
        ? file.height
        : null;
    const aspectRatio =
      width && height && width > 0 && height > 0 ? width / height : null;

    return {
      id: String(args.id ?? file.id),
      fileId: typeof file.id === 'string' && file.id.trim() ? file.id : null,
      type: this.isVideoFileType(args.mediaType ?? file.fileType)
        ? 'VIDEO'
        : 'IMAGE',
      displayUrl,
      thumbnailUrl: await this.getPreferredVariantUrl(file, ['THUMB']),
      previewUrl: await this.getPreferredVariantUrl(file, ['CARD', 'DETAIL']),
      blurHash: null,
      dominantColor: null,
      width,
      height,
      aspectRatio,
      status: 'READY',
      orderIndex:
        typeof args.orderIndex === 'number' && Number.isFinite(args.orderIndex)
          ? args.orderIndex
          : 0,
    };
  }

  private async buildFeedBrandAvatar(
    owner: any,
    prefetchedAvatars?: ReadonlyMap<string, string>,
    brandLogos?: ReadonlyMap<string, PublicBrandLogoAsset>,
  ): Promise<FeedMediaAssetDto | null> {
    if (this.isCollectionBrandOwner(owner)) {
      const logo = owner?.brand?.id ? brandLogos?.get(owner.brand.id) : undefined;
      if (!logo) return null;
      const { fileId, displayUrl, width, height } = logo;
      return { id: fileId, fileId, type: 'IMAGE', displayUrl, thumbnailUrl: null,
        previewUrl: null, blurHash: null, dominantColor: null, width, height,
        aspectRatio: width && height && width > 0 && height > 0 ? width / height : null,
        status: 'READY', orderIndex: 0 };
    }
    const file = owner?.userProfile?.profileImageFile ?? null;
    if (!file) return null;
    const asset = await this.buildFeedMediaAsset({
      id: file?.id,
      file,
      mediaType: file?.fileType,
      orderIndex: 0,
    });
    if (!asset) return null;

    const fileId =
      typeof file?.id === 'string' && file.id.trim() ? file.id : null;
    if (
      fileId &&
      typeof this.uploadService.getBatchVariantDisplayUrls === 'function'
    ) {
      const avatarUrls =
        prefetchedAvatars ??
        (await this.uploadService.getBatchVariantDisplayUrls(
          [fileId],
          'AVATAR',
        ));
      const avatarUrl = avatarUrls.get(fileId);
      if (avatarUrl) {
        return { ...asset, displayUrl: avatarUrl };
      }
    }
    return asset;
  }

  private async assertCategoryTypeMatchesCategory(
    categoryId: string | null | undefined,
    categoryTypeId: string | null | undefined,
  ) {
    if (!categoryTypeId) return null;
    if (!isUuid(categoryTypeId)) {
      throw new BadRequestException('Sub-category format is invalid');
    }
    if (!categoryId) {
      throw new BadRequestException(
        'Sub-category requires a selected category',
      );
    }

    const categoryType = await this.prisma.collectionCategoryType.findUnique({
      where: { id: categoryTypeId },
      select: { id: true, categoryId: true, isActive: true },
    });
    if (!categoryType) throw new NotFoundException('Sub-category not found');
    if (!categoryType.isActive) {
      throw new BadRequestException('This sub-category is not active');
    }
    if (categoryType.categoryId !== categoryId) {
      throw new BadRequestException(
        'Sub-category does not belong to selected category',
      );
    }
    return categoryType;
  }

  private async lockCollectionForUpdate(
    tx: Prisma.TransactionClient,
    collectionId: string,
    domain: CollectionDomainValue = 'DESIGN',
  ) {
    await tx.$executeRaw(
      domain === 'STORE'
        ? Prisma.sql`SELECT "_id" FROM "StoreCollection" WHERE "_id" = ${collectionId} FOR UPDATE`
        : Prisma.sql`SELECT "_id" FROM "Collection" WHERE "_id" = ${collectionId} FOR UPDATE`,
    );
  }

  private async touchDraftActivity(
    tx: Prisma.TransactionClient,
    collectionId: string,
    domain: CollectionDomainValue = 'DESIGN',
  ) {
    const now = new Date();
    if (domain === 'STORE') {
      await (tx as any).storeCollection.updateMany({
        where: { id: collectionId, status: 'DRAFT', deletedAt: null },
        data: { lastActivityAt: now, draftVersion: { increment: 1 } },
      });
      return;
    }
    await (tx as any).collection.updateMany({
      where: { id: collectionId, status: 'DRAFT', deletedAt: null },
      data: { lastActivityAt: now, draftVersion: { increment: 1 } },
    });
  }

  private async lockMembershipCollection(
    tx: Prisma.TransactionClient,
    collectionId: string,
  ) {
    await tx.$queryRaw(Prisma.sql`
      SELECT "_id" FROM "StoreCollection" WHERE "_id" = ${collectionId}::uuid
      FOR NO KEY UPDATE
    `);
  }

  private async assertStoreCollectionUnchanged(
    tx: Prisma.TransactionClient,
    collectionId: string,
    observed: { status: CollectionStatus; draftVersion: number; updatedAt: Date },
    clientVersion?: number,
  ) {
    await this.lockMembershipCollection(tx, collectionId);
    const current = await tx.storeCollection.findUnique({
      where: { id: collectionId },
      select: { status: true, draftVersion: true, updatedAt: true, deletedAt: true },
    });
    if (!current || current.deletedAt) throw new GoneException('Collection has been deleted');
    if (current.status !== observed.status ||
      current.draftVersion !== observed.draftVersion ||
      current.updatedAt.getTime() !== observed.updatedAt.getTime() ||
      (clientVersion !== undefined && current.draftVersion !== clientVersion)
    ) {
      throw new ConflictException({
        code: 'DRAFT_VERSION_CONFLICT',
        message: 'This collection changed. Refresh it before saving again.',
        serverVersion: current.draftVersion,
      });
    }
  }

  private async assertStoreDraftCapacity(tx: Prisma.TransactionClient, ownerId: string) {
    await lockForTransaction(tx, `store-collection-drafts-${ownerId}`);
    const count = await tx.storeCollection.count({
      where: { ownerId, status: CollectionStatus.DRAFT, deletedAt: null },
    });
    if (count >= 4) {
      throw new BadRequestException(
        'You can have maximum 4 draft collections. Please publish or delete an existing draft to continue.',
      );
    }
  }

  private async countActiveOrdersForCollection(
    collectionId: string,
    ownerId: string,
  ) {
    const productLinks = await this.prisma.storeCollectionProduct.findMany({
      where: { collectionId },
      select: { productId: true },
    });
    const productIds = productLinks.map((l) => l.productId);
    if (productIds.length === 0) return 0;

    const brand = await this.prisma.brand.findUnique({
      where: { ownerId },
      select: { id: true },
    });
    if (!brand) return 0;

    const activeOrders = await this.prisma.order.findMany({
      where: {
        brandId: brand.id,
        status: {
          in: [
            OrderStatus.PENDING,
            OrderStatus.PROCESSING,
            OrderStatus.SHIPPED,
          ],
        },
      },
      select: { items: true },
    });

    let activeCount = 0;
    for (const order of activeOrders) {
      const items = order.items as { productId?: string }[] | null;
      if (!Array.isArray(items)) continue;
      if (
        items.some(
          (item) => item.productId && productIds.includes(item.productId),
        )
      ) {
        activeCount += 1;
      }
    }
    return activeCount;
  }

  private isCollectionTagIndexed(collection: {
    status?: string | null;
    visibility?: CollectionVisibility | null;
    deletedAt?: Date | null;
  }): boolean {
    if (collection.deletedAt) return false;
    if (collection.status !== 'PUBLISHED') return false;
    return (
      (collection.visibility ?? CollectionVisibility.PUBLIC) ===
      CollectionVisibility.PUBLIC
    );
  }

  private getIndexedCollectionTags(
    collection: {
      status?: string | null;
      visibility?: CollectionVisibility | null;
      deletedAt?: Date | null;
      tags?: Array<string | null | undefined> | null;
    },
    fallbackTags?: Array<string | null | undefined>,
  ): string[] {
    if (!this.isCollectionTagIndexed(collection)) return [];
    const source =
      fallbackTags ?? (Array.isArray(collection.tags) ? collection.tags : []);
    return sanitizeTags(
      source.map((tag) => String(tag ?? '')),
      30,
    );
  }

  private areTagsEqual(a: string[], b: string[]): boolean {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (a[i] !== b[i]) return false;
    }
    return true;
  }

  private isProductTagIndexed(product: {
    isActive?: boolean | null;
    publishAt?: Date | null;
    archivedAt?: Date | null;
    deletedAt?: Date | null;
  }): boolean {
    if (!product.isActive) return false;
    if (product.deletedAt || product.archivedAt) return false;
    const now = new Date();
    if (product.publishAt && product.publishAt > now) return false;
    return true;
  }

  private getIndexedProductTags(
    product: {
      isActive?: boolean | null;
      publishAt?: Date | null;
      archivedAt?: Date | null;
      deletedAt?: Date | null;
      tags?: Array<string | null | undefined> | null;
    },
    fallbackTags?: Array<string | null | undefined>,
  ): string[] {
    if (!this.isProductTagIndexed(product)) return [];
    const source =
      fallbackTags ?? (Array.isArray(product.tags) ? product.tags : []);
    return sanitizeTags(
      source.map((tag) => String(tag ?? '')),
      30,
    );
  }

  private parseBulkCsv(file: Express.Multer.File) {
    const csvText = file.buffer.toString('utf-8');
    return parse(csvText, {
      columns: (headers: string[]) => {
        if (
          new Set(headers).size !== headers.length ||
          headers.some((header) => !header)
        )
          throw new BadRequestException(
            'CSV headers must be nonempty and unique',
          );
        return headers;
      },
      skip_empty_lines: true,
      trim: true,
      bom: true,
      to: 1001,
    }) as Array<Record<string, string>>;
  }

  private normalizeCsvBool(value?: string) {
    if (!value) return undefined;
    const normalized = value.trim().toLowerCase();
    if (['true', '1', 'yes', 'y'].includes(normalized)) return true;
    if (['false', '0', 'no', 'n'].includes(normalized)) return false;
    throw new BadRequestException(
      'Boolean CSV values must be true/false, yes/no or 1/0',
    );
  }

  private normalizeCsvNumber(value?: string) {
    if (!value) return undefined;
    const num = Number(value);
    if (!Number.isFinite(num))
      throw new BadRequestException(
        'CSV numeric values must be finite numbers',
      );
    return num;
  }

  private buildBulkProductDto(
    row: Record<string, string>,
    collectionId: string,
  ): CreateProductDto {
    const tags = (row.tags || '')
      .split(',')
      .map((tag) => tag.trim())
      .filter(Boolean);

    const sizes = (row.sizes || '')
      .split(',')
      .map((size) => size.trim())
      .filter(Boolean);

    const colors = (row.colors || '')
      .split(',')
      .map((color) => color.trim())
      .filter(Boolean);

    const images = (row.images || '')
      .split(',')
      .map((url) => url.trim())
      .filter(Boolean);

    return {
      name:
        row.product_name || row.name || row.productName || 'Untitled Product',
      description: row.description || row.product_description || undefined,
      price: this.normalizeCsvNumber(row.price || row.unit_price) ?? 0,
      salePrice: this.normalizeCsvNumber(row.sale_price || row.salePrice),
      sku: row.sku || row.product_sku || undefined,
      tags,
      sizes,
      colors,
      images,
      thumbnail: row.thumbnail || images[0] || undefined,
      totalStock:
        this.normalizeCsvNumber(
          row.stock || row.total_stock || row.totalStock,
        ) ?? 0,
      allowBackorders: this.normalizeCsvBool(
        row.allow_backorders || row.allowBackorders,
      ),
      isActive: this.normalizeCsvBool(row.is_active || row.isActive),
      gender: (row.gender as any) || undefined,
      collectionId,
    } as CreateProductDto;
  }

  private async canViewCollection(
    collectionId: string,
    requesterId?: string,
  ): Promise<boolean> {
    return canViewContent(this.prisma, 'COLLECTION', collectionId, requesterId);
  }

  private async canViewMedia(mediaId: string, requesterId?: string) {
    const m = await this.prisma.collectionMedia.findUnique({
      where: { id: mediaId },
      select: { collectionId: true },
    });
    if (!m) return false;
    return this.canViewCollection(m.collectionId, requesterId);
  }

  private async recalculateCollectionPriceRange(collectionId: string) {
    await this.prisma.$transaction((tx) =>
      refreshCollectionPriceRanges(tx, [collectionId]),
    );
  }

  private deriveBrandAccessState(
    rows: Array<{ state?: string | null }>,
  ): 'APPROVED' | 'PENDING' | 'REVOKED' | 'NONE' {
    if (rows.some((row) => row.state === 'APPROVED')) return 'APPROVED';
    if (rows.some((row) => row.state === 'PENDING')) return 'PENDING';
    if (rows.some((row) => row.state === 'REVOKED')) return 'REVOKED';
    return 'NONE';
  }

  private getLatestRejectedBrandAccess(
    rows: Array<{
      state?: string | null;
      notes?: string | null;
      updatedAt: Date;
      createdAt?: Date;
    }>,
  ) {
    return (
      rows
        .filter((row) => row.state === 'REVOKED' && row.notes === 'REJECTED')
        .sort((left, right) => {
          const leftTime =
            left.updatedAt?.getTime?.() ?? left.createdAt?.getTime?.() ?? 0;
          const rightTime =
            right.updatedAt?.getTime?.() ?? right.createdAt?.getTime?.() ?? 0;
          return rightTime - leftTime;
        })[0] ?? null
    );
  }

  private async applyBrandAccessState(
    collectionId: string,
    ownerId: string,
    viewerIds: string[],
    state: 'PENDING' | 'APPROVED' | 'REVOKED',
    options?: {
      notes?: string | null;
      grantedBy?: string | null;
      createdAt?: Date;
      updatedAt?: Date;
    },
  ) {
    const uniqueViewerIds = Array.from(
      new Set(
        viewerIds
          .map((viewerId) => String(viewerId ?? '').trim())
          .filter(Boolean),
      ),
    );

    if (uniqueViewerIds.length === 0) {
      return;
    }

    const now = options?.updatedAt ?? new Date();
    const existingRows = await this.prisma.collectionAccess.findMany({
      where: {
        viewerId: { in: uniqueViewerIds },
        collection: {
          ownerId,
          visibility: CollectionVisibility.PRIVATE,
          status: 'PUBLISHED',
          deletedAt: null,
        },
      },
      select: { id: true, viewerId: true },
    } as any);

    const existingViewerIds = new Set<string>(
      existingRows.map((row) => row.viewerId),
    );

    const existingIds = existingRows.map((row) => row.id);
    const newViewerIds = uniqueViewerIds.filter(
      (viewerId) => !existingViewerIds.has(viewerId),
    );
    const access = {
      state,
      notes: options?.notes ?? null,
      grantedBy: options?.grantedBy ?? null,
      updatedAt: now,
    };

    await this.prisma.$transaction([
      this.prisma.collectionAccess.updateMany({
        where: { id: { in: existingIds } },
        data: access,
      } as any),
      this.prisma.collectionAccess.createMany({
        data: newViewerIds.map((viewerId) => ({
          id: uuidv4(),
          collectionId,
          viewerId,
          ...access,
          createdAt: options?.createdAt ?? now,
        })),
        skipDuplicates: true,
      } as any),
    ]);
  }

  async requestAccess(collectionId: string, requesterId: string) {
    const c = (await this.prisma.collection.findUnique({
      where: { id: collectionId },
      select: {
        id: true,
        ownerId: true,
        status: true,
        visibility: true,
        deletedAt: true,
        owner: {
          select: this.selectCollectionOwnerDisplay(),
        },
      } as any,
    } as any)) as any;
    if (!c || c.deletedAt || c.status !== 'PUBLISHED')
      throw new NotFoundException('Collection not found');
    if (c.visibility === CollectionVisibility.PUBLIC)
      return { state: 'APPROVED' };
    if (c.ownerId === requesterId) return { state: 'APPROVED' };
    const now = new Date();
    const existingRows = await this.prisma.collectionAccess.findMany({
      where: {
        viewerId: requesterId,
        collection: {
          ownerId: c.ownerId,
          visibility: CollectionVisibility.PRIVATE,
          status: 'PUBLISHED',
          deletedAt: null,
        },
      },
      select: {
        id: true,
        collectionId: true,
        state: true,
        notes: true,
        createdAt: true,
        updatedAt: true,
      },
      orderBy: [{ updatedAt: 'desc' }, { createdAt: 'desc' }],
    } as any);
    const brandState = this.deriveBrandAccessState(existingRows);
    const cooldownMs = Math.max(
      0,
      parseInt(process.env.PRIVATE_ACCESS_COOLDOWN_MS || '') ||
        72 * 60 * 60 * 1000,
    );
    const rejectedAccess = this.getLatestRejectedBrandAccess(existingRows);
    if (brandState === 'APPROVED') {
      return { state: 'APPROVED' };
    }
    if (brandState === 'PENDING') {
      console.log('metrics.access_request', { collectionId, requesterId });
      return { state: 'PENDING' };
    }
    if (rejectedAccess) {
      const elapsed =
        now.getTime() - new Date(rejectedAccess.updatedAt).getTime();
      if (elapsed < cooldownMs) {
        const nextAllowedAt = new Date(
          rejectedAccess.updatedAt.getTime() + cooldownMs,
        ).toISOString();
        return { state: 'PENDING', cooldownActive: true, nextAllowedAt } as any;
      }
    }
    await this.applyBrandAccessState(
      collectionId,
      c.ownerId,
      [requesterId],
      'PENDING',
      {
        notes: null,
        grantedBy: null,
        createdAt: now,
        updatedAt: now,
      },
    );
    try {
      await this.notifications?.create(
        c.ownerId,
        NotificationType.PRIVATE_ACCESS_REQUESTED,
        {
          actorId: requesterId,
          payload: {
            collectionId,
            requesterId,
            brandName:
              resolveRequiredBrandField(c.owner, 'brandFullName') ||
              c.owner?.username ||
              null,
            targetUrl: `/settings/collections?collectionId=${collectionId}&tab=requests`,
          },
        },
      );
    } catch {
      // non-blocking
    }
    console.log('metrics.access_request', { collectionId, requesterId });
    return { state: 'PENDING' };
  }

  async reportDesignPublishFailure(
    collectionId: string,
    actorUserId: string,
    dto: {
      title?: string;
      reason?: string;
      stage?: 'initialize' | 'upload' | 'finalize';
    },
  ): Promise<{ ok: true; notified: boolean }> {
    const owner = await this.assertOwner(collectionId, actorUserId, 'DESIGN');

    const record = await this.prisma.collection.findUnique({
      where: { id: collectionId },
      select: { title: true },
    });
    const title =
      (typeof dto.title === 'string' && dto.title.trim()) ||
      record?.title?.trim() ||
      '';
    const contentRef = title ? `"${title}"` : 'your design';
    const message =
      `${contentRef} couldn't finish going live — the media upload didn't ` +
      `complete, so it's saved as a draft. Tap to open it and try again.`;

    let notified = false;
    try {
      await this.notifications?.create(
        owner.ownerId,
        NotificationType.CONTENT_PUBLISH_FAILED,
        {
          target: { type: 'DESIGN', id: collectionId },
          dedupeMs: 10 * 60 * 1000,
          suppressEmail: true,
          payload: {
            designId: collectionId,
            legacyCollectionId: collectionId,
            collectionId,
            entityType: 'DESIGN',
            title: title || null,
            contentTitle: title || null,
            message,
            reasonCode: dto.stage ?? null,
            targetUrl: '/profile?tab=Content&visibility=Drafts',
          },
        },
      );
      notified = true;
    } catch (error) {
      this.logger.warn(
        `Failed to emit publish-failed notification for collection=${collectionId}: ${String(error)}`,
      );
    }

    return { ok: true, notified };
  }

  private async assertOwner(
    collectionId: string,
    ownerId: string,
    expectedDomain?: CollectionDomainValue,
    permission: BrandPermissionCode = BRAND_PERMISSIONS.CATALOG_WRITE,
  ) {
    if (expectedDomain === 'STORE') {
      const s = await this.prisma.storeCollection.findUnique({
        where: { id: collectionId },
        select: { ownerId: true, deletedAt: true },
      });
      if (!s) throw new NotFoundException('Collection not found');
      if (s.deletedAt) throw new GoneException('Collection has been deleted');
      await this.assertActorCanManageLegacyOwnerCatalog(
        ownerId,
        s.ownerId,
        permission,
      );
      return {
        ownerId: s.ownerId,
        deletedAt: s.deletedAt,
        domain: 'STORE' as CollectionDomainValue,
      };
    }

    const c = (await this.prisma.collection.findUnique({
      where: { id: collectionId },
      select: { ownerId: true, deletedAt: true, domain: true } as any,
    } as any)) as any;
    if (!c && !expectedDomain) {
      const s = await this.prisma.storeCollection.findUnique({
        where: { id: collectionId },
        select: { ownerId: true, deletedAt: true },
      });
      if (!s) throw new NotFoundException('Collection not found');
      if (s.deletedAt) throw new GoneException('Collection has been deleted');
      await this.assertActorCanManageLegacyOwnerCatalog(
        ownerId,
        s.ownerId,
        permission,
      );
      return {
        ownerId: s.ownerId,
        deletedAt: s.deletedAt,
        domain: 'STORE' as CollectionDomainValue,
      };
    }
    if (!c) throw new NotFoundException('Collection not found');
    if (c.deletedAt) throw new GoneException('Collection has been deleted');
    await this.assertActorCanManageLegacyOwnerCatalog(
      ownerId,
      c.ownerId,
      permission,
    );
    if (expectedDomain && c.domain !== expectedDomain) {
      throw new BadRequestException(
        'Design action attempted on a store collection.',
      );
    }
    return c as {
      ownerId: string;
      deletedAt: Date | null;
      domain?: CollectionDomainValue;
    };
  }

  async listAccessRequests(
    collectionId: string,
    ownerId: string,
    limit = 20,
    cursor?: string,
  ) {
    await this.assertOwner(collectionId, ownerId);
    const rows = await this.prisma.collectionAccess.findMany({
      where: { collectionId, state: 'PENDING' },
      include: {
        viewer: { select: this.selectCollectionOwnerDisplay() },
      },
      orderBy: { createdAt: 'desc' },
      take: limit + 1,
      ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
    } as any);
    const hasNext = rows.length > limit;
    const data = hasNext ? rows.slice(0, -1) : rows;
    return {
      items: data.map((row: any) => ({
        ...row,
        viewer: this.mapCollectionOwner(row.viewer),
      })),
      hasNextPage: hasNext,
      endCursor: data.length ? data[data.length - 1].id : null,
    };
  }

  async listApprovedViewers(
    collectionId: string,
    ownerId: string,
    limit = 20,
    cursor?: string,
  ) {
    await this.assertOwner(collectionId, ownerId);
    const rows = await this.prisma.collectionAccess.findMany({
      where: { collectionId, state: 'APPROVED' },
      include: {
        viewer: { select: this.selectCollectionOwnerDisplay() },
      },
      orderBy: { createdAt: 'desc' },
      take: limit + 1,
      ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
    } as any);
    const hasNext = rows.length > limit;
    const data = hasNext ? rows.slice(0, -1) : rows;
    return {
      items: data.map((row: any) => ({
        ...row,
        viewer: this.mapCollectionOwner(row.viewer),
      })),
      hasNextPage: hasNext,
      endCursor: data.length ? data[data.length - 1].id : null,
    };
  }

  async listBrandAccessRequests(
    ownerId: string,
    state: 'PENDING' | 'APPROVED' = 'PENDING',
    limit = 20,
    cursor?: string,
    q?: string,
    page?: number,
  ) {
    const where: Prisma.CollectionAccessWhereInput = {
      collection: {
        ownerId,
        visibility: CollectionVisibility.PRIVATE,
        status: 'PUBLISHED',
        deletedAt: null,
      },
      ...(q
        ? {
            OR: [
              {
                viewer: { username: { contains: q, mode: 'insensitive' } },
              } as any,
              {
                collection: { title: { contains: q, mode: 'insensitive' } },
              } as any,
            ],
          }
        : {}),
    } as any;

    const take = Math.min(Math.max(limit, 1), 100);
    const pageNum = page && page > 0 ? page : undefined;
    const privateCollectionCount = await this.prisma.collection.count({
      where: {
        ownerId,
        visibility: CollectionVisibility.PRIVATE,
        status: 'PUBLISHED',
        deletedAt: null,
      } as any,
    });

    const rows = await this.prisma.collectionAccess.findMany({
      where,
      include: {
        viewer: {
          select: this.selectCollectionOwnerDisplay(),
        },
        collection: {
          select: {
            id: true,
            title: true,
            coverMediaId: true,
            medias: {
              select: {
                id: true,
                orderIndex: true,
                file: { select: { id: true, s3Url: true } },
              },
              orderBy: { orderIndex: 'asc' },
            },
            _count: { select: { medias: true } },
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    } as any);

    const groupedByViewer = new Map<string, any[]>();
    for (const row of rows as any[]) {
      const group = groupedByViewer.get(row.viewerId) ?? [];
      group.push(row);
      groupedByViewer.set(row.viewerId, group);
    }

    const aggregated = Array.from(groupedByViewer.values())
      .map((groupRows) => {
        const orderedRows = [...groupRows].sort(
          (left, right) =>
            right.updatedAt.getTime() - left.updatedAt.getTime() ||
            right.createdAt.getTime() - left.createdAt.getTime(),
        );
        const latest = orderedRows[0];
        const earliest = [...groupRows].sort(
          (left, right) => left.createdAt.getTime() - right.createdAt.getTime(),
        )[0];
        const brandState = this.deriveBrandAccessState(groupRows);
        if (brandState !== state) {
          return null;
        }
        const cover = this.resolveCoverMedia(
          latest?.collection?.medias,
          latest?.collection?.coverMediaId ?? null,
        );
        return {
          id: latest.id,
          collectionId: latest.collectionId,
          viewerId: latest.viewerId,
          state: brandState,
          createdAt: earliest.createdAt,
          updatedAt: latest.updatedAt,
          privateCollectionCount,
          viewer: this.mapCollectionOwner(latest.viewer),
          collection: latest?.collection
            ? {
                ...latest.collection,
                owner: this.mapCollectionOwner(latest.collection.owner),
                title:
                  privateCollectionCount > 1
                    ? `${privateCollectionCount} private designs`
                    : latest.collection.title,
                coverMediaId:
                  latest.collection.coverMediaId ?? cover?.id ?? null,
                medias: cover ? [cover] : [],
              }
            : latest?.collection,
        };
      })
      .filter(Boolean)
      .sort(
        (left: any, right: any) =>
          right.updatedAt.getTime() - left.updatedAt.getTime(),
      );

    const totalCount = aggregated.length;
    const startIndex = pageNum
      ? (pageNum - 1) * take
      : cursor
        ? Math.max(
            0,
            aggregated.findIndex((item: any) => item.id === cursor) + 1,
          )
        : 0;
    const items = aggregated.slice(startIndex, startIndex + take);
    const hasNextPage = startIndex + take < totalCount;
    const totalPages = Math.max(1, Math.ceil(totalCount / take));
    return {
      items,
      hasNextPage,
      endCursor: pageNum
        ? null
        : items.length
          ? (items[items.length - 1] as any).id
          : null,
      totalCount,
      page: pageNum ?? undefined,
      pageSize: take,
      totalPages,
    } as any;
  }

  async listViewerAccessStatesForBrand(brandId: string, viewerId?: string) {
    const collections = await this.prisma.collection.findMany({
      where: {
        ownerId: brandId,
        status: 'PUBLISHED',
        visibility: CollectionVisibility.PRIVATE,
        deletedAt: null,
      },
      select: {
        id: true,
        title: true,
        coverMediaId: true,
        medias: {
          select: {
            id: true,
            orderIndex: true,
            file: { select: { id: true, s3Url: true } },
          },
          orderBy: [{ orderIndex: 'asc' }],
        },
        _count: { select: { medias: true } },
      },
    });

    let brandState: 'APPROVED' | 'PENDING' | 'REVOKED' | 'NONE' = 'NONE';
    if (viewerId) {
      const acc = await this.prisma.collectionAccess.findMany({
        where: {
          viewerId,
          collection: {
            ownerId: brandId,
            visibility: CollectionVisibility.PRIVATE,
            status: 'PUBLISHED',
            deletedAt: null,
          },
        },
        select: {
          state: true,
          notes: true,
          updatedAt: true,
        },
      } as any);
      brandState = this.deriveBrandAccessState(acc as any);
    }

    return {
      items: collections.map((c) => {
        const cover = this.resolveCoverMedia(c.medias, c.coverMediaId ?? null);
        return {
          collectionId: c.id,
          title: c.title,
          coverMediaId: c.coverMediaId ?? cover?.id ?? null,
          coverFileId: cover?.file?.id ?? null,
          coverUrl: cover?.file?.s3Url ?? null,
          itemCount: c._count.medias,
          state: brandState as 'APPROVED' | 'PENDING' | 'REVOKED' | 'NONE',
        };
      }),
    };
  }

  async approveAccessBulk(
    collectionId: string,
    ownerId: string,
    userIds: string[],
  ) {
    await this.assertOwner(collectionId, ownerId);
    const now = new Date();
    const owner = await this.prisma.user.findUnique({
      where: { id: ownerId },
      select: this.selectCollectionOwnerDisplay(),
    });
    const viewers = await this.prisma.user.findMany({
      where: { id: { in: userIds } },
      select: this.selectCollectionOwnerDisplay(),
    });
    const viewerNameById = new Map(
      viewers.map((viewer) => {
        const display = this.mapCollectionOwner(viewer);
        return [
          viewer.id,
          display?.username || display?.firstName || null,
        ] as const;
      }),
    );
    const ownerDisplay = this.mapCollectionOwner(owner);
    await this.applyBrandAccessState(
      collectionId,
      ownerId,
      userIds,
      'APPROVED',
      {
        notes: null,
        grantedBy: ownerId,
        createdAt: now,
        updatedAt: now,
      },
    );
    for (const uid of userIds) {
      try {
        await this.notifications?.create(
          uid,
          NotificationType.PRIVATE_ACCESS_APPROVED,
          {
            actorId: ownerId,
            payload: {
              collectionId,
              brandName:
                ownerDisplay?.brandFullName || ownerDisplay?.username || null,
              username: viewerNameById.get(uid) ?? null,
              targetUrl: `/profile/${ownerId}?tab=Content&visibility=Private`,
            },
          },
        );
      } catch {}
    }
    console.log('metrics.access_approve_bulk', {
      collectionId,
      count: userIds.length,
    });
    return { success: true };
  }

  async updateAccessState(
    collectionId: string,
    ownerId: string,
    userId: string,
    state: 'APPROVED' | 'REVOKED',
  ) {
    await this.assertOwner(collectionId, ownerId);
    const now = new Date();
    const owner = await this.prisma.user.findUnique({
      where: { id: ownerId },
      select: this.selectCollectionOwnerDisplay(),
    });
    const viewer = await this.prisma.user.findUnique({
      where: { id: userId },
      select: this.selectCollectionOwnerDisplay(),
    });
    const ownerDisplay = this.mapCollectionOwner(owner);
    const viewerDisplay = this.mapCollectionOwner(viewer);
    await this.applyBrandAccessState(collectionId, ownerId, [userId], state, {
      notes: state === 'REVOKED' ? 'REVOKED' : null,
      grantedBy: ownerId,
      createdAt: now,
      updatedAt: now,
    });
    try {
      await this.notifications?.create(
        userId,
        state === 'APPROVED'
          ? NotificationType.PRIVATE_ACCESS_APPROVED
          : NotificationType.PRIVATE_ACCESS_REVOKED,
        {
          actorId: ownerId,
          payload: {
            collectionId,
            brandName:
              ownerDisplay?.brandFullName || ownerDisplay?.username || null,
            username:
              viewerDisplay?.username || viewerDisplay?.firstName || null,
            targetUrl:
              state === 'APPROVED'
                ? `/profile/${ownerId}?tab=Content&visibility=Private`
                : `/profile/${ownerId}?tab=private`,
          },
        },
      );
    } catch {}
    console.log('metrics.access_update_state', { collectionId, userId, state });
    return { success: true };
  }

  async rejectAccess(collectionId: string, ownerId: string, userId: string) {
    await this.assertOwner(collectionId, ownerId);
    const owner = await this.prisma.user.findUnique({
      where: { id: ownerId },
      select: this.selectCollectionOwnerDisplay(),
    });
    const viewer = await this.prisma.user.findUnique({
      where: { id: userId },
      select: this.selectCollectionOwnerDisplay(),
    });
    const ownerDisplay = this.mapCollectionOwner(owner);
    const viewerDisplay = this.mapCollectionOwner(viewer);
    const existing = await this.prisma.collectionAccess.findMany({
      where: {
        viewerId: userId,
        collection: {
          ownerId,
          visibility: CollectionVisibility.PRIVATE,
          status: 'PUBLISHED',
          deletedAt: null,
        },
      },
      select: { state: true },
    } as any);
    if (this.deriveBrandAccessState(existing as any) !== 'PENDING') {
      return { success: true };
    }
    await this.applyBrandAccessState(
      collectionId,
      ownerId,
      [userId],
      'REVOKED',
      {
        notes: 'REJECTED',
        grantedBy: ownerId,
        updatedAt: new Date(),
      },
    );
    try {
      await this.notifications?.create(
        userId,
        NotificationType.PRIVATE_ACCESS_REJECTED,
        {
          actorId: ownerId,
          payload: {
            collectionId,
            brandName:
              ownerDisplay?.brandFullName || ownerDisplay?.username || null,
            username:
              viewerDisplay?.username || viewerDisplay?.firstName || null,
            targetUrl: `/profile/${ownerId}?tab=private`,
          },
        },
      );
    } catch {}
    console.log('metrics.access_reject', { collectionId, userId });
    return { success: true };
  }


  async listUserAccessRequests(
    userId: string,
    status?: 'pending' | 'approved' | 'rejected',
    take = 20,
    page = 1,
  ) {
    const stateMap: Record<string, any> = {
      pending: 'PENDING',
      approved: 'APPROVED',
      rejected: 'REVOKED',
    };

    const rows = await this.prisma.collectionAccess.findMany({
      where: {
        viewerId: userId,
        collection: {
          visibility: CollectionVisibility.PRIVATE,
          status: 'PUBLISHED',
          deletedAt: null,
        },
      },
      include: {
        collection: {
          select: {
            id: true,
            title: true,
            coverMediaId: true,
            ownerId: true,
            owner: {
              select: this.selectCollectionOwnerDisplay(),
            },
            medias: {
              select: {
                id: true,
                orderIndex: true,
                file: { select: { s3Url: true } },
              },
              orderBy: { orderIndex: 'asc' },
            },
            _count: { select: { medias: true } },
          },
        },
      },
      orderBy: [{ updatedAt: 'desc' }, { createdAt: 'desc' }],
    });

    const groupedByBrand = new Map<string, typeof rows>();
    for (const row of rows) {
      const brandKey = row.collection?.ownerId;
      if (!brandKey) continue;
      const group = groupedByBrand.get(brandKey) ?? [];
      group.push(row);
      groupedByBrand.set(brandKey, group);
    }

    const ownerIds = Array.from(groupedByBrand.keys());
    const privateCollectionCounts = await privateCollectionCountsForOwners(
      this.prisma,
      ownerIds,
    );

    const aggregated = Array.from(groupedByBrand.entries())
      .map(([ownerId, groupRows]) => {
        const brandState = this.deriveBrandAccessState(groupRows as any);
        if (status && brandState !== stateMap[status]) {
          return null;
        }
        const orderedRows = [...groupRows].sort(
          (left, right) =>
            right.updatedAt.getTime() - left.updatedAt.getTime() ||
            right.createdAt.getTime() - left.createdAt.getTime(),
        );
        const latest = orderedRows[0];
        const earliest = [...groupRows].sort(
          (left, right) => left.createdAt.getTime() - right.createdAt.getTime(),
        )[0];
        const privateCollectionCount =
          privateCollectionCounts.get(ownerId) ?? 0;
        const cover = this.resolveCoverMedia(
          latest.collection?.medias,
          latest.collection?.coverMediaId ?? null,
        );
        const ownerDisplay = this.mapCollectionOwner(latest.collection?.owner);
        return {
          id: latest.id,
          collectionId: latest.collectionId,
          title:
            privateCollectionCount > 1
              ? `${privateCollectionCount} private designs`
              : latest.collection?.title || 'Untitled',
          brand: {
            id: ownerDisplay?.id,
            name: ownerDisplay?.brandFullName || ownerDisplay?.username,
            profileImage: ownerDisplay?.profileImage,
            profileImageId: ownerDisplay?.profileImageId,
            profileImageFile: ownerDisplay?.profileImageFile,
          },
          coverUrl: cover?.file?.s3Url || null,
          itemCount: privateCollectionCount,
          state: brandState,
          requestedAt: earliest.createdAt,
          updatedAt: latest.updatedAt,
        };
      })
      .filter(Boolean)
      .sort(
        (left: any, right: any) =>
          right.updatedAt.getTime() - left.updatedAt.getTime(),
      );

    const totalCount = aggregated.length;
    const skip = (page - 1) * take;
    const items = aggregated.slice(skip, skip + take);
    const totalPages = Math.max(1, Math.ceil(totalCount / take));

    return {
      items,
      totalCount,
      page,
      pageSize: take,
      totalPages,
      hasNextPage: page < totalPages,
    };
  }

  async listUserGrantedAccesses(userId: string, take = 20, page = 1) {
    const rows = await this.prisma.collectionAccess.findMany({
      where: {
        viewerId: userId,
        collection: {
          visibility: CollectionVisibility.PRIVATE,
          status: 'PUBLISHED',
          deletedAt: null,
        },
      },
      include: {
        collection: {
          select: {
            id: true,
            title: true,
            coverMediaId: true,
            ownerId: true,
            owner: {
              select: this.selectCollectionOwnerDisplay(),
            },
            medias: {
              select: {
                id: true,
                orderIndex: true,
                file: { select: { s3Url: true } },
              },
              orderBy: { orderIndex: 'asc' },
            },
            _count: { select: { medias: true } },
          },
        },
      },
      orderBy: [{ updatedAt: 'desc' }, { createdAt: 'desc' }],
    });

    const groupedByBrand = new Map<string, typeof rows>();
    for (const row of rows) {
      const brandKey = row.collection?.ownerId;
      if (!brandKey) continue;
      const group = groupedByBrand.get(brandKey) ?? [];
      group.push(row);
      groupedByBrand.set(brandKey, group);
    }

    const ownerIds = Array.from(groupedByBrand.keys());
    const privateCollectionCounts = await privateCollectionCountsForOwners(
      this.prisma,
      ownerIds,
    );

    const aggregated = Array.from(groupedByBrand.entries())
      .map(([ownerId, groupRows]) => {
        const brandState = this.deriveBrandAccessState(groupRows as any);
        if (brandState !== 'APPROVED') {
          return null;
        }
        const orderedRows = [...groupRows].sort(
          (left, right) =>
            right.updatedAt.getTime() - left.updatedAt.getTime() ||
            right.createdAt.getTime() - left.createdAt.getTime(),
        );
        const latest = orderedRows[0];
        const privateCollectionCount =
          privateCollectionCounts.get(ownerId) ?? 0;
        const cover = this.resolveCoverMedia(
          latest.collection?.medias,
          latest.collection?.coverMediaId ?? null,
        );
        const ownerDisplay = this.mapCollectionOwner(latest.collection?.owner);
        return {
          id: latest.id,
          collectionId: latest.collectionId,
          title:
            privateCollectionCount > 1
              ? `${privateCollectionCount} private designs`
              : latest.collection?.title || 'Untitled',
          brand: {
            id: ownerDisplay?.id,
            name: ownerDisplay?.brandFullName || ownerDisplay?.username,
            profileImage: ownerDisplay?.profileImage,
            profileImageId: ownerDisplay?.profileImageId,
            profileImageFile: ownerDisplay?.profileImageFile,
          },
          coverUrl: cover?.file?.s3Url || null,
          itemCount: privateCollectionCount,
          grantedAt: latest.updatedAt,
        };
      })
      .filter(Boolean)
      .sort(
        (left: any, right: any) =>
          right.grantedAt.getTime() - left.grantedAt.getTime(),
      );

    const totalCount = aggregated.length;
    const skip = (page - 1) * take;
    const items = aggregated.slice(skip, skip + take);
    const totalPages = Math.max(1, Math.ceil(totalCount / take));

    return {
      items,
      totalCount,
      page,
      pageSize: take,
      totalPages,
      hasNextPage: page < totalPages,
    };
  }

  async cancelAccessRequest(requestId: string, userId: string) {
    const access = await this.prisma.collectionAccess.findUnique({
      where: { id: requestId },
      include: { collection: { select: { ownerId: true } } },
    });

    if (!access) {
      throw new NotFoundException('Access request not found');
    }

    if (access.viewerId !== userId) {
      throw new ForbiddenException('Not authorized to cancel this request');
    }

    if (access.state !== 'PENDING') {
      throw new BadRequestException('Can only cancel pending requests');
    }

    await this.prisma.collectionAccess.deleteMany({
      where: {
        viewerId: userId,
        state: 'PENDING',
        collection: {
          ownerId: access.collection.ownerId,
          visibility: CollectionVisibility.PRIVATE,
          status: 'PUBLISHED',
          deletedAt: null,
        },
      },
    } as any);

    console.log('metrics.access_request_cancelled', {
      requestId,
      userId,
      collectionId: access.collectionId,
    });

    return { success: true, message: 'Request cancelled successfully' };
  }

  async userRevokeOwnAccess(accessId: string, userId: string) {
    const access = await this.prisma.collectionAccess.findUnique({
      where: { id: accessId },
      include: { collection: { select: { ownerId: true } } },
    });

    if (!access) {
      throw new NotFoundException('Access not found');
    }

    if (access.viewerId !== userId) {
      throw new ForbiddenException('Not authorized to revoke this access');
    }

    if (access.state !== 'APPROVED') {
      throw new BadRequestException('Can only revoke approved access');
    }

    await this.prisma.collectionAccess.deleteMany({
      where: {
        viewerId: userId,
        state: 'APPROVED',
        collection: {
          ownerId: access.collection.ownerId,
          visibility: CollectionVisibility.PRIVATE,
          status: 'PUBLISHED',
          deletedAt: null,
        },
      },
    } as any);

    console.log('metrics.access_user_revoked', {
      accessId,
      userId,
      collectionId: access.collectionId,
    });

    return { success: true, message: 'Access revoked successfully' };
  }

  private createDesignDraftWithTaxonomy(
    actorUserId: string,
    ownerUserId: string,
    metadata: DesignTaxonomyState,
    params: { data: Prisma.CollectionUncheckedCreateInput },
  ) {
    return this.prisma.$transaction(async (tx) => {
      const taxonomy = await resolveDesignTaxonomy(
        tx,
        metadata,
        {},
        { actorUserId, ownerUserId },
      );
      return tx.collection.create({ data: { ...params.data, ...taxonomy } });
    });
  }

  private async lockDesignMutation(
    tx: Prisma.TransactionClient,
    id: string,
    observed: { status: string; draftVersion?: number; ownerId?: string },
  ) {
    await lockContentReviewTarget(tx, { legacyCollectionId: id });
    const current = await tx.collection.findUnique({ where: { id } });
    if (!current || current.deletedAt)
      throw new NotFoundException('Design not found');
    if (
      current.domain !== 'DESIGN' ||
      current.status !== observed.status ||
      (observed.draftVersion !== undefined &&
        current.draftVersion !== observed.draftVersion) ||
      (observed.ownerId !== undefined && current.ownerId !== observed.ownerId)
    )
      throw new ConflictException({
        code: 'DRAFT_VERSION_CONFLICT',
        message: 'This design changed. Refresh it before saving again.',
        serverVersion: current.draftVersion,
      });
    return current;
  }

  private async validateDesignUploadSpecs(files: FileSpecDto[]) {
    await Promise.all(
      files.map((spec) =>
        this.helperservice.validateFileSpec(
          spec,
          this.helperservice.determineFileType(spec.type, spec.fileType),
        ),
      ),
    );
  }

  private async issueDesignUploads(
    userId: string,
    collectionId: string,
    files: FileSpecDto[],
    firstOrderIndex = 0,
  ) {
    const requests = files.map((fileSpec, index) => {
      const orderIndex = firstOrderIndex + index;
      return {
        originalName: fileSpec.name,
        fileType: this.helperservice.determineFileType(
          fileSpec.type,
          fileSpec.fileType,
        ) as any,
        contentType: fileSpec.type,
        collectionId,
        orderIndex,
        viewSlot: this.contentIntegrity?.normalizeViewSlot(
          (fileSpec as any).viewSlot,
          orderIndex,
        ),
      };
    });
    const issued = await this.uploadService.createPresignedUploads(
      userId,
      requests,
    );
    return issued.map((presign, index) => ({
      fileId: presign.fileId,
      orderIndex: requests[index].orderIndex,
      viewSlot: requests[index].viewSlot,
      expectedKey: presign.key,
      uploadUrl: presign.url,
      uploadFields: presign.fields,
      method: presign.method,
      uploadHeaders: presign.uploadHeaders,
      expiresIn: presign.expiresIn,
    }));
  }

  async initializeCollection(userId: string, dto: CreateCollectionDto) {
    const catalogContext = await this.resolveCatalogOwnerContext(userId);
    const ownerId = catalogContext.ownerId;

    const hasFiles = Array.isArray(dto.files) && dto.files.length > 0;
    if (hasFiles && dto.files!.length > DESIGN_MAX_MEDIA_COUNT) {
      throw new BadRequestException(
        `Maximum ${DESIGN_MAX_MEDIA_COUNT} files per design`,
      );
    }

    if (hasFiles) await this.validateDesignUploadSpecs(dto.files!);

    if (!hasFiles && dto.mode) {
      if (dto.pendingCategorySuggestionId)
        throw new BadRequestException(
          'Category proposals are supported for designs.',
        );
      if (dto.categoryId) {
        await this.assertActiveCategory(dto.categoryId);
      }
      if (dto.categoryTypeId) {
        await this.assertCategoryTypeMatchesCategory(
          dto.categoryId ?? null,
          dto.categoryTypeId,
        );
      }

      const tags = Array.isArray(dto.tags) ? sanitizeTags(dto.tags) : [];
      await this.tagIndex?.registerPendingCreatorTags(tags, userId);
      const collectionId = uuidv4();
      const collection = await this.prisma.$transaction(async (tx) => {
        await this.assertStoreDraftCapacity(tx, ownerId);
        return tx.storeCollection.create({
          data: {
            id: collectionId,
            ownerId,
            title: dto.title?.trim() || null,
            description: dto.description?.trim() || null,
            status: CollectionStatus.DRAFT,
            visibility: CollectionVisibility.PRIVATE,
            type: dto.type ?? CollectionType.EVERYBODY,
            tags,
            categoryId: dto.categoryId || null,
            categoryTypeId: dto.categoryTypeId || null,
            draftVersion: 0,
          },
        });
      });
      const indexedCollectionTags = this.getIndexedCollectionTags(
        {
          status: collection.status,
          visibility: collection.visibility as CollectionVisibility,
          deletedAt: null,
          tags: collection.tags ?? [],
        },
        collection.tags ?? [],
      );
      if (this.tagIndex && indexedCollectionTags.length > 0) {
        await this.tagIndex.syncEntityTags(
          TAG_ENTITY_TYPE.COLLECTION,
          collection.id,
          [],
          indexedCollectionTags,
          { maxCount: 30, actorId: userId },
        );
      }

      return {
        sessionId: collection.id,
        expiresAt: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
      };
    }

    if (dto.draftOnly) {
      if (dto.categoryId) {
        await this.assertActiveCategory(dto.categoryId);
      }
      if (dto.categoryTypeId) {
        await this.assertCategoryTypeMatchesCategory(
          dto.categoryId ?? null,
          dto.categoryTypeId,
        );
      }

      const sanitizedTags = sanitizeTags(dto.tags ?? []);
      if (this.tagIndex && sanitizedTags.length > 0) {
        await this.tagIndex.registerPendingCreatorTags(
          sanitizedTags,
          userId,
          30,
        );
      }
      this.assertValidPriceRange(dto.minPrice, dto.maxPrice);
      const collectionId = uuidv4();
      const now = new Date();
      const collection = await this.createDesignDraftWithTaxonomy(
        userId,
        ownerId,
        dto,
        {
          data: {
            id: collectionId,
            ownerId,
            domain: 'DESIGN',
            title: dto.title?.trim() || null,
            description: dto.description?.trim() || null,
            minPrice: dto.minPrice,
            maxPrice: dto.maxPrice,
            isAvailableInStore: dto.isAvailableInStore ?? false,
            ...designSizingFields(),
            draftReason: hasFiles ? DRAFT_REASON_UPLOAD_INCOMPLETE : null,
            customGender: dto.customGender ?? null,
            customMeasurementKeys: this.normalizeMeasurementKeys(
              dto.customMeasurementKeys,
            ),
            customFreeformPointIds: Array.isArray(dto.customFreeformPointIds)
              ? dto.customFreeformPointIds
              : [],
            fitPreference: dto.fitPreference ?? null,
            targetAgeGroup: dto.targetAgeGroup ?? 'ADULT',
            tags: sanitizedTags,
            status: 'DRAFT',
            visibility: dto.visibility ?? CollectionVisibility.PUBLIC,
            type: dto.type ?? CollectionType.EVERYBODY,
            lastActivityAt: now,
            draftVersion: 0,
          },
        },
      );

      const initialFilterValueIds = this.normalizeFilterValueIds(
        dto.filterValueIds,
      );
      if (this.categoriesService) {
        await this.categoriesService.setEntityFilters(
          'COLLECTION',
          collection.id,
          initialFilterValueIds,
        );
      }

      const indexedCollectionTags = this.getIndexedCollectionTags(
        {
          status: collection.status,
          visibility: collection.visibility as CollectionVisibility,
          deletedAt: null,
          tags: sanitizedTags,
        },
        sanitizedTags,
      );
      if (this.tagIndex && indexedCollectionTags.length > 0) {
        await this.tagIndex.syncEntityTags(
          TAG_ENTITY_TYPE.COLLECTION,
          collection.id,
          [],
          indexedCollectionTags,
          { maxCount: 30, actorId: userId },
        );
      }

      if (!hasFiles) {
        return {
          collectionId: collection.id,
          uploads: [],
          expiresIn: 30 * 60 * 1000,
        };
      }

      const uploadData = await this.issueDesignUploads(
        userId,
        collectionId,
        dto.files,
      );

      return {
        collectionId: collection.id,
        uploads: uploadData,
        expiresIn: 600,
        tags: sanitizedTags,
        draftStatus: {
          isDraft: true,
        },
      };
    }

    if (!dto.title || !dto.title.trim()) {
      throw new BadRequestException('Title is required');
    }

    if (!dto.categoryId && !dto.pendingCategorySuggestionId) {
      throw new BadRequestException(
        'Choose a category or propose a category and garment type.',
      );
    }

    if (dto.categoryId && !isUuid(dto.categoryId)) {
      throw new BadRequestException('Category format is invalid');
    }

    if (!dto.files || dto.files.length === 0) {
      throw new BadRequestException('At least one file is required');
    }

    if (dto.files.length > DESIGN_MAX_MEDIA_COUNT) {
      throw new BadRequestException(
        `Maximum ${DESIGN_MAX_MEDIA_COUNT} files per design`,
      );
    }

    const sanitizedTags = sanitizeTags(dto.tags ?? []);

    if (sanitizedTags.length === 0) {
      throw new BadRequestException('At least one descriptive tag is required');
    }
    if (this.tagIndex) {
      await this.tagIndex.registerPendingCreatorTags(sanitizedTags, userId, 30);
    }

    if (dto.categoryId) await this.assertActiveCategory(dto.categoryId);
    if (dto.categoryTypeId) {
      await this.assertCategoryTypeMatchesCategory(
        dto.categoryId,
        dto.categoryTypeId,
      );
    }
    const collectionStatus: 'DRAFT' | 'PUBLISHED' = 'DRAFT';

    this.assertValidPriceRange(dto.minPrice, dto.maxPrice);
    const collectionId = uuidv4();
    const now = new Date();
    const collection = await this.createDesignDraftWithTaxonomy(
      userId,
      ownerId,
      dto,
      {
        data: {
          id: collectionId,
          ownerId,
          domain: 'DESIGN',
          title: dto.title,
          description: dto.description,
          minPrice: dto.minPrice,
          maxPrice: dto.maxPrice,
          isAvailableInStore: false,
          ...designSizingFields(),
          draftReason: DRAFT_REASON_UPLOAD_INCOMPLETE,
          customGender: dto.customGender ?? null,
          customMeasurementKeys: this.normalizeMeasurementKeys(
            dto.customMeasurementKeys,
          ),
          customFreeformPointIds: Array.isArray(dto.customFreeformPointIds)
            ? dto.customFreeformPointIds
            : [],
          fitPreference: dto.fitPreference ?? null,
          targetAgeGroup: dto.targetAgeGroup ?? 'ADULT',
          tags: sanitizedTags,
          status: collectionStatus,
          visibility: dto.visibility ?? CollectionVisibility.PUBLIC,
          type: dto.type ?? CollectionType.EVERYBODY,
          lastActivityAt: now,
          draftVersion: 0,
        },
      },
    );

    const initialFilterValueIds = this.normalizeFilterValueIds(
      dto.filterValueIds,
    );
    if (this.categoriesService) {
      await this.categoriesService.setEntityFilters(
        'COLLECTION',
        collection.id,
        initialFilterValueIds,
      );
    }

    const indexedCollectionTags = this.getIndexedCollectionTags(
      {
        status: collection.status,
        visibility: collection.visibility as CollectionVisibility,
        deletedAt: null,
        tags: sanitizedTags,
      },
      sanitizedTags,
    );
    if (this.tagIndex && indexedCollectionTags.length > 0) {
      await this.tagIndex.syncEntityTags(
        TAG_ENTITY_TYPE.COLLECTION,
        collection.id,
        [],
        indexedCollectionTags,
        { maxCount: 30 },
      );
    }

    const uploadData = await this.issueDesignUploads(
      userId,
      collectionId,
      dto.files,
    );

    return {
      collectionId: collection.id,
      uploads: uploadData,
      expiresIn: 600,
      tags: sanitizedTags,
      draftStatus: {
        isDraft: collectionStatus === 'DRAFT',
      },
    };
  }

  async initializeCollectionMediaUploads(
    collectionId: string,
    userId: string,
    files: FileSpecDto[],
    scope: CollectionScope = 'design',
    manifestEdit?: DesignMediaEditDto,
  ) {
    const resolvedScope = this.normalizeCollectionScope(scope);
    const expectedDomain = this.scopeToDomain(resolvedScope);
    if (expectedDomain !== 'DESIGN') {
      throw new BadRequestException(
        'Media upload initialization is only supported for designs.',
      );
    }

    await this.assertOwner(collectionId, userId, 'DESIGN');

    if (!Array.isArray(files) || files.length === 0) {
      throw new BadRequestException('At least one file is required');
    }
    if (files.length > DESIGN_MAX_MEDIA_COUNT) {
      throw new BadRequestException(
        `Maximum ${DESIGN_MAX_MEDIA_COUNT} files per design`,
      );
    }

    await this.validateDesignUploadSpecs(files);

    let existingMediaCount: number;
    if (manifestEdit) {
      if (files.some(file=>!file.viewSlot) || new Set(files.map(file=>file.viewSlot)).size!==files.length)
        throw new BadRequestException('Each replacement upload requires a unique view slot');
      const observed=await this.prisma.collection.findUnique({where:{id:collectionId}});
      if(!observed)throw new NotFoundException('Design not found');
      existingMediaCount=await this.prisma.$transaction(async tx=>{
        const current=await this.lockDesignMutation(tx,collectionId,observed);
        await this.ensureAdminRepublishUnlocked('Collection',collectionId,tx);
        return assertDesignManifestInitialization(tx,current,userId,manifestEdit,files.length);
      });
    } else existingMediaCount = await this.prisma.collectionMedia.count({ where: { collectionId } });
    if (existingMediaCount + files.length > DESIGN_MAX_MEDIA_COUNT) {
      throw new BadRequestException(
        `Adding these files would exceed the ${DESIGN_MAX_MEDIA_COUNT}-file design limit.`,
      );
    }

    const uploads = await this.issueDesignUploads(
      userId,
      collectionId,
      files,
      existingMediaCount,
    );

    return {
      collectionId,
      uploads,
      expiresIn: 600,
    };
  }

  async getMarketFeed(options?: {
    cursor?: string;
    limit?: number;
    tag?: string;
    category?: string;
    feedKey?: string;
    countsPolicy?: 'combined';
    requesterId?: string; // Add requesterId to check thread status
    resumeAnchorId?: string;
  }) {
    const { cursor, limit = 20, tag, category, requesterId, resumeAnchorId } = options ?? {};
    if (resumeAnchorId && (cursor || !isUuid(resumeAnchorId))) throw new BadRequestException('Invalid Runway resume request');
    const requestedLane = options?.feedKey ?? tag;
    const lane =
      requestedLane &&
      ([...RUNWAY_KEYS, 'african-style'] as string[]).includes(requestedLane)
        ? requestedLane
        : undefined;
    if (
      cursor &&
      (cursor.length > 256 ||
        (!cursor.startsWith('rw_') &&
          !parseMixCursor(cursor) &&
          !isUuid(cursor)))
    )
      throw new BadRequestException('Invalid Runway cursor');
    const taxonomyTag = lane === tag ? undefined : tag;
    if (taxonomyTag && !(await this.approvedDesignTags([taxonomyTag])).has(taxonomyTag)) {
      return { items: [], hasNextPage: false, nextCursor: null, ...(resumeAnchorId ? {resumeStatus:'UNAVAILABLE' as const} : {}) };
    }
    const take = Number.isFinite(limit)
      ? Math.min(Math.max(Math.floor(limit), 1), 40)
      : 20;
    this.logger.debug(
      `[feed] market query start cursor=${cursor ?? 'none'} limit=${take} tag=${tag ?? 'all'} category=${category ?? 'all'}`,
    );
    const readyMediaWhere = {
      file: {
        processingStatus: 'READY',
        originalDeletedAt: null,
        s3Url: { not: '' },
      },
    } as any;

    const where: Prisma.CollectionWhereInput = {
      domain: 'DESIGN',
      status: 'PUBLISHED',
      visibility: CollectionVisibility.PUBLIC,
      deletedAt: null,
      owner: ownerInGoodStandingWhere(),
      medias: {
        some: readyMediaWhere,
      } as any,
      ...(taxonomyTag
        ? {
            tags: {
              has: taxonomyTag,
            },
          }
        : {}),
      ...(category && category !== 'ALL'
        ? {
            category: {
              slug: category,
            },
          }
        : {}),
    } as Prisma.CollectionWhereInput;

    if (resumeAnchorId && !this.runwayFeed) throw new ServiceUnavailableException('Runway resume is temporarily unavailable');
    if (this.runwayFeed && (!cursor || cursor.startsWith('rw_'))) {
      const page = resumeAnchorId
        ? await this.runwayFeed.page(where, requesterId, lane, cursor, take, resumeAnchorId)
        : await this.runwayFeed.page(where, requesterId, lane, cursor, take);
      const rows = page.ids.length
        ? await this.prisma.collection.findMany({
            where: { AND: [where, { id: { in: page.ids } }] },
            include: this.marketFeedInclude(),
          })
        : [];
      const byId = new Map(rows.map((row) => [row.id, row]));
      const ordered = page.ids.map((id) => byId.get(id)).filter(Boolean);
      const items = await this.buildMarketFeedItems(ordered,requesterId,options?.countsPolicy);
      let restored = false;
      let visibleItems = items;
      if (resumeAnchorId) {
        // Do not trust a prior ranked/session row if eligibility changed during hydration.
        restored = items[0]?.collectionId === resumeAnchorId &&
          await this.runwayFeed.resumeAnchorEligible(where,requesterId,lane,resumeAnchorId);
        if (!restored) visibleItems = items.filter(item=>item.collectionId!==resumeAnchorId);
      }
      return {
        items: visibleItems,
        ...(resumeAnchorId ? {resumeStatus:restored ? 'RESTORED' as const : 'UNAVAILABLE' as const} : {}),
        hasNextPage: page.hasNextPage,
        nextCursor: page.nextCursor,
        metadata: {
          ranking: 'runway-v2',
          categoryKey: lane ?? 'discover',
          personalization: requesterId
            ? 'interaction-affinity'
            : 'guest-discovery',
        },
      };
    }

    const mixCursor = parseMixCursor(cursor);
    const isLegacyIdCursor = Boolean(cursor) && !mixCursor;

    if (!isLegacyIdCursor) {
      const seed = mixCursor?.seed ?? createFeedSeed();
      const offset = mixCursor?.offset ?? 0;

      const pool = await this.prisma.collection.findMany({
        where,
        take: CollectionsService.MARKET_FEED_RANKING_POOL_SIZE,
        orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
        select: {
          id: true,
          ownerId: true,
          createdAt: true,
          updatedAt: true,
          threadsCount: true,
          commentsCount: true,
          viewsCount: true,
          collectionCollabsCount: true,
          _count: { select: { medias: true } },
        } as any,
      });

      if (pool.length === 0) {
        await this.logMarketFeedExclusionSummary(where);
      }

      const ranked = rankFeedRows(
        pool.map((row: any) => ({
          ...row,
          mediaCount: row?._count?.medias ?? 0,
        })),
        seed,
      );
      const pageRows = ranked.slice(offset, offset + take);
      const rankedHasNextPage = offset + take < ranked.length;
      this.logger.debug(
        `[feed] market ranked pool=${pool.length} seed=${seed} offset=${offset} page=${pageRows.length} hasNextPage=${rankedHasNextPage}`,
      );

      let rankedData: any[] = [];
      if (pageRows.length > 0) {
        const pageIds = pageRows.map((row: any) => row.id);
        const fullRows = await this.prisma.collection.findMany({
          where: { AND: [where, { id: { in: pageIds } }] },
          include: this.marketFeedInclude(),
        });
        const rowById = new Map(
          (fullRows as any[]).map((row: any) => [row.id, row]),
        );
        rankedData = pageIds
          .map((id: string) => rowById.get(id))
          .filter(Boolean);
      }

      const rankedItems = await this.buildMarketFeedItems(
        rankedData,
        requesterId,
        options?.countsPolicy,
      );
      this.logMarketFeedFirstMediaSummaries(rankedItems);
      this.logger.debug(
        `[feed] market response items=${rankedItems.length} nextCursor=${
          rankedHasNextPage ? 'mix' : 'none'
        }`,
      );

      return {
        items: rankedItems,
        hasNextPage: rankedHasNextPage,
        nextCursor: rankedHasNextPage
          ? encodeMixCursor(seed, offset + take)
          : null,
      };
    }

    const collections = await this.prisma.collection.findMany({
      where,
      take: take + 1,
      ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
      orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
      include: this.marketFeedInclude(),
    });

    const hasNextPage = collections.length > take;
    const data = hasNextPage ? collections.slice(0, -1) : collections;
    this.logger.debug(
      `[feed] market query result fetched=${collections.length} page=${data.length} hasNextPage=${hasNextPage}`,
    );
    if (collections.length === 0) {
      await this.logMarketFeedExclusionSummary(where);
    }

    const items = await this.buildMarketFeedItems(
      data,
      requesterId,
      options?.countsPolicy,
    );

    this.logMarketFeedFirstMediaSummaries(items);
    this.logger.debug(
      `[feed] market response items=${items.length} nextCursor=${hasNextPage ? (data[data.length - 1]?.id ?? 'none') : 'none'}`,
    );

    return {
      items,
      hasNextPage,
      nextCursor: hasNextPage ? (data[data.length - 1]?.id ?? null) : null,
    };
  }

  private static readonly MARKET_FEED_RANKING_POOL_SIZE = 160;

  private async logMarketFeedExclusionSummary(
    where: Prisma.CollectionWhereInput,
  ): Promise<void> {
    if (typeof (this.prisma.collection as any).count !== 'function') return;
    try {
      const [
        publishedPublic,
        withAnyMedia,
        readyOriginals,
        blockedByProcessing,
      ] = await Promise.all([
        this.prisma.collection.count({
          where: {
            domain: 'DESIGN',
            status: 'PUBLISHED',
            visibility: CollectionVisibility.PUBLIC,
            deletedAt: null,
          } as any,
        }),
        this.prisma.collection.count({
          where: {
            domain: 'DESIGN',
            status: 'PUBLISHED',
            visibility: CollectionVisibility.PUBLIC,
            deletedAt: null,
            medias: { some: {} },
          } as any,
        }),
        this.prisma.collection.count({ where } as any),
        this.prisma.collection.count({
          where: {
            domain: 'DESIGN',
            status: 'PUBLISHED',
            visibility: CollectionVisibility.PUBLIC,
            deletedAt: null,
            medias: {
              some: {
                file: {
                  processingStatus: { not: 'READY' },
                  originalDeletedAt: null,
                  s3Url: { not: '' },
                },
              },
            },
          } as any,
        }),
      ]);
      this.logger.debug(
        `[feed-contract] market exclusion summary publishedPublic=${publishedPublic} withAnyMedia=${withAnyMedia} readyOriginals=${readyOriginals} blockedByProcessing=${blockedByProcessing}`,
      );
    } catch (error) {
      this.logger.warn(
        `[feed-contract] market exclusion summary failed: ${String(error)}`,
      );
    }
  }

  private logMarketFeedFirstMediaSummaries(items: any[]): void {
    if (items.length === 0) return;
    for (const item of items.slice(0, 5)) {
      const primarySummary = this.summarizeDisplayUrl(
        item.primaryMedia?.displayUrl,
      );
      const mediaSummaries = item.mediaItems.map((mediaItem) => {
        const summary = this.summarizeDisplayUrl(mediaItem.displayUrl);
        return {
          id: mediaItem.id,
          fileId: mediaItem.fileId,
          type: mediaItem.type,
          status: mediaItem.status,
          orderIndex: mediaItem.orderIndex,
          displayHost: summary.displayHost,
          pathPrefix: summary.pathPrefix,
          hasDisplayUrl: summary.hasDisplayUrl,
        };
      });
      const mediaDisplayKeys = item.mediaItems.map((mediaItem) => {
        const summary = this.summarizeDisplayUrl(mediaItem.displayUrl);
        return `${summary.displayHost ?? 'none'}:${summary.pathPrefix ?? 'none'}:${mediaItem.fileId ?? mediaItem.id}`;
      });
      const uniqueDisplayKeys = new Set(mediaDisplayKeys);
      this.logger.debug(
        `[feed-contract] first-media-summary ${JSON.stringify({
          collectionId: item.collectionId,
          title: item.title,
          mediaId: item.primaryMedia?.id ?? item.id,
          fileId: item.primaryMedia?.fileId ?? null,
          status: item.primaryMedia?.status ?? null,
          displayHost: primarySummary.displayHost,
          pathPrefix: primarySummary.pathPrefix,
          isS3: primarySummary.isS3,
          isSigned: primarySummary.isSigned,
          hasDisplayUrl: primarySummary.hasDisplayUrl,
          mediaItemsLength: item.mediaItems.length,
          mediaItemIds: item.mediaItems.map((mediaItem) => mediaItem.id),
          mediaItems: mediaSummaries,
          displayUrlsUnique: uniqueDisplayKeys.size === mediaDisplayKeys.length,
          allReady: item.mediaItems.every(
            (mediaItem) => mediaItem.status === 'READY',
          ),
          allTyped: item.mediaItems.every(
            (mediaItem) =>
              mediaItem.type === 'IMAGE' || mediaItem.type === 'VIDEO',
          ),
        })}`,
      );
    }
  }

  private marketReadyMediaWhere() {
    return {
      file: {
        processingStatus: 'READY',
        originalDeletedAt: null,
        s3Url: { not: '' },
      },
    } as any;
  }

  private marketFeedInclude() {
    return {
      owner: {
        select: this.selectPublicCollectionOwnerDisplay(),
      },
      medias: {
        where: this.marketReadyMediaWhere(),
        include: {
          file: {
            include: {
              variants: true,
            },
          },
        },
        orderBy: [{ orderIndex: 'asc' }],
      },
      _count: {
        select: {
          reactions: true,
          comments: true,
          collectionCollabs: true,
        },
      },
    } as any;
  }

  private async approvedDesignTags(names: readonly string[]): Promise<Set<string>> {
    const unique = [...new Set(names)];
    if (!unique.length || !this.prisma.tag?.findMany) return new Set();
    const tags = await this.prisma.tag.findMany({
      where: {
        normalizedName: { in: unique },
        status: 'APPROVED',
        isBanned: false,
        aliasOfTagId: null,
      },
      select: { normalizedName: true },
    });
    return new Set(tags.map(({ normalizedName }) => normalizedName));
  }

  private async approvedPinnedDesignTags(tokens: readonly string[]): Promise<Set<string>> {
    const unique = [...new Set(tokens)];
    if (!unique.length || !this.prisma.tag?.findMany) return new Set();
    // The approved canonical name can be compound (e.g. adire-global).
    // Use one moderated candidate read and an exact normalized token boundary;
    // do not let a substring or raw pending/banned/alias tag broaden the feed.
    const tags = await this.prisma.tag.findMany({
      where: {
        status: 'APPROVED',
        isBanned: false,
        aliasOfTagId: null,
        OR: [
          { normalizedName: { in: unique } },
          ...unique.map(token => ({ normalizedName: { contains: token, mode: 'insensitive' as const } })),
        ],
      },
      select: { normalizedName: true },
    });
    return new Set(tags.flatMap(({ normalizedName }) => {
      const nameTokens = this.searchCore.tokenize(this.searchCore.normalizeQuery(normalizedName));
      return unique.includes(normalizedName) || unique.every(token => nameTokens.includes(token))
        ? [normalizedName] : [];
    }));
  }

  private async buildMarketFeedItems(
    data: any[],
    requesterId?: string,
    countsPolicy?: 'combined',
    preferredMediaId?: string,
  ): Promise<any[]> {
    const approvedTags = await this.approvedDesignTags(
      data.flatMap((collection) => collection.tags ?? []),
    );
    await this.removePrivateCommerceTags(data.map((collection) => collection.owner?.brand).filter(Boolean));
    const feedRows = data
      .map((collection: any) => {
        const coverMediaId = (collection as any).coverMediaId as string | null;
        const coverMedia =
          (preferredMediaId ? collection.medias.find((media: any) => media.id === preferredMediaId) : null) ??
          (coverMediaId
            ? collection.medias.find((media: any) => media.id === coverMediaId)
            : null) ??
          collection.medias[0] ??
          null;
        if (!coverMedia) {
          this.logger.debug(
            `[feed-contract] collection excluded missing-ready-cover collectionId=${collection.id}`,
          );
          return null;
        }

        return {
          collection,
          media: coverMedia,
        };
      })
      .filter((row): row is { collection: any; media: any } => Boolean(row));

    const avatarIds = [
      ...new Set(
        feedRows
          .filter((row) => !this.isCollectionBrandOwner(row.collection.owner))
          .map((row) => row.collection.owner?.userProfile?.profileImageFile?.id)
          .filter(
            (id): id is string => typeof id === 'string' && id.length > 0,
          ),
      ),
    ];
    const avatarUrls =
      avatarIds.length &&
      typeof this.uploadService.getBatchVariantDisplayUrls === 'function'
        ? await this.uploadService.getBatchVariantDisplayUrls(
            avatarIds,
            'AVATAR',
          )
        : new Map<string, string>();

    const brandLogoReferences = feedRows.flatMap(({ collection }) => {
      const owner = collection.owner;
      const brand = owner?.brand;
      return brand?.id && typeof brand.logo === 'string' && brand.logo.length
        ? [{ brandId: brand.id, ownerId: owner.id, logo: brand.logo }]
        : [];
    });
    const brandLogos = brandLogoReferences.length && typeof this.uploadService.getBatchPublicBrandLogoAssets === 'function'
      ? await this.uploadService.getBatchPublicBrandLogoAssets(brandLogoReferences)
      : new Map<string, PublicBrandLogoAsset>();

    let isThreadedMap: Record<string, boolean> = {};
    if (requesterId) {
      const mediaIds = feedRows.map((row) => row.media.id);
      if (mediaIds.length) {
        const threaded = await this.prisma.collectionMediaReaction.findMany({
          where: {
            userId: requesterId,
            type: ReactionType.THREAD,
            collectionMediaId: { in: mediaIds },
          },
          select: { collectionMediaId: true },
        });
        const set = new Set(threaded.map((r) => r.collectionMediaId));
        isThreadedMap = mediaIds.reduce(
          (acc, id) => {
            acc[id] = set.has(id);
            return acc;
          },
          {} as Record<string, boolean>,
        );
      }
    }

    let isPatchedBrandMap: Record<string, boolean> = {};
    if (requesterId) {
      const ownerIds = Array.from(
        new Set(
          feedRows
            .map((row) => row.collection?.owner?.id)
            .filter((id): id is string => Boolean(id)),
        ),
      );
      if (ownerIds.length) {
        const patched = await this.prisma.patchConnection.findMany({
          where: {
            requesterId,
            targetId: { in: ownerIds },
            status: PatchStatus.ACCEPTED,
            mode: PatchMode.USER_TO_BRAND,
          },
          select: { targetId: true },
        });
        const patchedSet = new Set(patched.map((row) => row.targetId));
        isPatchedBrandMap = ownerIds.reduce(
          (acc, id) => {
            acc[id] = patchedSet.has(id);
            return acc;
          },
          {} as Record<string, boolean>,
        );
      }
    }

    const items = (
      await Promise.all(
        feedRows.map(async ({ collection, media }) => {
          const owner = this.mapPublicCollectionOwner(collection.owner)!;
          const mediaItems = (
            await Promise.all(
              collection.medias.map((entry: any) =>
                this.buildFeedMediaAsset({
                  id: entry.id,
                  file: entry.file,
                  mediaType: entry.mediaType,
                  orderIndex: entry.orderIndex,
                }),
              ),
            )
          ).filter((asset): asset is FeedMediaAssetDto => Boolean(asset));
          if (mediaItems.length === 0) {
            this.logger.debug(
              `[feed-contract] collection excluded no-valid-media collectionId=${collection.id}`,
            );
            return null;
          }
          const primaryMedia =
            mediaItems.find((asset) => asset.id === media.id) ?? null;
          if (!primaryMedia) {
            this.logger.debug(
              `[feed-contract] media excluded unavailable-primary collectionId=${collection.id} mediaId=${media.id}`,
            );
            return null;
          }

          const avatar = await this.buildFeedBrandAvatar(
            collection.owner,
            avatarUrls,
            brandLogos,
          );
          const logoFileId =
            avatar?.fileId ??
            owner.profileImageId ??
            owner.profileImageFile?.id ??
            null;
          const combinedCommentsCount =
            (collection.commentsCount ?? 0) + (media.commentsCount ?? 0);
          const commentsCount =
            countsPolicy === 'combined'
              ? combinedCommentsCount
              : (media.commentsCount ?? collection.commentsCount ?? 0);

          const base = {
            id: media.id,
            collectionId: collection.id,
            designId: collection.id,
            legacyCollectionId: collection.id,
            entityType: 'DESIGN',
            sourceType: 'DESIGN',
            title: collection.title ?? '',
            description: collection.description ?? null,
            brand: {
              id: owner.id,
              name: owner.brandFullName ?? owner.username ?? 'Brand',
              username: owner.username ?? null,
              avatar,
              acceptsOrders: owner.acceptsOrders,
            },
            primaryMedia,
            mediaItems,
            stats: {
              likes:
                collection._count?.reactions ?? collection.threadsCount ?? 0,
              comments: commentsCount,
              threads: media.threadsCount ?? 0,
              patches: collection.collectionCollabsCount ?? 0,
            },
            viewerState: {
              isLiked: false,
              isThreaded: requesterId ? !!isThreadedMap[media.id] : false,
              isPatched: requesterId ? !!isPatchedBrandMap[owner.id] : false,
              canBag: Boolean(collection.customOrderEnabled),
              isBagged: false,
            },
            tags: (collection.tags ?? []).filter((tag: string) => approvedTags.has(tag)),
            createdAt: collection.createdAt.toISOString(),
            updatedAt: collection.updatedAt.toISOString(),
            coverMediaId: (collection as any).coverMediaId ?? media.id,
            mediaType: media.mediaType,
            mediaFileId: media.fileUploadId,
            mediaUrl: primaryMedia.displayUrl,
            collectionTitle: collection.title ?? '',
            collectionDescription: collection.description ?? '',
            minPrice: collection.minPrice,
            maxPrice: collection.maxPrice,
            saleMinPrice: collection.saleMinPrice,
            saleMaxPrice: collection.saleMaxPrice,
            saleStartAt: collection.saleStartAt,
            saleEndAt: collection.saleEndAt,
            sizingMode: collection.sizingMode,
            customMeasurementKeys: collection.customMeasurementKeys ?? [],
            customAvailable: collection.customOrderEnabled === true,
            acceptsOrders: owner.acceptsOrders,
            threadsCount: media.threadsCount,
            commentsCount: media.commentsCount,
            collectionCollabCount: collection.collectionCollabsCount,
            brandId: owner.id,
            brandName: owner.brandFullName ?? owner.username ?? 'Brand',
            username: owner.username ?? '',
            brandLogo: avatar?.displayUrl ?? (this.isCollectionBrandOwner(collection.owner) ? null : owner.profileImage ?? null),
            brandLogoFileId: logoFileId ?? null,
            isThreaded: requesterId ? !!isThreadedMap[media.id] : false,
            isPatched: requesterId ? !!isPatchedBrandMap[owner.id] : false,
          };

          if (countsPolicy === 'combined') {
            (base as any).combinedCommentsCount = combinedCommentsCount;
          }

          return base;
        }),
      )
    ).filter((item): item is NonNullable<typeof item> => Boolean(item));

    return items;
  }

  async getRunwayDiscovery(req: DiscoveryRequest) {
    if (!this.runwayDiscovery) throw new ServiceUnavailableException('Discovery is temporarily unavailable');
    const page = await this.runwayDiscovery.page(req);
    const rows = page.ids.length ? await this.prisma.collection.findMany({
      where: {
        id: { in: page.ids }, domain:'DESIGN', status:'PUBLISHED',
        visibility:CollectionVisibility.PUBLIC, deletedAt:null, isFeaturedBlocked:false,
        owner:{AND:[ownerInGoodStandingWhere(),{deactivatedAt:null,OR:[
          {brand:{is:null}},{brand:{is:{isFeaturedBlocked:false}}},
        ]}]},
        medias:{some:this.marketReadyMediaWhere()},
      },
      include:this.marketFeedInclude(),
    }) : [];
    const byId = new Map(rows.map(row => [row.id,row]));
    const visible = await this.runwayDiscovery.revalidate(req,page.ids);
    const ordered = page.ids.filter(id=>visible.has(id)).map(id=>byId.get(id)).filter(Boolean);
    return {
      items: await this.buildMarketFeedItems(ordered,req.requesterId,'combined'),
      hasNextPage:page.hasNextPage,nextCursor:page.nextCursor,
      metadata:{ranking:DISCOVERY_POLICY,sort:req.sort,anchorDesignId:req.anchorDesignId},
    };
  }

  async getRunwayPinnedFeed(options: {
    query?: string;
    anchorDesignId?: string;
    anchorMediaId?: string;
    cursor?: string;
    limit?: number;
    requesterId?: string;
  }): Promise<RunwayPinnedFeedResult> {
    const rawQuery = String(options.query ?? '').trim();
    const take = Math.min(Math.max(options.limit ?? 20, 1), 40);
    const analysis = this.searchCore.analyzeQuery(rawQuery);
    const normalizedQuery = analysis.normalizedQuery;
    const matchTokens = this.searchCore.significantTokens(analysis.tokens);
    const anchorId = options.anchorDesignId?.trim();

    const buildResponse = (params: {
      items: any[];
      nextCursor: string | null;
      hasMore: boolean;
      anchorIncluded: boolean;
      anchorStatus: RunwayAnchorStatus;
      exhaustedReason: RunwayExhaustedReason;
    }): RunwayPinnedFeedResult => ({
      feedMode: 'searchPinned',
      query: rawQuery,
      items: params.items,
      nextCursor: params.nextCursor,
      hasMore: params.hasMore,
      anchorIncluded: params.anchorIncluded,
      exhaustedReason: params.exhaustedReason,
      searchContext: {
        normalizedQuery,
        matchedTokens: matchTokens,
        anchorDesignId: options.anchorDesignId ?? null,
        anchorStatus: params.anchorStatus,
      },
      routeHints: {
        defaultFeedAvailable: true,
        broadenAvailable: true,
      },
    });

    if (!normalizedQuery && (!anchorId || options.cursor)) {
      return buildResponse({
        items: [],
        nextCursor: null,
        hasMore: false,
        anchorIncluded: false,
        anchorStatus: 'NONE',
        exhaustedReason: 'EMPTY_QUERY',
      });
    }

    let keyset: { u: string; i: string } | null = null;
    if (options.cursor) {
      keyset = this.decodeRunwayCursor(options.cursor);
      if (!keyset) {
        return buildResponse({
          items: [],
          nextCursor: null,
          hasMore: false,
          anchorIncluded: false,
          anchorStatus: 'NONE',
          exhaustedReason: 'INVALID_CURSOR',
        });
      }
    }

    const baseWhere: Prisma.CollectionWhereInput = {
      domain: 'DESIGN',
      status: 'PUBLISHED',
      visibility: CollectionVisibility.PUBLIC,
      deletedAt: null,
      medias: { some: this.marketReadyMediaWhere() },
    } as Prisma.CollectionWhereInput;

    let anchorItem: any = null;
    let anchorStatus: RunwayAnchorStatus = 'NONE';
    if (!keyset && anchorId) {
      if (!isUuid(anchorId)) {
        anchorStatus = 'NOT_VISIBLE';
      } else {
        const anchorRow = await this.prisma.collection.findFirst({
          where: { AND: [baseWhere, { id: anchorId }] },
          include: this.marketFeedInclude(),
        });
        if (anchorRow) {
          const built = await this.buildMarketFeedItems(
            [anchorRow],
            options.requesterId,
            undefined,
            options.anchorMediaId,
          );
          if (built.length > 0) {
            anchorItem = built[0];
            anchorStatus = 'INCLUDED';
          } else {
            anchorStatus = 'NOT_VISIBLE';
          }
        } else {
          anchorStatus = 'NOT_VISIBLE';
        }
      }
    }

    const anchorIncluded = anchorStatus === 'INCLUDED';
    if (!normalizedQuery) {
      return buildResponse({
        items: anchorItem ? [anchorItem] : [],
        nextCursor: null,
        hasMore: false,
        anchorIncluded,
        anchorStatus,
        exhaustedReason: anchorIncluded ? 'NO_MORE_MATCHES' : 'ANCHOR_NOT_VISIBLE',
      });
    }

    const matchedLimit = Math.max(anchorIncluded ? take - 1 : take, 1);

    const approvedTags = await this.approvedPinnedDesignTags(matchTokens);
    const matchWhere = this.buildDesignMatchWhere(normalizedQuery, matchTokens, approvedTags);
    const keysetWhere: Prisma.CollectionWhereInput | null = keyset
      ? {
          OR: [
            { updatedAt: { lt: new Date(keyset.u) } },
            {
              AND: [
                { updatedAt: new Date(keyset.u) },
                { id: { lt: keyset.i } },
              ],
            },
          ],
        }
      : null;

    const excludeAnchorId = anchorId && isUuid(anchorId) ? anchorId : null;
    const where: Prisma.CollectionWhereInput = {
      AND: [
        baseWhere,
        matchWhere,
        ...(excludeAnchorId ? [{ id: { not: excludeAnchorId } }] : []),
        ...(keysetWhere ? [keysetWhere] : []),
      ],
    };

    const matchedRows = await this.prisma.collection.findMany({
      where,
      take: matchedLimit + 1,
      orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
      include: this.marketFeedInclude(),
    });

    const hasMore = matchedRows.length > matchedLimit;
    const pageRows = hasMore ? matchedRows.slice(0, matchedLimit) : matchedRows;
    const matchedItems = await this.buildMarketFeedItems(
      pageRows,
      options.requesterId,
    );

    const items = anchorItem ? [anchorItem, ...matchedItems] : matchedItems;

    const lastRow = pageRows[pageRows.length - 1];
    const nextCursor =
      hasMore && lastRow
        ? this.encodeRunwayCursor(lastRow.updatedAt, lastRow.id)
        : null;

    let exhaustedReason: RunwayExhaustedReason = 'NONE';
    if (!hasMore) {
      if (matchedItems.length === 0 && anchorStatus === 'NOT_VISIBLE') {
        exhaustedReason = 'ANCHOR_NOT_VISIBLE';
      } else {
        exhaustedReason = 'NO_MORE_MATCHES';
      }
    }

    this.logger.debug(
      `[feed] runway-pinned query='${normalizedQuery}' tokens=${matchTokens.length} anchor=${anchorStatus} items=${items.length} hasMore=${hasMore} reason=${exhaustedReason}`,
    );

    return buildResponse({
      items,
      nextCursor,
      hasMore,
      anchorIncluded,
      anchorStatus,
      exhaustedReason,
    });
  }

  private buildDesignMatchWhere(
    normalizedQuery: string,
    tokens: string[],
    approvedTags: ReadonlySet<string>,
  ): Prisma.CollectionWhereInput {
    const or: Prisma.CollectionWhereInput[] = [
      { title: { contains: normalizedQuery, mode: 'insensitive' } },
      { description: { contains: normalizedQuery, mode: 'insensitive' } },
      {
        category: {
          is: {
            OR: [
              { name: { contains: normalizedQuery, mode: 'insensitive' } },
              { slug: { contains: normalizedQuery, mode: 'insensitive' } },
            ],
          },
        },
      },
    ];

    if (tokens.length > 0) {
      const canonicalTagNames = [...approvedTags];
      if (canonicalTagNames.length) or.push({ tags: { hasSome: canonicalTagNames } });
      for (const token of tokens) {
        or.push({ title: { contains: token, mode: 'insensitive' } });
        or.push({ description: { contains: token, mode: 'insensitive' } });
      }
    }

    return { OR: or };
  }

  private encodeRunwayCursor(updatedAt: Date, id: string): string {
    const payload = JSON.stringify({ u: updatedAt.toISOString(), i: id });
    return Buffer.from(payload, 'utf8').toString('base64url');
  }

  private decodeRunwayCursor(cursor: string): { u: string; i: string } | null {
    try {
      const decoded = Buffer.from(cursor, 'base64url').toString('utf8');
      const parsed = JSON.parse(decoded) as { u?: unknown; i?: unknown };
      if (
        typeof parsed?.u !== 'string' ||
        typeof parsed?.i !== 'string' ||
        Number.isNaN(new Date(parsed.u).getTime())
      ) {
        return null;
      }
      return { u: parsed.u, i: parsed.i };
    } catch {
      return null;
    }
  }

  async finalizeCollection(
    collectionId: string,
    userId: string,
    dto: FinalizeCollectionDto,
    scope?: CollectionScope,
  ) {
    const resolvedScope = this.normalizeCollectionScope(scope);
    const expectedDomain = this.scopeToDomain(resolvedScope);
    const hasCompletions =
      Array.isArray(dto.completions) && dto.completions.length > 0;
    if (expectedDomain === 'STORE') {
      if(dto.mediaManifest)throw new BadRequestException('Media manifest is only supported for designs');
      return this.finalizeStoreCollection(collectionId, userId, dto);
    }
    if ((dto.completions?.length ?? 0) > DESIGN_MAX_MEDIA_COUNT) {
      throw new BadRequestException(
        `Maximum ${DESIGN_MAX_MEDIA_COUNT} files per design`,
      );
    }

    await this.assertOwner(collectionId, userId, expectedDomain ?? 'DESIGN');
    const collection = await this.prisma.collection.findUnique({
      where: { id: collectionId },
    });

    if (!collection) {
      throw new NotFoundException('Collection not found');
    }

    if (expectedDomain && (collection as any).domain !== expectedDomain) {
      throw new BadRequestException(
        'Finalize requested with design scope for a store collection.',
      );
    }

    const requestedAction =
      dto.action ?? (dto.shouldPublish === false ? 'draft' : 'publish');

    const currentStatus = collection.status as CollectionStatus;
    const emptyDraftMetadataOnly=isEmptyDraftMetadataManifest(dto.mediaManifest);
    if(emptyDraftMetadataOnly&&(resolvedScope!=='design'||currentStatus!==CollectionStatus.DRAFT||dto.action!=='draft'||(dto.shouldPublish!==undefined&&dto.shouldPublish!==false)||
      (dto.completions!==undefined&&(!Array.isArray(dto.completions)||dto.completions.length!==0))||!dto.collectionMetadata))
      throw new BadRequestException('Empty design metadata mode requires an existing empty draft and no completions.');

    if (currentStatus === CollectionStatus.PUBLISHED) {
      if(dto.mediaManifest)assertMediaAdditionAllowed(currentStatus);
      if (requestedAction === 'draft') {
        throw new BadRequestException(
          'This collection is already published. Unpublish it before saving draft changes, or discard the draft.',
        );
      }
      {
        const published = await this.prisma.collection.findUnique({
          where: { id: collectionId },
          include: {
            owner: { select: this.selectCollectionOwnerDisplay() },
            medias: { include: { file: true }, orderBy: { orderIndex: 'asc' } },
            _count: {
              select: {
                reactions: true,
                comments: true,
                collectionCollabs: true,
                views: true,
              },
            },
          },
        });
        if (published?.status === CollectionStatus.PUBLISHED) {
          if (hasCompletions) {
            const completions = dto.completions!;
            const attached = new Set(published.medias
              .filter(({ file }) => file?.userId === userId)
              .map(({ fileUploadId }) => fileUploadId));
            if (completions.some(({ fileId }) => !attached.has(fileId))) {
              assertMediaAdditionAllowed(published.status);
            }
            const presigns = await this.prisma.presignedUpload.findMany({
              where: { id: { in: completions.map(({ fileId }) => fileId) }, userId, status: 'USED' },
              select: { id: true, s3Key: true },
            });
            const expectedKeys = new Map(presigns.map(({ id, s3Key }) => [id, s3Key]));
            if (completions.some(({ fileId, s3Key }) => expectedKeys.get(fileId) !== s3Key)) {
              assertMediaAdditionAllowed(published.status);
            }
          }
          const pendingRevision =
            await this.findPendingLiveDesignRevision(collectionId);
          return {
            ...published,
            owner: this.mapCollectionOwner(published.owner),
            ...(pendingRevision ? { pendingRevision } : {}),
          };
        }
      }
      throw new ConflictException('This design changed. Refresh it before saving again.');
    } else if (currentStatus !== CollectionStatus.DRAFT) {
      if (!RESUBMITTABLE_COLLECTION_STATUSES.has(currentStatus)) {
        throw new BadRequestException(
          `This ${resolvedScope === 'design' ? 'design' : 'collection'} is ${describeCollectionStatus(currentStatus)} and cannot be published from here.`,
        );
      }
    }

    if (requestedAction === 'publish') {
      await this.ensureAdminRepublishUnlocked('Collection', collectionId);
    }

    if(dto.mediaManifest){
      if(collection.domain!=='DESIGN'||dto.coverMediaId!==undefined||dto.collectionMetadata?.coverMediaId!==undefined||!['draft','publish'].includes(requestedAction))
        throw new BadRequestException('Invalid design manifest cover or scope');
      const shape=validateDesignManifestShape(dto.mediaManifest,(dto.completions??[]).map(item=>item.fileId),dto.coverIndex);
      if((dto.completions??[]).some(item=>!Number.isSafeInteger(item.actualSize)||item.actualSize<1||typeof item.actualMimeType!=='string'||!item.actualMimeType.trim()))
        throw new BadRequestException('Invalid replacement upload metadata');
      await this.prisma.$transaction(async tx=>{
        const current=await this.lockDesignMutation(tx,collectionId,collection);
        await this.ensureAdminRepublishUnlocked('Collection',collectionId,tx);
        if(emptyDraftMetadataOnly) await assertEmptyDraftMetadataState(tx,current,userId,dto.draftVersion,dto.draftSessionToken);
        else await assertDesignManifestAuthority(tx,current,userId,dto.draftVersion,dto.draftSessionToken,shape.retained.length<dto.mediaManifest!.baseMediaIds.length);
        this.resolveDesignManifestPrices(dto.collectionMetadata,current);
        const rows=await tx.collectionMedia.findMany({where:{collectionId},select:{id:true},orderBy:[{orderIndex:'asc'},{id:'asc'}]});
        if(rows.length!==dto.mediaManifest!.baseMediaIds.length||rows.some((row,index)=>row.id!==dto.mediaManifest!.baseMediaIds[index]))
          throw new ConflictException('Design media changed. Reopen the editor before retrying.');
      });
    } else {
      await this.assertDraftVersionUnchanged({collectionId,ownerId:collection.ownerId,clientVersion:dto.draftVersion,
        serverVersion:collection.draftVersion,draftSessionToken:dto.draftSessionToken});
      await this.enforceDraftSessionLock(collectionId,collection.ownerId,dto.draftSessionToken);
    }
    let manifestDetached: Array<{id:string;userId:string}>=[];

    if (!hasCompletions) {
      const previousVisibility = collection.visibility;
      if (
        !dto.mediaManifest &&
        !dto.collectionMetadata &&
        !dto.action &&
        dto.shouldPublish === undefined
      ) {
        throw new BadRequestException('Missing upload completions');
      }
      const metadata = dto.collectionMetadata ?? {};
      const action =
        dto.action ?? (dto.shouldPublish === false ? 'draft' : 'publish');
      const normalizedFilterValueIds = this.normalizeFilterValueIds(
        metadata.filterValueIds,
      );
      let validatedFilterValueIds = normalizedFilterValueIds;
      const shouldUpdateFilters = Array.isArray(metadata.filterValueIds);
      const resolvedNextTags = Array.isArray(metadata.tags)
        ? sanitizeTags(metadata.tags, 30)
        : (collection.tags ?? []);
      if (
        !dto.mediaManifest && this.tagIndex &&
        Array.isArray(metadata.tags) &&
        resolvedNextTags.length > 0
      ) {
        await this.tagIndex.registerPendingCreatorTags(
          resolvedNextTags,
          userId,
          30,
        );
      }

      if (action === 'publish') {
        const nextTitle = metadata.title ?? collection.title;
        if (!nextTitle || !nextTitle.trim()) {
          throw new BadRequestException('Title is required to publish');
        }
        if (resolvedNextTags.length === 0) {
          throw new BadRequestException('Add at least one hashtag.');
        }
        if (
          !metadata.pendingCategorySuggestionId &&
          !(collection as any).pendingCategorySuggestionId
        ) {
          const nextCategoryId = metadata.categoryId ?? collection.categoryId;
          if (!nextCategoryId) {
            throw new BadRequestException('Choose what this item is.');
          }
          await this.assertActiveCategory(nextCategoryId);

          const nextCategoryTypeId =
            metadata.categoryTypeId ?? (collection as any).categoryTypeId;
          if (!nextCategoryTypeId) {
            throw new BadRequestException('Choose a garment type.');
          }
          await this.assertCategoryTypeMatchesCategory(
            nextCategoryId,
            nextCategoryTypeId,
          );
        }
        this.assertAudienceForPublish(metadata.type ?? collection.type);
        validatedFilterValueIds = await this.assertStructuredFiltersForPublish(
          'COLLECTION',
          collectionId,
          shouldUpdateFilters ? normalizedFilterValueIds : undefined,
        );
        await this.assertDesignCustomOrderPublishReady(
          collectionId,
          collection.ownerId,
        );
      }

      if (
        metadata.categoryId !== undefined ||
        metadata.categoryTypeId !== undefined
      ) {
        const nextCategoryId = metadata.categoryId ?? collection.categoryId;
        const nextCategoryTypeId =
          metadata.categoryTypeId ?? (collection as any).categoryTypeId;
        if (nextCategoryId) {
          await this.assertActiveCategory(nextCategoryId);
        }
        if (nextCategoryTypeId) {
          await this.assertCategoryTypeMatchesCategory(
            nextCategoryId,
            nextCategoryTypeId,
          );
        }
      }

      const updated = await this.prisma.$transaction(async (tx) => {
        const isStoreDomain = (collection as any).domain === 'STORE';

        if (!isStoreDomain) {
          const current = await this.lockDesignMutation(
            tx,
            collectionId,
            collection,
          );
          if (action === 'publish') {
            await this.ensureAdminRepublishUnlocked('Collection', collectionId, tx);
          }
          if(emptyDraftMetadataOnly){
            await this.ensureAdminRepublishUnlocked('Collection',collectionId,tx);
            await assertEmptyDraftMetadataState(tx,current,userId,dto.draftVersion,dto.draftSessionToken);
          }
          const manifestPrices = dto.mediaManifest ? this.resolveDesignManifestPrices(metadata,current) : undefined;
          const taxonomy = await resolveDesignTaxonomy(
            tx,
            metadata,
            current,
            { actorUserId: userId, ownerUserId: current.ownerId },
            action === 'publish',
          );
          const brand =
            action === 'publish'
              ? (dto.mediaManifest ? await this.lockManifestBrand(tx,current.ownerId) : await tx.brand.findUnique({
                  where: { ownerId: collection.ownerId },
                  select: { id: true },
                }))
              : null;
          const publicationDecision =
            action === 'publish' && this.contentIntegrity
              ? (dto.mediaManifest ? await this.contentIntegrity.resolvePublicationDecision(brand?.id,tx) : await this.contentIntegrity.resolvePublicationDecision(brand?.id))
              : null;
          const nextStatus =
            action === 'publish'
              ? (publicationDecision?.publicationStatus ??
                CollectionStatus.PUBLISHED)
              : CollectionStatus.DRAFT;
          let manifestCover: string | undefined;
          if(dto.mediaManifest){
            await this.ensureAdminRepublishUnlocked('Collection',collectionId,tx);
            if(this.tagIndex&&Array.isArray(metadata.tags)&&resolvedNextTags.length>0)
              await this.tagIndex.registerPendingCreatorTags(resolvedNextTags,userId,30,tx);
            if(action==='publish')await this.assertDesignCustomOrderPublishReady(collectionId,current.ownerId,tx);
            if(shouldUpdateFilters&&this.categoriesService)await this.categoriesService.setEntityFilters('COLLECTION',collectionId,validatedFilterValueIds,tx);
            if(!emptyDraftMetadataOnly){
              const result=await reconcileDesignMediaManifest(tx,current,userId,[],dto.mediaManifest,dto.coverIndex,dto.draftVersion,dto.draftSessionToken,this.contentIntegrity,action==='publish');
              manifestCover=result.coverMediaId;manifestDetached=result.detached;
            }
          }
          if (action === 'publish') {
            if (this.contentIntegrity) {
              await this.contentIntegrity.assertCollectionHasPublishableMedia(
                tx,
                collectionId,
                {
                  ownerUserId: collection.ownerId,
                  brandId: brand?.id,
                  backfillMissingSlots: !dto.mediaManifest,
                },
              );
            } else {
              const mediaCount = await tx.collectionMedia.count({
                where: { collectionId },
              });
              if (mediaCount < DESIGN_REQUIRED_MEDIA_COUNT) {
                throw new BadRequestException(
                  `Front, Back, Left, and Right media are required to publish (${DESIGN_REQUIRED_MEDIA_COUNT} media minimum).`,
                );
              }
              if (mediaCount > DESIGN_MAX_MEDIA_COUNT) {
                throw new BadRequestException(
                  `Maximum ${DESIGN_MAX_MEDIA_COUNT} design media assets can be published.`,
                );
              }
            }
          }

          const now = new Date();
          const updatedCollection = await tx.collection.update({
            where: { id: collectionId },
            data: {
              title: metadata.title ?? collection.title,
              description: metadata.description ?? collection.description,
              visibility: metadata.visibility ?? collection.visibility,
              type: metadata.type ?? collection.type,
              ...taxonomy,
              domain: 'DESIGN',
              isAvailableInStore: false,
              tags: resolvedNextTags,
              ...(manifestPrices ?? {minPrice: collection.minPrice, maxPrice: collection.maxPrice}),
              saleMinPrice: collection.saleMinPrice,
              saleMaxPrice: collection.saleMaxPrice,
              ...designSizingFields(),
              ...clearUploadIncomplete(collection.draftReason),
              customGender:
                metadata.customGender ?? (collection as any).customGender,
              customMeasurementKeys: Array.isArray(
                metadata.customMeasurementKeys,
              )
                ? this.normalizeMeasurementKeys(metadata.customMeasurementKeys)
                : (collection as any).customMeasurementKeys,
              customFreeformPointIds: Array.isArray(
                metadata.customFreeformPointIds,
              )
                ? metadata.customFreeformPointIds
                : (collection as any).customFreeformPointIds,
              fitPreference:
                metadata.fitPreference ?? (collection as any).fitPreference,
              targetAgeGroup:
                metadata.targetAgeGroup ?? (collection as any).targetAgeGroup,
              status: nextStatus,
              ...(manifestCover!==undefined?{coverMediaId:manifestCover}:{}),
              ...(action === 'draft'
                ? { lastActivityAt: now, draftVersion: { increment: 1 } }
                : dto.mediaManifest ? {draftVersion:{increment:1}} : {}),
            },
          });
          if (
            action === 'publish' &&
            publicationDecision?.requiresPreReview &&
            this.contentIntegrity
          ) {
            const submission = await this.contentIntegrity.createSubmission(
              tx,
              {
                entityType: ContentEntityType.DESIGN,
                legacyCollectionId: collectionId,
                brandId: brand?.id,
                submittedById: userId,
                previousStatus: collection.status as CollectionStatus,
              },
            );
            await this.contentIntegrity.notifyContentSubmitted(
              collection.ownerId,
              {
                submissionId: submission.id,
                entityType: ContentEntityType.DESIGN,
                collectionId,
                title: updatedCollection.title,
                message: 'Your design was submitted for review.',
              },
              undefined,
              tx,
            );
          }
          return updatedCollection;
        }

        const links = await tx.storeCollectionProduct.findMany({
          where: { collectionId },
          include: {
            product: {
              select: {
                id: true,
                price: true,
                salePrice: true,
                saleStartAt: true,
                saleEndAt: true,
                isActive: true,
                publicationStatus: true,
                deletedAt: true,
                publishAt: true,
                archivedAt: true,
                images: true,
                thumbnail: true,
                variants: { select: { price: true } },
              },
            },
          },
        });

        if (action === 'publish' && links.length === 0) {
          throw new BadRequestException('Cannot publish without products');
        }

        const now = new Date();
        const activeProducts = links.filter((l) => {
          const p = l.product;
          if (!p || p.deletedAt || p.archivedAt || !p.isActive ||
            p.publicationStatus !== CollectionStatus.PUBLISHED) return false;
          if (p.publishAt && p.publishAt > now) return false;
          return true;
        });

        if (action === 'publish') {
          const hasProductMedia = activeProducts.some((l) => {
            const p = l.product;
            const images = Array.isArray(p.images)
              ? p.images.filter(Boolean)
              : [];
            return images.length > 0 || Boolean(p.thumbnail);
          });
          if (!hasProductMedia) {
            throw new BadRequestException(
              'At least one product image is required to publish',
            );
          }
        }

        const prices = activeProducts
          .map((l) => {
            const p = l.product;
            const variantPrices = Array.isArray(p.variants)
              ? p.variants.map((v) => Number(v.price || 0)).filter((v) => v > 0)
              : [];
            if (variantPrices.length > 0) return Math.min(...variantPrices);
            return Number(p.price || 0);
          })
          .filter((v) => v > 0);

        const maxPrices = activeProducts
          .map((l) => {
            const p = l.product;
            const variantPrices = Array.isArray(p.variants)
              ? p.variants.map((v) => Number(v.price || 0)).filter((v) => v > 0)
              : [];
            if (variantPrices.length > 0) return Math.max(...variantPrices);
            return Number(p.price || 0);
          })
          .filter((v) => v > 0);

        const salePrices = activeProducts
          .map((l) => {
            const p = l.product;
            if (!p.salePrice) return null;
            if (p.saleStartAt && p.saleStartAt > now) return null;
            if (p.saleEndAt && p.saleEndAt < now) return null;
            return Number(p.salePrice);
          })
          .filter((v): v is number => typeof v === 'number' && v > 0);

        const updatedCollection = await tx.collection.update({
          where: { id: collectionId },
          data: {
            title: metadata.title ?? collection.title,
            description: metadata.description ?? collection.description,
            visibility: metadata.visibility ?? collection.visibility,
            type: metadata.type ?? collection.type,
            categoryId: metadata.categoryId ?? collection.categoryId,
            categoryTypeId:
              metadata.categoryTypeId ?? (collection as any).categoryTypeId,
            domain: (collection as any).domain === 'STORE' ? 'STORE' : 'DESIGN',
            isAvailableInStore: (collection as any).domain === 'STORE',
            tags: resolvedNextTags,
            minPrice: prices.length ? Math.min(...prices) : null,
            maxPrice: maxPrices.length ? Math.max(...maxPrices) : null,
            saleMinPrice: salePrices.length ? Math.min(...salePrices) : null,
            saleMaxPrice: salePrices.length ? Math.max(...salePrices) : null,
            status: action === 'publish' ? 'PUBLISHED' : 'DRAFT',
            ...(action === 'draft'
              ? { lastActivityAt: now, draftVersion: { increment: 1 } }
              : {}),
          },
        });
        return updatedCollection;
      });

      await this.cleanupManifestDetachedFiles(manifestDetached);
      if (
        (metadata.visibility ?? collection.visibility) !== previousVisibility &&
        (metadata.visibility ?? collection.visibility) ===
          CollectionVisibility.PRIVATE
      ) {
        await this.handleVisibilityChange(collectionId, 'PRIVATE', userId);
      }
      const previousIndexedTags = this.getIndexedCollectionTags(
        {
          status: collection.status,
          visibility: collection.visibility as CollectionVisibility,
          deletedAt: collection.deletedAt,
          tags: collection.tags ?? [],
        },
        collection.tags ?? [],
      );
      const nextIndexedTags = this.getIndexedCollectionTags(
        {
          status:
            (updated as any).status ??
            (action === 'publish' ? 'PUBLISHED' : 'DRAFT'),
          visibility: (metadata.visibility ??
            collection.visibility) as CollectionVisibility,
          deletedAt: null,
          tags: resolvedNextTags,
        },
        resolvedNextTags,
      );
      const shouldSyncCollectionTags =
        Array.isArray(metadata.tags) ||
        !this.areTagsEqual(previousIndexedTags, nextIndexedTags);

      if (this.systemTags && shouldSyncCollectionTags) {
        await this.systemTags.syncTags(previousIndexedTags, nextIndexedTags);
      }
      if (this.tagIndex && shouldSyncCollectionTags) {
        await this.tagIndex.syncEntityTags(
          TAG_ENTITY_TYPE.COLLECTION,
          collectionId,
          previousIndexedTags,
          nextIndexedTags,
          { maxCount: 30, actorId: userId },
        );
      }

      if (!dto.mediaManifest && shouldUpdateFilters && this.categoriesService) {
        await this.categoriesService.setEntityFilters(
          'COLLECTION',
          collectionId,
          validatedFilterValueIds,
        );
      }

      return updated;
    }

    if ((collection as any).domain === 'STORE') {
      throw new BadRequestException(
        'Store collections cannot be finalized with media uploads.',
      );
    }

    const completionIds = new Set<string>();
    for (const c of dto.completions ?? []) {
      if (completionIds.has(c.fileId)) {
        throw new BadRequestException('Duplicate completion fileId');
      }
      completionIds.add(c.fileId);
    }

    const presigns = await this.prisma.presignedUpload.findMany({
      where: { id: { in: [...completionIds] } },
    });
    const presignsById = new Map(
      presigns.map((presign) => [presign.id, presign]),
    );
    for (const completion of dto.completions ?? []) {
      const presign = presignsById.get(completion.fileId);
      if (!presign) throw new BadRequestException('Presign record not found');
      if (presign.userId !== userId)
        throw new ForbiddenException('Presign record does not belong to user');
      if ((dto.mediaManifest && presign.collectionId !== collectionId) || (presign.collectionId && presign.collectionId !== collectionId))
        throw new BadRequestException(
          'Presign record not linked to collection',
        );
      if (presign.s3Key !== completion.s3Key)
        throw new BadRequestException('S3 key mismatch for presign record');
    }
    const verifiedFiles = await Promise.all(
      (dto.completions ?? []).map(async (completion) => {
        const presign = presignsById.get(completion.fileId)!;
        const fileUpload = await this.uploadService.createFileRecordFromPresign(
          completion.fileId,
          userId,
          completion.s3Key,
          completion.actualMimeType,
          completion.actualSize,
          undefined,
          { presignSnapshot: presign },
        );

        return {
          file: fileUpload,
          uploadId: completion.fileId,
          completion,
          orderIndex: presign.orderIndex ?? null,
          viewSlot:
            (completion as any).viewSlot ?? (presign as any).viewSlot ?? null,
        };
      }),
    );

    if(!dto.mediaManifest)await this.prisma.$transaction(
      (tx) =>
        attachFinalizedMedia(
          tx,
          collection,
          userId,
          verifiedFiles,
          this.contentIntegrity,
        ),
      { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
    );

    let coverMediaId: string | null = dto.coverMediaId ?? null;
    if(dto.mediaManifest){ /* Cover is resolved from the validated final sequence inside the transaction. */ }
    else if (coverMediaId) {
      const belongs = await this.prisma.collectionMedia.findFirst({
        where: { id: coverMediaId, collectionId },
        select: { id: true },
      });
      if (!belongs) {
        throw new BadRequestException(
          'coverMediaId does not belong to collection',
        );
      }
    } else if (typeof dto.coverIndex === 'number') {
      const cover = await this.prisma.collectionMedia.findFirst({
        where: { collectionId, orderIndex: dto.coverIndex },
        select: { id: true },
      });
      coverMediaId = cover?.id ?? null;
    } else {
      const first = await this.prisma.collectionMedia.findFirst({
        where: { collectionId },
        orderBy: { orderIndex: 'asc' },
        select: { id: true },
      });
      coverMediaId = first?.id ?? null;
    }

    const completionAction =
      dto.action ?? (dto.shouldPublish === false ? 'draft' : 'publish');
    let completionBrand =
      !dto.mediaManifest && completionAction === 'publish'
        ? await this.prisma.brand.findUnique({
            where: { ownerId: collection.ownerId },
            select: { id: true },
          })
        : null;
    let completionPublicationDecision =
      !dto.mediaManifest && completionAction === 'publish' && this.contentIntegrity
        ? await this.contentIntegrity.resolvePublicationDecision(
            completionBrand?.id,
          )
        : null;
    let newStatus =
      completionAction === 'publish'
        ? (completionPublicationDecision?.publicationStatus ??
          CollectionStatus.PUBLISHED)
        : CollectionStatus.DRAFT;
    const completionMetadata = dto.collectionMetadata ?? {};
    const completionResolvedTags = Array.isArray(completionMetadata.tags)
      ? sanitizeTags(completionMetadata.tags, 30)
      : (collection.tags ?? []);
    if (
      !dto.mediaManifest && this.tagIndex &&
      Array.isArray(completionMetadata.tags) &&
      completionResolvedTags.length > 0
    ) {
      await this.tagIndex.registerPendingCreatorTags(
        completionResolvedTags,
        userId,
        30,
      );
    }
    const completionFilterValueIds = this.normalizeFilterValueIds(
      completionMetadata.filterValueIds,
    );
    let validatedCompletionFilterValueIds = completionFilterValueIds;
    if (completionAction === 'publish') {
      const nextTitle = completionMetadata.title ?? collection.title;
      if (!nextTitle || !nextTitle.trim()) {
        throw new BadRequestException('Title is required to publish');
      }
      if (completionResolvedTags.length === 0) {
        throw new BadRequestException('Add at least one hashtag.');
      }
      if (
        !completionMetadata.pendingCategorySuggestionId &&
        !(collection as any).pendingCategorySuggestionId
      ) {
        const nextCategoryId =
          completionMetadata.categoryId ?? collection.categoryId;
        if (!nextCategoryId) {
          throw new BadRequestException('Choose what this item is.');
        }
        await this.assertActiveCategory(nextCategoryId);
        const nextCategoryTypeId =
          completionMetadata.categoryTypeId ??
          (collection as any).categoryTypeId;
        if (!nextCategoryTypeId) {
          throw new BadRequestException('Choose a garment type.');
        }
        await this.assertCategoryTypeMatchesCategory(
          nextCategoryId,
          nextCategoryTypeId,
        );
      }
      this.assertAudienceForPublish(completionMetadata.type ?? collection.type);
      validatedCompletionFilterValueIds =
        await this.assertStructuredFiltersForPublish(
          'COLLECTION',
          collectionId,
          Array.isArray(completionMetadata.filterValueIds)
            ? completionFilterValueIds
            : undefined,
        );
      if (!dto.mediaManifest && this.contentIntegrity) {
        await this.contentIntegrity.assertCollectionHasPublishableMedia(
          this.prisma as any,
          collectionId,
          {
            ownerUserId: collection.ownerId,
            brandId: completionBrand?.id,
            backfillMissingSlots: true,
          },
        );
      } else if(!dto.mediaManifest) {
        const mediaCount = await this.prisma.collectionMedia.count({
          where: { collectionId },
        });
        if (mediaCount < DESIGN_REQUIRED_MEDIA_COUNT) {
          throw new BadRequestException(
            `Front, Back, Left, and Right media are required to publish (${DESIGN_REQUIRED_MEDIA_COUNT} media minimum).`,
          );
        }
        if (mediaCount > DESIGN_MAX_MEDIA_COUNT) {
          throw new BadRequestException(
            `Maximum ${DESIGN_MAX_MEDIA_COUNT} design media assets can be published.`,
          );
        }
      }
      await this.assertDesignCustomOrderPublishReady(
        collectionId,
        collection.ownerId,
      );
    }

    const finalizeAt = new Date();
    const publishedCollection = await this.prisma.$transaction(async (tx) => {
      const current = await this.lockDesignMutation(
        tx,
        collectionId,
        collection,
      );
      if (completionAction === 'publish') {
        await this.ensureAdminRepublishUnlocked('Collection', collectionId, tx);
      }
      const manifestPrices = dto.mediaManifest ? this.resolveDesignManifestPrices(completionMetadata,current) : undefined;
      const taxonomy = await resolveDesignTaxonomy(
        tx,
        completionMetadata,
        current,
        { actorUserId: userId, ownerUserId: current.ownerId },
        completionAction === 'publish',
      );
      if(dto.mediaManifest){
        await this.ensureAdminRepublishUnlocked('Collection',collectionId,tx);
        if(this.tagIndex&&Array.isArray(completionMetadata.tags)&&completionResolvedTags.length>0)
          await this.tagIndex.registerPendingCreatorTags(completionResolvedTags,userId,30,tx);
        if(completionAction==='publish'){
          await this.assertDesignCustomOrderPublishReady(collectionId,current.ownerId,tx);
          if(!this.contentIntegrity)throw new Error('Content integrity service unavailable');
          completionBrand=await this.lockManifestBrand(tx,current.ownerId);
          completionPublicationDecision=await this.contentIntegrity.resolvePublicationDecision(completionBrand.id,tx);
          newStatus=completionPublicationDecision.publicationStatus;
        }
        if(Array.isArray(completionMetadata.filterValueIds)&&this.categoriesService)
          await this.categoriesService.setEntityFilters('COLLECTION',collectionId,validatedCompletionFilterValueIds,tx);
        const result=await reconcileDesignMediaManifest(tx,current,userId,verifiedFiles,dto.mediaManifest,dto.coverIndex,dto.draftVersion,dto.draftSessionToken,this.contentIntegrity,completionAction==='publish');
        coverMediaId=result.coverMediaId;manifestDetached=result.detached;
        if(completionAction==='publish')await this.contentIntegrity!.assertCollectionHasPublishableMedia(tx,collectionId,{ownerUserId:current.ownerId,brandId:completionBrand?.id,backfillMissingSlots:false});
      }
      const updatedCollection = await tx.collection.update({
        where: { id: collectionId },
        data: {
          domain: 'DESIGN',
          isAvailableInStore: false,
          title: completionMetadata.title ?? collection.title,
          description: completionMetadata.description ?? collection.description,
          visibility: completionMetadata.visibility ?? collection.visibility,
          type: completionMetadata.type ?? collection.type,
          ...taxonomy,
          tags: completionResolvedTags,
          ...(manifestPrices ?? {}),
          ...designSizingFields(),
          ...clearUploadIncomplete(collection.draftReason),
          customGender:
            completionMetadata.customGender ?? (collection as any).customGender,
          customMeasurementKeys: Array.isArray(
            completionMetadata.customMeasurementKeys,
          )
            ? this.normalizeMeasurementKeys(
                completionMetadata.customMeasurementKeys,
              )
            : (collection as any).customMeasurementKeys,
          customFreeformPointIds: Array.isArray(
            completionMetadata.customFreeformPointIds,
          )
            ? completionMetadata.customFreeformPointIds
            : (collection as any).customFreeformPointIds,
          fitPreference:
            completionMetadata.fitPreference ??
            (collection as any).fitPreference,
          targetAgeGroup:
            completionMetadata.targetAgeGroup ??
            (collection as any).targetAgeGroup,
          status: newStatus,
          coverMediaId,
          ...(newStatus === CollectionStatus.DRAFT
            ? { lastActivityAt: finalizeAt, draftVersion: { increment: 1 } }
            : dto.mediaManifest ? {draftVersion:{increment:1}} : {}),
        },
        include: {
          owner: { select: this.selectCollectionOwnerDisplay() },
          medias: { include: { file: true }, orderBy: { orderIndex: 'asc' } },
          _count: {
            select: {
              reactions: true,
              comments: true,
              collectionCollabs: true,
              views: true,
            },
          },
        },
      });

      if (
        completionPublicationDecision?.requiresPreReview &&
        this.contentIntegrity
      ) {
        const submission = await this.contentIntegrity.createSubmission(tx, {
          entityType: ContentEntityType.DESIGN,
          legacyCollectionId: collectionId,
          brandId: completionBrand?.id,
          submittedById: userId,
          previousStatus: collection.status as CollectionStatus,
        });
        await this.contentIntegrity.notifyContentSubmitted(
          collection.ownerId,
          {
            submissionId: submission.id,
            entityType: ContentEntityType.DESIGN,
            collectionId,
            title: updatedCollection.title,
          },
          undefined,
          tx,
        );
      }

      return updatedCollection;
    });

    await this.cleanupManifestDetachedFiles(manifestDetached);
    const publishedOwner = this.mapCollectionOwner(publishedCollection.owner);
    if (
      !dto.mediaManifest && Array.isArray(completionMetadata.filterValueIds) &&
      this.categoriesService
    ) {
      await this.categoriesService.setEntityFilters(
        'COLLECTION',
        collectionId,
        validatedCompletionFilterValueIds,
      );
    }

    const completionPreviousIndexedTags = this.getIndexedCollectionTags(
      {
        status: collection.status,
        visibility: collection.visibility as CollectionVisibility,
        deletedAt: collection.deletedAt,
        tags: collection.tags ?? [],
      },
      collection.tags ?? [],
    );
    const completionNextIndexedTags = this.getIndexedCollectionTags(
      {
        status: newStatus,
        visibility: publishedCollection.visibility as CollectionVisibility,
        deletedAt: null,
        tags: completionResolvedTags,
      },
      completionResolvedTags,
    );
    const shouldSyncCompletionTags =
      Array.isArray(completionMetadata.tags) ||
      !this.areTagsEqual(
        completionPreviousIndexedTags,
        completionNextIndexedTags,
      );
    if (shouldSyncCompletionTags) {
      if (this.systemTags) {
        await this.systemTags.syncTags(
          completionPreviousIndexedTags,
          completionNextIndexedTags,
        );
      }
      if (this.tagIndex) {
        await this.tagIndex.syncEntityTags(
          TAG_ENTITY_TYPE.COLLECTION,
          collectionId,
          completionPreviousIndexedTags,
          completionNextIndexedTags,
          { maxCount: 30, actorId: userId },
        );
      }
    }

    if (newStatus === 'PUBLISHED' && this.notifications) {
      try {
        await this.notifications.create(
          userId,
          NotificationType.COLLECTION_UPLOAD,
          {
            actorId: userId,
            payload: {
              collectionId: publishedCollection.id,
              collectionTitle: publishedCollection.title,
              targetUrl: `/collections/${publishedCollection.id}`,
              message: `Your design "${publishedCollection.title}" is now live`,
            },
          },
        );
      } catch (e) {
        console.warn('Failed to notify collection owner of publish', e);
      }
    }

    return {
      ...publishedCollection,
      owner: this.mapCollectionOwner(publishedCollection.owner),
    };
  }

  private async lockManifestBrand(tx:Prisma.TransactionClient,ownerId:string){
    const [brand]=await tx.$queryRaw<Array<{id:string}>>`SELECT "_id" AS id FROM "Brand" WHERE "ownerId"=${ownerId}::uuid FOR SHARE`;
    if(!brand)throw new ForbiddenException('Design brand not found');
    return brand;
  }

  private async cleanupManifestDetachedFiles(files:Array<{id:string;userId:string}>){
    if(!files.length)return;
    try { await this.prisma.$transaction(tx=>deleteDetachedContentFiles(tx,files,{protectHistoricalReferences:true})); }
    catch { this.logger.warn('Design media replacement committed; detached file cleanup deferred'); }
  }

  private async finalizeStoreCollection(
    collectionId: string,
    userId: string,
    dto: FinalizeCollectionDto,
  ) {
    if (dto.collectionMetadata?.pendingCategorySuggestionId)
      throw new BadRequestException(
        'Category proposals are supported for designs.',
      );
    await this.assertOwner(collectionId, userId, 'STORE');
    const collection = await this.prisma.storeCollection.findUnique({
      where: { id: collectionId },
    });
    if (!collection) {
      throw new NotFoundException('Collection not found');
    }
    const storeStatus = collection.status as CollectionStatus;
    if (storeStatus !== CollectionStatus.DRAFT) {
      if (storeStatus === CollectionStatus.PUBLISHED) {
        const existing = await this.prisma.storeCollection.findUnique({
          where: { id: collectionId },
          include: {
            owner: { select: this.selectCollectionOwnerDisplay() },
            products: {
              include: {
                product: {
                  include: { variants: { select: { id: true } } },
                },
              },
              orderBy: { orderIndex: 'asc' },
            },
          },
        });
        if (existing) {
          if (dto.action === 'publish' || (!dto.action && dto.shouldPublish !== false)) {
            const projection = storeCollectionPublicationProjection(storeStatus, existing.products);
            if (projection.hasUnpublishedProducts)
              throw storeCollectionPublicationConflict(projection.hasProductsInReview);
          }
          return {
            ...existing,
            ...storeCollectionPublicationProjection(storeStatus, existing.products),
            owner: this.mapCollectionOwner(existing.owner),
          };
        }
      }
      if (!RESUBMITTABLE_COLLECTION_STATUSES.has(storeStatus)) {
        throw new BadRequestException(
          `This collection is ${describeCollectionStatus(storeStatus)} and cannot be published from here.`,
        );
      }
    }

    if (Array.isArray(dto.completions) && dto.completions.length > 0) {
      throw new BadRequestException(
        'Store collections cannot be finalized with media uploads.',
      );
    }
    if (
      !dto.collectionMetadata &&
      !dto.action &&
      dto.shouldPublish === undefined
    ) {
      throw new BadRequestException('Missing collection metadata');
    }

    const metadata = dto.collectionMetadata ?? {};
    const action =
      dto.action ?? (dto.shouldPublish === false ? 'draft' : 'publish');
    const resolvedNextTags = Array.isArray(metadata.tags)
      ? sanitizeTags(metadata.tags, 30)
      : (collection.tags ?? []);
    if (Array.isArray(metadata.tags)) {
      const existingTags = new Set(collection.tags ?? []);
      await this.tagIndex?.registerPendingCreatorTags(
        resolvedNextTags.filter((tag) => !existingTags.has(tag)),
        userId,
        30,
      );
    }
    const normalizedManualFilterValueIds = this.normalizeFilterValueIds(
      metadata.filterValueIds,
    );
    const manualFilters = Array.isArray(metadata.filterValueIds);
    let validatedResolvedFilterValueIds = manualFilters
      ? normalizedManualFilterValueIds
      : action === 'draft'
        ? await this.collectStoreCollectionFilterValueIds(collectionId)
        : [];

    if (action === 'publish') {
      const nextTitle = metadata.title ?? collection.title;
      if (!nextTitle || !nextTitle.trim()) {
        throw new BadRequestException('Title is required to publish');
      }
      if (resolvedNextTags.length === 0) {
        throw new BadRequestException('Add at least one hashtag.');
      }
      const nextCategoryId = metadata.categoryId ?? collection.categoryId;
      if (!nextCategoryId) {
        throw new BadRequestException('Choose what this item is.');
      }
      await this.assertActiveCategory(nextCategoryId);
      const nextCategoryTypeId =
        metadata.categoryTypeId ?? (collection as any).categoryTypeId;
      if (!nextCategoryTypeId) {
        throw new BadRequestException('Choose a garment type.');
      }
      await this.assertCategoryTypeMatchesCategory(
        nextCategoryId,
        nextCategoryTypeId,
      );
      this.assertAudienceForPublish(metadata.type ?? collection.type);

    }

    if (
      metadata.categoryId !== undefined ||
      metadata.categoryTypeId !== undefined
    ) {
      const nextCategoryId = metadata.categoryId ?? collection.categoryId;
      const nextCategoryTypeId =
        metadata.categoryTypeId ?? (collection as any).categoryTypeId;
      if (nextCategoryId) {
        await this.assertActiveCategory(nextCategoryId);
      }
      if (nextCategoryTypeId) {
        await this.assertCategoryTypeMatchesCategory(
          nextCategoryId,
          nextCategoryTypeId,
        );
      }
    }

    const updated = await retryDatabaseTransaction(() => this.prisma.$transaction(async (tx) => {
      await this.assertStoreCollectionUnchanged(tx, collectionId, collection, dto.draftVersion);
      if (action === 'publish') {
        await assertStoreCollectionProductsPublished(tx, collectionId);
      }
      const now = new Date();
      const candidates = await tx.storeCollectionProduct.findMany({
        where: {
          collectionId,
          product: {
            isActive: true,
            publicationStatus: CollectionStatus.PUBLISHED,
            deletedAt: null,
            archivedAt: null,
            price: { gt: 0 },
            AND: [
              { OR: [{ publishAt: null }, { publishAt: { lte: now } }] },
              { OR: [{ totalStock: { gt: 0 } }, { customOrderEnabled: true }] },
              { OR: [{ thumbnail: { not: null } }, { images: { isEmpty: false } }] },
            ],
          },
        },
        orderBy: [{ orderIndex: 'asc' }, { productId: 'asc' }],
        take: this.maxProductsPerCollection + 1,
        select: {
          product: {
            select: {
              id: true,
              price: true,
              salePrice: true,
              saleStartAt: true,
              saleEndAt: true,
              images: true,
              thumbnail: true,
              variants: { select: { price: true } },
            },
          },
        },
      });
      const activeProducts = candidates.filter(({ product }) => usableProductImage(product));
      if (action === 'publish') {
        if (!activeProducts.length) {
          throw new BadRequestException(
            'Add at least one published product with an image and available stock or custom ordering before publishing the collection.',
          );
        }
        if (candidates.length > this.maxProductsPerCollection) {
          throw new BadRequestException(
            `Collections can contain maximum ${this.maxProductsPerCollection} published products.`,
          );
        }
        if (!manualFilters) {
          const rows = await tx.entityFilter.findMany({
            where: {
              entityType: 'PRODUCT',
              entityId: { in: activeProducts.map(({ product }) => product.id) },
            },
            select: { filterValueId: true },
          });
          validatedResolvedFilterValueIds = [...new Set(rows.map(({ filterValueId }) => filterValueId))];
        }
        validatedResolvedFilterValueIds = await this.assertStructuredFiltersForPublish(
          'STORE_COLLECTION', collectionId, validatedResolvedFilterValueIds,
        );
      }

      const prices = activeProducts
        .map((l) => {
          const p = l.product;
          const variantPrices = Array.isArray(p.variants)
            ? p.variants.map((v) => Number(v.price || 0)).filter((v) => v > 0)
            : [];
          if (variantPrices.length > 0) return Math.min(...variantPrices);
          return Number(p.price || 0);
        })
        .filter((v) => v > 0);

      const maxPrices = activeProducts
        .map((l) => {
          const p = l.product;
          const variantPrices = Array.isArray(p.variants)
            ? p.variants.map((v) => Number(v.price || 0)).filter((v) => v > 0)
            : [];
          if (variantPrices.length > 0) return Math.max(...variantPrices);
          return Number(p.price || 0);
        })
        .filter((v) => v > 0);

      const salePrices = activeProducts
        .map((l) => {
          const p = l.product;
          if (!p.salePrice) return null;
          if (p.saleStartAt && p.saleStartAt > now) return null;
          if (p.saleEndAt && p.saleEndAt < now) return null;
          return Number(p.salePrice);
        })
        .filter((v): v is number => typeof v === 'number' && v > 0);

      return tx.storeCollection.update({
        where: { id: collectionId },
        data: {
          title: metadata.title ?? collection.title,
          description: metadata.description ?? collection.description,
          visibility: metadata.visibility ?? collection.visibility,
          type: metadata.type ?? collection.type,
          categoryId: metadata.categoryId ?? collection.categoryId,
          categoryTypeId:
            metadata.categoryTypeId ?? (collection as any).categoryTypeId,
          tags: resolvedNextTags,
          minPrice: prices.length ? Math.min(...prices) : null,
          maxPrice: maxPrices.length ? Math.max(...maxPrices) : null,
          saleMinPrice: salePrices.length ? Math.min(...salePrices) : null,
          saleMaxPrice: salePrices.length ? Math.max(...salePrices) : null,
          status: action === 'publish' ? 'PUBLISHED' : 'DRAFT',
          draftVersion: { increment: 1 },
          ...(action === 'draft' ? { lastActivityAt: now } : {}),
        },
      });
    }));

    const previousIndexedTags = this.getIndexedCollectionTags(
      {
        status: collection.status,
        visibility: collection.visibility as CollectionVisibility,
        deletedAt: collection.deletedAt,
        tags: collection.tags ?? [],
      },
      collection.tags ?? [],
    );
    const nextIndexedTags = this.getIndexedCollectionTags(
      {
        status: action === 'publish' ? 'PUBLISHED' : 'DRAFT',
        visibility: (metadata.visibility ??
          collection.visibility) as CollectionVisibility,
        deletedAt: null,
        tags: resolvedNextTags,
      },
      resolvedNextTags,
    );
    const shouldSyncCollectionTags =
      Array.isArray(metadata.tags) ||
      !this.areTagsEqual(previousIndexedTags, nextIndexedTags);

    if (this.systemTags && shouldSyncCollectionTags) {
      await this.systemTags.syncTags(previousIndexedTags, nextIndexedTags);
    }
    if (this.tagIndex && shouldSyncCollectionTags) {
      await this.tagIndex.syncEntityTags(
        TAG_ENTITY_TYPE.STORE_COLLECTION,
        collectionId,
        previousIndexedTags,
        nextIndexedTags,
        { maxCount: 30 },
      );
    }

    if (this.categoriesService) {
      await this.categoriesService.setEntityFilters(
        'STORE_COLLECTION',
        collectionId,
        this.normalizeFilterValueIds(validatedResolvedFilterValueIds),
      );
    }

    return updated;
  }

  /** Read-only, advisory capacity. The membership writer remains authoritative
   * under its existing collection/product locks. All persisted links count. */
  async getProductMembershipCapacity(
    actorId: string,
    productIds: string[],
    collectionId?: string,
  ) {
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (!Array.isArray(productIds) || productIds.length < 1 ||
        productIds.length > 100 || productIds.some(id => typeof id !== 'string' || !uuid.test(id)) ||
        new Set(productIds.map(id => id.toLowerCase())).size !== productIds.length ||
        (collectionId !== undefined && (typeof collectionId !== 'string' || !uuid.test(collectionId)))) {
      throw new BadRequestException('Provide 1 to 100 distinct product IDs and an optional collection ID');
    }
    const ids = productIds.map(id => id.toLowerCase());
    const targetId = collectionId?.toLowerCase();
    // This new read surface must not reveal whether another brand has a
    // live, deleted or nonexistent collection. Check authorization before
    // examining deletion status; only its authorized manager sees Gone.
    let owner: { ownerId: string };
    if (targetId) {
      const target = await this.prisma.storeCollection.findUnique({
        where: { id: targetId },
        select: { ownerId: true, deletedAt: true },
      });
      if (!target) throw new NotFoundException('Collection not found');
      try {
        await this.assertActorCanManageLegacyOwnerCatalog(actorId, target.ownerId);
      } catch (error) {
        if (error instanceof ForbiddenException || error instanceof NotFoundException) {
          throw new NotFoundException('Collection not found');
        }
        throw error;
      }
      if (target.deletedAt) throw new GoneException('Collection has been deleted');
      owner = target;
    } else {
      owner = await this.resolveCatalogOwnerContext(actorId);
    }
    return this.prisma.$transaction(async tx => {
      // Recheck the target in the same snapshot as the product membership
      // read; never return capacity for a changed/deleted collection owner.
      if (targetId) {
        const current = await tx.storeCollection.findUnique({
          where: { id: targetId },
          select: { ownerId: true, deletedAt: true },
        });
        if (!current || current.deletedAt || current.ownerId !== owner.ownerId) {
          throw new NotFoundException('Collection not found');
        }
      }
      const products = await tx.product.findMany({
        where: { id: { in: ids }, deletedAt: null, brand: { ownerId: owner.ownerId } },
        select: { id: true },
      });
      if (products.length !== ids.length) {
        // Missing and outside-scope products are indistinguishable.
        throw new NotFoundException('One or more products not found');
      }
      const grouped = await readProductMemberships(tx, ids);
      return { products: ids.map(productId => {
        const memberships = grouped.get(productId) ?? [];
        const alreadyInCurrentCollection = !!targetId &&
          memberships.some(link => link.collectionId === targetId);
        return {
          productId, count: memberships.length, limit: 3,
          alreadyInCurrentCollection,
          eligible: alreadyInCurrentCollection || memberships.length < 3,
        };
      }) };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 5000 });
  }

  async addProductsToCollection(
    collectionId: string,
    ownerId: string,
    productIds: string[],
    preserveClassification = false,
  ) {
    const collectionOwner = await this.assertOwner(
      collectionId,
      ownerId,
      'STORE',
    );
    if (!Array.isArray(productIds) || productIds.length === 0) {
      throw new BadRequestException('productIds is required');
    }
    if (productIds.length > this.maxProductsPerCollection) {
      throw new BadRequestException(
        `Collections can contain maximum ${this.maxProductsPerCollection} products.`,
      );
    }

    const result = await retryDatabaseTransaction(() =>
      this.prisma.$transaction(
        async (tx) => {
          await this.lockMembershipCollection(tx, collectionId);
          await lockMembershipProducts(tx, productIds);
          const currentCollection = await tx.storeCollection.findUnique({
            where: { id: collectionId },
            select: { status: true, deletedAt: true },
          });
          if (!currentCollection || currentCollection.deletedAt)
            throw new GoneException('Collection has been deleted');
          const products = await tx.product.findMany({
            where: { id: { in: productIds }, deletedAt: null },
            select: {
              id: true, publicationStatus: true, isActive: true,
              deletedAt: true, archivedAt: true, brand: { select: { ownerId: true } },
            },
          });

          if (products.length !== productIds.length) {
            throw new NotFoundException('One or more products not found');
          }

          for (const p of products) {
            if (p.brand?.ownerId !== collectionOwner.ownerId) {
              throw new ForbiddenException('Not owner of one or more products');
            }
          }

          const existingLinks = await tx.storeCollectionProduct.findMany({
            where: { collectionId, productId: { in: productIds } },
            select: { productId: true },
          });
          const existingSet = new Set(existingLinks.map((l) => l.productId));

          const membershipRange = await tx.storeCollectionProduct.aggregate({
            where: { collectionId },
            _count: { _all: true },
            _max: { orderIndex: true },
          });
          const existingCount = membershipRange._count._all;
          const newIds = productIds.filter((id) => !existingSet.has(id));
          if (currentCollection.status === CollectionStatus.PUBLISHED) {
            const newlyLinked = products.filter((product) => !existingSet.has(product.id));
            if (newlyLinked.some(blocksStoreCollectionPublication)) {
              throw storeCollectionPublicationConflict(newlyLinked.some(
                (product) => product.publicationStatus === CollectionStatus.IN_REVIEW,
              ));
            }
          }
          if (existingCount + newIds.length > this.maxProductsPerCollection) {
            throw new BadRequestException(
              `Collections can contain maximum ${this.maxProductsPerCollection} products.`,
            );
          }

          let nextOrderIndex = (membershipRange._max.orderIndex ?? -1) + 1;
          const membershipsByProduct = await readProductMemberships(tx, newIds);
          const cappedProductIds = newIds.filter(id => (membershipsByProduct.get(id)?.length ?? 0) >= 3);
          if (cappedProductIds.length) {
            throw new ConflictException({
              code: 'COLLECTION_MAX_MEMBERSHIP',
              message: 'Product already belongs to maximum 3 collections.',
              productIds: cappedProductIds,
              conflictingCollectionIds: [...new Set(cappedProductIds.flatMap(id =>
                (membershipsByProduct.get(id) ?? []).map(link => link.collectionId)))],
            });
          }
          const linksToCreate = newIds.map((productId) => {
            const memberships = membershipsByProduct.get(productId) ?? [];
            return {
              id: uuidv4(),
              collectionId,
              productId,
              orderIndex: nextOrderIndex++,
              isPrimary: !memberships.some((link) => link.isPrimary),
            };
          });
          if (linksToCreate.length) {
            await tx.storeCollectionProduct.createMany({ data: linksToCreate });
            await synchronizePrimaryMemberships(tx, newIds);
          }

          await this.touchDraftActivity(tx, collectionId, 'STORE');
          await this.deriveMembershipClassification(tx, collectionId, preserveClassification);
          return { success: true };
        },
        { timeout: 15000 },
      ),
    );

    void this.recalculateCollectionPriceRange(collectionId).catch(() => undefined);
    return result;
  }

  async removeProductsFromCollection(
    collectionId: string,
    ownerId: string,
    productIds: string[],
    preserveClassification = false,
  ) {
    await this.assertOwner(collectionId, ownerId, 'STORE');
    if (!Array.isArray(productIds) || productIds.length === 0) {
      throw new BadRequestException('productIds is required');
    }

    const result = await retryDatabaseTransaction(() =>
      this.prisma.$transaction(
        async (tx) => {
          await this.lockMembershipCollection(tx, collectionId);
          const existingLinks = await tx.storeCollectionProduct.findMany({
            where: { collectionId, productId: { in: productIds } },
            select: { productId: true },
          });
          await lockMembershipProducts(
            tx,
            existingLinks.map((link) => link.productId),
          );

          await tx.storeCollectionProduct.deleteMany({
            where: { collectionId, productId: { in: productIds } },
          });

          await synchronizePrimaryMemberships(
            tx,
            existingLinks.map((link) => link.productId),
          );

          await this.touchDraftActivity(tx, collectionId, 'STORE');
          await this.deriveMembershipClassification(tx, collectionId, preserveClassification);
          return { success: true };
        },
        { timeout: 15000 },
      ),
    );

    void this.recalculateCollectionPriceRange(collectionId).catch(() => undefined);
    return result;
  }

  async reorderCollectionProducts(
    collectionId: string,
    ownerId: string,
    items: Array<{ productId: string; orderIndex: number }>,
  ) {
    await this.assertOwner(collectionId, ownerId, 'STORE');
    if (!Array.isArray(items) || items.length === 0) {
      throw new BadRequestException('items is required');
    }

    const productIdSet = new Set(items.map((i) => i.productId));
    if (productIdSet.size !== items.length) {
      throw new BadRequestException('Duplicate productId in reorder request');
    }
    const orderIndexSet = new Set(items.map((i) => i.orderIndex));
    if (orderIndexSet.size !== items.length) {
      throw new BadRequestException('Duplicate orderIndex in reorder request');
    }
    if (items.some((item) => !Number.isInteger(item.orderIndex) || item.orderIndex < 0 || item.orderIndex > 2_147_483_647)) {
      throw new BadRequestException('orderIndex must be a nonnegative whole number within the supported range');
    }

    const existing = await this.prisma.storeCollectionProduct.findMany({
      where: { collectionId },
      select: { productId: true },
    });
    const existingIds = new Set(existing.map((e) => e.productId));
    if (existingIds.size !== items.length) {
      throw new BadRequestException(
        'items must include all products in collection',
      );
    }
    for (const item of items) {
      if (!existingIds.has(item.productId)) {
        throw new NotFoundException('Product not found in collection');
      }
    }

    const normalized = [...items]
      .sort((a, b) => a.orderIndex - b.orderIndex)
      .map((item, index) => ({ productId: item.productId, orderIndex: index }));

    await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`
        UPDATE "StoreCollectionProduct" AS link
        SET "orderIndex" = next.position
        FROM unnest(
          ${normalized.map((item) => item.productId)}::uuid[],
          ${normalized.map((item) => item.orderIndex)}::int[]
        ) AS next(id, position)
        WHERE link."collectionId" = ${collectionId}::uuid
          AND link."productId" = next.id
      `;

      await this.touchDraftActivity(tx, collectionId, 'STORE');
    });

    return { success: true };
  }

  async reorderCollectionMedia(
    collectionId: string,
    ownerId: string,
    items: Array<{ mediaId: string; orderIndex: number }>,
    scope: CollectionScope = 'design',
  ) {
    const resolvedScope = this.normalizeCollectionScope(scope);
    const expectedDomain = this.scopeToDomain(resolvedScope);
    if (expectedDomain !== 'DESIGN') {
      throw new BadRequestException(
        'Media reordering is only supported for designs.',
      );
    }

    await this.assertOwner(collectionId, ownerId, 'DESIGN');

    if (!Array.isArray(items) || items.length === 0) {
      throw new BadRequestException('items is required');
    }

    const mediaIdSet = new Set(items.map((item) => item.mediaId));
    if (mediaIdSet.size !== items.length) {
      throw new BadRequestException('Duplicate mediaId in reorder request');
    }

    const orderIndexSet = new Set(items.map((item) => item.orderIndex));
    if (orderIndexSet.size !== items.length) {
      throw new BadRequestException('Duplicate orderIndex in reorder request');
    }

    if (items.some((item) => item.orderIndex < 0)) {
      throw new BadRequestException('orderIndex must be non-negative');
    }

    await this.prisma.$transaction(async (tx) => {
      await this.lockCollectionForUpdate(tx, collectionId, 'DESIGN');

      const collection = await tx.collection.findUnique({
        where: { id: collectionId },
        select: {
          id: true,
          status: true,
          coverMediaId: true,
        } as any,
      });
      if (!collection) {
        throw new NotFoundException('Collection not found');
      }

      const existingMedia = await tx.collectionMedia.findMany({
        where: { collectionId },
        select: { id: true },
        orderBy: { orderIndex: 'asc' },
      });

      if (existingMedia.length !== items.length) {
        throw new BadRequestException(
          'Reorder request must include every design media item exactly once.',
        );
      }

      const existingIdSet = new Set(existingMedia.map((media) => media.id));
      for (const mediaId of items.map((item) => item.mediaId)) {
        if (!existingIdSet.has(mediaId)) {
          throw new BadRequestException(
            'Reorder request contains media that does not belong to design.',
          );
        }
      }

      const normalizedItems = [...items]
        .sort((a, b) => a.orderIndex - b.orderIndex)
        .map((item, index) => ({
          mediaId: item.mediaId,
          orderIndex: index,
        }));

      await tx.$executeRaw`
        UPDATE "CollectionMedia" AS media
        SET "orderIndex" = next.position
        FROM unnest(
          ${normalizedItems.map((item) => item.mediaId)}::uuid[],
          ${normalizedItems.map((item) => item.orderIndex)}::int[]
        ) AS next(id, position)
        WHERE media."_id" = next.id
      `;

      const currentCoverMediaId =
        typeof (collection as any).coverMediaId === 'string'
          ? ((collection as any).coverMediaId as string)
          : null;
      const currentStatus =
        typeof (collection as any).status === 'string'
          ? ((collection as any).status as string)
          : null;
      const nextCoverMediaId =
        normalizedItems.find((item) => item.mediaId === currentCoverMediaId)
          ?.mediaId ??
        normalizedItems[0]?.mediaId ??
        null;

      await tx.collection.update({
        where: { id: collectionId },
        data: {
          coverMediaId: nextCoverMediaId,
          ...(currentStatus === 'DRAFT'
            ? {
                lastActivityAt: new Date(),
                draftVersion: { increment: 1 },
              }
            : {}),
        } as any,
      });
    });

    return { success: true };
  }

  async archiveCollection(
    collectionId: string,
    ownerId: string,
    scope?: CollectionScope,
  ) {
    const resolvedScope = this.normalizeCollectionScope(scope);
    const expectedDomain = this.scopeToDomain(resolvedScope);
    if (expectedDomain === 'STORE') {
      await this.assertOwner(
        collectionId,
        ownerId,
        'STORE',
        BRAND_PERMISSIONS.CATALOG_DELETE,
      );
      const collection = await this.prisma.storeCollection.findUnique({
        where: { id: collectionId },
        select: { status: true, visibility: true, deletedAt: true, tags: true },
      });
      if (!collection) throw new NotFoundException('Collection not found');
      if (collection.status === 'ARCHIVED') {
        return { success: true, status: 'ARCHIVED' };
      }

      const activeOrdersCount = await this.countActiveOrdersForCollection(
        collectionId,
        ownerId,
      );
      if (activeOrdersCount > 0) {
        throw new ConflictException({
          code: 'COLLECTION_ARCHIVE_BLOCKED',
          message: `Cannot archive collection with ${activeOrdersCount} active orders.`,
          activeOrdersCount,
        } as any);
      }

      await this.prisma.storeCollection.update({
        where: { id: collectionId },
        data: { status: 'ARCHIVED', archivedFromStatus: collection.status },
      });

      const previousIndexedTags = this.getIndexedCollectionTags(
        {
          status: collection.status,
          visibility: collection.visibility,
          deletedAt: collection.deletedAt,
          tags: collection.tags ?? [],
        },
        collection.tags ?? [],
      );
      if (previousIndexedTags.length > 0 && this.systemTags) {
        await this.systemTags.syncTags(previousIndexedTags, []);
      }
      if (previousIndexedTags.length > 0 && this.tagIndex) {
        await this.tagIndex.syncEntityTags(
          TAG_ENTITY_TYPE.STORE_COLLECTION,
          collectionId,
          previousIndexedTags,
          [],
          { maxCount: 30 },
        );
      }

      return { success: true, status: 'ARCHIVED' };
    }

    await this.assertOwner(
      collectionId,
      ownerId,
      expectedDomain ?? undefined,
      BRAND_PERMISSIONS.CATALOG_DELETE,
    );
    const collection = await this.prisma.collection.findUnique({
      where: { id: collectionId },
      select: { status: true, visibility: true, deletedAt: true, tags: true },
    });
    if (!collection) throw new NotFoundException('Collection not found');
    if (collection.status === 'ARCHIVED') {
      return { success: true, status: 'ARCHIVED' };
    }

    const activeOrdersCount = await this.countActiveOrdersForCollection(
      collectionId,
      ownerId,
    );
    if (activeOrdersCount > 0) {
      throw new ConflictException({
        code: 'COLLECTION_ARCHIVE_BLOCKED',
        message: `Cannot archive collection with ${activeOrdersCount} active orders.`,
        activeOrdersCount,
      } as any);
    }

    await this.prisma.collection.update({
      where: { id: collectionId },
      data: { status: 'ARCHIVED', archivedFromStatus: collection.status },
    });

    const previousIndexedTags = this.getIndexedCollectionTags(
      {
        status: collection.status,
        visibility: collection.visibility,
        deletedAt: collection.deletedAt,
        tags: collection.tags ?? [],
      },
      collection.tags ?? [],
    );
    if (previousIndexedTags.length > 0 && this.systemTags) {
      await this.systemTags.syncTags(previousIndexedTags, []);
    }
    if (previousIndexedTags.length > 0 && this.tagIndex) {
      await this.tagIndex.syncEntityTags(
        TAG_ENTITY_TYPE.COLLECTION,
        collectionId,
        previousIndexedTags,
        [],
        { maxCount: 30 },
      );
    }

    return { success: true, status: 'ARCHIVED' };
  }

  async unarchiveCollection(
    collectionId: string,
    ownerId: string,
    scope?: CollectionScope,
  ) {
    const resolvedScope = this.normalizeCollectionScope(scope);
    const expectedDomain = this.scopeToDomain(resolvedScope);
    if (expectedDomain === 'STORE') {
      await this.assertOwner(
        collectionId,
        ownerId,
        'STORE',
        BRAND_PERMISSIONS.CATALOG_DELETE,
      );
      await this.ensureAdminRepublishUnlocked('StoreCollection', collectionId);
      const collection = await this.prisma.storeCollection.findUnique({
        where: { id: collectionId },
        select: {
          status: true,
          archivedFromStatus: true,
          visibility: true,
          deletedAt: true,
          tags: true,
        },
      });
      if (!collection) throw new NotFoundException('Collection not found');
      if (collection.status !== 'ARCHIVED') {
        throw new BadRequestException('Collection is not archived');
      }

      const restoreStatus = collection.archivedFromStatus ?? 'DRAFT';
      await this.prisma.storeCollection.update({
        where: { id: collectionId },
        data: { status: restoreStatus, archivedFromStatus: null },
      });

      const previousIndexedTags = this.getIndexedCollectionTags(
        {
          status: collection.status,
          visibility: collection.visibility,
          deletedAt: collection.deletedAt,
          tags: collection.tags ?? [],
        },
        collection.tags ?? [],
      );
      const nextIndexedTags = this.getIndexedCollectionTags(
        {
          status: restoreStatus,
          visibility: collection.visibility,
          deletedAt: null,
          tags: collection.tags ?? [],
        },
        collection.tags ?? [],
      );
      if (
        this.systemTags &&
        !this.areTagsEqual(previousIndexedTags, nextIndexedTags)
      ) {
        await this.systemTags.syncTags(previousIndexedTags, nextIndexedTags);
      }
      if (
        this.tagIndex &&
        !this.areTagsEqual(previousIndexedTags, nextIndexedTags)
      ) {
        await this.tagIndex.syncEntityTags(
          TAG_ENTITY_TYPE.STORE_COLLECTION,
          collectionId,
          previousIndexedTags,
          nextIndexedTags,
          { maxCount: 30 },
        );
      }

      return { success: true, status: restoreStatus };
    }

    const observed = await this.assertOwner(
      collectionId,
      ownerId,
      expectedDomain ?? undefined,
      BRAND_PERMISSIONS.CATALOG_DELETE,
    );
    const { collection, restoreStatus } = await this.prisma.$transaction(async (tx) => {
      await lockContentReviewTarget(tx, { legacyCollectionId: collectionId });
      await this.ensureAdminRepublishUnlocked('Collection', collectionId, tx);
      const collection = await tx.collection.findUnique({
        where: { id: collectionId },
        select: { ownerId: true, domain: true, status: true, archivedFromStatus: true, visibility: true, deletedAt: true, tags: true },
      });
      if (!collection || collection.deletedAt || collection.ownerId !== observed.ownerId || collection.domain !== observed.domain)
        throw new NotFoundException('Collection not found');
      if (collection.status !== 'ARCHIVED') {
        throw new BadRequestException('Collection is not archived');
      }
      const restoreStatus = collection.archivedFromStatus ?? 'DRAFT';
      await tx.collection.update({
        where: { id: collectionId },
        data: { status: restoreStatus, archivedFromStatus: null },
      });
      return { collection, restoreStatus };
    });

    const previousIndexedTags = this.getIndexedCollectionTags(
      {
        status: collection.status,
        visibility: collection.visibility,
        deletedAt: collection.deletedAt,
        tags: collection.tags ?? [],
      },
      collection.tags ?? [],
    );
    const nextIndexedTags = this.getIndexedCollectionTags(
      {
        status: restoreStatus,
        visibility: collection.visibility,
        deletedAt: null,
        tags: collection.tags ?? [],
      },
      collection.tags ?? [],
    );
    if (
      this.systemTags &&
      !this.areTagsEqual(previousIndexedTags, nextIndexedTags)
    ) {
      await this.systemTags.syncTags(previousIndexedTags, nextIndexedTags);
    }
    if (
      this.tagIndex &&
      !this.areTagsEqual(previousIndexedTags, nextIndexedTags)
    ) {
      await this.tagIndex.syncEntityTags(
        TAG_ENTITY_TYPE.COLLECTION,
        collectionId,
        previousIndexedTags,
        nextIndexedTags,
        { maxCount: 30 },
      );
    }

    return { success: true, status: restoreStatus };
  }

  async requestCollectionRepublishApproval(
    collectionId: string,
    ownerId: string,
    reason?: string,
    scope?: CollectionScope,
  ) {
    const resolvedScope = this.normalizeCollectionScope(scope);
    const expectedDomain = this.scopeToDomain(resolvedScope);

    if (expectedDomain === 'STORE') {
      await this.assertOwner(collectionId, ownerId, 'STORE');
      const collection = await this.prisma.storeCollection.findUnique({
        where: { id: collectionId },
        select: { id: true, title: true, status: true },
      });
      if (!collection) throw new NotFoundException('Collection not found');
      if (collection.status !== 'ARCHIVED') {
        throw new BadRequestException('Collection is not archived');
      }

      let isAdminLocked = false;
      try {
        await this.ensureAdminRepublishUnlocked(
          'StoreCollection',
          collectionId,
        );
      } catch (error) {
        if (error instanceof ForbiddenException) {
          isAdminLocked = true;
        } else {
          throw error;
        }
      }
      if (!isAdminLocked) {
        throw new BadRequestException(
          'This collection is not currently blocked by admin moderation',
        );
      }

      await this.notifyAdminsForRepublishRequest(
        ownerId,
        'STORE_COLLECTION',
        collectionId,
        collection.title ?? 'Untitled',
        reason,
      );
      return {
        success: true,
        message: 'Republish request sent to admin for review',
      };
    }

    await this.assertOwner(collectionId, ownerId, expectedDomain ?? undefined);
    const collection = await this.prisma.collection.findUnique({
      where: { id: collectionId },
      select: { id: true, title: true, status: true },
    });
    if (!collection) throw new NotFoundException('Collection not found');
    if (collection.status !== 'ARCHIVED') {
      throw new BadRequestException('Collection is not archived');
    }

    let isAdminLocked = false;
    try {
      await this.ensureAdminRepublishUnlocked('Collection', collectionId);
    } catch (error) {
      if (error instanceof ForbiddenException) {
        isAdminLocked = true;
      } else {
        throw error;
      }
    }
    if (!isAdminLocked) {
      throw new BadRequestException(
        'This collection is not currently blocked by admin moderation',
      );
    }

    await this.notifyAdminsForRepublishRequest(
      ownerId,
      'COLLECTION',
      collectionId,
      collection.title ?? 'Untitled',
      reason,
    );
    return {
      success: true,
      message: 'Republish request sent to admin for review',
    };
  }

  private async ensureAdminRepublishUnlocked(
    targetType: 'Collection' | 'StoreCollection',
    targetId: string,
    client: Prisma.TransactionClient | PrismaService = this.prisma,
  ) {
    const logs = await client.adminAuditLog.findMany({
      where: {
        action: 'ADMIN_COLLECTION_MODERATE',
        // Admin design moderation and older collection moderation share the legacy design row.
        targetType: targetType === 'Collection' ? { in: ['Collection', 'Design'] } : targetType,
        targetId,
      },
      orderBy: { createdAt: 'desc' },
      take: 20,
      select: {
        newState: true,
      },
    });

    for (const log of logs) {
      const state =
        log?.newState &&
        typeof log.newState === 'object' &&
        !Array.isArray(log.newState)
          ? (log.newState as Record<string, unknown>)
          : {};
      const action = String(state.action ?? '').toUpperCase();
      const status = String(state.status ?? '').toUpperCase();

      if (action === 'REPUBLISH' || status === 'PUBLISHED') {
        return;
      }

      if (action === 'UNPUBLISH' || status === 'ARCHIVED') {
        throw new ForbiddenException(
          'This content was unpublished by admin and cannot be republished until admin approval.',
        );
      }
    }
  }

  private async notifyAdminsForRepublishRequest(
    actorId: string,
    targetType: 'COLLECTION' | 'STORE_COLLECTION',
    targetId: string,
    title: string,
    reason?: string,
  ) {
    if (!this.notifications) return;

    const admins = await this.prisma.user.findMany({
      where: {
        role: { in: ['Admin', 'SuperAdmin'] as any },
        status: 'ACTIVE',
      },
      select: { id: true },
      take: 100,
    });

    await Promise.all(
      admins
        .filter((admin) => admin.id !== actorId)
        .map((admin) =>
          this.notifications!.create(admin.id, NotificationType.ADMIN_ACTION, {
            actorId,
            payload: {
              targetType,
              targetId,
              action: 'REPUBLISH_REQUEST',
              reason: reason?.trim() || null,
              message: `A brand requested republish approval for "${title}".${reason?.trim() ? ` Reason: ${reason.trim()}` : ''}`,
            },
          }).catch(() => undefined),
        ),
    );
  }

  async applyTemplateToCollectionProducts(
    collectionId: string,
    ownerId: string,
    template: {
      description?: string;
      tags?: string[];
      basePrice?: number;
      sizeOptions?: string[];
    },
  ) {
    const collection = await this.assertOwner(collectionId, ownerId, 'STORE');
    if (template.basePrice !== undefined) validateProductCommercialInput({ price: template.basePrice });
    const links = await this.prisma.storeCollectionProduct.findMany({
      where: { collectionId, product: { brand: { ownerId: collection.ownerId } } },
      select: { productId: true },
    });
    const productIds = links.map((l) => l.productId);
    if (productIds.length === 0) return { success: true };

    const data: Prisma.ProductUpdateInput = {};
    const nextTags = Array.isArray(template.tags)
      ? sanitizeTags(template.tags)
      : undefined;
    const previousProducts =
      nextTags && (this.systemTags || this.tagIndex)
        ? await this.prisma.product.findMany({
            where: { id: { in: productIds } },
            select: {
              id: true,
              tags: true,
              isActive: true,
              publishAt: true,
              deletedAt: true,
              archivedAt: true,
            },
          })
        : [];
    if (typeof template.description === 'string') {
      data.description = template.description;
    }
    if (Array.isArray(template.tags)) {
      data.tags = nextTags ?? [];
    }
    if (typeof template.basePrice === 'number') {
      data.price = new Prisma.Decimal(template.basePrice);
    }
    if (Array.isArray(template.sizeOptions)) {
      data.sizes = template.sizeOptions;
    }

    await this.prisma.$transaction(async (tx) => {
      const price = template.basePrice;
      const updated = await tx.product.updateMany({
        where: {
          id: { in: productIds },
          brand: { ownerId: collection.ownerId },
          collections: { some: { collectionId } },
          ...(price === undefined ? {} : {
            AND: [
              { OR: [{ salePrice: null }, { salePrice: { lte: price } }] },
              { OR: [{ costPerItem: null }, { costPerItem: { lte: price } }] },
            ],
          }),
        },
        data,
      });
      if (Object.keys(data).length && updated.count !== productIds.length) {
        throw new BadRequestException(
          'Some products no longer belong to this collection or have a sale price or cost above the proposed base price.',
        );
      }
    });

    if (this.systemTags && nextTags !== undefined) {
      for (const p of previousProducts) {
        const previousIndexedTags = this.getIndexedProductTags(p, p.tags ?? []);
        const nextIndexedTags = this.getIndexedProductTags(p, nextTags);
        if (!this.areTagsEqual(previousIndexedTags, nextIndexedTags)) {
          await this.systemTags.syncTags(previousIndexedTags, nextIndexedTags);
        }
      }
    }
    if (this.tagIndex && nextTags !== undefined) {
      await this.tagIndex.syncEntitiesTags(
        previousProducts.map((product) => ({
          entityType: TAG_ENTITY_TYPE.PRODUCT,
          entityId: product.id,
          previousTags: this.getIndexedProductTags(product, product.tags ?? []),
          nextTags: this.getIndexedProductTags(product, nextTags),
          options: { maxCount: 30 },
        })),
      );
    }

    await this.recalculateCollectionPriceRange(collectionId);

    return { success: true };
  }

  async createProductInCollection(
    collectionId: string,
    ownerId: string,
    dto: CreateProductDto,
  ) {
    await this.assertOwner(collectionId, ownerId, 'STORE');
    const created = await this.storeService.createProduct(ownerId, {
      ...dto,
      collectionId,
    });
    await (this.prisma.storeCollection as any).updateMany({
      where: { id: collectionId, status: 'DRAFT', deletedAt: null },
      data: { lastActivityAt: new Date(), draftVersion: { increment: 1 } },
    });
    await this.syncStoreCollectionFiltersFromProducts(collectionId);
    return created;
  }

  private filterViewableCollectionMedias(medias: any, isOwner: boolean): any[] {
    if (!Array.isArray(medias)) return [];
    return medias.filter((media: any) => {
      const file = media?.file;
      if (!file) return false;
      if (file.originalDeletedAt) return false;
      if (typeof file.s3Url !== 'string' || file.s3Url.trim().length === 0) {
        return false;
      }
      if (isOwner) return true;
      return file.processingStatus === 'READY';
    });
  }

  async getCollection(
    id: string,
    requesterId?: string,
    scope?: CollectionScope,
    viewContext?: ViewRequestContext,
  ) {
    const resolvedScope = scope ? this.normalizeCollectionScope(scope) : 'all';
    const expectedDomain = this.scopeToDomain(resolvedScope);
    if (expectedDomain === 'STORE') {
      return this.getStoreCollection(id, requesterId);
    }

    if (!expectedDomain) {
      const designViewable = await this.canViewCollection(id, requesterId);
      if (!designViewable) {
        try {
          return await this.getStoreCollection(id, requesterId);
        } catch {
          throw new NotFoundException('Collection not found');
        }
      }
    } else {
      const ok = await this.canViewCollection(id, requesterId);
      if (!ok) throw new NotFoundException('Collection not found');
    }
    const collection = (await this.prisma.collection.findUnique({
      where: { id },
      include: {
        pendingCategorySuggestion: {
          select: { id: true, name: true, garmentTypeName: true, status: true },
        },
        owner: {
          select: this.selectPublicCollectionOwnerDisplay(),
        },
        medias: {
          include: { file: true },
          orderBy: { orderIndex: 'asc' },
        },
        products: {
          include: {
            product: {
              include: {
                variants: { select: { id: true } },
                brand: { select: PRODUCT_ELIGIBILITY_BRAND_FIELDS },
                collections: PRODUCT_ELIGIBILITY_FIELDS.collections,
              },
            },
          },
          orderBy: { orderIndex: 'asc' },
        },
        reactions: {
          include: {
            user: {
              select: this.selectPublicCollectionOwnerDisplay(),
            },
          },
        },
        _count: {
          select: {
            reactions: true,
            comments: true,
            collectionCollabs: true,
            views: true,
            medias: true,
          },
        },
      },
    } as any)) as any;
    if (expectedDomain && collection?.domain !== expectedDomain) {
      throw new NotFoundException('Collection not found');
    }

    if (!collection) {
      throw new NotFoundException('Collection not found');
    }

    if (collection.deletedAt) {
      throw new GoneException('Collection has been deleted');
    }

    const isOwner = !!(requesterId && collection.ownerId === requesterId);

    collection.medias = this.filterViewableCollectionMedias(
      collection.medias,
      isOwner,
    );
    if (collection._count) {
      collection._count.medias = collection.medias.length;
    }

    if (!isOwner && Array.isArray(collection.products)) {
      const now = new Date();
      collection.products = collection.products.filter(
        (link: any) =>
          isEligibleProduct(link?.product, now) &&
          usableProductImage(link.product),
      );
    }

    const mediaAgg = await this.prisma.collectionMedia.aggregate({
      where: { collectionId: id },
      _sum: { threadsCount: true },
    });

    const appliedFilters = this.categoriesService
      ? await this.categoriesService.getEntityFilters('COLLECTION', id)
      : [];
    const filterValueIds = Array.from(
      new Set(appliedFilters.map((filter) => filter.valueId)),
    );
    const totalThreads =
      collection.threadsCount + (mediaAgg._sum.threadsCount ?? 0);

    const products = (collection.products ?? []).map((link: any) =>
      this.storeCollectionProductProjection(link, isOwner),
    );

    const preferredCover = collection.coverMediaId
      ? collection.medias?.find((m: any) => m.id === collection.coverMediaId)
      : collection.medias?.[0];
    const coverFromMedia = preferredCover?.file?.s3Url ?? null;
    const primaryProductLink = (products || [])[0] ?? null;
    const primaryProduct = primaryProductLink?.product;
    const productCoverUrl =
      usableProductImage(primaryProduct) ??
      products
        .map((link: any) => usableProductImage(link.product))
        .find(Boolean) ??
      null;

    const { threadsCount, collectionCollabsCount, medias, ...rest } =
      collection as any;

    const mediaFileIds = Array.isArray(medias)
      ? Array.from(
          new Set(
            medias
              .map((m: any) => m?.file?.id)
              .filter((id: unknown): id is string => typeof id === 'string'),
          ),
        )
      : [];
    const mediaSignedUrls = mediaFileIds.length
      ? await this.uploadService.getBatchAuthorizedDisplayUrls(mediaFileIds,
          mediaFileIds.map(fileId => ({ fileId, source: { type: 'COLLECTION', id, viewer: requesterId } })))
      : new Map<string, string>();

    const mappedMedias = Array.isArray(medias)
      ? medias.map((m: any) => {
          const { threadsCount: mediaThreadsCount, ...mediaRest } = m;
          const signed = m?.file?.id
            ? mediaSignedUrls.get(m.file.id)
            : undefined;
          return {
            ...mediaRest,
            ...(signed ? { file: { ...mediaRest.file, s3Url: signed } } : {}),
            threadsCount: mediaThreadsCount,
          };
        })
      : medias;

    if (viewContext) {
      void this.recordDesignView(id, requesterId, viewContext).catch(() => {
        // Already logged inside the counter.
      });
    }

    const tags: string[] = rest.tags ?? [];
    const approvedTags = isOwner ? null : await this.approvedDesignTags(tags);
    if (!isOwner && rest.owner?.brand) await this.removePrivateCommerceTags([rest.owner.brand]);
    const pendingRevision =
      isOwner && rest.status === CollectionStatus.PUBLISHED
        ? await this.findPendingLiveDesignRevision(id)
        : null;
    return {
      ...rest,
      ...(pendingRevision ? { pendingRevision } : {}),
      tags: approvedTags ? tags.filter((tag) => approvedTags.has(tag)) : tags,
      entityType: 'DESIGN',
      designId: rest.id,
      legacyCollectionId: rest.id,
      collectionId: rest.id,
      owner: isOwner
        ? this.mapCollectionOwner(rest.owner)
        : this.mapPublicCollectionOwner(rest.owner),
      reactions: Array.isArray(rest.reactions)
        ? rest.reactions.map((reaction: any) => ({
            ...reaction,
            user: reaction.user?.id === requesterId
              ? this.mapCollectionOwner(reaction.user)
              : this.mapPublicCollectionOwner(reaction.user),
          }))
        : rest.reactions,
      medias: mappedMedias,
      filters: appliedFilters,
      filterValueIds,
      threadsCount: threadsCount,
      collectionCollabCount: collectionCollabsCount,
      products,
      totalThreads,
      coverImageUrl:
        (preferredCover?.file?.id
          ? mediaSignedUrls.get(preferredCover.file.id)
          : null) ||
        coverFromMedia ||
        productCoverUrl,
    };
  }

  private async canViewStoreCollection(
    collectionId: string,
    requesterId?: string,
  ): Promise<boolean> {
    return canViewStoreContent(this.prisma, collectionId, requesterId);
  }

  private async removePrivateCommerceTags(
    collections: Array<{
      tags?: string[];
      owner?: { brand?: object };
      products?: Array<{ product?: object }>;
    }>,
  ) {
    const entities = collections.flatMap((collection) => [
      collection,
      ...(collection.owner?.brand ? [collection.owner.brand] : []),
      ...(collection.products ?? []).flatMap((link) => link.product ? [link.product] : []),
    ]).filter((entry): entry is { tags: string[] } =>
      'tags' in entry && Array.isArray(entry.tags),
    );
    const names = [...new Set(entities.flatMap((entry) => entry.tags ?? []))];
    if (!names.length || !this.prisma.tag?.findMany) return;
    const blocked = await this.prisma.tag.findMany({
      where: {
        normalizedName: { in: names },
        OR: [{ status: { not: 'APPROVED' } }, { isBanned: true }],
      },
      select: { normalizedName: true },
    });
    const blockedNames = new Set(blocked.map(({ normalizedName }) => normalizedName));
    for (const entry of entities) {
      if (entry.tags) entry.tags = entry.tags.filter((tag) => !blockedNames.has(tag));
    }
  }

  private storeCollectionProductProjection(link: any, owner: boolean) {
    const { brand, collections, ...product } = link.product;
    void brand;
    if (!owner) {
      delete product.costPerItem;
      delete product.profitMargin;
      const publicLinks = (collections ?? []).filter((entry: any) =>
        isPublicStoreCollectionMembership(entry.collection),
      );
      if (
        product.collectionId &&
        !publicLinks.some(
          (entry: any) => entry.collectionId === product.collectionId,
        )
      )
        product.collectionId = null;
    }
    return { ...link, product };
  }

  private async getStoreCollection(id: string, requesterId?: string) {
    const ok = await this.canViewStoreCollection(id, requesterId);
    if (!ok) throw new NotFoundException('Collection not found');

    const collection = await this.prisma.storeCollection.findFirst({
      where: {
        id,
        OR: [
          ...(requesterId ? [{ ownerId: requesterId, deletedAt: null }] : []),
          eligibleStoreCollectionWhere(),
        ],
      },
      include: {
        owner: {
          select: this.selectPublicCollectionOwnerDisplay(),
        },
        products: {
          include: {
            product: {
              include: {
                variants: { select: { id: true } },
                brand: { select: PRODUCT_ELIGIBILITY_BRAND_FIELDS },
                collections: PRODUCT_ELIGIBILITY_FIELDS.collections,
              },
            },
          },
          orderBy: { orderIndex: 'asc' },
        },
      },
    });
    if (!collection) throw new NotFoundException('Collection not found');

    const isOwner = !!(requesterId && collection.ownerId === requesterId);
    if (!isOwner) await this.removePrivateCommerceTags([collection]);
    const now = new Date();
    const publication = storeCollectionPublicationProjection(collection.status, collection.products);
    const allowInactiveDraftProducts = isOwner && publication.status !== CollectionStatus.PUBLISHED;
    const products = (collection.products || []).filter((link: any) => {
      const p = link?.product;
      if (!p) return false;
      if (!isOwner)
        return isEligibleProduct(p, now) && Boolean(usableProductImage(p));
      if (p.deletedAt || p.archivedAt) return false;
      if (!allowInactiveDraftProducts && !p.isActive) return false;
      if (!isOwner && p.publishAt && p.publishAt > now) return false;
      return true;
    }) as any[];

    const productCoverUrl =
      products
        .map((link: any) => usableProductImage(link.product))
        .find(Boolean) ?? null;

    const appliedFilters = this.categoriesService
      ? await this.categoriesService.getEntityFilters('STORE_COLLECTION', id)
      : [];
    const filterValueIds = Array.from(
      new Set(appliedFilters.map((filter) => filter.valueId)),
    );
    const filterSelection = appliedFilters.reduce(
      (acc, filter) => {
        const current = acc[filter.dimensionId] ?? [];
        if (!current.includes(filter.valueId)) {
          acc[filter.dimensionId] = [...current, filter.valueId];
        }
        return acc;
      },
      {} as Record<string, string[]>,
    );

    return {
      ...collection,
      ...(isOwner ? publication : {}),
      entityType: 'COLLECTION',
      owner: isOwner
        ? this.mapCollectionOwner(collection.owner)
        : this.mapPublicCollectionOwner(collection.owner),
      domain: 'STORE' as const,
      isAvailableInStore: true,
      medias: [],
      coverMediaId: null,
      collectionCollabCount: collection.collectionCollabsCount,
      totalThreads: collection.threadsCount,
      filters: appliedFilters,
      filterValueIds,
      filterSelection,
      // The visible product projection omits archived/deleted links. Only
      // the owner may reconcile the full stored membership identity/order;
      // expose no hidden product names, media, prices, or commercial data.
      ...(isOwner ? {
        membershipLinks: collection.products.map(({ productId, orderIndex, isPrimary }) => ({
          productId, orderIndex, isPrimary,
        })),
      } : {}),
      products: products.map((link) =>
        this.storeCollectionProductProjection(link, isOwner),
      ),
      coverImageUrl: productCoverUrl,
    };
  }

  async getMyDraftCollections(userId: string, options: DraftListOptions = {}) {
    const { limit, query } = draftListPage(userId, options);
    const candidates = await this.prisma.$queryRaw<Array<{ id: string; createdAt: Date; coverMediaId: string | null }>>(query);
    const hasMore = candidates.length > limit;
    const page = candidates.slice(0, limit);
    const items = await this.prisma.collection.findMany({
      where: {
        id: { in: page.map(row => row.id) },
        ...(options.domain ? { domain: options.domain } : {}),
        ownerId: userId,
        status: 'DRAFT',
        deletedAt: null,
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: {
        id: true,
        title: true,
        description: true,
        pendingCategoryName: true,
        draftReason: true,
        createdAt: true,
        coverMediaId: true,
        medias: {
          where: { id: { in: page.flatMap(row => row.coverMediaId ? [row.coverMediaId] : []) } },
          include: { file: true },
          orderBy: { orderIndex: 'asc' },
        },
        _count: {
          select: { medias: true },
        },
      },
    });

    const fileIds = items
      .map(
        (c) =>
          this.resolveCoverMedia(c.medias, c.coverMediaId ?? null)
            ?.fileUploadId,
      )
      .filter((id): id is string => !!id);

    const signedUrlMap =
      await this.uploadService.getBatchAuthorizedDisplayUrls(fileIds, items.flatMap(c => {
        rememberReadResource({ type: 'COLLECTION', id: c.id, viewer: userId });
        const fileId = this.resolveCoverMedia(c.medias, c.coverMediaId ?? null)?.fileUploadId;
        return fileId ? [{ fileId, source: { type: 'COLLECTION' as const, id: c.id, viewer: userId } }] : [];
      }));

    return {
      hasMore,
      nextCursor: hasMore && page.length ? draftListCursor(userId, page[page.length - 1]) : null,
      items: items.map((c) => {
        const cover = this.resolveCoverMedia(c.medias, c.coverMediaId ?? null);
        const coverFileId = cover?.fileUploadId ?? null;
        const coverImage = coverFileId
          ? (signedUrlMap.get(coverFileId) ?? null)
          : null;

        return {
          id: c.id,
          title: c.title,
          description: c.description,
          pendingCategoryName: c.pendingCategoryName,
          draftReason: c.draftReason,
          createdAt: c.createdAt,
          itemCount: c._count.medias,
          coverImage,
          coverFileId,
        };
      }),
    };
  }

  private async resolveCollectionOwnerUserId(
    userIdOrBrandId: string,
  ): Promise<string> {
    const raw = String(userIdOrBrandId ?? '').trim();
    if (!raw) return raw;
    const user = await this.prisma.user.findUnique({
      where: { id: raw },
      select: { id: true },
    });
    if (user) return user.id;
    const brand = await this.prisma.brand.findUnique({
      where: { id: raw },
      select: { ownerId: true },
    });
    return brand?.ownerId ?? raw;
  }

  async getUserCollections(
    userId: string,
    requesterId?: string,
    options?: {
      cursor?: string;
      limit?: number;
      visibility?: 'public' | 'private' | 'all';
      scope?: CollectionScope;
      includeDeleted?: boolean;
      onlyDeleted?: boolean;
      status?: string;
    },
  ) {
    const {
      cursor,
      limit = 20,
      visibility,
      scope = this.defaultCollectionScope,
      includeDeleted = false,
      onlyDeleted = false,
      status,
    } = options || {};
    const resolvedOwnerId = await this.resolveCollectionOwnerUserId(userId);
    const resolvedScope = this.normalizeCollectionScope(scope);
    if (resolvedScope === 'store') {
      return this.getUserStoreCollections(resolvedOwnerId, requesterId, {
        cursor,
        limit,
        visibility,
        includeDeleted,
        onlyDeleted,
      });
    }
    const domainFilter = this.scopeToDomain(resolvedScope);
    const privateFeature =
      (process.env.FEATURE_PRIVATE_COLLECTIONS ?? 'true') !== 'false';
    const canAccessDeleted = requesterId === resolvedOwnerId;
    const shouldIncludeDeleted = canAccessDeleted && includeDeleted;
    const shouldOnlyDeleted = canAccessDeleted && onlyDeleted;
    const where: any = { ownerId: resolvedOwnerId };
    if (shouldOnlyDeleted) {
      where.deletedAt = { not: null };
    } else if (!shouldIncludeDeleted) {
      where.deletedAt = null;
    }

    if (status && requesterId === resolvedOwnerId) {
      where.status = status;
    }
    if (domainFilter) {
      where.domain = domainFilter;
    }
    const now = new Date();
    const productVisibilityWhere =
      requesterId === resolvedOwnerId ? undefined : eligibleProductWhere(now);
    if (requesterId !== resolvedOwnerId) {
      where.deletedAt = null;
      where.status = 'PUBLISHED';

      if (!requesterId || (visibility !== 'private' && visibility !== 'all')) {
        (where as any).visibility = CollectionVisibility.PUBLIC;
      } else if (visibility === 'private') {
        if (!privateFeature) {
          (where as any).visibility = CollectionVisibility.PUBLIC; // feature disabled, fallback to public only
        } else {
          (where as any).visibility = CollectionVisibility.PRIVATE;
          (where as any).accesses = {
            some: { viewerId: requesterId, state: 'APPROVED' },
          };
        }
      } else if (visibility === 'all') {
        if (!privateFeature) {
          (where as any).visibility = CollectionVisibility.PUBLIC;
        } else {
          (where as any).OR = [
            { visibility: CollectionVisibility.PUBLIC },
            {
              visibility: CollectionVisibility.PRIVATE,
              accesses: { some: { viewerId: requesterId, state: 'APPROVED' } },
            },
          ];
          delete (where as any).visibility;
        }
      }
    } else {
      if (!shouldOnlyDeleted && !where.status) {
        where.status = {
          in: [
            CollectionStatus.PUBLISHED,
            CollectionStatus.IN_REVIEW,
            CollectionStatus.CHANGES_REQUESTED,
            CollectionStatus.REJECTED,
            CollectionStatus.FAILED,
          ],
        };
      }

      if (visibility === 'public') {
        (where as any).visibility = CollectionVisibility.PUBLIC;
      } else if (visibility === 'private') {
        if (privateFeature) {
          (where as any).visibility = CollectionVisibility.PRIVATE;
        } else {
          (where as any).visibility = CollectionVisibility.PUBLIC;
        }
      }
    }

    const items = await this.prisma.collection.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: limit + 1,
      ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
      select: {
        id: true,
        ownerId: true,
        domain: true,
        title: true,
        description: true,
        status: true,
        visibility: true,
        type: true,
        categoryId: true,
        categoryTypeId: true,
        pendingCategorySuggestionId: true,
        draftReason: true,
        pendingCategoryName: true,
        originalSuggestionId: true,
        coverMediaId: true,
        minPrice: true,
        maxPrice: true,
        isAvailableInStore: true,
        tags: true,
        saleMinPrice: true,
        saleMaxPrice: true,
        saleStartAt: true,
        saleEndAt: true,
        deletedAt: true,
        deleteExpiresAt: true,
        createdAt: true,
        updatedAt: true,
        threadsCount: true,
        dislikesCount: true,
        commentsCount: true,
        collectionCollabsCount: true,
        viewsCount: true,
        medias: {
          include: { file: true },
          orderBy: { orderIndex: 'asc' },
          // Removed take: 1 to get all medias for correct counts
        },
        products: {
          ...(productVisibilityWhere
            ? { where: { product: productVisibilityWhere } }
            : {}),
          orderBy: [{ isPrimary: 'desc' }, { orderIndex: 'asc' }],
          include: {
            product: {
              select: {
                ...PRODUCT_ELIGIBILITY_FIELDS,
                brand: { select: PRODUCT_ELIGIBILITY_BRAND_FIELDS },
                id: true,
                thumbnail: true,
                images: true,
                isActive: true,
                archivedAt: true,
                deletedAt: true,
                publishAt: true,
              },
            },
          },
          take: this.maxProductsPerCollection,
        },
        _count: {
          select: {
            reactions: true,
            comments: true,
            collectionCollabs: true,
            views: true,
            medias: true,
          },
        },
        owner: {
          select: this.selectPublicCollectionOwnerDisplay(),
        },
      },
    });
    const hasNext = items.length > limit;
    const data = hasNext ? items.slice(0, -1) : items;

    let isThreadedMap: Record<string, boolean> = {};
    if (requesterId) {
      const ids = data.map((c) => c.id);
      if (ids.length) {
        const threaded = await this.prisma.collectionReaction.findMany({
          where: {
            userId: requesterId,
            type: ReactionType.THREAD,
            collectionId: { in: ids },
          },
          select: { collectionId: true },
        });
        const set = new Set(threaded.map((r) => r.collectionId));
        isThreadedMap = ids.reduce(
          (acc, id) => {
            acc[id] = set.has(id);
            return acc;
          },
          {} as Record<string, boolean>,
        );
      }
    }

    const fileIds = new Set<string>();
    const logoFileIds = new Set<string>();
    const coverFileIdByCollection = new Map<string, string>();
    const authorizedFiles: AuthorizedDisplayFile[] = [];
    data.forEach((c) => {
      const source = { type: 'COLLECTION' as const, id: c.id, viewer: requesterId,
        allowDeletedByOwner: shouldIncludeDeleted || shouldOnlyDeleted };
      rememberReadResource(source);
      const preferredCover = c.coverMediaId
        ? c.medias?.find((m: any) => m.id === c.coverMediaId)
        : c.medias?.[0];
      if (preferredCover?.file?.id) {
        fileIds.add(preferredCover.file.id);
        coverFileIdByCollection.set(c.id, preferredCover.file.id);
        authorizedFiles.push({ fileId: preferredCover.file.id, source });
      }
      const owner = requesterId === resolvedOwnerId
        ? this.mapCollectionOwner(c.owner)
        : this.mapPublicCollectionOwner(c.owner);
      const logoFileId = owner?.profileImageFile?.id ?? owner?.profileImageId;
      if (logoFileId) {
        fileIds.add(logoFileId);
        logoFileIds.add(logoFileId);
      }
    });

    const signedUrlMap = await this.uploadService.getBatchAuthorizedDisplayUrls(
      Array.from(fileIds),
      authorizedFiles,
    );
    const [avatarUrlMap, coverCardUrlMap] =
      typeof this.uploadService.getBatchVariantDisplayUrls === 'function'
        ? await Promise.all([
            this.uploadService.getBatchVariantDisplayUrls(
              Array.from(logoFileIds),
              'AVATAR',
            ),
            this.uploadService.getBatchVariantDisplayUrls(
              Array.from(new Set(coverFileIdByCollection.values())).filter(
                (id) => signedUrlMap.has(id),
              ),
              'CARD',
            ),
          ])
        : [new Map<string, string>(), new Map<string, string>()];

    const approvedTags =
      requesterId === resolvedOwnerId
        ? null
        : await this.approvedDesignTags(data.flatMap((collection) => collection.tags ?? []));
    if (approvedTags) {
      await this.removePrivateCommerceTags(data.map((entry: any) => entry.owner?.brand).filter(Boolean));
    }

    return {
      items: data.map((c) => {
        const { collectionCollabsCount, threadsCount, ...rest } = c as any;
        const coverFileId = coverFileIdByCollection.get(c.id);
        const coverCardUrl = coverFileId
          ? coverCardUrlMap.get(coverFileId)
          : undefined;
        const mappedMedias = c.medias.map((m) => {
          if (m.file && signedUrlMap.has(m.file.id)) {
            return {
              ...m,
              file: { ...m.file, s3Url: signedUrlMap.get(m.file.id)! },
            };
          }
          return m;
        });

        const owner = requesterId === resolvedOwnerId
        ? this.mapCollectionOwner(c.owner)
        : this.mapPublicCollectionOwner(c.owner);
        let ownerWithSignedUrl = owner;
        const logoId = owner?.profileImageFile?.id || owner?.profileImageId;
        if (logoId && signedUrlMap.has(logoId)) {
          const logoUrl = avatarUrlMap.get(logoId) ?? signedUrlMap.get(logoId)!;
          ownerWithSignedUrl = {
            ...owner,
            profileImage: logoUrl, // Update profileImage string too
            profileImageFile: owner.profileImageFile
              ? {
                  ...owner.profileImageFile,
                  s3Url: logoUrl,
                }
              : null,
          };
        }

        return {
          ...rest,
          tags: approvedTags ? (c.tags ?? []).filter((tag) => approvedTags.has(tag)) : c.tags,
          products: (c.products ?? [])
            .filter(
              (link: any) =>
                requesterId === resolvedOwnerId ||
                (isEligibleProduct(link.product, now) &&
                  usableProductImage(link.product)),
            )
            .map((link: any) =>
              this.storeCollectionProductProjection(
                link,
                requesterId === resolvedOwnerId,
              ),
            ),
          entityType: 'DESIGN',
          designId: c.id,
          legacyCollectionId: c.id,
          collectionId: c.id,
          collectionCollabCount: collectionCollabsCount,
          threadsCount: threadsCount,
          medias: mappedMedias,
          owner: ownerWithSignedUrl,
          isThreaded: requesterId ? !!isThreadedMap[c.id] : false,
          ...(coverCardUrl ? { coverImage: coverCardUrl } : {}),
        };
      }),
      hasNextPage: hasNext,
      endCursor: data.length ? data[data.length - 1].id : null,
    };
  }

  async listPublicStoreCollections(options?: {
    cursor?: string;
    limit?: number;
    requesterId?: string;
  }) {
    const { cursor, limit = 20 } = options || {};
    const take = Math.min(Math.max(limit || 20, 1), 50);
    const items = await this.prisma.storeCollection.findMany({
      where: eligibleStoreCollectionWhere(),
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: take + 1,
      ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
      select: {
        id: true,
        ownerId: true,
        title: true,
        description: true,
        status: true,
        visibility: true,
        minPrice: true,
        maxPrice: true,
        saleMinPrice: true,
        saleMaxPrice: true,
        createdAt: true,
        updatedAt: true,
        products: {
          where: { product: eligibleProductWhere() },
          orderBy: [{ orderIndex: 'asc' }],
          include: {
            product: {
              select: {
                ...PRODUCT_ELIGIBILITY_FIELDS,
                brand: { select: PRODUCT_ELIGIBILITY_BRAND_FIELDS },
                id: true,
                name: true,
                thumbnail: true,
                images: true,
                price: true,
                salePrice: true,
                currency: true,
                totalStock: true,
                isActive: true,
                archivedAt: true,
                deletedAt: true,
                publishAt: true,
              },
            },
          },
          take: this.maxProductsPerCollection,
        },
        owner: {
          select: this.selectPublicCollectionOwnerDisplay(),
        },
        _count: {
          select: {
            products: true,
          },
        },
      },
    });

    const hasNextPage = items.length > take;
    const data = hasNextPage ? items.slice(0, -1) : items;
    await this.removePrivateCommerceTags(data);
    const now = new Date();

    return {
      items: data
        .map((collection: any) => {
          const visibleLinks = (collection.products || []).filter(
            (link: any) =>
              isEligibleProduct(link?.product, now) &&
              usableProductImage(link.product),
          );
          const products = visibleLinks.map((link: any) => link.product);
          const coverImage =
            products
              .map((product: any) => usableProductImage(product))
              .find(Boolean) ?? null;
          const prices = products
            .map((product: any) =>
              Number(product.salePrice ?? product.price ?? 0),
            )
            .filter((price: number) => Number.isFinite(price) && price > 0);
          const owner = this.mapPublicCollectionOwner(collection.owner);

          return {
            id: collection.id,
            entityType: 'COLLECTION',
            domain: 'STORE',
            ownerId: collection.ownerId,
            title: collection.title,
            description: collection.description,
            status: collection.status,
            visibility: collection.visibility,
            brandId: owner?.brand?.id ?? null,
            brandName: owner?.brand?.name ?? owner?.brandFullName ?? null,
            brandLogo: owner?.profileImage ?? null,
            coverImage,
            productCount: products.length,
            itemCount: products.length,
            priceRange: {
              min: prices.length
                ? Math.min(...prices)
                : (collection.minPrice ?? null),
              max: prices.length
                ? Math.max(...prices)
                : (collection.maxPrice ?? null),
              currency:
                products[0]?.currency ?? 'NGN',
            },
            products: visibleLinks.map((link: any) =>
              this.storeCollectionProductProjection(link, false),
            ),
            createdAt: collection.createdAt,
            updatedAt: collection.updatedAt,
          };
        })
        .filter((item) => item.itemCount > 0),
      hasNextPage,
      endCursor: data.length ? data[data.length - 1].id : null,
    };
  }

  private async getUserStoreCollections(
    userId: string,
    requesterId?: string,
    options?: {
      cursor?: string;
      limit?: number;
      visibility?: 'public' | 'private' | 'all';
      includeDeleted?: boolean;
      onlyDeleted?: boolean;
    },
  ) {
    const {
      cursor,
      limit = 20,
      visibility,
      includeDeleted = false,
      onlyDeleted = false,
    } = options || {};
    const canAccessDeleted = requesterId === userId;
    const shouldIncludeDeleted = canAccessDeleted && includeDeleted;
    const shouldOnlyDeleted = canAccessDeleted && onlyDeleted;
    const where: any = {
      ownerId: userId,
      isSystemGenerated: false,
    };
    if (shouldOnlyDeleted) {
      where.deletedAt = { not: null };
    } else if (!shouldIncludeDeleted) {
      where.deletedAt = null;
    }

    if (requesterId !== userId) {
      Object.assign(where, eligibleStoreCollectionWhere());
    } else if (visibility === 'public') {
      where.visibility = CollectionVisibility.PUBLIC;
    } else if (visibility === 'private') {
      where.visibility = CollectionVisibility.PRIVATE;
    }

    const items = await this.prisma.storeCollection.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: limit + 1,
      ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
      select: {
        id: true,
        ownerId: true,
        title: true,
        description: true,
        status: true,
        visibility: true,
        type: true,
        categoryId: true,
        categoryTypeId: true,
        isSystemGenerated: true,
        minPrice: true,
        maxPrice: true,
        tags: true,
        saleMinPrice: true,
        saleMaxPrice: true,
        saleStartAt: true,
        saleEndAt: true,
        deletedAt: true,
        deleteExpiresAt: true,
        createdAt: true,
        updatedAt: true,
        threadsCount: true,
        dislikesCount: true,
        commentsCount: true,
        collectionCollabsCount: true,
        viewsCount: true,
        _count: {
          select: {
            products: true,
          },
        },
        products: {
          ...(requesterId !== userId
            ? { where: { product: eligibleProductWhere() } }
            : {}),
          orderBy: [{ orderIndex: 'asc' }],
          include: {
            product: {
              select: {
                ...PRODUCT_ELIGIBILITY_FIELDS,
                brand: { select: PRODUCT_ELIGIBILITY_BRAND_FIELDS },
                id: true,
                thumbnail: true,
                images: true,
                isActive: true,
                archivedAt: true,
                deletedAt: true,
                publishAt: true,
              },
            },
          },
          take: this.maxProductsPerCollection,
        },
        owner: {
          select: this.selectPublicCollectionOwnerDisplay(),
        },
      },
    });

    const hasNext = items.length > limit;
    const data = hasNext ? items.slice(0, -1) : items;
    const now = new Date();
    const isOwnerRequester = requesterId === userId;
    if (!isOwnerRequester) await this.removePrivateCommerceTags(data);

    const isRemoteMediaValue = (value: unknown): value is string => {
      if (typeof value !== 'string') return false;
      const normalized = value.trim();
      if (!normalized) return false;
      return (
        normalized.startsWith('http') ||
        normalized.startsWith('/') ||
        normalized.startsWith('data:') ||
        normalized.includes('://') ||
        normalized.includes('?')
      );
    };

    const collectionPreviewById = new Map<
      string,
      {
        coverUrl: string | null;
        coverFileId: string | null;
        preview: Array<{ url: string | null; fileId: string | null }>;
        visibleCount: number;
        visibleLinks: any[];
      }
    >();

    const fileIds = new Set<string>();
    const logoFileIds = new Set<string>();
    const authorizedFiles: AuthorizedDisplayFile[] = [];
    data.forEach((c: any) => {
      rememberReadResource({ type: 'STORE_COLLECTION', id: c.id, viewer: requesterId,
        allowDeletedByOwner: shouldIncludeDeleted || shouldOnlyDeleted });
      const owner = requesterId === userId ? this.mapCollectionOwner(c.owner) : this.mapPublicCollectionOwner(c.owner);
      const ownerLogoFileId =
        owner?.profileImageFile?.id ?? owner?.profileImageId;
      if (ownerLogoFileId) {
        fileIds.add(ownerLogoFileId);
        logoFileIds.add(ownerLogoFileId);
      }

      const links = Array.isArray(c.products) ? c.products : [];
      const publication = storeCollectionPublicationProjection(c.status, links);
      const visibleLinks = links.filter((link: any) => {
        const product = link?.product;
        if (!product) return false;
        if (!isOwnerRequester)
          return (
            isEligibleProduct(product, now) &&
            Boolean(usableProductImage(product))
          );
        if (product.deletedAt || product.archivedAt) return false;
        return publication.status !== CollectionStatus.PUBLISHED || product.isActive;
      });
      const rawCandidates = Array.from(
        new Set(
          visibleLinks
            .flatMap((link: any) => {
              const product = link?.product;
              if (!product) return [];
              const thumbnail =
                typeof product.thumbnail === 'string'
                  ? product.thumbnail.trim()
                  : '';
              const images = Array.isArray(product.images)
                ? product.images
                    .map((image: unknown) =>
                      typeof image === 'string' ? image.trim() : '',
                    )
                    .filter(Boolean)
                : [];
              const candidates = thumbnail ? [thumbnail, ...images] : images;
              for (const candidate of candidates) {
                if (isUuid(candidate)) authorizedFiles.push({ fileId: candidate,
                  source: { type: 'PRODUCT', id: product.id, viewer: requesterId } });
              }
              return candidates;
            })
            .filter((value: string) => value.length > 0),
        ),
      ) as string[];

      rawCandidates.forEach((candidate: string) => {
        if (!isRemoteMediaValue(candidate) && isUuid(candidate)) {
          fileIds.add(candidate);
        }
      });

      const firstCandidate = (rawCandidates[0] as string | undefined) ?? null;
      let coverUrl: string | null = null;
      let coverFileId: string | null = null;
      if (firstCandidate) {
        if (isRemoteMediaValue(firstCandidate)) {
          coverUrl = firstCandidate;
        } else if (isUuid(firstCandidate)) {
          coverFileId = firstCandidate;
        }
      }

      const preview = rawCandidates
        .slice(0, 8)
        .map((candidate) => {
          if (isRemoteMediaValue(candidate)) {
            return { url: candidate, fileId: null };
          }
          if (isUuid(candidate)) {
            return { url: null, fileId: candidate };
          }
          return null;
        })
        .filter((item): item is { url: string | null; fileId: string | null } =>
          Boolean(item),
        );

      collectionPreviewById.set(c.id, {
        coverUrl,
        coverFileId,
        preview,
        visibleCount: visibleLinks.length,
        visibleLinks,
      });
    });
    const signedUrlMap = await this.uploadService.getBatchAuthorizedDisplayUrls(
      Array.from(fileIds),
      authorizedFiles,
    );
    const avatarUrlMap =
      typeof this.uploadService.getBatchVariantDisplayUrls === 'function'
        ? await this.uploadService.getBatchVariantDisplayUrls(
            Array.from(logoFileIds),
            'AVATAR',
          )
        : new Map<string, string>();

    return {
      items: data
        .map((c: any) => {
          const logoOwner = requesterId === userId ? this.mapCollectionOwner(c.owner) : this.mapPublicCollectionOwner(c.owner);
          const logoId =
            logoOwner?.profileImageFile?.id || logoOwner?.profileImageId;
          const previewMeta = collectionPreviewById.get(c.id);
          const visibleCount = previewMeta?.visibleCount ?? 0;
          const coverFromFileId =
            previewMeta?.coverFileId &&
            signedUrlMap.has(previewMeta.coverFileId)
              ? (signedUrlMap.get(previewMeta.coverFileId) ?? null)
              : null;
          const coverImage = previewMeta?.coverUrl ?? coverFromFileId ?? null;
          const previewImages = (previewMeta?.preview ?? [])
            .map((item) => {
              if (item.url) {
                return { url: item.url, fileId: null };
              }
              if (item.fileId && signedUrlMap.has(item.fileId)) {
                return {
                  url: signedUrlMap.get(item.fileId) ?? null,
                  fileId: item.fileId,
                };
              }
              if (item.fileId) {
                return { url: null, fileId: item.fileId };
              }
              return null;
            })
            .filter(
              (item): item is { url: string | null; fileId: string | null } =>
                Boolean(item && (item.url || item.fileId)),
            );
          let owner = logoOwner;
          if (logoId && signedUrlMap.has(logoId)) {
            const logoUrl =
              avatarUrlMap.get(logoId) ?? signedUrlMap.get(logoId)!;
            owner = {
              ...owner,
              profileImage: logoUrl,
              profileImageFile: owner.profileImageFile
                ? { ...owner.profileImageFile, s3Url: logoUrl }
                : null,
            };
          }
          return {
            ...c,
            ...(!isOwnerRequester
              ? { _count: { products: visibleCount } }
              : {
                  ...storeCollectionPublicationProjection(c.status, c.products ?? []),
                  linkedProductCount: (c.products ?? []).filter(
                    (link: any) =>
                      link?.product && !link.product.deletedAt && !link.product.archivedAt,
                  ).length,
                  catalogEligibleProductCount: (c.products ?? []).filter(
                    (link: any) =>
                      (c.status === CollectionStatus.DRAFT
                        ? isProductReadyForDraftCollection(link?.product, c.id, now)
                        : isEligibleProduct(link?.product, now)) &&
                      Boolean(usableProductImage(link.product)),
                  ).length,
                }),
            entityType: 'COLLECTION',
            domain: 'STORE',
            isAvailableInStore: true,
            deletedAt: c.deletedAt ?? null,
            deleteExpiresAt: c.deleteExpiresAt ?? null,
            medias: [],
            coverMediaId: null,
            coverImage,
            coverFileId: previewMeta?.coverFileId ?? null,
            previewImages,
            products: (previewMeta?.visibleLinks ?? []).map((link: any) =>
              this.storeCollectionProductProjection(link, isOwnerRequester),
            ),
            itemCount: visibleCount,
            collectionCollabCount: c.collectionCollabsCount,
            owner,
          };
        })
        .filter((item) => isOwnerRequester || item.itemCount > 0),
      hasNextPage: hasNext,
      endCursor: data.length ? data[data.length - 1].id : null,
    };
  }

  async deleteCollection(
    collectionId: string,
    requesterId: string,
    scope?: CollectionScope,
  ) {
    if (!isUuid(collectionId)) {
      throw new BadRequestException('Invalid collection id');
    }
    const resolvedScope = this.normalizeCollectionScope(scope);
    const expectedDomain = this.scopeToDomain(resolvedScope);
    if (expectedDomain === 'STORE') {
      const target = await this.prisma.storeCollection.findUnique({
        where: { id: collectionId },
        select: { ownerId: true },
      });
      if (!target) throw new NotFoundException('Collection not found');
      await this.assertActorCanManageLegacyOwnerCatalog(
        requesterId,
        target.ownerId,
        BRAND_PERMISSIONS.CATALOG_DELETE,
      );

      const now = new Date();
      const deleteExpiresAt = new Date(
        now.getTime() + this.collectionDeleteWindowMs,
      );
      const { collection, alreadyDeleted } = await this.prisma.$transaction(async (tx) => {
        await this.lockMembershipCollection(tx, collectionId);
        const current = await tx.storeCollection.findUnique({
          where: { id: collectionId },
          select: { status: true, visibility: true, deletedAt: true, deleteExpiresAt: true, tags: true },
        });
        if (!current) throw new NotFoundException('Collection not found');
        if (current.deletedAt) return { collection: current, alreadyDeleted: true };

        await tx.storeCollection.update({
          where: { id: collectionId },
          data: { deletedAt: now, deleteExpiresAt },
        });
        const links = await tx.storeCollectionProduct.findMany({
          where: { collectionId },
          select: { productId: true },
        });
        const ids = links.map((link) => link.productId);
        await lockMembershipProducts(tx, ids);
        await synchronizePrimaryMemberships(tx, ids);
        return { collection: current, alreadyDeleted: false };
      });

      if (alreadyDeleted && collection.deletedAt) {
        return {
          success: true,
          deletedAt: collection.deletedAt.toISOString(),
          restoreBy: collection.deleteExpiresAt?.toISOString(),
        };
      }

      const previousIndexedTags = this.getIndexedCollectionTags(
        {
          status: collection.status,
          visibility: collection.visibility,
          deletedAt: collection.deletedAt,
          tags: collection.tags ?? [],
        },
        collection.tags ?? [],
      );

      if (previousIndexedTags.length > 0 && this.systemTags) {
        await this.systemTags.syncTags(previousIndexedTags, []);
      }
      if (previousIndexedTags.length > 0 && this.tagIndex) {
        await this.tagIndex.syncEntityTags(
          TAG_ENTITY_TYPE.STORE_COLLECTION,
          collectionId,
          previousIndexedTags,
          [],
          { maxCount: 30 },
        );
      }

      return {
        success: true,
        deletedAt: now.toISOString(),
        restoreBy: deleteExpiresAt.toISOString(),
      };
    }

    const collection = (await this.prisma.collection.findUnique({
      where: { id: collectionId },
      include: { medias: { include: { file: true } } },
    } as any)) as any;
    if (!collection) throw new NotFoundException('Collection not found');
    await this.assertActorCanManageLegacyOwnerCatalog(
      requesterId,
      collection.ownerId,
      BRAND_PERMISSIONS.CATALOG_DELETE,
    );
    if (expectedDomain && collection.domain !== expectedDomain) {
      throw new BadRequestException(
        'Delete requested with design scope for a store collection.',
      );
    }

    if (collection.deletedAt) {
      return { success: true, deletedAt: collection.deletedAt };
    }

    const previousIndexedTags = this.getIndexedCollectionTags(
      {
        status: collection.status,
        visibility: collection.visibility,
        deletedAt: collection.deletedAt,
        tags: collection.tags ?? [],
      },
      collection.tags ?? [],
    );

    const now = new Date();
    const deleteExpiresAt = new Date(
      now.getTime() + this.collectionDeleteWindowMs,
    );

    await this.prisma.collection.update({
      where: { id: collectionId },
      data: {
        deletedAt: now,
        deleteExpiresAt,
      },
    });

    const productLinks = await this.prisma.storeCollectionProduct.findMany({
      where: { collectionId },
      select: { productId: true },
    });
    const productIds = productLinks.map((l) => l.productId);
    if (productIds.length) {
      await this.prisma.cartItem.deleteMany({
        where: { productId: { in: productIds } },
      });
    }

    if (this.notifications) {
      try {
        await this.notifications.create(
          requesterId,
          'COLLECTION_DELETED' as any,
          {
            payload: {
              collectionName: collection.title || 'Collection',
              message: `Your collection "${collection.title || 'Untitled'}" has been deleted. You can restore it until ${deleteExpiresAt.toISOString()}.`,
              restoreBy: deleteExpiresAt.toISOString(),
            },
          },
        );
      } catch (err) {
        console.warn('Failed to create deletion notification:', err);
        // Don't fail the operation if notification fails
      }
    }

    if (previousIndexedTags.length > 0 && this.systemTags) {
      await this.systemTags.syncTags(previousIndexedTags, []);
    }
    if (previousIndexedTags.length > 0 && this.tagIndex) {
      await this.tagIndex.syncEntityTags(
        TAG_ENTITY_TYPE.COLLECTION,
        collectionId,
        previousIndexedTags,
        [],
        { maxCount: 30 },
      );
    }

    return {
      success: true,
      deletedAt: now.toISOString(),
      restoreBy: deleteExpiresAt.toISOString(),
    };
  }

  async duplicateCollection(
    collectionId: string,
    requesterId: string,
    scope?: CollectionScope,
  ) {
    const resolvedScope = this.normalizeCollectionScope(scope);
    const expectedDomain = this.scopeToDomain(resolvedScope);
    if (expectedDomain === 'STORE') {
      const source = await this.prisma.storeCollection.findUnique({
        where: { id: collectionId },
      });
      if (!source) throw new NotFoundException('Collection not found');
      await this.assertActorCanManageLegacyOwnerCatalog(
        requesterId,
        source.ownerId,
      );
      if (source.deletedAt) {
        throw new GoneException('Collection has been deleted');
      }

      const sourceLinks = await this.prisma.storeCollectionProduct.findMany({
        where: { collectionId },
        orderBy: [{ orderIndex: 'asc' }, { createdAt: 'asc' }],
        select: { productId: true, orderIndex: true },
      });

      const baseTitle = String(source.title || 'Untitled collection').trim();
      const copiedTags = Array.isArray(source.tags)
        ? sanitizeTags(source.tags, 30)
        : [];
      const duplicateId = uuidv4();
      const now = new Date();
      const duplicateTitle = baseTitle
        ? `Copy of ${baseTitle}`
        : 'Copy of collection';

      await retryDatabaseTransaction(() =>
        this.prisma.$transaction(async (tx) => {
          await this.assertStoreDraftCapacity(tx, source.ownerId);
          const productIds = sourceLinks.map((link) => link.productId);
          await lockMembershipProducts(tx, productIds);
          const memberships = await readProductMemberships(tx, productIds);
          const conflicts = productIds.filter(
            (id) => (memberships.get(id)?.length ?? 0) >= 3,
          );
          if (conflicts.length) {
            throw new ConflictException({
              code: 'COLLECTION_MAX_MEMBERSHIP',
              message:
                'One or more products already belong to maximum 3 collections.',
              productIds: conflicts,
            });
          }
          await tx.storeCollection.create({
            data: {
              id: duplicateId,
              ownerId: source.ownerId,
              title: duplicateTitle,
              description: source.description ?? null,
              status: 'DRAFT',
              visibility: source.visibility,
              type: source.type,
              categoryId: source.categoryId ?? null,
              categoryTypeId: source.categoryTypeId ?? null,
              tags: copiedTags,
              minPrice: source.minPrice ?? null,
              maxPrice: source.maxPrice ?? null,
              saleMinPrice: source.saleMinPrice ?? null,
              saleMaxPrice: source.saleMaxPrice ?? null,
              saleStartAt: source.saleStartAt ?? null,
              saleEndAt: source.saleEndAt ?? null,
              lastActivityAt: now,
              draftVersion: 0,
            },
          });

          if (sourceLinks.length > 0) {
            await tx.storeCollectionProduct.createMany({
              data: sourceLinks.map((link, index) => ({
                id: uuidv4(),
                collectionId: duplicateId,
                productId: link.productId,
                orderIndex:
                  typeof link.orderIndex === 'number' ? link.orderIndex : index,
                isPrimary: false,
              })),
              skipDuplicates: true,
            });
          }
        }),
      );

      await this.recalculateCollectionPriceRange(duplicateId);

      const indexedTags = this.getIndexedCollectionTags(
        {
          status: 'DRAFT',
          visibility: source.visibility,
          deletedAt: null,
          tags: copiedTags,
        },
        copiedTags,
      );
      if (indexedTags.length > 0 && this.systemTags) {
        await this.systemTags.syncTags([], indexedTags);
      }
      if (indexedTags.length > 0 && this.tagIndex) {
        await this.tagIndex.syncEntityTags(
          TAG_ENTITY_TYPE.STORE_COLLECTION,
          duplicateId,
          [],
          indexedTags,
          { maxCount: 30 },
        );
      }

      const duplicated = await this.prisma.storeCollection.findUnique({
        where: { id: duplicateId },
        include: {
          owner: {
            select: this.selectCollectionOwnerDisplay(),
          },
          products: {
            include: { product: true },
            orderBy: { orderIndex: 'asc' },
          },
        },
      });
      if (!duplicated) throw new NotFoundException('Collection not found');
      return {
        ...duplicated,
        owner: this.mapCollectionOwner(duplicated.owner),
      };
    }

    const source = (await this.prisma.collection.findUnique({
      where: { id: collectionId },
      select: {
        id: true,
        ownerId: true,
        domain: true,
        title: true,
        description: true,
        status: true,
        visibility: true,
        type: true,
        categoryId: true,
        categoryTypeId: true,
        isAvailableInStore: true,
        tags: true,
        minPrice: true,
        maxPrice: true,
        saleMinPrice: true,
        saleMaxPrice: true,
        saleStartAt: true,
        saleEndAt: true,
        deletedAt: true,
      } as any,
    } as any)) as any;

    if (!source) throw new NotFoundException('Collection not found');
    await this.assertActorCanManageLegacyOwnerCatalog(
      requesterId,
      source.ownerId,
    );
    if (expectedDomain && source.domain !== expectedDomain) {
      throw new BadRequestException(
        'Duplicate requested with design scope for a store collection.',
      );
    }
    if (source.deletedAt) {
      throw new GoneException('Collection has been deleted');
    }

    const sourceLinks = await this.prisma.storeCollectionProduct.findMany({
      where: { collectionId },
      orderBy: [{ orderIndex: 'asc' }, { createdAt: 'asc' }],
      select: { productId: true, orderIndex: true },
    });

    if (sourceLinks.length) {
      throw new ConflictException({
        code: 'COLLECTION_DOMAIN_INTEGRITY',
        message:
          'A design cannot contain store product memberships. Repair its domain records before duplicating it.',
      });
    }

    const baseTitle = String(source.title || 'Untitled collection').trim();
    const copiedTags = Array.isArray(source.tags)
      ? sanitizeTags(source.tags, 30)
      : [];
    const duplicateId = uuidv4();
    const now = new Date();
    const duplicateTitle = baseTitle
      ? `Copy of ${baseTitle}`
      : 'Copy of collection';
    const duplicateDomain: CollectionDomainValue =
      source.domain === 'STORE' || source.isAvailableInStore
        ? 'STORE'
        : 'DESIGN';

    await retryDatabaseTransaction(() =>
      this.prisma.$transaction(async (tx) => {
        const productIds = sourceLinks.map((link) => link.productId);
        await lockMembershipProducts(tx, productIds);
        const memberships = await readProductMemberships(tx, productIds);
        const conflicts = productIds.filter(
          (id) => (memberships.get(id)?.length ?? 0) >= 3,
        );
        if (conflicts.length) {
          throw new ConflictException({
            code: 'COLLECTION_MAX_MEMBERSHIP',
            message:
              'One or more products already belong to maximum 3 collections.',
            productIds: conflicts,
          });
        }
        await tx.collection.create({
          data: {
            id: duplicateId,
            ownerId: source.ownerId,
            domain: duplicateDomain,
            title: duplicateTitle,
            description: source.description ?? null,
            status: 'DRAFT',
            visibility: source.visibility,
            type: source.type,
            categoryId: source.categoryId ?? null,
            categoryTypeId: source.categoryTypeId ?? null,
            isAvailableInStore: duplicateDomain === 'STORE',
            tags: copiedTags,
            minPrice: source.minPrice ?? null,
            maxPrice: source.maxPrice ?? null,
            saleMinPrice: source.saleMinPrice ?? null,
            saleMaxPrice: source.saleMaxPrice ?? null,
            saleStartAt: source.saleStartAt ?? null,
            saleEndAt: source.saleEndAt ?? null,
            lastActivityAt: now,
            draftVersion: 0,
          } as any,
        });

        if (sourceLinks.length > 0) {
          await tx.storeCollectionProduct.createMany({
            data: sourceLinks.map((link, index) => ({
              id: uuidv4(),
              collectionId: duplicateId,
              productId: link.productId,
              orderIndex:
                typeof link.orderIndex === 'number' ? link.orderIndex : index,
              isPrimary: false,
            })),
            skipDuplicates: true,
          });
        }
      }),
    );

    await this.recalculateCollectionPriceRange(duplicateId);

    const indexedTags = this.getIndexedCollectionTags(
      {
        status: 'DRAFT',
        visibility: source.visibility,
        deletedAt: null,
        tags: copiedTags,
      },
      copiedTags,
    );
    if (indexedTags.length > 0 && this.systemTags) {
      await this.systemTags.syncTags([], indexedTags);
    }
    if (indexedTags.length > 0 && this.tagIndex) {
      await this.tagIndex.syncEntityTags(
        TAG_ENTITY_TYPE.COLLECTION,
        duplicateId,
        [],
        indexedTags,
        { maxCount: 30 },
      );
    }

    const duplicated = await this.prisma.collection.findUnique({
      where: { id: duplicateId },
      include: {
        owner: {
          select: this.selectCollectionOwnerDisplay(),
        },
        _count: { select: { medias: true, views: true, comments: true } },
      },
    });

    if (!duplicated) throw new NotFoundException('Collection not found');
    return { ...duplicated, owner: this.mapCollectionOwner(duplicated.owner) };
  }

  async restoreCollection(collectionId: string, ownerId: string) {
    const storeCollection = await this.prisma.storeCollection.findUnique({
      where: { id: collectionId },
      select: {
        ownerId: true,
        deletedAt: true,
        deleteExpiresAt: true,
        status: true,
        visibility: true,
        tags: true,
      },
    });
    if (storeCollection) {
      await this.assertActorCanManageLegacyOwnerCatalog(
        ownerId,
        storeCollection.ownerId,
        BRAND_PERMISSIONS.CATALOG_DELETE,
      );
      if (!storeCollection.deletedAt) {
        throw new BadRequestException('Collection is not deleted');
      }
      const now = new Date();
      if (
        storeCollection.deleteExpiresAt &&
        storeCollection.deleteExpiresAt < now
      ) {
        throw new GoneException('Collection recovery window has expired');
      }

      await this.prisma.storeCollection.update({
        where: { id: collectionId },
        data: { deletedAt: null, deleteExpiresAt: null },
      });

      const previousIndexedTags = this.getIndexedCollectionTags(
        {
          status: storeCollection.status,
          visibility: storeCollection.visibility,
          deletedAt: storeCollection.deletedAt,
          tags: storeCollection.tags ?? [],
        },
        storeCollection.tags ?? [],
      );
      const nextIndexedTags = this.getIndexedCollectionTags(
        {
          status: storeCollection.status,
          visibility: storeCollection.visibility,
          deletedAt: null,
          tags: storeCollection.tags ?? [],
        },
        storeCollection.tags ?? [],
      );
      if (
        this.systemTags &&
        !this.areTagsEqual(previousIndexedTags, nextIndexedTags)
      ) {
        await this.systemTags.syncTags(previousIndexedTags, nextIndexedTags);
      }
      if (
        this.tagIndex &&
        !this.areTagsEqual(previousIndexedTags, nextIndexedTags)
      ) {
        await this.tagIndex.syncEntityTags(
          TAG_ENTITY_TYPE.STORE_COLLECTION,
          collectionId,
          previousIndexedTags,
          nextIndexedTags,
          { maxCount: 30 },
        );
      }

      return { success: true };
    }

    const collection = (await this.prisma.collection.findUnique({
      where: { id: collectionId },
      select: {
        ownerId: true,
        deletedAt: true,
        deleteExpiresAt: true,
        status: true,
        visibility: true,
        tags: true,
      } as any,
    } as any)) as any;
    if (!collection) throw new NotFoundException('Collection not found');
    await this.assertActorCanManageLegacyOwnerCatalog(
      ownerId,
      collection.ownerId,
      BRAND_PERMISSIONS.CATALOG_DELETE,
    );
    if (!collection.deletedAt) {
      throw new BadRequestException('Collection is not deleted');
    }

    const now = new Date();
    if (collection.deleteExpiresAt && collection.deleteExpiresAt < now) {
      throw new GoneException('Collection recovery window has expired');
    }

    await this.prisma.collection.update({
      where: { id: collectionId },
      data: { deletedAt: null, deleteExpiresAt: null },
    });

    const previousIndexedTags = this.getIndexedCollectionTags(
      {
        status: collection.status,
        visibility: collection.visibility,
        deletedAt: collection.deletedAt,
        tags: collection.tags ?? [],
      },
      collection.tags ?? [],
    );
    const nextIndexedTags = this.getIndexedCollectionTags(
      {
        status: collection.status,
        visibility: collection.visibility,
        deletedAt: null,
        tags: collection.tags ?? [],
      },
      collection.tags ?? [],
    );
    if (
      this.systemTags &&
      !this.areTagsEqual(previousIndexedTags, nextIndexedTags)
    ) {
      await this.systemTags.syncTags(previousIndexedTags, nextIndexedTags);
    }
    if (
      this.tagIndex &&
      !this.areTagsEqual(previousIndexedTags, nextIndexedTags)
    ) {
      await this.tagIndex.syncEntityTags(
        TAG_ENTITY_TYPE.COLLECTION,
        collectionId,
        previousIndexedTags,
        nextIndexedTags,
        { maxCount: 30 },
      );
    }

    return { success: true };
  }

  async permanentlyDeleteCollection(
    collectionId: string,
    ownerId: string,
    scope?: CollectionScope,
  ) {
    const resolvedScope = this.normalizeCollectionScope(scope);
    const expectedDomain = this.scopeToDomain(resolvedScope);

    if (expectedDomain === 'STORE') {
      const storeCollection = await this.prisma.storeCollection.findUnique({
        where: { id: collectionId },
        select: { id: true, ownerId: true, deletedAt: true },
      });
      if (!storeCollection) throw new NotFoundException('Collection not found');
      await this.assertActorCanManageLegacyOwnerCatalog(
        ownerId,
        storeCollection.ownerId,
        BRAND_PERMISSIONS.CATALOG_DELETE,
      );
      if (!storeCollection.deletedAt) {
        throw new BadRequestException(
          'Collection must be deleted before permanent removal',
        );
      }

      await this.prisma.$transaction(async (tx) => {
        await tx.$queryRaw(
          Prisma.sql`SELECT "_id" FROM "StoreCollection" WHERE "_id"=${collectionId}::uuid FOR UPDATE`,
        );
        const current = await tx.storeCollection.findUnique({
          where: { id: collectionId },
          select: { deletedAt: true },
        });
        if (!current) throw new NotFoundException('Collection not found');
        if (!current.deletedAt)
          throw new BadRequestException(
            'Collection must be deleted before permanent removal',
          );
        await tx.storeCollection.delete({ where: { id: collectionId } });
      });
      return { success: true, permanentlyDeleted: true };
    }

    const collection = await this.prisma.collection.findUnique({
      where: { id: collectionId },
      select: { id: true, ownerId: true, domain: true, deletedAt: true },
    });
    if (!collection) throw new NotFoundException('Collection not found');
    await this.assertActorCanManageLegacyOwnerCatalog(
      ownerId,
      collection.ownerId,
      BRAND_PERMISSIONS.CATALOG_DELETE,
    );
    if (expectedDomain && collection.domain !== expectedDomain) {
      throw new BadRequestException(
        'Permanent delete requested with design scope for a store collection.',
      );
    }
    if (!collection.deletedAt) {
      throw new BadRequestException(
        'Collection must be deleted before permanent removal',
      );
    }

    await this.prisma.$transaction(
      async (tx) => {
        await lockContentReviewTarget(tx, { legacyCollectionId: collectionId });
        const current = await tx.collection.findUnique({
          where: { id: collectionId },
          select: { deletedAt: true, domain: true },
        });
        if (!current) throw new NotFoundException('Collection not found');
        if (!current.deletedAt)
          throw new BadRequestException(
            'Collection must be deleted before permanent removal',
          );
        if (expectedDomain && current.domain !== expectedDomain)
          throw new BadRequestException(
            'Collection scope changed. Refresh before deleting.',
          );
        for (;;) {
          const page = await tx.collectionMedia.findMany({
            where: { collectionId },
            select: { id: true, file: { select: { id: true, userId: true } } },
            orderBy: [{ fileUploadId: 'asc' }, { id: 'asc' }],
            take: 500,
          });
          if (!page.length) break;
          await tx.collectionMedia.deleteMany({
            where: { id: { in: page.map((media) => media.id) } },
          });
          await deleteDetachedContentFiles(
            tx,
            page.flatMap((media) => (media.file ? [media.file] : [])),
          );
        }
        await tx.collection.delete({ where: { id: collectionId } });
      },
      { timeout: 30000 },
    );

    return { success: true, permanentlyDeleted: true };
  }

  async deleteCollectionItem(
    collectionId: string,
    itemId: string,
    requesterId: string,
  ) {
    await this.assertOwner(
      collectionId,
      requesterId,
      undefined,
      BRAND_PERMISSIONS.CATALOG_DELETE,
    );
    const media = await this.prisma.collectionMedia.findFirst({
      where: { collectionId, OR: [{ id: itemId }, { fileUploadId: itemId }] },
      select: { id: true },
      orderBy: { id: 'asc' },
    });
    if (!media) throw new NotFoundException('Collection item not found');
    const result = await this.deleteCollectionMedia(
      collectionId,
      media.id,
      requesterId,
    );
    return { success: true, deletedCollection: result.deletedCollection };
  }

  async listCollections({
    cursor,
    limit = 20,
    requesterId,
  }: {
    cursor?: string;
    limit?: number;
    requesterId?: string;
  }) {
    const items = await this.prisma.collection.findMany({
      where: {
        domain: 'DESIGN',
        status: 'PUBLISHED',
        visibility: CollectionVisibility.PUBLIC,
        deletedAt: null,
      } as any,
      orderBy: [
        { collectionCollabsCount: 'desc' }, // Show most collabed first
        { createdAt: 'desc' },
      ],
      take: limit + 1,
      ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
      include: {
        owner: {
          select: this.selectPublicCollectionOwnerDisplay(),
        },
        medias: {
          select: {
            id: true,
            orderIndex: true,
            file: {
              select: {
                id: true,
                s3Url: true,
                fileName: true,
                originalName: true,
                createdAt: true,
                updatedAt: true,
              },
            },
          },
          orderBy: { orderIndex: 'asc' },
        },
        _count: {
          select: {
            reactions: true,
            comments: true,
            collectionCollabs: true,
            views: true,
            medias: true,
          },
        },
      },
    });

    const hasNext = items.length > limit;
    const data = hasNext ? items.slice(0, -1) : items;

    let isThreadedMap: Record<string, boolean> = {};
    if (requesterId) {
      const ids = data.map((c) => c.id);
      if (ids.length) {
        const threaded = await this.prisma.collectionReaction.findMany({
          where: {
            userId: requesterId,
            type: ReactionType.THREAD,
            collectionId: { in: ids },
          },
          select: { collectionId: true },
        });
        const set = new Set(threaded.map((r) => r.collectionId));
        isThreadedMap = ids.reduce(
          (acc, id) => {
            acc[id] = set.has(id);
            return acc;
          },
          {} as Record<string, boolean>,
        );
      }
    }

    const approvedTags = await this.approvedDesignTags(data.flatMap((collection) => collection.tags ?? []));
    await this.removePrivateCommerceTags(data.map((entry: any) => entry.owner?.brand).filter(Boolean));
    return {
      items: data.map((c) => {
        const coverMedias = this.toCoverOnlyMediaList(
          c.medias as any[],
          c.coverMediaId ?? null,
        );
        const { collectionCollabsCount, threadsCount, ...rest } = c as any;
        return {
          ...rest,
          tags: (c.tags ?? []).filter((tag) => approvedTags.has(tag)),
          owner: this.mapPublicCollectionOwner(rest.owner),
          coverMediaId: c.coverMediaId ?? coverMedias[0]?.id ?? null,
          medias: coverMedias,
          collectionCollabCount: collectionCollabsCount,
          threadsCount: threadsCount,
          isThreaded: requesterId ? !!isThreadedMap[c.id] : false,
        };
      }),
      hasNextPage: hasNext,
      endCursor: data.length ? data[data.length - 1].id : null,
    };
  }

  async toggleReaction(
    collectionId: string,
    userId: string,
    type: ReactionType,
  ) {
    const ok = await this.canViewCollection(collectionId, userId);
    if (!ok) throw new NotFoundException('Collection not found');
    const collection = await this.prisma.collection.findUnique({
      where: { id: collectionId },
      select: {
        visibility: true,
        ownerId: true,
        title: true,
        owner: {
          select: this.selectCollectionOwnerDisplay(),
        },
      },
    });
    if (!collection) throw new NotFoundException('Collection not found');
    if (collection.visibility !== CollectionVisibility.PUBLIC) {
      throw new ForbiddenException('Cannot interact with private collection');
    }

    const { delta, nowThreaded, updated } = await retryDatabaseTransaction(() =>
      this.prisma.$transaction(async (tx) => {
        const locked = await tx.$queryRaw<
          Array<{
            id: string;
            visibility: CollectionVisibility;
            threadsCount: number;
            dislikesCount: number;
          }>
        >`
        SELECT "_id" AS id, "visibility", "likesCount" AS "threadsCount", "dislikesCount"
        FROM "Collection" WHERE "_id"=${collectionId}::uuid FOR UPDATE
      `;
        if (!locked.length) throw new NotFoundException('Collection not found');
        if (locked[0].visibility !== CollectionVisibility.PUBLIC) {
          throw new ForbiddenException(
            'Cannot interact with private collection',
          );
        }
        const existing = await tx.collectionReaction.findUnique({
          where: { collectionId_userId: { collectionId, userId } },
        });
        const nextType = existing?.type === type ? null : type;
        if (!nextType) {
          await tx.collectionReaction.delete({ where: { id: existing!.id } });
        } else if (existing) {
          await tx.collectionReaction.update({
            where: { id: existing.id },
            data: { type: nextType },
          });
        } else {
          await tx.collectionReaction.create({
            data: { id: uuidv4(), collectionId, userId, type: nextType },
          });
        }
        const delta =
          Number(nextType === ReactionType.THREAD) -
          Number(existing?.type === ReactionType.THREAD);
        const dislikeDelta =
          Number(nextType === ReactionType.DISLIKE) -
          Number(existing?.type === ReactionType.DISLIKE);
        const updated = await tx.collection.update({
          where: { id: collectionId },
          data: {
            threadsCount: Math.max(0, locked[0].threadsCount + delta),
            dislikesCount: Math.max(0, locked[0].dislikesCount + dislikeDelta),
          },
        });
        return {
          delta,
          nowThreaded: nextType === ReactionType.THREAD,
          updated,
        };
      }),
    );

    if (this.analytics && delta !== 0) {
      await this.analytics.updateDailyThread(
        ContentTarget.COLLECTION,
        collectionId,
        delta,
      );
    }

    if (nowThreaded && userId !== collection.ownerId && this.notifications) {
      try {
        await this.notifications.create(
          collection.ownerId,
          NotificationType.THREAD,
          {
            actorId: userId,
            payload: {
              collectionId,
              targetType: 'COLLECTION',
              contentTitle: collection.title ?? undefined,
            },
            dedupeMs: 5 * 60 * 1000,
          },
        );
      } catch {}
    }

    if (
      nowThreaded &&
      this.notifications &&
      collection.owner?.type === UserType.BRAND
    ) {
      const collectionLabel = collection.title
        ? `"${collection.title}"`
        : 'a collection';
      const patchers = await this.prisma.patchConnection.findMany({
        where: {
          targetId: collection.ownerId,
          status: PatchStatus.ACCEPTED,
          mode: PatchMode.USER_TO_BRAND,
        },
        select: { requesterId: true },
      });

      const recipientIds = patchers
        .map((p) => p.requesterId)
        .filter((id) => id && id !== userId);

      if (recipientIds.length > 0 && this.notificationsQueue) {
        try {
          await this.notificationsQueue.enqueueFanout({
            recipientIds,
            notificationType: NotificationType.THREAD,
            actorId: userId,
            payload: {
              collectionId,
              targetUrl: `/collections/${collectionId}`,
              targetType: 'COLLECTION',
              contentTitle: collection.title ?? undefined,
              message: `threaded ${collectionLabel}`,
            },
            dedupeMs: 2 * 60 * 1000,
          });
        } catch (e) {
          console.warn('Failed to enqueue thread fanout', e);
        }
      } else if (recipientIds.length > 0) {
        await this.notifications.createForRecipients(
          recipientIds,
          NotificationType.THREAD,
          {
            actorId: userId,
            payload: {
              collectionId,
              targetUrl: `/collections/${collectionId}`,
              targetType: 'COLLECTION',
              contentTitle: collection.title ?? undefined,
              message: `threaded ${collectionLabel}`,
            },
            dedupeMs: 2 * 60 * 1000,
          },
        );
      }
    }

    return {
      threads: updated.threadsCount,
      dislikes: updated.dislikesCount,
      threaded: nowThreaded,
    };
  }

  private async recordDesignView(
    collectionId: string,
    viewerId: string | undefined,
    context: ViewRequestContext,
  ) {
    const collection = await this.prisma.collection.findUnique({
      where: { id: collectionId },
      select: { ownerId: true },
    });
    if (!collection) return { viewed: false, reason: 'unidentified' as const };

    const outcome = await this.viewCounting.record({
      target: 'DESIGN',
      targetId: collectionId,
      ownerId: collection.ownerId,
      viewerId: viewerId ?? null,
      viewerRole: context.viewerRole ?? null,
      deviceId: context.deviceId ?? null,
      ipAddress: context.ipAddress ?? null,
      userAgent: context.userAgent ?? null,
      eventId: context.eventId ?? null,
    });

    if (outcome.counted) {
      await this.prisma.view.create({
        data: {
          id: uuidv4(),
          collectionId,
          viewerId,
          ipHash: this.viewCounting.hashIp(context.ipAddress),
        },
      });
    }

    return { viewed: outcome.counted, reason: outcome.reason };
  }


  async requestContribution(
    requesterId: string,
    collectionId: string,
    message?: string,
  ) {
    const canView = await this.canViewCollection(collectionId, requesterId);
    if (!canView) {
      throw new NotFoundException('Collection not found');
    }

    const collection = await this.prisma.collection.findUnique({
      where: { id: collectionId },
      include: { owner: { select: this.selectCollectionOwnerDisplay() } },
    });

    if (!collection) {
      throw new NotFoundException('Collection not found');
    }

    if (collection.status !== 'PUBLISHED') {
      throw new NotFoundException('Collection not found');
    }

    if (collection.visibility !== CollectionVisibility.PUBLIC) {
      throw new ForbiddenException(
        'Contribution requests are only allowed on public collections',
      );
    }

    if (collection.ownerId === requesterId) {
      throw new BadRequestException('Cannot contribute to your own collection');
    }

    const requester = await this.prisma.user.findUnique({
      where: { id: requesterId },
    });
    if (!requester || requester.type !== UserType.BRAND) {
      throw new ForbiddenException('Only brands can request to contribute');
    }

    const existing = await this.prisma.contributionRequest.findUnique({
      where: { requesterId_collectionId: { requesterId, collectionId } },
    });

    if (existing) {
      if (existing.status === PatchStatus.PENDING) {
        throw new BadRequestException('Contribution request already pending');
      }
      await this.prisma.contributionRequest.update({
        where: { id: existing.id },
        data: { status: PatchStatus.PENDING, message, updatedAt: new Date() },
      });
      return { status: 'PENDING', message: 'Contribution request resent' };
    }

    const { count: created } = await this.prisma.contributionRequest.createMany({
      data: [
        {
          id: uuidv4(),
          requesterId,
          collectionId,
          message,
          status: PatchStatus.PENDING,
        },
      ],
      skipDuplicates: true,
    });
    if (created === 0) {
      throw new BadRequestException('Contribution request already pending');
    }

    if (this.notifications) {
      try {
        await this.notifications.create(
          collection.ownerId,
          NotificationType.CONTRIBUTION_REQUEST,
          {
            actorId: requesterId,
            payload: {
              collectionId,
              collectionTitle: collection.title,
              message,
              targetUrl: `/collections/${collectionId}`,
            },
          },
        );
      } catch {}
    }

    return { status: 'PENDING', message: 'Contribution request sent' };
  }

  async respondToContribution(
    ownerId: string,
    requestId: string,
    status: 'ACCEPTED' | 'REJECTED',
  ) {
    const request = await this.prisma.contributionRequest.findUnique({
      where: { id: requestId },
      include: { collection: true },
    });

    if (!request) {
      throw new NotFoundException('Request not found');
    }

    if (request.collection.ownerId !== ownerId) {
      throw new ForbiddenException('Not authorized');
    }

    if (request.status !== PatchStatus.PENDING) {
      throw new BadRequestException('Request already processed');
    }

    await this.prisma.contributionRequest.update({
      where: { id: requestId },
      data: { status, updatedAt: new Date() },
    });

    if (this.notifications) {
      try {
        const type =
          status === PatchStatus.ACCEPTED
            ? NotificationType.CONTRIBUTION_ACCEPTED
            : NotificationType.CONTRIBUTION_REJECTED;
        await this.notifications.create(request.requesterId, type, {
          actorId: ownerId,
          payload: {
            collectionId: request.collectionId,
            collectionTitle: request.collection.title,
            targetUrl: `/collections/${request.collectionId}`,
          },
        });
      } catch {}
    }

    return { status, message: `Contribution request ${status.toLowerCase()}` };
  }

  async getContributionRequests(collectionId: string, ownerId: string) {
    await this.assertOwner(collectionId, ownerId);
    const requests = await this.prisma.contributionRequest.findMany({
      where: { collectionId, status: PatchStatus.PENDING },
      include: {
        requester: {
          select: this.selectCollectionOwnerDisplay(),
        },
      },
      orderBy: { createdAt: 'desc' },
    });
    return requests.map((request) => ({
      ...request,
      requester: this.mapCollectionOwner(request.requester),
    }));
  }


  async createCollectionCollab(
    collectionId: string,
    collabBrandId: string,
    weight = 1,
  ) {
    const canView = await this.canViewCollection(collectionId, collabBrandId);
    if (!canView) {
      throw new NotFoundException('Collection not found');
    }

    const collection = await this.prisma.collection.findUnique({
      where: { id: collectionId, status: 'PUBLISHED' },
      select: {
        id: true,
        title: true,
        ownerId: true,
        visibility: true,
        status: true,
      },
    });

    if (!collection) {
      throw new NotFoundException('Collection not found');
    }

    if (collection.visibility !== CollectionVisibility.PUBLIC) {
      throw new ForbiddenException(
        'Collabs are only allowed on public collections',
      );
    }

    const brand = await this.prisma.user.findUnique({
      where: { id: collabBrandId },
    });

    if (!brand || brand.type !== UserType.BRAND) {
      throw new ForbiddenException('Only brands can collab collections');
    }

    const collab = await this.prisma.$transaction(async (tx) => {
      await lockForTransaction(tx, `collection-collab-${collectionId}`);
      const existingCollab = await tx.collectionCollab.findFirst({
        where: {
          collectionId,
          patchingBrandId: collabBrandId,
        },
      });

      if (existingCollab) {
        throw new BadRequestException(
          'You have already collabed this collection',
        );
      }

      const created = await tx.collectionCollab.create({
        data: {
          id: uuidv4(),
          collectionId,
          patchingBrandId: collabBrandId,
          weight,
        },
        include: {
          patchingBrand: {
            select: this.selectPublicCollectionOwnerDisplay(),
          },
        },
      });

      const totalCollabs = await tx.collectionCollab.count({
        where: { collectionId },
      });
      await tx.collection.update({
        where: { id: collectionId },
        data: { collectionCollabsCount: totalCollabs },
      });

      return created;
    });

    if (collection.ownerId !== collabBrandId && this.notifications) {
      try {
        await this.notifications.create(
          collection.ownerId,
          NotificationType.PATCH,
          {
            actorId: collabBrandId,
            payload: {
              action: 'COLLECTION_COLLAB',
              target: { type: 'COLLECTION', id: collectionId },
              collectionId,
              collectionTitle: collection.title,
              collabWeight: weight,
            },
          },
        );
      } catch {}
    }

    return {
      ...collab,
      patchingBrand: this.mapPublicCollectionOwner(collab.patchingBrand),
    };
  }

  async getCollectionCollabs(
    collectionId: string,
    { cursor, limit = 20 }: { cursor?: string; limit?: number },
    requesterId?: string,
  ) {
    const canView = await this.canViewCollection(collectionId, requesterId);
    if (!canView) {
      throw new NotFoundException('Collection not found');
    }

    const collabs = await this.prisma.collectionCollab.findMany({
      where: { collectionId },
      include: {
        patchingBrand: {
          select: this.selectPublicCollectionOwnerDisplay(),
        },
      },
      orderBy: { createdAt: 'desc' },
      take: limit + 1,
      ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
    });

    const hasNext = collabs.length > limit;
    const data = hasNext ? collabs.slice(0, -1) : collabs;

    return {
      collabs: data.map((collab) => ({
        ...collab,
        patchingBrand: this.mapPublicCollectionOwner(collab.patchingBrand),
      })),
      hasNextPage: hasNext,
      endCursor: data.length ? data[data.length - 1].id : null,
    };
  }

  async getBrandCollectionCollabs(
    brandId: string,
    { cursor, limit = 20 }: { cursor?: string; limit?: number },
  ) {
    const collabs = await this.prisma.collectionCollab.findMany({
      where: { patchingBrandId: brandId },
      include: {
        collection: {
          include: {
            owner: {
              select: this.selectPublicCollectionOwnerDisplay(),
            },
            medias: {
              select: {
                id: true,
                orderIndex: true,
                file: {
                  select: {
                    id: true,
                    s3Url: true,
                    fileName: true,
                    originalName: true,
                    createdAt: true,
                    updatedAt: true,
                  },
                },
              },
              orderBy: { orderIndex: 'asc' },
            },
            _count: {
              select: {
                reactions: true,
                comments: true,
                collectionCollabs: true,
                views: true,
              },
            },
          },
        },
      },
      orderBy: { createdAt: 'desc' },
      take: limit + 1,
      ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
    });

    const hasNext = collabs.length > limit;
    const data = hasNext ? collabs.slice(0, -1) : collabs;
    const mappedCollabs = data.map((row: any) => {
      if (!row?.collection) return row;
      const coverMedias = this.toCoverOnlyMediaList(
        row.collection.medias,
        row.collection.coverMediaId ?? null,
      );
      return {
        ...row,
        collection: {
          ...row.collection,
          owner: this.mapPublicCollectionOwner(row.collection.owner),
          coverMediaId:
            row.collection.coverMediaId ?? coverMedias[0]?.id ?? null,
          medias: coverMedias,
        },
      };
    });

    return {
      collabs: mappedCollabs,
      hasNextPage: hasNext,
      endCursor: mappedCollabs.length
        ? mappedCollabs[mappedCollabs.length - 1].id
        : null,
    };
  }

  async removeCollectionCollab(collectionId: string, collabBrandId: string) {
    const collab = await this.prisma.collectionCollab.findFirst({
      where: {
        collectionId,
        patchingBrandId: collabBrandId,
      },
    });

    if (!collab) {
      throw new NotFoundException('Collab not found');
    }

    await this.prisma.collectionCollab.delete({ where: { id: collab.id } });

    const totalCollabs = await this.prisma.collectionCollab.count({
      where: { collectionId },
    });

    await this.prisma.collection.update({
      where: { id: collectionId },
      data: { collectionCollabsCount: totalCollabs },
    });

    return { success: true };
  }

  async getReactions(collectionId: string, limit = 20) {
    const ok = await this.canViewCollection(collectionId);
    if (!ok) throw new NotFoundException('Collection not found');

    const [reactions, totalThreads, totalDislikes] = await Promise.all([
      this.prisma.collectionReaction.findMany({
        where: { collectionId, type: ReactionType.THREAD },
        include: {
          user: {
            select: this.selectPublicCollectionOwnerDisplay(),
          },
        },
        orderBy: { createdAt: 'desc' },
        take: limit,
      }),
      this.prisma.collectionReaction.count({
        where: { collectionId, type: ReactionType.THREAD },
      }),
      this.prisma.collectionReaction.count({
        where: { collectionId, type: ReactionType.DISLIKE },
      }),
    ]);

    return {
      users: reactions.map((r) => this.mapPublicCollectionOwner(r.user)),
      totalThreads,
      totalDislikes,
    };
  }

  private async createNotification(data: {
    recipientId: string;
    actorId: string;
    type: string;
    payload: any;
  }) {
    try {
      await this.prisma.notification.create({
        data: {
          id: uuidv4(),
          recipientId: data.recipientId,
          actorId: data.actorId,
          type: data.type as any,
          payload: data.payload,
          isRead: false,
        },
      });
    } catch (error) {
      console.warn('Failed to create notification:', error);
    }
  }
  async toggleMediaThread(mediaId: string, userId: string, desired?: boolean) {
    const can = await this.canViewMedia(mediaId, userId);
    if (!can) throw new NotFoundException('Media not found');

    const { nowThreaded, updated, changed } = await retryDatabaseTransaction(() =>
      this.prisma.$transaction(async (tx) => {
        const locked = await tx.$queryRaw<
          Array<{ id: string; threadsCount: number }>
        >`
        SELECT "_id" AS id, "likesCount" AS "threadsCount" FROM "CollectionMedia" WHERE "_id"=${mediaId}::uuid FOR UPDATE
      `;
        if (!locked.length) throw new NotFoundException('Media not found');
        const existing = await tx.collectionMediaReaction.findUnique({
          where: {
            collectionMediaId_userId: { collectionMediaId: mediaId, userId },
          },
        });
        if (desired !== undefined && desired === Boolean(existing)) {
          return {
            nowThreaded: desired,
            updated: { threadsCount: locked[0].threadsCount },
            changed: false,
          };
        }
        if (existing) {
          await tx.collectionMediaReaction.delete({
            where: { id: existing.id },
          });
        } else {
          await tx.collectionMediaReaction.create({
            data: {
              id: uuidv4(),
              collectionMediaId: mediaId,
              userId,
              type: ReactionType.THREAD,
            },
          });
        }
        const updated = await tx.collectionMedia.update({
          where: { id: mediaId },
          data: {
            threadsCount: Math.max(
              0,
              locked[0].threadsCount + (existing ? -1 : 1),
            ),
          },
        });
        return { nowThreaded: !existing, updated, changed: true };
      }),
    );

    if (nowThreaded && changed && this.notifications) {
      const media = await this.prisma.collectionMedia.findUnique({
        where: { id: mediaId },
        select: {
          collectionId: true,
          collection: {
            select: {
              ownerId: true,
              title: true,
              owner: {
                select: this.selectCollectionOwnerDisplay(),
              },
            },
          },
        },
      });

      if (media?.collection?.ownerId && userId !== media.collection.ownerId) {
        try {
          await this.notifications.create(
            media.collection.ownerId,
            NotificationType.THREAD,
            {
              actorId: userId,
              payload: {
                collectionId: media.collectionId,
                targetUrl: `/collections/${media.collectionId}`,
                targetType: 'COLLECTION',
                contentTitle: media.collection.title ?? undefined,
              },
              dedupeMs: 5 * 60 * 1000,
            },
          );
        } catch (e) {
          console.warn('Failed to notify owner of media thread', e);
        }
      }

      if (media?.collection?.owner?.type === UserType.BRAND) {
        const collectionLabel = media.collection.title
          ? `"${media.collection.title}"`
          : 'a collection';
        const patchers = await this.prisma.patchConnection.findMany({
          where: {
            targetId: media.collection.ownerId,
            status: PatchStatus.ACCEPTED,
            mode: PatchMode.USER_TO_BRAND,
          },
          select: { requesterId: true },
        });

        const recipientIds = patchers
          .map((p) => p.requesterId)
          .filter((id) => id && id !== userId);

        if (recipientIds.length > 0 && this.notificationsQueue) {
          try {
            await this.notificationsQueue.enqueueFanout({
              recipientIds,
              notificationType: NotificationType.THREAD,
              actorId: userId,
              payload: {
                collectionId: media.collectionId,
                targetUrl: `/collections/${media.collectionId}`,
                targetType: 'COLLECTION',
                contentTitle: media.collection.title ?? undefined,
                message: `threaded ${collectionLabel}`,
              },
              dedupeMs: 2 * 60 * 1000,
            });
          } catch (e) {
            console.warn('Failed to enqueue media thread fanout', e);
          }
        } else if (recipientIds.length > 0) {
          await this.notifications.createForRecipients(
            recipientIds,
            NotificationType.THREAD,
            {
              actorId: userId,
              payload: {
                collectionId: media.collectionId,
                targetUrl: `/collections/${media.collectionId}`,
                targetType: 'COLLECTION',
                contentTitle: media.collection.title ?? undefined,
                message: `threaded ${collectionLabel}`,
              },
              dedupeMs: 2 * 60 * 1000,
            },
          );
        }
      }
    }

    return { threads: updated.threadsCount, threaded: nowThreaded, changed };
  }

  async getMediaReactions(mediaId: string, limit = 20) {
    const can = await this.canViewMedia(mediaId);
    if (!can) throw new NotFoundException('Media not found');
    const rows = await this.prisma.collectionMediaReaction.findMany({
      where: { collectionMediaId: mediaId, type: ReactionType.THREAD },
      include: {
        user: {
          select: this.selectPublicCollectionOwnerDisplay(),
        },
      },
      orderBy: { createdAt: 'desc' },
      take: limit,
    });
    const total = await this.prisma.collectionMediaReaction.count({
      where: { collectionMediaId: mediaId, type: ReactionType.THREAD },
    });
    return {
      users: rows.map((r) => this.mapPublicCollectionOwner(r.user)),
      totalThreads: total,
    };
  }

  async isMediaThreadedByUser(mediaId: string, userId: string | undefined) {
    if (!userId) {
      return { threaded: false };
    }
    const can = await this.canViewMedia(mediaId, userId);
    if (!can) throw new NotFoundException('Media not found');
    const r = await this.prisma.collectionMediaReaction.findUnique({
      where: {
        collectionMediaId_userId: { collectionMediaId: mediaId, userId },
      },
    });
    return { threaded: !!r };
  }

  async isCollectionThreadedByUser(
    collectionId: string,
    userId: string | undefined,
  ) {
    const canView = await this.canViewCollection(collectionId, userId);
    if (!canView) {
      throw new NotFoundException('Collection not found');
    }
    if (!userId) {
      return { threaded: false };
    }
    const r = await this.prisma.collectionReaction.findUnique({
      where: { collectionId_userId: { collectionId, userId } },
    });
    return { threaded: !!r };
  }

  async getThreadsSummary(collectionId: string, requesterId?: string) {
    const canView = await this.canViewCollection(collectionId, requesterId);
    if (!canView) {
      throw new NotFoundException('Collection not found');
    }
    const collection = await this.prisma.collection.findUnique({
      where: { id: collectionId },
    });
    if (!collection) {
      throw new NotFoundException('Collection not found');
    }
    const mediaAgg = await this.prisma.collectionMedia.aggregate({
      where: { collectionId },
      _sum: { threadsCount: true },
    });
    const collectionThreads = collection.threadsCount;
    const mediaThreads = mediaAgg._sum.threadsCount ?? 0;
    const totalThreads = collectionThreads + mediaThreads;
    return { collectionThreads, mediaThreads, totalThreads };
  }

  async applyCategoryDecision(
    suggestionId: string,
  ): Promise<{ updated: number; notified: number }> {
    return this.prisma.$transaction(
      async (tx) => {
        const rows = await applyCategoryDecisionPage(tx, suggestionId);
        if (!rows.length) return { updated: 0, notified: 0 };
        if (!this.notifications)
          throw new Error('Category decision notification service unavailable');
        const events: NotificationEvent[] = rows.map((row) => ({
          recipientId: row.ownerId,
          type: NotificationType.COLLECTION_UPLOAD,
          opts: {
            target: { type: 'DESIGN', id: row.id },
            dedupeMs: 0,
            payload: {
              collectionId: row.id,
              title: row.title,
              pendingCategoryName: row.name,
              rejectionReason: row.rejectionReason,
              targetUrl: `/designs/${row.id}`,
              message:
                row.decision === 'APPROVED'
                  ? `Your category suggestion "${row.name}" was approved. Your design's publication status has not changed.`
                  : `Your category suggestion "${row.name}" was not approved. Your design's approval is separate. Choose an approved category to appear in its category results.`,
            },
          },
        }));
        const notified = await this.notifications.stageCategoryDecisionEvents(
          tx,
          events,
        );
        return { updated: rows.length, notified };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
    );
  }

  @Cron(CronExpression.EVERY_MINUTE)
  async reconcileCategoryDecisions(): Promise<void> {
    const rows = await this.prisma.$queryRaw<Array<{ id: string }>>`
      SELECT s."_id" AS id FROM "CollectionCategorySuggestion" s
      WHERE s.status IN ('APPROVED','REJECTED') AND EXISTS (
        SELECT 1 FROM "Collection" c WHERE c."pendingCategorySuggestionId"=s."_id" AND c."deletedAt" IS NULL
      ) ORDER BY s."decidedAt",s."_id" LIMIT 25
    `;
    for (const row of rows) {
      try {
        await this.applyCategoryDecision(row.id);
      } catch (error) {
        this.logger.error(
          `Category decision propagation failed: ${row.id}`,
          error,
        );
      }
    }
  }

  private getInviteSecret() {
    const key = process.env.INVITE_TOKEN_SIGNING_KEY;
    if (!key) throw new Error('Missing INVITE_TOKEN_SIGNING_KEY');
    return key;
  }

  async createInviteLink(
    collectionId: string,
    ownerId: string,
    ttlSeconds = 86400,
  ) {
    await this.assertOwner(collectionId, ownerId);
    const payload = {
      cid: collectionId,
      iat: Math.floor(Date.now() / 1000),
      exp:
        Math.floor(Date.now() / 1000) +
        Math.min(
          COLLECTION_INVITE_MAX_TTL_SECONDS,
          Math.max(60, Math.trunc(ttlSeconds) || 86400),
        ),
    } as any;
    const secret = this.getInviteSecret();
    const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
    const sig = crypto
      .createHmac('sha256', secret)
      .update(body)
      .digest('base64url');
    const token = `${body}.${sig}`;
    return { token };
  }

  async acceptInvite(token: string, userId: string) {
    const secret = this.getInviteSecret();
    const parts = token.split('.');
    if (parts.length !== 2) throw new BadRequestException('Invalid token');
    const [body, sig] = parts;
    const expected = crypto
      .createHmac('sha256', secret)
      .update(body)
      .digest('base64url');
    if (sig !== expected) throw new BadRequestException('Invalid signature');
    let payload: any;
    try {
      payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    } catch {
      throw new BadRequestException('Invalid token');
    }
    if (!payload?.cid || !payload?.exp)
      throw new BadRequestException('Invalid token');
    const now = Date.now() / 1000;
    const issuedAt = Number(payload.iat);
    if (
      now > Number(payload.exp) ||
      !Number.isFinite(issuedAt) ||
      now > issuedAt + COLLECTION_INVITE_MAX_TTL_SECONDS
    )
      throw new BadRequestException('Token expired');
    const collectionId = String(payload.cid);
    await this.prisma.collectionAccess.upsert({
      where: { collectionId_viewerId: { collectionId, viewerId: userId } },
      update: { state: 'APPROVED', grantedBy: null, updatedAt: new Date() },
      create: {
        id: uuidv4(),
        collectionId,
        viewerId: userId,
        state: 'APPROVED',
        grantedBy: null,
      },
    } as any);
    return { success: true };
  }

  async getAccessMetrics(
    collectionId: string,
    ownerId: string,
    from?: string,
    to?: string,
  ) {
    await this.assertOwner(collectionId, ownerId, 'DESIGN');
    const fromDate = from
      ? new Date(from)
      : new Date(Date.now() - 30 * 86400000);
    const toDate = to ? new Date(to) : new Date();
    const [pending, approved, revoked] = await Promise.all([
      this.prisma.collectionAccess.count({
        where: {
          collectionId,
          state: 'PENDING',
          createdAt: { gte: fromDate, lte: toDate },
        } as any,
      }),
      this.prisma.collectionAccess.count({
        where: {
          collectionId,
          state: 'APPROVED',
          updatedAt: { gte: fromDate, lte: toDate },
        } as any,
      }),
      this.prisma.collectionAccess.count({
        where: {
          collectionId,
          state: 'REVOKED',
          updatedAt: { gte: fromDate, lte: toDate },
        } as any,
      }),
    ]);
    return {
      pending,
      approved,
      revoked,
      from: fromDate.toISOString(),
      to: toDate.toISOString(),
    };
  }

  async getPrivateViewsMetrics(
    collectionId: string,
    ownerId: string,
    from?: string,
    to?: string,
  ) {
    await this.assertOwner(collectionId, ownerId, 'DESIGN');
    const c = await this.prisma.collection.findUnique({
      where: { id: collectionId, deletedAt: null },
      select: { visibility: true },
    });
    if (!c) throw new NotFoundException('Collection not found');
    const fromDate = from
      ? new Date(from)
      : new Date(Date.now() - 30 * 86400000);
    const toDate = to ? new Date(to) : new Date();
    const views = await this.prisma.view.count({
      where: { collectionId, createdAt: { gte: fromDate, lte: toDate } },
    });
    return {
      visibility: c.visibility,
      views,
      from: fromDate.toISOString(),
      to: toDate.toISOString(),
    };
  }

  async listCategories() {
    const rows = await this.prisma.collectionCategory.findMany({
      where: { isActive: true },
      orderBy: [{ order: 'asc' }, { createdAt: 'asc' }],
      select: {
        id: true,
        slug: true,
        name: true,
        description: true,
        order: true,
        types: {
          where: { isActive: true },
          orderBy: [{ order: 'asc' }, { createdAt: 'asc' }],
          select: {
            id: true,
            slug: true,
            name: true,
            description: true,
            order: true,
          },
        },
      },
    });
    return rows.map((r) => ({
      id: r.id,
      slug: r.slug,
      name: r.name,
      description: r.description,
      order: r.order,
      types: (r.types ?? []).map((t) => ({
        id: t.id,
        slug: t.slug,
        name: t.name,
        description: t.description,
        order: t.order,
      })),
    }));
  }

  async listCategoryTypes(categoryId?: string) {
    const rows = await this.prisma.collectionCategoryType.findMany({
      where: {
        isActive: true,
        ...(categoryId ? { categoryId } : {}),
      },
      orderBy: [{ order: 'asc' }, { createdAt: 'asc' }],
      select: {
        id: true,
        categoryId: true,
        slug: true,
        name: true,
        description: true,
        order: true,
      },
    });

    return rows.map((row) => ({
      id: row.id,
      categoryId: row.categoryId,
      slug: row.slug,
      name: row.name,
      description: row.description,
      order: row.order,
    }));
  }

  async updateCollection(
    collectionId: string,
    ownerId: string,
    body: UpdateCollectionDto,
    scope?: CollectionScope,
  ) {
    const resolvedScope = this.normalizeCollectionScope(scope);
    const expectedDomain = this.scopeToDomain(resolvedScope);
    if (expectedDomain === 'STORE') {
      if (body.pendingCategorySuggestionId)
        throw new BadRequestException(
          'Category proposals are supported for designs.',
        );
      await this.assertOwner(collectionId, ownerId, 'STORE');
      const existing = await this.prisma.storeCollection.findUnique({
        where: { id: collectionId },
        select: {
          status: true,
          visibility: true,
          deletedAt: true,
          draftVersion: true,
          updatedAt: true,
          tags: true,
          title: true,
          description: true,
          metadataEditedAt: true,
          type: true,
          categoryId: true,
          categoryTypeId: true,
        },
      });
      if (!existing) throw new NotFoundException('Collection not found');
      if (existing.deletedAt)
        throw new GoneException('Collection has been deleted');

      const titleRequested = typeof body.title === 'string';
      const descriptionRequested = typeof body.description === 'string';
      const titleChanged =
        titleRequested &&
        body.title!.trim() !== String(existing.title ?? '').trim();
      const descriptionChanged =
        descriptionRequested &&
        body.description!.trim() !== String(existing.description ?? '').trim();

      if (
        existing.status === 'PUBLISHED' &&
        (titleChanged || descriptionChanged)
      ) {
        const cooldownMs = 30 * 24 * 60 * 60 * 1000;
        const lastEdit = existing.metadataEditedAt
          ? new Date(existing.metadataEditedAt).getTime()
          : null;
        if (lastEdit && Date.now() < lastEdit + cooldownMs) {
          const nextEditDate = new Date(lastEdit + cooldownMs);
          throw new BadRequestException(
            `Title and description can only be updated once every 30 days. Next edit available on ${nextEditDate.toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' })}.`,
          );
        }
      }

      const now = new Date();
      const data: any = {};
      const previousTags = Array.isArray(existing.tags) ? existing.tags : [];
      let nextTags: string[] | undefined;
      const targetCategoryId =
        body.categoryId !== undefined
          ? body.categoryId || null
          : (existing.categoryId ?? null);
      const targetCategoryTypeId =
        body.categoryTypeId !== undefined
          ? body.categoryTypeId || null
          : (existing.categoryTypeId ?? null);

      if (typeof body.title === 'string' || body.title === null)
        data.title = body.title || null;
      if (typeof body.description === 'string' || body.description === null) {
        data.description = body.description || null;
      }
      if (
        existing.status === 'PUBLISHED' &&
        (titleChanged || descriptionChanged)
      ) {
        data.metadataEditedAt = new Date();
      }
      if (typeof body.visibility === 'string')
        data.visibility = body.visibility;
      if (typeof body.type === 'string') data.type = body.type;
      if (typeof body.minPrice === 'number' || body.minPrice === null)
        data.minPrice = body.minPrice as any;
      if (typeof body.maxPrice === 'number' || body.maxPrice === null)
        data.maxPrice = body.maxPrice as any;
      this.assertValidPriceRange(data.minPrice, data.maxPrice);
      if (typeof body.saleMinPrice === 'number' || body.saleMinPrice === null)
        data.saleMinPrice = body.saleMinPrice as any;
      if (typeof body.saleMaxPrice === 'number' || body.saleMaxPrice === null)
        data.saleMaxPrice = body.saleMaxPrice as any;
      if (typeof body.saleStartAt === 'string' || body.saleStartAt === null) {
        data.saleStartAt = body.saleStartAt ? new Date(body.saleStartAt) : null;
      }
      if (typeof body.saleEndAt === 'string' || body.saleEndAt === null) {
        data.saleEndAt = body.saleEndAt ? new Date(body.saleEndAt) : null;
      }
      if (Array.isArray(body.tags)) {
        nextTags = sanitizeTags(body.tags, 30);
        const existingTags = new Set(previousTags);
        await this.tagIndex?.registerPendingCreatorTags(
          nextTags.filter((tag) => !existingTags.has(tag)),
          ownerId,
          30,
        );
        data.tags = nextTags;
      }
      if (targetCategoryId) {
        await this.assertActiveCategory(targetCategoryId);
      }
      if (targetCategoryTypeId) {
        await this.assertCategoryTypeMatchesCategory(
          targetCategoryId,
          targetCategoryTypeId,
        );
      }
      const validatedStoreFilterValueIds = Array.isArray(body.filterValueIds)
        ? this.normalizeFilterValueIds(body.filterValueIds)
        : undefined;
      if (existing.status === 'PUBLISHED') {
        const nextTitle =
          body.title !== undefined ? body.title || null : existing.title;
        if (!nextTitle || !String(nextTitle).trim()) {
          throw new BadRequestException('Title is required to publish');
        }
        const nextPublishedTags = nextTags ?? previousTags;
        if (nextPublishedTags.length === 0) {
          throw new BadRequestException('Add at least one hashtag.');
        }
        if (!targetCategoryId) {
          throw new BadRequestException('Choose what this item is.');
        }
        if (!targetCategoryTypeId) {
          throw new BadRequestException('Choose a garment type.');
        }
        this.assertAudienceForPublish(body.type ?? existing.type);
        await this.assertStructuredFiltersForPublish(
          'STORE_COLLECTION',
          collectionId,
          validatedStoreFilterValueIds,
        );
      }
      if (typeof body.categoryId === 'string' || body.categoryId === null) {
        data.categoryId = body.categoryId || null;
      }
      if (
        typeof body.categoryTypeId === 'string' ||
        body.categoryTypeId === null ||
        (body.categoryId !== undefined && body.categoryTypeId === undefined)
      ) {
        data.categoryTypeId =
          body.categoryTypeId !== undefined
            ? body.categoryTypeId || null
            : targetCategoryTypeId;
      }
      if (existing.status === 'DRAFT') {
        data.lastActivityAt = now;
        data.draftVersion = { increment: 1 };
      }

      const updated = await this.prisma.$transaction(async (tx) => {
        await this.assertStoreCollectionUnchanged(tx, collectionId, existing, body.draftVersion);
        if (existing.status === CollectionStatus.PUBLISHED &&
            existing.visibility !== CollectionVisibility.PUBLIC &&
            body.visibility === CollectionVisibility.PUBLIC) {
          await assertStoreCollectionProductsPublished(tx, collectionId);
        }
        return tx.storeCollection.update({
          where: { id: collectionId },
          data,
          include: {
            owner: { select: this.selectCollectionOwnerDisplay() },
          },
        });
      });

      const previousIndexedTags = this.getIndexedCollectionTags(
        {
          status: existing.status,
          visibility: existing.visibility,
          deletedAt: existing.deletedAt,
          tags: previousTags,
        },
        previousTags,
      );
      const resolvedNextTags =
        nextTags ?? (Array.isArray(updated.tags) ? updated.tags : previousTags);
      const nextIndexedTags = this.getIndexedCollectionTags(
        {
          status: updated.status,
          visibility: updated.visibility,
          deletedAt: updated.deletedAt,
          tags: resolvedNextTags,
        },
        resolvedNextTags,
      );
      const shouldSyncCollectionTags =
        nextTags !== undefined ||
        !this.areTagsEqual(previousIndexedTags, nextIndexedTags);
      if (shouldSyncCollectionTags) {
        if (this.systemTags) {
          await this.systemTags.syncTags(previousIndexedTags, nextIndexedTags);
        }
        if (this.tagIndex) {
          await this.tagIndex.syncEntityTags(
            TAG_ENTITY_TYPE.STORE_COLLECTION,
            collectionId,
            previousIndexedTags,
            nextIndexedTags,
            { maxCount: 30 },
          );
        }
      }
      if (Array.isArray(body.filterValueIds) && this.categoriesService) {
        await this.categoriesService.setEntityFilters(
          'STORE_COLLECTION',
          collectionId,
          validatedStoreFilterValueIds ?? [],
        );
      }
      return {
        ...updated,
        owner: this.mapCollectionOwner(updated.owner),
        domain: 'STORE',
        isAvailableInStore: true,
      };
    }

    await this.assertOwner(collectionId, ownerId, expectedDomain ?? undefined);
    const existing = (await this.prisma.collection.findUnique({
      where: { id: collectionId },
      select: {
        ownerId: true,
        pendingCategorySuggestionId: true,
        pendingCategoryName: true,
        originalSuggestionId: true,
        domain: true,
        status: true,
        visibility: true,
        deletedAt: true,
        draftVersion: true,
        draftUpdatesInWindow: true,
        draftUpdateWindowStart: true,
        tags: true,
        title: true,
        description: true,
        metadataEditedAt: true,
        type: true,
        categoryId: true,
        categoryTypeId: true,
        customOrderEnabled: true,
        draftReason: true,
      } as any,
    } as any)) as any;
    if (!existing) throw new NotFoundException('Collection not found');
    if (existing.deletedAt)
      throw new GoneException('Collection has been deleted');

    if (
      existing.domain === 'DESIGN' &&
      existing.status === CollectionStatus.IN_REVIEW
    ) {
      throw new BadRequestException(
        'Design is in review. Call it back from review before editing.',
      );
    }

    const titleRequested = typeof body.title === 'string';
    const descriptionRequested = typeof body.description === 'string';
    const titleChanged =
      titleRequested &&
      body.title!.trim() !== String(existing.title ?? '').trim();
    const descriptionChanged =
      descriptionRequested &&
      body.description!.trim() !== String(existing.description ?? '').trim();

    if (
      existing.status === 'PUBLISHED' &&
      (titleChanged || descriptionChanged)
    ) {
      const cooldownMs = 30 * 24 * 60 * 60 * 1000; // 30 days
      const lastEdit = existing.metadataEditedAt
        ? new Date(existing.metadataEditedAt).getTime()
        : null;

      if (lastEdit && Date.now() < lastEdit + cooldownMs) {
        const nextEditDate = new Date(lastEdit + cooldownMs);
        throw new BadRequestException(
          `Title and description can only be updated once every 30 days. Next edit available on ${nextEditDate.toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' })}.`,
        );
      }
    }

    const now = new Date();
    if (existing.status === 'DRAFT') {
      this.assertDraftUpdateRateLimit(existing);
      await this.assertDraftVersionUnchanged({
        collectionId,
        ownerId,
        clientVersion: body.draftVersion,
        serverVersion: existing.draftVersion,
        draftSessionToken: body.draftSessionToken,
      });
      await this.enforceDraftSessionLock(
        collectionId,
        ownerId,
        body.draftSessionToken,
      );
    }

    const data: any = {};
    const previousTags = Array.isArray(existing.tags) ? existing.tags : [];
    let nextTags: string[] | undefined;
    const targetCategoryId =
      body.categoryId !== undefined
        ? body.categoryId || null
        : (existing.categoryId ?? null);
    const targetCategoryTypeId =
      body.categoryTypeId !== undefined
        ? body.categoryTypeId || null
        : (existing.categoryTypeId ?? null);
    if (typeof body.title === 'string' || body.title === null)
      data.title = body.title || null;
    if (typeof body.description === 'string' || body.description === null)
      data.description = body.description || null;
    if (
      existing.status === 'PUBLISHED' &&
      (titleChanged || descriptionChanged)
    ) {
      data.metadataEditedAt = new Date();
    }
    if (typeof body.visibility === 'string') data.visibility = body.visibility;
    if (typeof body.type === 'string') data.type = body.type;
    if (typeof body.isAvailableInStore === 'boolean') {
      data.isAvailableInStore = existing.domain === 'STORE';
    }
    data.domain = existing.domain === 'STORE' ? 'STORE' : 'DESIGN';
    if (typeof body.minPrice === 'number' || body.minPrice === null)
      data.minPrice = body.minPrice as any;
    if (typeof body.maxPrice === 'number' || body.maxPrice === null)
      data.maxPrice = body.maxPrice as any;
    this.assertValidPriceRange(
      data.minPrice !== undefined ? data.minPrice : (existing as any).minPrice,
      data.maxPrice !== undefined ? data.maxPrice : (existing as any).maxPrice,
    );
    if (typeof body.saleMinPrice === 'number' || body.saleMinPrice === null)
      data.saleMinPrice = body.saleMinPrice as any;
    if (typeof body.saleMaxPrice === 'number' || body.saleMaxPrice === null)
      data.saleMaxPrice = body.saleMaxPrice as any;
    if (typeof body.saleStartAt === 'string' || body.saleStartAt === null)
      data.saleStartAt = body.saleStartAt ? new Date(body.saleStartAt) : null;
    if (typeof body.saleEndAt === 'string' || body.saleEndAt === null)
      data.saleEndAt = body.saleEndAt ? new Date(body.saleEndAt) : null;
    const isDesign = existing.domain === 'DESIGN';
    if (isDesign) {
      Object.assign(
        data,
        designSizingFields(),
        clearUploadIncomplete(existing.draftReason),
      );
    } else {
      if (typeof body.sizingMode === 'string')
        data.sizingMode = body.sizingMode;
      if (Array.isArray(body.rtwSizes)) data.rtwSizes = body.rtwSizes;
      if (typeof body.rtwSizeSystem === 'string' || body.rtwSizeSystem === null)
        data.rtwSizeSystem = body.rtwSizeSystem;
      if (typeof body.rtwSizeType === 'string' || body.rtwSizeType === null)
        data.rtwSizeType = body.rtwSizeType;
      if (typeof body.customOrderEnabled === 'boolean')
        data.customOrderEnabled = body.customOrderEnabled;
    }
    if (typeof body.customGender === 'string' || body.customGender === null)
      data.customGender = body.customGender;
    if (Array.isArray(body.customMeasurementKeys))
      data.customMeasurementKeys = this.normalizeMeasurementKeys(
        body.customMeasurementKeys,
      );
    if (Array.isArray(body.customFreeformPointIds))
      data.customFreeformPointIds = body.customFreeformPointIds;
    if (typeof body.fitPreference === 'string' || body.fitPreference === null)
      data.fitPreference = body.fitPreference;
    if (typeof body.targetAgeGroup === 'string') {
      data.targetAgeGroup = body.targetAgeGroup;
    } else if (body.targetAgeGroup === null) {
      data.targetAgeGroup = 'ADULT';
    }
    if (Array.isArray(body.tags)) {
      nextTags = sanitizeTags(body.tags, 30);
      data.tags = nextTags;
      if (this.tagIndex && nextTags.length > 0) {
        await this.tagIndex.registerPendingCreatorTags(nextTags, ownerId, 30);
      }
    }
    if (typeof body.coverMediaId === 'string' || body.coverMediaId === null) {
      if (body.coverMediaId) {
        const belongs = await this.prisma.collectionMedia.findFirst({
          where: { id: body.coverMediaId, collectionId },
          select: { id: true },
        });
        if (!belongs) {
          throw new BadRequestException(
            'coverMediaId does not belong to collection',
          );
        }
      }
      data.coverMediaId = body.coverMediaId || null;
    }

    if (targetCategoryId) {
      await this.assertActiveCategory(targetCategoryId);
    }
    if (targetCategoryTypeId) {
      await this.assertCategoryTypeMatchesCategory(
        targetCategoryId,
        targetCategoryTypeId,
      );
    }
    const validatedDesignFilterValueIds = Array.isArray(body.filterValueIds)
      ? this.normalizeFilterValueIds(body.filterValueIds)
      : undefined;
    if (existing.status === 'PUBLISHED') {
      const nextTitle =
        body.title !== undefined ? body.title || null : existing.title;
      if (!nextTitle || !String(nextTitle).trim()) {
        throw new BadRequestException('Title is required to publish');
      }
      const nextPublishedTags = nextTags ?? previousTags;
      if (nextPublishedTags.length === 0) {
        throw new BadRequestException('Add at least one hashtag.');
      }
      if (
        !body.pendingCategorySuggestionId &&
        !existing.pendingCategorySuggestionId
      ) {
        if (!targetCategoryId) {
          throw new BadRequestException('Choose what this item is.');
        }
        if (!targetCategoryTypeId) {
          throw new BadRequestException('Choose a garment type.');
        }
      }
      this.assertAudienceForPublish(body.type ?? existing.type);
      await this.assertStructuredFiltersForPublish(
        'COLLECTION',
        collectionId,
        validatedDesignFilterValueIds,
      );
    }

    if (typeof body.categoryId === 'string' || body.categoryId === null) {
      data.categoryId = body.categoryId || null;
    }
    if (
      typeof body.categoryTypeId === 'string' ||
      body.categoryTypeId === null ||
      (body.categoryId !== undefined && body.categoryTypeId === undefined)
    ) {
      data.categoryTypeId =
        body.categoryTypeId !== undefined
          ? body.categoryTypeId || null
          : targetCategoryTypeId;
    }

    if (existing.status === 'DRAFT') {
      Object.assign(data, this.nextDraftUpdateRateLimitFields(existing));
      data.lastActivityAt = now;
      data.draftVersion = { increment: 1 };
    }

    if (existing.status === 'PUBLISHED' && isDesign) {
      await this.assertDesignCustomOrderPublishReady(collectionId, ownerId);
    }

    // A brand on pre-review cannot change what shoppers read on a live design
    // without an admin: the new title, description or audience waits on a
    // review submission and the live design keeps its approved text.
    const liveRevision = await this.stagedLiveDesignRevision(
      existing,
      body,
      data,
      { titleChanged, descriptionChanged },
    );
    let liveRevisionSubmissionId: string | null = null;

    const updated = await this.prisma.$transaction(async (tx) => {
      const current = await this.lockDesignMutation(tx, collectionId, existing);
      const taxonomy = await resolveDesignTaxonomy(
        tx,
        body,
        current,
        { actorUserId: ownerId, ownerUserId: current.ownerId },
        current.status === 'PUBLISHED',
      );
      const saved = await tx.collection.update({
        where: { id: collectionId },
        data: { ...data, ...taxonomy, draftVersion: { increment: 1 } },
        include: {
          owner: {
            select: this.selectCollectionOwnerDisplay(),
          },
          _count: { select: { medias: true, views: true, comments: true } },
        },
      });
      if (liveRevision && this.contentIntegrity) {
        const submission = await this.contentIntegrity.stageLiveDesignRevision(
          tx,
          {
            collectionId,
            brandId: liveRevision.brandId,
            submittedById: ownerId,
          },
          liveRevision.revision,
        );
        liveRevisionSubmissionId = submission.id;
        await this.contentIntegrity.notifyContentSubmitted(
          existing.ownerId,
          {
            submissionId: submission.id,
            entityType: ContentEntityType.DESIGN,
            collectionId,
            title: liveRevision.revision.title ?? saved.title,
          },
          undefined,
          tx,
        );
      }
      return saved;
    });

    if (!isDesign && body.customOrderEnabled === false) {
      await this.prisma.customOrderConfiguration.updateMany({
        where: {
          sourceType: CustomOrderSourceType.DESIGN,
          sourceId: collectionId,
          isActive: true,
        },
        data: { isActive: false },
      });
    }

    if (
      typeof body.visibility === 'string' &&
      body.visibility !== existing.visibility &&
      body.visibility === CollectionVisibility.PRIVATE
    ) {
      await this.handleVisibilityChange(collectionId, 'PRIVATE', ownerId);
    }
    const previousIndexedTags = this.getIndexedCollectionTags(
      {
        status: existing.status,
        visibility: existing.visibility,
        deletedAt: existing.deletedAt,
        tags: previousTags,
      },
      previousTags,
    );
    const resolvedNextTags =
      nextTags ?? (Array.isArray(updated.tags) ? updated.tags : previousTags);
    const nextIndexedTags = this.getIndexedCollectionTags(
      {
        status: updated.status,
        visibility: updated.visibility,
        deletedAt: updated.deletedAt,
        tags: resolvedNextTags,
      },
      resolvedNextTags,
    );
    const shouldSyncCollectionTags =
      nextTags !== undefined ||
      !this.areTagsEqual(previousIndexedTags, nextIndexedTags);

    if (shouldSyncCollectionTags) {
      if (this.systemTags) {
        await this.systemTags.syncTags(previousIndexedTags, nextIndexedTags);
      }
      if (this.tagIndex) {
        await this.tagIndex.syncEntityTags(
          TAG_ENTITY_TYPE.COLLECTION,
          collectionId,
          previousIndexedTags,
          nextIndexedTags,
          { maxCount: 30, actorId: ownerId },
        );
      }
    }

    if (Array.isArray(body.filterValueIds) && this.categoriesService) {
      await this.categoriesService.setEntityFilters(
        'COLLECTION',
        collectionId,
        validatedDesignFilterValueIds ?? [],
      );
    }

    return {
      ...updated,
      owner: this.mapCollectionOwner(updated.owner),
      ...(liveRevision
        ? {
            pendingRevision: {
              submissionId: liveRevisionSubmissionId,
              status: ContentSubmissionStatus.IN_REVIEW,
              ...liveRevision.revision,
            },
          }
        : {}),
    };
  }

  /** The brand's staged text edit of this live design, while it waits. */
  private async findPendingLiveDesignRevision(collectionId: string) {
    const open = await (this.prisma as any).contentSubmission?.findFirst?.({
      where: {
        entityType: ContentEntityType.DESIGN,
        OR: [{ legacyCollectionId: collectionId }, { designId: collectionId }],
        status: ContentSubmissionStatus.IN_REVIEW,
      },
      orderBy: [{ submittedAt: 'desc' }],
      select: { id: true, contentSnapshot: true },
    });
    const revision = open ? readLiveRevision(open.contentSnapshot) : null;
    return revision
      ? {
          submissionId: open.id as string,
          status: ContentSubmissionStatus.IN_REVIEW,
          ...revision,
        }
      : null;
  }

  /**
   * When a pre-review brand edits the reviewed text of a live design, takes
   * that text out of the live update and returns it as the staged edit.
   * Returns null when the edit may go live now.
   */
  private async stagedLiveDesignRevision(
    existing: {
      ownerId: string;
      domain: string;
      status: string;
      title: string | null;
      description: string | null;
      type: string | null;
    },
    body: UpdateCollectionDto,
    data: Record<string, any>,
    changed: { titleChanged: boolean; descriptionChanged: boolean },
  ): Promise<{ brandId: string | null; revision: LiveDesignRevision } | null> {
    if (
      !this.contentIntegrity ||
      existing.domain !== 'DESIGN' ||
      existing.status !== CollectionStatus.PUBLISHED
    )
      return null;
    const typeChanged =
      typeof body.type === 'string' && body.type !== existing.type;
    if (!changed.titleChanged && !changed.descriptionChanged && !typeChanged)
      return null;
    const brand = await this.prisma.brand.findUnique({
      where: { ownerId: existing.ownerId },
      select: { id: true },
    });
    if (brand?.id) {
      const gate = await this.contentIntegrity.evaluateBrandGate(brand.id);
      if (!gate.requiresPreReview && !gate.publishDisabled) return null;
    }
    const revision: LiveDesignRevision = {
      title: 'title' in data ? data.title : existing.title,
      description:
        'description' in data ? data.description : existing.description,
      type: 'type' in data ? data.type : existing.type,
    };
    delete data.title;
    delete data.description;
    delete data.type;
    delete data.metadataEditedAt;
    return { brandId: brand?.id ?? null, revision };
  }

  async getCollectionCartPreview(collectionId: string, requesterId?: string) {
    const canView = await this.canViewStoreCollection(
      collectionId,
      requesterId,
    );
    if (!canView) throw new NotFoundException('Collection not found');

    const collection = await this.prisma.storeCollection.findUnique({
      where: { id: collectionId },
      select: { id: true, title: true },
    });

    const links = await this.prisma.storeCollectionProduct.findMany({
      where: { collectionId },
      include: {
        product: {
          include: {
            brand: { select: { currency: true } },
            variants: {
              select: { size: true, color: true, stock: true, price: true },
            },
          },
        },
      },
      orderBy: { orderIndex: 'asc' },
    });

    const now = new Date();
    const available: any[] = [];
    const unavailable: any[] = [];

    for (const link of links) {
      const p = link.product;
      if (!p) continue;

      if (p.deletedAt || p.archivedAt || !p.isActive) {
        continue;
      }

      const effectivePrice =
        p.salePrice &&
        (!p.saleStartAt || p.saleStartAt <= now) &&
        (!p.saleEndAt || p.saleEndAt >= now)
          ? Number(p.salePrice)
          : Number(p.price);

      const variants = (p.variants || []).map((v) => ({
        size: v.size,
        color: v.color,
        stock: v.stock,
        inStock: v.stock > 0,
        price: v.price ? Number(v.price) : undefined,
      }));

      const hasAnyInStock =
        variants.length > 0
          ? variants.some((v) => v.inStock)
          : p.totalStock > 0;
      const canBackorder = !!p.allowBackorders;

      const item = {
        productId: p.id,
        name: p.name,
        thumbnail: p.thumbnail,
        price: Number(p.price),
        salePrice: p.salePrice ? Number(p.salePrice) : undefined,
        effectivePrice,
        currency: p.currency || p.brand?.currency || 'NGN',
        variants,
        sizes: Array.isArray(p.sizes) ? p.sizes : [],
        colors: Array.isArray(p.colors) ? p.colors : [],
        defaultSize: p.sizes?.[0],
        defaultColor: p.colors?.[0],
        allowBackorders: canBackorder,
      };

      if (p.publishAt && p.publishAt > now) {
        unavailable.push({
          ...item,
          reason: 'scheduled',
          availableAt: p.publishAt.toISOString(),
        });
      } else if (!hasAnyInStock && !canBackorder) {
        unavailable.push({ ...item, reason: 'out_of_stock' });
      } else {
        available.push({
          ...item,
          availabilityNote:
            !hasAnyInStock && canBackorder ? 'backorder' : undefined,
        });
      }
    }

    const availableSubtotal = available.reduce(
      (sum, item) => sum + item.effectivePrice,
      0,
    );

    return {
      collectionId,
      collectionTitle: collection?.title || 'Untitled',
      available,
      unavailable,
      summary: {
        availableCount: available.length,
        unavailableCount: unavailable.length,
        totalCount: available.length + unavailable.length,
        availableSubtotal,
        currency: available[0]?.currency || 'NGN',
      },
    };
  }

  async getProductPriceChangePreview(
    productId: string,
    newPrice: number,
    ownerId: string,
  ) {
    const product = await this.prisma.product.findFirst({
      where: { id: productId },
      include: { brand: true },
    });

    if (!product) throw new NotFoundException('Product not found');
    await this.assertActorCanManageLegacyOwnerCatalog(
      ownerId,
      product.brand.ownerId,
    );

    const memberships = await this.prisma.storeCollectionProduct.findMany({
      where: { productId },
      include: {
        collection: {
          select: { id: true, title: true, minPrice: true, maxPrice: true },
        },
      },
    });

    const affectedCollections: any[] = [];

    const collectionIds = memberships.map((m) => m.collectionId);
    const linksByCollection = new Map<
      string,
      Array<{
        productId: string;
        product: { id: string; price: any } | null;
      }>
    >();

    if (collectionIds.length > 0) {
      const links = await this.prisma.storeCollectionProduct.findMany({
        where: { collectionId: { in: collectionIds } },
        include: { product: { select: { id: true, price: true } } },
      });

      for (const link of links) {
        const bucket = linksByCollection.get(link.collectionId);
        if (bucket) {
          bucket.push(link);
        } else {
          linksByCollection.set(link.collectionId, [link]);
        }
      }
    }

    for (const m of memberships) {
      const links = linksByCollection.get(m.collectionId) ?? [];

      const prices = links
        .map((l) =>
          l.productId === productId ? newPrice : Number(l.product?.price || 0),
        )
        .filter((p) => p > 0);

      const newMinPrice = prices.length > 0 ? Math.min(...prices) : null;
      const newMaxPrice = prices.length > 0 ? Math.max(...prices) : null;

      affectedCollections.push({
        collectionId: m.collection.id,
        collectionTitle: m.collection.title || 'Untitled',
        currentMinPrice: m.collection.minPrice,
        currentMaxPrice: m.collection.maxPrice,
        newMinPrice,
        newMaxPrice,
        rangeChanged:
          m.collection.minPrice !== newMinPrice ||
          m.collection.maxPrice !== newMaxPrice,
      });
    }

    const currentPrice = Number(product.price);
    const priceChange = newPrice - currentPrice;
    const percentageChange =
      currentPrice > 0 ? (priceChange / currentPrice) * 100 : 0;

    return {
      productId,
      productName: product.name,
      currentPrice,
      newPrice,
      priceChange,
      percentageChange: Math.round(percentageChange * 100) / 100,
      affectedCollections,
    };
  }

  async initiateBulkUpload(
    collectionId: string,
    ownerId: string,
    mode: 'csv' | 'images' | 'mixed' = 'csv',
    file?: Express.Multer.File,
  ) {
    await this.assertOwner(collectionId, ownerId, 'STORE');
    if (!['csv', 'images', 'mixed'].includes(mode))
      throw new BadRequestException('Invalid bulk upload mode');
    if (!file?.buffer)
      throw new BadRequestException('CSV file is required for bulk upload');
    const maxFileSize = this.systemConfigService
      ? await this.systemConfigService.getMaxFileSize(
          'upload.maxSize.collectionBulk',
        )
      : 2 * 1024 * 1024;
    if (file.buffer.length > maxFileSize)
      throw new BadRequestException(
        `Bulk upload file exceeds the ${(maxFileSize / (1024 * 1024)).toFixed(1)}MB limit`,
      );
    let rows: Array<Record<string, string>>;
    try {
      rows = this.parseBulkCsv(file);
    } catch {
      throw new BadRequestException(
        'CSV could not be parsed. Check its headers and quoted fields.',
      );
    }
    if (!rows.length || rows.length > 1000)
      throw new BadRequestException(
        'CSV must contain between 1 and 1,000 product rows',
      );
    const jobId = uuidv4();
    const rowRecords = rows.map((row, index) => ({
      id: uuidv4(),
      jobId,
      rowIndex: index + 1,
      rowId: row.rowId || row.id || `${jobId}:${index + 1}`,
      status: 'PENDING' as const,
      payload: row,
    }));
    if (new Set(rowRecords.map((row) => row.rowId)).size !== rowRecords.length)
      throw new BadRequestException('Each CSV row ID must be unique');
    await this.prisma.$transaction(async (tx) => {
      await tx.collectionBulkUploadJob.create({
        data: {
          id: jobId,
          collectionId,
          ownerId,
          mode,
          totalRows: rows.length,
        },
      });
      for (let offset = 0; offset < rowRecords.length; offset += 500)
        await tx.collectionBulkUploadRow.createMany({
          data: rowRecords.slice(offset, offset + 500),
        });
    });
    if (this.bulkUploadQueue) {
      try {
        await this.bulkUploadQueue.add(
          BULK_UPLOAD_PROCESS_JOB,
          { jobId },
          {
            jobId: `bulk-upload-${jobId}`,
            attempts: 8,
            backoff: { type: 'exponential', delay: 5000 },
          },
        );
      } catch (error) {
        if (process.env.NODE_ENV === 'production') {
          await this.prisma.collectionBulkUploadJob.update({
            where: { id: jobId },
            data: {
              status: 'FAILED',
              errorSummary: [
                { message: 'Queue unavailable in production' },
              ] as any,
            },
          });
          throw new InternalServerErrorException(
            'Bulk upload queue is not configured',
          );
        }

        this.logger.warn(
          `Failed to enqueue bulk upload job ${jobId}; running dev inline fallback: ${String(error)}`,
        );
        void setImmediate(() => {
          this.processBulkUploadJob(jobId).catch((err) =>
            this.logger.error(
              `Inline bulk upload failed for ${jobId}: ${String(err)}`,
            ),
          );
        });
      }
    } else {
      if (process.env.NODE_ENV === 'production') {
        await this.prisma.collectionBulkUploadJob.update({
          where: { id: jobId },
          data: {
            status: 'FAILED',
            errorSummary: [
              { message: 'Queue unavailable in production' },
            ] as any,
          },
        });
        throw new InternalServerErrorException(
          'Bulk upload queue is not configured',
        );
      }

      this.logger.warn(
        `Bulk upload queue not configured; running dev inline fallback for job ${jobId}`,
      );
      void setImmediate(() => {
        this.processBulkUploadJob(jobId).catch((err) =>
          this.logger.error(
            `Inline bulk upload failed for ${jobId}: ${String(err)}`,
          ),
        );
      });
    }

    return {
      jobId,
      status: 'pending',
      totalRows: rows.length,
      processedRows: 0,
      successRows: 0,
      failedRows: 0,
      errors: [],
    };
  }

  async processBulkUploadJob(jobId: string) {
    return this.runBulkProductImport(jobId);
  }

  private async runBulkProductImport(
    jobId: string,
    expectedActorId?: string,
    rowIndices: number[] = [],
  ) {
    const token = uuidv4();
    const job = await claimBulkImport(this.prisma, jobId, token);
    try {
      if (expectedActorId && job.ownerId !== expectedActorId)
        throw new ForbiddenException('Import does not belong to this account');
      let after = 0;
      let retriedCount = 0;
      while (true) {
        await renewBulkImport(this.prisma, jobId, token);
        const rows = await this.prisma.collectionBulkUploadRow.findMany({
          where: {
            jobId,
            status: { not: 'SUCCESS' },
            rowIndex: {
              gt: after,
              ...(rowIndices.length ? { in: rowIndices } : {}),
            },
          },
          orderBy: { rowIndex: 'asc' },
          take: BULK_IMPORT_BATCH_SIZE,
        });
        if (!rows.length) break;
        const createProduct =
          await this.storeService.prepareBulkProductCreation(
            job.ownerId,
            job.collectionId,
          );
        const completedRows: Array<{ id: string }> = [];
        for (const row of rows) {
          after = row.rowIndex;
          const checkpoint = { jobId, rowId: row.id, token };
          try {
            const dto = plainToInstance(
              CreateProductDto,
              this.buildBulkProductDto(
                (row.payload || {}) as Record<string, string>,
                job.collectionId,
              ),
            );
            const errors = validateSync(dto);
            if (errors.length)
              throw new BadRequestException(
                errors
                  .flatMap((error) => Object.values(error.constraints || {}))
                  .join('; ') || 'Invalid product data',
              );
            await createProduct(dto, checkpoint);
            completedRows.push({ id: row.id });
          } catch (error) {
            const message =
              error instanceof Error ? error.message : 'Row failed';
            await this.prisma.$transaction(async (tx) => {
              await lockBulkImportCheckpoint(tx, checkpoint);
              await tx.collectionBulkUploadRow.update({
                where: { id: row.id },
                data: { status: 'FAILED', errorMessage: message },
              });
            });
          }
          retriedCount += 1;
        }
        await createProduct.flushNotifications();
        for (const row of completedRows) {
          await this.prisma.$transaction(async (tx) => {
            await lockBulkImportCheckpoint(tx, { jobId, rowId: row.id, token });
            await tx.collectionBulkUploadRow.update({
              where: { id: row.id },
              data: { status: 'SUCCESS', errorMessage: null },
            });
          });
        }
      }
      return {
        ...(await finishBulkImport(this.prisma, jobId, token)),
        retriedCount,
      };
    } finally {
      await this.prisma.collectionBulkUploadJob.updateMany({
        where: { id: jobId, processingToken: token },
        data: {
          processingToken: null,
          leaseExpiresAt: null,
          status: 'PENDING',
        },
      });
    }
  }

  async getBulkUploadStatus(jobId: string, ownerId: string) {
    const job = await this.prisma.collectionBulkUploadJob.findFirst({
      where: { id: jobId, ownerId },
      include: {
        rows: {
          where: { status: 'FAILED' },
          select: { rowIndex: true, errorMessage: true },
          orderBy: { rowIndex: 'asc' },
        },
      },
    });
    if (!job) throw new NotFoundException('Bulk upload job not found');
    return {
      jobId,
      status: job.status.toLowerCase(),
      totalRows: job.totalRows,
      processedRows: job.processedRows,
      successRows: job.successRows,
      failedRows: job.failedRows,
      errors: job.rows.map((row) => ({
        row: row.rowIndex,
        field: 'row',
        message: row.errorMessage || 'Row failed',
      })),
      createdAt: job.createdAt.toISOString(),
      completedAt: job.completedAt?.toISOString(),
    };
  }

  async retryBulkUploadRows(
    jobId: string,
    ownerId: string,
    rowIndices: number[],
  ) {
    if (
      !Array.isArray(rowIndices) ||
      rowIndices.length > 1000 ||
      rowIndices.some((value) => !Number.isInteger(value) || value < 1)
    )
      throw new BadRequestException('Choose valid import row numbers');
    const job = await this.prisma.collectionBulkUploadJob.findFirst({
      where: { id: jobId, ownerId },
      select: { collectionId: true },
    });
    if (!job) throw new NotFoundException('Bulk upload job not found');
    await this.assertOwner(job.collectionId, ownerId, 'STORE');
    const retriedCount = await this.prisma.collectionBulkUploadRow.count({
      where: {
        jobId,
        status: { not: 'SUCCESS' },
        ...(rowIndices.length ? { rowIndex: { in: rowIndices } } : {}),
      },
    });
    if (!retriedCount) return { jobId, retriedCount: 0, status: 'unchanged' };
    if (this.bulkUploadQueue) {
      try {
        await this.bulkUploadQueue.add(
          BULK_UPLOAD_RETRY_JOB,
          { jobId, ownerId, rowIndices },
          {
            jobId: `bulk-upload-retry-${jobId}-${uuidv4()}`,
            attempts: 8,
            backoff: { type: 'exponential', delay: 5000 },
          },
        );
        return { jobId, retriedCount, status: 'queued' };
      } catch {
        if (process.env.NODE_ENV === 'production')
          throw new InternalServerErrorException(
            'Bulk upload queue is unavailable. Retry when it recovers.',
          );
        this.logger.warn(
          `Bulk import retry queue unavailable; using local fallback job=${jobId}`,
        );
      }
    } else if (process.env.NODE_ENV === 'production') {
      throw new InternalServerErrorException(
        'Bulk upload queue is not configured',
      );
    }
    void setImmediate(() => {
      this.processBulkUploadRetry(jobId, ownerId, rowIndices).catch((error) =>
        this.logger.error(
          `Inline bulk retry failed job=${jobId}: ${String(error)}`,
        ),
      );
    });
    return { jobId, retriedCount, status: 'queued' };
  }

  async processBulkUploadRetry(
    jobId: string,
    ownerId: string,
    rowIndices: number[],
  ) {
    return this.runBulkProductImport(jobId, ownerId, rowIndices);
  }

  async submitCustomFitInquiry(
    collectionId: string,
    requesterId: string,
    dto: {
      productId?: string;
      message: string;
      measurements?: string;
      preferredSize?: string;
    },
  ) {
    const canView = await this.canViewCollection(collectionId, requesterId);
    if (!canView) {
      throw new NotFoundException('Collection not found');
    }

    const collection = await this.prisma.collection.findUnique({
      where: { id: collectionId },
      select: {
        ownerId: true,
        title: true,
        status: true,
        visibility: true,
        owner: {
          select: {
            brand: {
              select: { id: true },
            },
          },
        },
      },
    });

    if (!collection) throw new NotFoundException('Collection not found');
    if (collection.status !== 'PUBLISHED') {
      throw new NotFoundException('Collection not found');
    }

    const inquiryId = uuidv4();

    const now = new Date();
    const trimmedMessage = dto.message.trim();
    const brandId = collection.owner?.brand?.id ?? null;
    const pairKey = brandId ? `BUYER_BRAND:${requesterId}:${brandId}` : null;
    const metadata: Record<string, unknown> = {
      inquiryId,
      collectionId,
      productId: dto.productId ?? null,
      preferredSize: dto.preferredSize ?? null,
      measurements: dto.measurements ?? null,
      source: 'CUSTOM_FIT_INQUIRY',
    };

    const createdThread = await this.prisma.$transaction(async (tx) => {
      const existing = pairKey
        ? await tx.messageThread.findFirst({ where: { pairKey } })
        : await tx.messageThread.findFirst({
            where: {
              pairKey: null,
              brandId,
              buyerId: requesterId,
            },
            orderBy: [{ lastMessageAt: 'desc' }, { createdAt: 'desc' }],
          });

      const thread = existing
        ? await tx.messageThread.update({
            where: { id: existing.id },
            data: {
              contextType: MessageContextType.INQUIRY,
              conversationType: MessageConversationType.BUYER_BRAND,
              brandId,
              buyerId: requesterId,
              buyerUserId: requesterId,
              brandOwnerUserId: collection.ownerId,
              pairKey,
              status: 'OPEN',
            },
          })
        : await tx.messageThread.create({
            data: {
              contextType: MessageContextType.INQUIRY,
              conversationType: MessageConversationType.BUYER_BRAND,
              brandId,
              buyerId: requesterId,
              buyerUserId: requesterId,
              brandOwnerUserId: collection.ownerId,
              pairKey,
              subjectSnapshotJson: {
                type: 'CUSTOM_FIT_INQUIRY',
                collectionId,
                collectionTitle: collection.title ?? null,
                inquiryId,
              } as Prisma.InputJsonValue,
              status: 'OPEN',
            },
          });

      await tx.messageThreadParticipant.createMany({
        data: [
          {
            id: uuidv4(),
            threadId: thread.id,
            userId: requesterId,
            role: MessageParticipantRole.BUYER,
          },
          {
            id: uuidv4(),
            threadId: thread.id,
            userId: collection.ownerId,
            role: MessageParticipantRole.BRAND_OWNER,
          },
        ],
        skipDuplicates: true,
      });

      const message = await tx.message.create({
        data: {
          id: uuidv4(),
          threadId: thread.id,
          contextType: MessageContextType.INQUIRY,
          senderUserId: requesterId,
          senderRole: MessageParticipantRole.BUYER,
          kind: MessageKind.USER,
          bodyText: trimmedMessage,
          metadataJson: metadata as Prisma.InputJsonValue,
        },
      });

      await tx.messageThread.update({
        where: { id: thread.id },
        data: {
          lastMessageId: message.id,
          lastMessageAt: now,
          lastVisibleMessageAt: now,
          lastMessagePreview: trimmedMessage.slice(0, 240),
          lastSenderUserId: requesterId,
        },
      });

      return thread;
    });

    if (this.notifications) {
      await this.notifications
        .create(collection.ownerId, NotificationType.MESSAGE_RECEIVED, {
          actorId: requesterId,
          payload: {
            threadId: createdThread.id,
            inquiryId,
            collectionId,
            collectionTitle: collection.title ?? 'Design',
            productId: dto.productId ?? null,
            targetUrl: `/messages?threadId=${createdThread.id}`,
            type: 'CUSTOM_FIT_INQUIRY',
          },
        })
        .catch(() => undefined);
    }

    return {
      success: true,
      inquiryId,
      threadId: createdThread.id,
      message:
        'Your inquiry has been sent to the brand. They will respond soon.',
      estimatedResponseTime: '24-48 hours',
    };
  }

  @Cron(CronExpression.EVERY_5_MINUTES)
  async recoverStaleBulkUploadJobs() {
    const staleThreshold = new Date(Date.now() - 15 * 60 * 1000);
    const result = await this.prisma.collectionBulkUploadJob.updateMany({
      where: {
        status: 'PROCESSING',
        updatedAt: { lt: staleThreshold },
      },
      data: {
        status: 'FAILED',
        errorSummary: [{ message: 'Job timed out' }] as any,
      },
    });

    if (result.count > 0) {
      this.logger.warn(`Recovered ${result.count} stale bulk upload job(s)`);
    }
  }

  async checkDraftConflict(
    draftId: string,
    ownerId: string,
    deviceName?: string,
    forceNew?: boolean,
    existingToken?: string,
    manifestEdit=false,
  ) {
    if(manifestEdit)return this.startManifestDraftSession(draftId,ownerId,deviceName,forceNew,existingToken);
    await this.assertOwner(draftId, ownerId);

    const draft = (await this.prisma.collection.findUnique({
      where: { id: draftId },
      select: {
        id: true,
        status: true,
        deletedAt: true,
        updatedAt: true,
      } as any,
    } as any)) as any;

    if (!draft) throw new NotFoundException('Draft not found');
    if (draft.deletedAt) throw new GoneException('Collection has been deleted');
    if (draft.status !== 'DRAFT') {
      throw new BadRequestException('Collection is not a draft');
    }

    const now = new Date();
    const ttlMinutes = Math.max(
      5,
      parseInt(process.env.DRAFT_SESSION_TTL_MINUTES || '30', 10),
    );
    const expiresAt = new Date(now.getTime() + ttlMinutes * 60 * 1000);

    const normalizeDeviceType = (name?: string) => {
      const value = (name || '').toLowerCase();
      if (value.includes('ipad') || value.includes('tablet')) return 'tablet';
      if (
        value.includes('iphone') ||
        value.includes('android') ||
        value.includes('mobile')
      )
        return 'mobile';
      return 'desktop';
    };

    if (existingToken) {
      const existingSession =
        await this.prisma.collectionDraftSession.findFirst({
          where: {
            collectionId: draftId,
            ownerId,
            sessionToken: existingToken,
            isActive: true,
            expiresAt: { gt: now },
          },
        });
      if (existingSession) {
        await this.prisma.collectionDraftSession.update({
          where: { id: existingSession.id },
          data: { lastHeartbeatAt: now, expiresAt },
        });
        return {
          collectionId: draftId,
          sessionToken: existingToken,
          hasConflict: false,
        };
      }
    }

    return this.prisma.$transaction(async (tx) => {
      await lockForTransaction(tx, `draft-session-${draftId}`);

      const activeSession = await tx.collectionDraftSession.findFirst({
        where: {
          collectionId: draftId,
          ownerId,
          isActive: true,
          expiresAt: { gt: now },
        },
        orderBy: { lastHeartbeatAt: 'desc' },
      });

      const staleAfterMinutes = Math.max(
        1,
        parseInt(process.env.DRAFT_SESSION_STALE_MINUTES || '3', 10),
      );
      const isStale =
        activeSession != null &&
        now.getTime() - new Date(activeSession.lastHeartbeatAt).getTime() >
          staleAfterMinutes * 60 * 1000;

      if (activeSession && !forceNew && !isStale) {
        return {
          collectionId: draftId,
          sessionToken: activeSession.sessionToken,
          hasConflict: true,
          conflictDetails: {
            existingSessionToken: activeSession.sessionToken,
            deviceName: activeSession.deviceName ?? 'Unknown device',
            deviceType: (activeSession.deviceType as any) ?? 'desktop',
            startedAt: activeSession.startedAt.toISOString(),
            userId: ownerId,
          },
        };
      }

      if (activeSession && (forceNew || isStale)) {
        await tx.collectionDraftSession.updateMany({
          where: { collectionId: draftId, ownerId, isActive: true },
          data: { isActive: false },
        });
      }

      const sessionToken = uuidv4();
      await tx.collectionDraftSession.create({
        data: {
          id: uuidv4(),
          collectionId: draftId,
          ownerId,
          sessionToken,
          deviceName: deviceName ?? null,
          deviceType: normalizeDeviceType(deviceName),
          lastHeartbeatAt: now,
          expiresAt,
        },
      });

      return {
        collectionId: draftId,
        sessionToken,
        hasConflict: false,
      };
    });
  }

  /** Explicit manifest-only session admission for editable review-return states. Legacy draft route unchanged. */
  private async startManifestDraftSession(id:string,actorId:string,deviceName?:string,forceNew?:boolean,existingToken?:string){
    await this.assertOwner(id,actorId,'DESIGN');
    const observed=await this.prisma.collection.findUnique({where:{id}});
    if(!observed)throw new NotFoundException('Design not found');
    return this.prisma.$transaction(async tx=>{
      const current=await this.lockDesignMutation(tx,id,observed);
      assertMediaAdditionAllowed(current.status);
      if(![CollectionStatus.DRAFT,CollectionStatus.CHANGES_REQUESTED,CollectionStatus.REJECTED,CollectionStatus.FAILED].some(status=>status===current.status))
        throw new ConflictException('Withdraw this design from review before changing its media.');
      await this.ensureAdminRepublishUnlocked('Collection',id,tx);
      await lockForTransaction(tx,`draft-session-${id}`);
      const brand=await tx.brand.findUnique({where:{ownerId:current.ownerId},select:{id:true}});
      if(!brand)throw new ForbiddenException('Design brand not found');
      await assertBrandPermissionInTransaction(tx,actorId,brand.id,BRAND_PERMISSIONS.CATALOG_WRITE);
      const now=new Date(), ttl=Math.max(5,parseInt(process.env.DRAFT_SESSION_TTL_MINUTES||'30',10))*60_000;
      const staleAfter=Math.max(1,parseInt(process.env.DRAFT_SESSION_STALE_MINUTES||'3',10))*60_000;
      if(!Number.isFinite(ttl)||!Number.isFinite(staleAfter))throw new Error('Draft session settings unavailable');
      const expiresAt=new Date(now.getTime()+ttl);
      const sessions=await tx.collectionDraftSession.findMany({where:{collectionId:id,isActive:true,expiresAt:{gt:now}},orderBy:{lastHeartbeatAt:'desc'}});
      const live=sessions.filter(session=>now.getTime()-session.lastHeartbeatAt.getTime()<=staleAfter);
      if(live.length>1||live.some(session=>session.ownerId!==actorId))
        throw new ConflictException('Another active draft session currently holds the lock.');
      const active=live[0];
      if(active&&existingToken===active.sessionToken){
        await tx.collectionDraftSession.update({where:{id:active.id},data:{lastHeartbeatAt:now,expiresAt}});
        return {collectionId:id,sessionToken:active.sessionToken,hasConflict:false};
      }
      if(active&&!forceNew)return {collectionId:id,sessionToken:active.sessionToken,hasConflict:true,
        conflictDetails:{existingSessionToken:active.sessionToken,deviceName:active.deviceName??'Unknown device',deviceType:active.deviceType??'desktop',startedAt:active.startedAt.toISOString(),userId:actorId}};
      if(sessions.length)await tx.collectionDraftSession.updateMany({where:{id:{in:sessions.map(session=>session.id)}},data:{isActive:false}});
      const sessionToken=uuidv4(),device=(deviceName??'').toLowerCase();
      await tx.collectionDraftSession.create({data:{id:uuidv4(),collectionId:id,ownerId:actorId,sessionToken,
        deviceName:deviceName??null,deviceType:device.includes('ipad')||device.includes('tablet')?'tablet':device.includes('iphone')||device.includes('android')||device.includes('mobile')?'mobile':'desktop',
        lastHeartbeatAt:now,expiresAt}});
      return {collectionId:id,sessionToken,hasConflict:false};
    });
  }

  async deleteCollectionMedia(
    collectionId: string,
    mediaId: string,
    ownerId: string,
  ) {
    await this.assertOwner(
      collectionId,
      ownerId,
      undefined,
      BRAND_PERMISSIONS.CATALOG_DELETE,
    );
    const result = await this.prisma.$transaction(
      async (tx) => {
        await lockContentReviewTarget(tx, { legacyCollectionId: collectionId });
        const collection = await tx.collection.findUniqueOrThrow({
          where: { id: collectionId },
          select: {
            coverMediaId: true,
            status: true,
            visibility: true,
            deletedAt: true,
            tags: true,
          },
        });
        const media = await tx.collectionMedia.findFirst({
          where: { id: mediaId, collectionId },
          include: { file: true },
        });
        if (!media)
          throw new NotFoundException('Media not found in collection');
        if (!this.contentIntegrity)
          throw new Error('Content integrity service unavailable');
        await this.contentIntegrity.blockRequiredDesignMediaDeletion(
          collectionId,
          mediaId,
          tx,
        );
        await tx.collectionMedia.delete({ where: { id: mediaId } });
        if (media.file)
          await deleteOwnedFile(tx, media.file.id, media.file.userId, false);
        const coverReassigned = collection.coverMediaId === mediaId;
        if (coverReassigned) {
          const firstRemaining = await tx.collectionMedia.findFirst({
            where: { collectionId },
            orderBy: [{ orderIndex: 'asc' }, { id: 'asc' }],
            select: { id: true },
          });
          await tx.collection.update({
            where: { id: collectionId },
            data: { coverMediaId: firstRemaining?.id ?? null },
          });
        }
        const remainingMedia = await tx.collectionMedia.count({
          where: { collectionId },
        });
        const remainingProducts = await tx.storeCollectionProduct.count({
          where: { collectionId },
        });
        const deletedCollection =
          remainingMedia === 0 && remainingProducts === 0;
        if (deletedCollection) {
          const now = new Date();
          await tx.collection.update({
            where: { id: collectionId },
            data: {
              deletedAt: now,
              deleteExpiresAt: new Date(
                now.getTime() + this.collectionDeleteWindowMs,
              ),
            },
          });
        }
        await tx.collection.updateMany({
          where: { id: collectionId, status: 'DRAFT', deletedAt: null },
          data: { lastActivityAt: new Date(), draftVersion: { increment: 1 } },
        });
        return {
          coverReassigned,
          deletedCollection,
          previousTags: this.getIndexedCollectionTags(
            collection,
            collection.tags,
          ),
        };
      },
      { timeout: 15000 },
    );
    if (result.deletedCollection && result.previousTags.length) {
      if (this.systemTags)
        await this.systemTags.syncTags(result.previousTags, []);
      if (this.tagIndex)
        await this.tagIndex.syncEntityTags(
          TAG_ENTITY_TYPE.COLLECTION,
          collectionId,
          result.previousTags,
          [],
          { maxCount: 30 },
        );
    }
    return {
      success: true,
      coverReassigned: result.coverReassigned,
      deletedCollection: result.deletedCollection,
    };
  }

  async submitDesignForReview(collectionId: string, ownerId: string) {
    await this.assertOwner(
      collectionId,
      ownerId,
      'DESIGN',
      BRAND_PERMISSIONS.CATALOG_WRITE,
    );

    const collection = await this.prisma.collection.findUnique({
      where: { id: collectionId },
      select: {
        id: true,
        ownerId: true,
        title: true,
        categoryId: true,
        categoryTypeId: true,
        pendingCategorySuggestionId: true,
        draftVersion: true,
        type: true,
        tags: true,
        status: true,
        deletedAt: true,
      },
    });
    if (!collection || collection.deletedAt) {
      throw new NotFoundException('Design not found');
    }
    await this.ensureAdminRepublishUnlocked('Collection', collectionId);
    if (!collection.title?.trim()) {
      throw new BadRequestException('Title is required to publish');
    }
    if (!Array.isArray(collection.tags) || collection.tags.length === 0) {
      throw new BadRequestException('Add at least one hashtag.');
    }
    this.assertAudienceForPublish(collection.type);

    const brand = await this.prisma.brand.findUnique({
      where: { ownerId: collection.ownerId },
      select: { id: true },
    });
    const publicationDecision =
      this.contentIntegrity?.resolvePublicationDecision(brand?.id) ??
      Promise.resolve({
        publicationStatus: CollectionStatus.PUBLISHED,
        reviewMode: null,
        requiresPreReview: false,
      });
    const decision = await publicationDecision;

    let submissionId: string | null = null;
    await this.prisma.$transaction(async (tx) => {
      const current = await this.lockDesignMutation(
        tx,
        collectionId,
        collection,
      );
      // A stale historical draft status cannot erase an active moderation hold.
      await this.ensureAdminRepublishUnlocked('Collection', collectionId, tx);
      const taxonomy = await resolveDesignTaxonomy(
        tx,
        {},
        current,
        { actorUserId: ownerId, ownerUserId: current.ownerId },
        true,
      );
      if (!current.title?.trim())
        throw new BadRequestException('Title is required to publish');
      if (!current.tags.length)
        throw new BadRequestException('Add at least one hashtag.');
      this.assertAudienceForPublish(current.type);
      await this.assertStructuredFiltersForPublish('COLLECTION', collectionId);
      await this.assertDesignCustomOrderPublishReady(
        collectionId,
        current.ownerId,
        tx,
      );
      await this.contentIntegrity?.assertCollectionHasPublishableMedia(
        tx,
        collectionId,
        {
          ownerUserId: collection.ownerId,
          brandId: brand?.id,
          backfillMissingSlots: true,
        },
      );

      await tx.collection.update({
        where: { id: collectionId },
        data: {
          ...taxonomy,
          status: decision.publicationStatus,
          draftVersion: { increment: 1 },
        } as any,
      });

      if (decision.requiresPreReview && this.contentIntegrity) {
        const submission = await this.contentIntegrity.createSubmission(tx, {
          entityType: ContentEntityType.DESIGN,
          legacyCollectionId: collectionId,
          brandId: brand?.id,
          submittedById: ownerId,
          previousStatus: collection.status as CollectionStatus,
        });
        submissionId = submission.id;
        await this.contentIntegrity.notifyContentSubmitted(
          collection.ownerId,
          {
            submissionId,
            entityType: ContentEntityType.DESIGN,
            collectionId,
            title: current.title,
          },
          undefined,
          tx,
        );
      }
    });

    return {
      collectionId,
      designId: collectionId,
      publicationStatus: decision.publicationStatus,
      reviewMode: decision.reviewMode,
      submissionId,
    };
  }

  async withdrawDesignFromReview(collectionId: string, ownerId: string) {
    await this.assertOwner(
      collectionId,
      ownerId,
      'DESIGN',
      BRAND_PERMISSIONS.CATALOG_WRITE,
    );

    const collection = await this.prisma.collection.findUnique({
      where: { id: collectionId },
      select: { id: true, status: true, deletedAt: true, ownerId: true, domain: true, draftVersion: true },
    });
    if (!collection || collection.deletedAt) {
      throw new NotFoundException('Design not found');
    }
    if (collection.status !== CollectionStatus.IN_REVIEW) {
      throw new BadRequestException('Design is not in review.');
    }

    await this.prisma.$transaction(async (tx) => {
      // Share the design row lock with review and admin moderation. A stale
      // withdrawal must not overwrite a reviewed or subsequently archived row.
      await this.lockDesignMutation(tx, collectionId, collection);
      await this.ensureAdminRepublishUnlocked('Collection', collectionId, tx);
      await tx.collection.update({
        where: { id: collectionId },
        data: { status: CollectionStatus.DRAFT },
      });

      await (tx as any).contentSubmission.updateMany({
        where: {
          OR: [{ legacyCollectionId: collectionId }, { designId: collectionId }],
          entityType: ContentEntityType.DESIGN,
          status: ContentSubmissionStatus.IN_REVIEW,
        },
        data: { status: ContentSubmissionStatus.CANCELLED },
      });
    });

    return {
      collectionId,
      designId: collectionId,
      publicationStatus: CollectionStatus.DRAFT,
    };
  }

  async handleVisibilityChange(
    collectionId: string,
    newVisibility: 'PUBLIC' | 'PRIVATE',
    ownerId: string,
  ) {
    if (newVisibility !== 'PRIVATE') return { cleaned: 0 };

    const productLinks = await this.prisma.storeCollectionProduct.findMany({
      where: { collectionId },
      select: { productId: true },
    });
    const productIds = productLinks.map((l) => l.productId);

    if (productIds.length === 0) return { cleaned: 0 };

    const approvedAccess = await this.prisma.collectionAccess.findMany({
      where: { collectionId, state: 'APPROVED' },
      select: { viewerId: true },
    });
    const approvedViewerIds = approvedAccess.map((a) => a.viewerId);

    const deleted = await this.prisma.cartItem.deleteMany({
      where: {
        productId: { in: productIds },
        userId: { notIn: [...approvedViewerIds, ownerId] },
      },
    });

    return { cleaned: deleted.count };
  }
}

export { CreateCollectionDto, FinalizeCollectionDto };
