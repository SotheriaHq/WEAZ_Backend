import {
  productSavePublishDecision,
  publishedProductUpdateNeedsReview,
} from './product-review-scope.policy';
import { readSellerPilot } from 'src/payment/standard-delivery-pilot';
import { sellerRulesFitSettingsContract, standardDeliverySettingsContract } from './standard-delivery-settings';
import { parseSellerDeliveryRules } from './standard-delivery-terms';
import { presentPaymentBreakdown } from 'src/payment/payment-breakdown';
import { assertStoreCustomOrderCapability } from './store-custom-order-capabilities';
import { storeCollectionPublicationConflict } from 'src/collections/store-collection-publication';
import { productStockVersion, lockProductInventory, replaceProductVariants } from './product-stock-concurrency';
import {
  destinationConfirmationKey,
  issueDestinationConfirmation,
  verifyDestinationConfirmation,
} from './payment-destination-confirmation';
import {
  evaluateDestinationOwnership,
  presentOwnership,
  readDestinationState,
} from 'src/payout/destination-ownership/destination-ownership.store';
import { InjectThrottlerStorage, ThrottlerStorage } from '@nestjs/throttler';
import {
  resolveProductPrice,
  type ProductPriceInput,
} from 'src/common/pricing/product-price';
import {
  eligibleProductWhere,
  isEligibleProduct,
  usableProductImage,
  isPublicStoreCollectionMembership,
  PRODUCT_ELIGIBILITY_FIELDS,
  PRODUCT_ELIGIBILITY_BRAND_FIELDS,
  type ProductEligibilityRow,
} from 'src/market/eligibility/market-eligibility';
import {
  withSecurityWrite,
  withSecurityTransaction,
} from 'src/auth/access/transactional-enforcement';
import { assertOperationBrand } from 'src/auth/access/operation-brand-binding';
import { StorePaymentAccountSynchronizer, STORE_PAYMENT_PROVIDER_STATUS } from './store-payment-account-sync';
import { getLiveSecurityContext, securityRequestContext } from 'src/auth/access/security-request-context';
import { lockCurrentSecurityActor } from 'src/auth/access/security-actor';
import { assertMandatoryAdaptiveScope } from 'src/auth/access/transactional-enforcement';
import { lockForTransaction } from 'src/common/transaction-lock.util';
import {
  BulkImportCheckpoint,
  BulkProductTaxonomy,
  loadBulkProductTaxonomy,
  loadBulkProductSlug,
  loadBulkImportProduct,
  lockBulkImportCheckpoint,
} from '../collections/bulk-import-query';
import { appendProductMemberships } from '../collections/collection-membership-query';
import { retryProductCreation } from './product-creation-transaction';
import { refreshCollectionPriceRanges } from './collection-price-range.util';
import { withCartTransaction } from '../bagging/cart-transaction.util';
import { deleteOwnedFile, deletePendingProductAttachment } from '../upload/file-deletion-query';
import { assertCommittedProductAttachmentReferences, isProductAttachmentReference } from '../upload/product-attachment-reference';
import { lockContentReviewTarget } from '../content-integrity/content-review-lock';
import { assertMediaAdditionAllowed } from '../content-integrity/published-media-policy';
import { REQUIRED_CONTENT_MEDIA_VIEW_SLOTS } from '../content-integrity/content-integrity.constants';
import type { NotificationEvent } from '../notifications/notification-batch-query';
import { loadStockLifecycleProducts } from './product-lifecycle-query';
import {
  countProductCheckoutsInProgress,
  loadProductActiveOrders,
  loadProductRemovalContext,
  loadProductRemovalEffects,
} from './product-removal-query';
import { dispatchFollowedBrandLaunches } from '../notifications/followed-brand-launch';
import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
  ConflictException,
  InternalServerErrorException,
  Logger,
  Optional,
  ServiceUnavailableException,
  UnprocessableEntityException,
  HttpException,
  HttpStatus,
} from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { PrismaService } from '../prisma/prisma.service';
import { brandSocialProfileUpdate } from '../common/utils/brand-social-profile-input';
import {
  BRAND_ORDER_VERIFICATION_MESSAGE,
  BRAND_ORDER_VERIFICATION_NUDGE_MESSAGE,
  isBrandStoreVerified,
  getBrandVerificationTruth,
} from '../brand-verification/verification-truth.util';
import {
  isValidIanaTimeZone,
  validateWorkingHours,
  type WorkingHoursSchedule,
} from './working-hours.util';
import { CreateProductDto, UpdateProductDto } from './dto/create-product.dto';
import { AddToCartDto, UpdateCartItemDto } from './dto/cart.dto';
import { resolveDiscoveryAttribution } from 'src/common/discovery-attribution';
import type {
  BagDefaultAction,
  BagFittingState,
  BagHeartbeatState,
  BagMode,
  BagStatusDto,
  BagStockState,
} from './dto/bag-status.dto';
import { AddToWishlistDto } from './dto/wishlist.dto';
import { CheckoutDto } from './dto/checkout.dto';
import { validateProductCommercialInput } from './product-commercial-input';
import { MAX_CART_QUANTITY, requireCartQuantity } from '../bagging/cart-quantity';
import {
  BulkArchiveProductsDto,
  BulkDeleteProductsDto,
  BulkUnpublishProductsDto,
} from './dto/bulk-product-actions.dto';
import { v4 as uuidv4 } from 'uuid';
import {
  assertStorePolicyConstraints,
  normalizeCustomOrderSettings,
  resolveCustomOrderLeadTimeCap,
  sanitizeProcessingTime,
  sanitizeResponseTimeSla,
  sanitizeReturnWindow,
  sanitizeShippingRegions,
} from './store-policy-constraints';
import { clampCustomOrderProductionToStoreLeadTime } from 'src/custom-order-configurations/custom-order-lead-time-clamp';
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from 'crypto';
import {
  CollectionType,
  CollectionStatus,
  ContentEntityType,
  ContentSubmissionStatus,
  CustomOrderSourceType,
  LegalAcceptanceSource,
  LegalDocumentKey,
  Prisma,
  NotificationType,
  OrderStatus,
  PaymentStatus,
  AdminDisputeStatus,
  DisputeType,
  SizingMode,
  UserType,
} from '@prisma/client';
import { UpdateStoreNameDto } from './dto/update-store-name.dto';
import { UpdateStoreProfileDto } from './dto/update-store-profile.dto';
import { UpdateStorePoliciesDto } from './dto/update-store-policies.dto';
import { UpdateStorePaymentAccountDto } from './dto/update-store-payment-account.dto';
import { VerifyStorePaymentAccountDto } from './dto/verify-store-payment-account.dto';
import {
  isEmptyPhone,
  normalizePhoneToE164,
  PHONE_INVALID_MESSAGE,
} from 'src/common/utils/phone-number';
import { PasswordService } from 'src/auth/helper/password.service';
import { UploadService } from 'src/upload/upload.service';
import { FileType } from 'src/upload/upload.enums';
import { DIRECT_UPLOAD_HARD_LIMIT_BYTES } from 'src/upload/upload-policy';
import { ViewCountingService } from '../view-counting/view-counting.service';
import { NotificationsService } from 'src/notifications/notifications.service';
import { SystemTagsService } from 'src/tags/system-tags.service';
import { TagIndexService } from 'src/tags/tag-index.service';
import { NotificationsQueueService } from 'src/queue/notifications.queue.service';
import {
  normalizeTag as normalizeTagValue,
  sanitizeTags,
} from 'src/common/utils/tag-validator';
import { TAG_ENTITY_TYPE } from 'src/tags/tag-entity-type';
import { CategoriesService } from 'src/categories/categories.service';
import { reconcileStandardOrderPaymentStatuses } from 'src/common/payments/order-payment-reconciliation.util';
import { StandardOrderEscrowService } from 'src/finance/standard-order-escrow.service';
import { StandardOrderRefundsService } from 'src/finance/standard-order-refunds.service';
import {
  SHOPPER_CANCELLABLE_STATUSES,
  cancellableUntil,
  normalizeCancellationWindow,
  readCancellationWindow,
} from 'src/order/order-cancellation-window';
import { assertCatalogueCurrency } from 'src/payment/currency-policy';
import { StandardOrderFinanceSyncService } from 'src/finance/standard-order-finance-sync.service';
import { buildPayoutSourceBreakdown } from 'src/payout/payout-detail.presenter';
import {
  describePaystackSecretEnvKeys,
  resolvePaystackSecret, paystackMerchant, isPaystackSandbox, requirePaystackExecution,
} from 'src/common/utils/paystack-secret';
import { BrandAccessService } from 'src/brands/brand-access.service';
import { BrandPermissionService } from 'src/brands/permissions/brand-permission.service';
import { ownerInGoodStanding, ownerInGoodStandingWhere, OWNER_STANDING_SELECT } from 'src/brands/permissions/owner-standing';
import {
  BRAND_PERMISSIONS,
  BrandPermissionCode,
} from 'src/brands/permissions/brand-permissions';
import {
  orderBrandSelect,
  PRIVATE_BRAND_IDENTITY_FIELDS,
  toPublicOrderBrand,
} from 'src/common/brand-profile-source.helper';
import { BagEligibilityService } from 'src/bagging/bag-eligibility.service';
import { FittingFreshnessPolicy } from 'src/bagging/fitting-freshness.policy';
import { SizeComputationService } from 'src/sizing/size-computation.service';
import { ReviewEligibilityService } from 'src/reviews/review-eligibility.service';
import { ContentIntegrityService } from 'src/content-integrity/content-integrity.service';
import { LegalService } from 'src/legal/legal.service';
import { LegalActionDto } from 'src/legal/dto/legal-acceptance.dto';
import { Request } from 'express';

type SupportedPaymentBank = {
  id: number;
  code: string;
  name: string;
  currency: string;
};

const PAYSTACK_TEST_BANK_CODE = '001';
const PRODUCT_VARIANT_SIZE_VALUES = [
  'XXS',
  'XS',
  'S',
  'M',
  'L',
  'XL',
  'XXL',
  'XXXL',
  'XXXXL',
] as const;

const NT_BAG_ITEM_ADDED = 'BAG_ITEM_ADDED' as NotificationType;
const NT_BAG_CHECKOUT_REMINDER = 'BAG_CHECKOUT_REMINDER' as NotificationType;
const BAG_CHECKOUT_REMINDER_INTERVAL_MS = 2 * 60 * 60 * 1000;
const BAG_NOTIFICATION_TARGET_ID = 'buyer-bag';
const PRODUCT_VARIANT_SIZE_LABEL_SET = new Set<string>(
  PRODUCT_VARIANT_SIZE_VALUES,
);
const PRODUCT_VARIANT_SIZE_ALIASES: Record<string, string> = {
  XSM: 'XS',
  '2XL': 'XXL',
  '3XL': 'XXXL',
  '4XL': 'XXXXL',
};
const PRODUCT_UPDATE_INCLUDE = {
  brand: { include: { policy: { select: { shippingRules: true } } } },
  variants: {
    select: {
      id: true,
      size: true,
      color: true,
      sku: true,
      price: true,
      stock: true,
      colorHex: true,
    },
  },
} satisfies Prisma.ProductInclude;
type ProductUpdateContext = Prisma.ProductGetPayload<{
  include: typeof PRODUCT_UPDATE_INCLUDE;
}>;

const CUSTOM_ORDER_OUT_OF_STOCK_GRACE_MS = 7 * 24 * 60 * 60 * 1000;
const CUSTOM_ORDER_OUT_OF_STOCK_REMINDER_INTERVAL_MS = 24 * 60 * 60 * 1000;

const ACCOUNT_LOOKUPS_PER_BRAND_PER_DAY = 20;
const ACCOUNT_LOOKUPS_PER_USER_PER_DAY = 30;

@Injectable()
export class StoreService {
  private readonly logger = new Logger(StoreService.name);
  private readonly systemTagsTtlMs = 5 * 60 * 1000;
  private systemTagsCache: { tags: string[]; expiresAt: number } | null = null;
  private systemTagsRefresh: Promise<string[]> | null = null;
  private readonly supportedPaymentBanksTtlMs = 60 * 60 * 1000;
  private supportedPaymentBanksCache: {
    banks: SupportedPaymentBank[];
    expiresAt: number;
  } | null = null;
  private supportedPaymentBanksRefresh: Promise<SupportedPaymentBank[]> | null =
    null;
  private readonly fittingFreshnessPolicy = new FittingFreshnessPolicy();

  constructor(
    private readonly prisma: PrismaService,
    private readonly passwordService: PasswordService,
    private readonly uploadService: UploadService,
    private readonly viewCounting: ViewCountingService,
    private readonly notifications?: NotificationsService,
    private readonly systemTags?: SystemTagsService,
    private readonly tagIndex?: TagIndexService,
    @Optional()
    private readonly categoriesService?: CategoriesService,
    private readonly notificationsQueue?: NotificationsQueueService,
    private readonly standardOrderEscrowService?: StandardOrderEscrowService,
    private readonly standardOrderFinanceSyncService?: StandardOrderFinanceSyncService,
    private readonly brandAccessService?: BrandAccessService,
    @Optional()
    private readonly brandPermissionService?: BrandPermissionService,
    @Optional()
    private readonly bagEligibilityService?: BagEligibilityService,
    @Optional()
    private readonly sizeComputationService?: SizeComputationService,
    @Optional()
    private readonly reviewEligibilityService?: ReviewEligibilityService,
    @Optional()
    private readonly contentIntegrity?: ContentIntegrityService,
    @Optional()
    private readonly legalService?: LegalService,
    @Optional()
    private readonly standardOrderRefunds?: StandardOrderRefundsService,
    @Optional()
    @InjectThrottlerStorage()
    private readonly throttlerStorage?: ThrottlerStorage,
  ) {}

  private readonly maxProductsPerCollection = Math.max(
    1,
    parseInt(process.env.MAX_PRODUCTS_PER_COLLECTION || '5', 10),
  );
  private readonly minPublishProductMediaCount = 4;
  private readonly maxProductMediaCount = 6;
  private readonly minPublishVariantCount = 1;

  private normalizeFilterValueIds(raw?: string[] | null): string[] {
    if (!Array.isArray(raw)) return [];
    return Array.from(
      new Set(
        raw
          .map((value) => (typeof value === 'string' ? value.trim() : ''))
          .filter((value) => value.length > 0),
      ),
    );
  }

  private async getProductFilterRows(productIds: string[]) {
    if (!Array.isArray(productIds) || productIds.length === 0) {
      return [] as Array<{
        entityId: string;
        filterValueId: string;
        filterValue: {
          id: string;
          slug: string;
          name: string;
          dimension: {
            id: string;
            slug: string;
            name: string;
            isMulti: boolean;
          };
        };
      }>;
    }

    return this.prisma.entityFilter.findMany({
      where: {
        entityType: 'PRODUCT',
        entityId: { in: productIds },
      },
      include: {
        filterValue: {
          include: {
            dimension: {
              select: { id: true, slug: true, name: true, isMulti: true },
            },
          },
        },
      },
    });
  }

  private buildProductFilterPayloadByProductId(
    rows: Array<{
      entityId: string;
      filterValueId: string;
      filterValue: {
        id: string;
        slug: string;
        name: string;
        dimension: { id: string; slug: string; name: string; isMulti: boolean };
      };
    }>,
  ) {
    const map = new Map<
      string,
      {
        filters: Array<{
          dimensionId: string;
          dimensionSlug: string;
          dimensionName: string;
          valueId: string;
          valueSlug: string;
          valueName: string;
        }>;
        filterValueIds: string[];
        filterSelection: Record<string, string[]>;
      }
    >();

    for (const row of rows) {
      const entityId = row.entityId;
      const existing = map.get(entityId) ?? {
        filters: [],
        filterValueIds: [],
        filterSelection: {},
      };

      const filterItem = {
        dimensionId: row.filterValue.dimension.id,
        dimensionSlug: row.filterValue.dimension.slug,
        dimensionName: row.filterValue.dimension.name,
        valueId: row.filterValue.id,
        valueSlug: row.filterValue.slug,
        valueName: row.filterValue.name,
      };

      if (!existing.filterValueIds.includes(filterItem.valueId)) {
        existing.filters.push(filterItem);
        existing.filterValueIds.push(filterItem.valueId);
      }

      const currentSelection =
        existing.filterSelection[filterItem.dimensionId] ?? [];
      if (!currentSelection.includes(filterItem.valueId)) {
        existing.filterSelection[filterItem.dimensionId] = [
          ...currentSelection,
          filterItem.valueId,
        ];
      }

      map.set(entityId, existing);
    }

    return map;
  }

  private async attachProductFiltersToView(
    productView: any,
    productId: string,
  ) {
    const rows = await this.getProductFilterRows([productId]);
    const filterMap = this.buildProductFilterPayloadByProductId(rows);
    const payload = filterMap.get(productId) ?? {
      filters: [],
      filterValueIds: [],
      filterSelection: {},
    };
    return {
      ...productView,
      filters: payload.filters,
      filterValueIds: payload.filterValueIds,
      filterSelection: payload.filterSelection,
    };
  }

  private async getProductEntityFilterValueIds(
    productId: string,
  ): Promise<string[]> {
    const rows = await this.prisma.entityFilter.findMany({
      where: { entityType: 'PRODUCT', entityId: productId },
      select: { filterValueId: true },
    });
    return Array.from(new Set(rows.map((row) => row.filterValueId)));
  }

  private async assertProductStructuredFiltersForPublish(
    productId: string | null,
    providedFilterValueIds?: string[] | null,
  ): Promise<string[]> {
    if (!this.categoriesService) {
      throw new BadRequestException('Add at least one style detail.');
    }
    const filterValueIds = Array.isArray(providedFilterValueIds)
      ? this.normalizeFilterValueIds(providedFilterValueIds)
      : productId
        ? await this.getProductEntityFilterValueIds(productId)
        : [];
    const validFilterValueIds =
      await this.categoriesService.validateEntityFilterValues(
        'PRODUCT',
        filterValueIds,
      );
    if (validFilterValueIds.length === 0) {
      throw new BadRequestException('Add at least one style detail.');
    }
    return validFilterValueIds;
  }

  private assertProductAudienceForPublish(
    gender?: CollectionType | string | null,
  ) {
    const normalizedGender = String(gender ?? '').toUpperCase();
    if (!['MALE', 'FEMALE', 'EVERYBODY'].includes(normalizedGender)) {
      throw new BadRequestException('Choose who this item is for.');
    }
  }

  private async lockCollectionForUpdate(
    tx: Prisma.TransactionClient,
    collectionId: string,
  ) {
    await tx.$executeRaw(
      Prisma.sql`SELECT "_id" FROM "StoreCollection" WHERE "_id" = ${collectionId} FOR NO KEY UPDATE`,
    );
  }

  private async lockProductForUpdate(
    tx: Prisma.TransactionClient,
    productId: string,
  ) {
    await tx.$executeRaw(
      Prisma.sql`SELECT "_id" FROM "Product" WHERE "_id" = ${productId} FOR UPDATE`,
    );
  }

  private async assertCategoryTypeForCollection(
    tx: Prisma.TransactionClient,
    collectionId: string | null | undefined,
    categoryTypeId: string | null | undefined,
  ) {
    if (!categoryTypeId) return;

    const categoryType = await tx.collectionCategoryType.findUnique({
      where: { id: categoryTypeId },
      select: { id: true, categoryId: true, isActive: true },
    });
    if (!categoryType) {
      throw new NotFoundException('Sub-category not found');
    }
    if (!categoryType.isActive) {
      throw new BadRequestException('Sub-category is not active');
    }

    if (!collectionId) return;

    const collection = await tx.storeCollection.findUnique({
      where: { id: collectionId },
      select: { id: true, deletedAt: true },
    });
    if (!collection || collection.deletedAt) {
      throw new NotFoundException('Collection not found');
    }
  }

  private async assertActiveProductCategory(
    tx: Prisma.TransactionClient,
    categoryId: string | null | undefined,
  ) {
    if (!categoryId) {
      return null;
    }

    const category = await tx.collectionCategory.findUnique({
      where: { id: categoryId },
      select: { id: true, isActive: true },
    });

    if (!category) {
      throw new NotFoundException('Category not found');
    }
    if (!category.isActive) {
      throw new BadRequestException('Category is not active');
    }

    return category;
  }

  private async assertProductTaxonomy(
    tx: Prisma.TransactionClient,
    categoryId: string | null | undefined,
    categoryTypeId: string | null | undefined,
    snapshot?: BulkProductTaxonomy,
  ) {
    const normalizedCategoryId = (categoryId || '').trim() || null;
    const normalizedCategoryTypeId = (categoryTypeId || '').trim() || null;

    if (snapshot) {
      if (
        snapshot.requestedCategoryId !== normalizedCategoryId ||
        snapshot.requestedCategoryTypeId !== normalizedCategoryTypeId
      ) {
        throw new Error(
          'Product taxonomy snapshot does not match this mutation',
        );
      }
      if (normalizedCategoryId && !snapshot.categoryId)
        throw new NotFoundException('Category not found');
      if (normalizedCategoryId && !snapshot.categoryActive)
        throw new BadRequestException('Category is not active');
      if (normalizedCategoryTypeId && !snapshot.categoryTypeId)
        throw new NotFoundException('Sub-category not found');
      if (normalizedCategoryTypeId && !snapshot.categoryTypeActive)
        throw new BadRequestException('Sub-category is not active');
      if (
        normalizedCategoryId &&
        normalizedCategoryTypeId &&
        snapshot.categoryTypeParentId !== normalizedCategoryId
      ) {
        throw new BadRequestException(
          'Sub-category does not belong to the selected category',
        );
      }
      return;
    }
    await this.assertActiveProductCategory(tx, normalizedCategoryId);

    if (!normalizedCategoryTypeId) {
      return;
    }

    const categoryType = await tx.collectionCategoryType.findUnique({
      where: { id: normalizedCategoryTypeId },
      select: { id: true, categoryId: true, isActive: true },
    });

    if (!categoryType) {
      throw new NotFoundException('Sub-category not found');
    }
    if (!categoryType.isActive) {
      throw new BadRequestException('Sub-category is not active');
    }
    if (
      normalizedCategoryId &&
      categoryType.categoryId !== normalizedCategoryId
    ) {
      throw new BadRequestException(
        'Sub-category does not belong to the selected category',
      );
    }
  }

  private async assertProductPublishReady(
    tx: Prisma.TransactionClient,
    input: {
      name?: string | null;
      description?: string | null;
      categoryId?: string | null;
      categoryTypeId?: string | null;
      gender?: CollectionType | string | null;
      tags?: string[] | null;
      price?: number | Prisma.Decimal | null;
      images?: string[] | null;
      thumbnail?: string | null;
      variants?: Array<
        | null
        | undefined
        | {
            size?: string | null;
            color?: string | null;
            sku?: string | null;
            price?: number | Prisma.Decimal | null;
            stock?: number | null;
            colorHex?: string | null;
          }
      > | null;
      totalStock?: number | null;
      trackInventory?: boolean | null;
      customOrderEnabled?: boolean | null;
    },
    taxonomySnapshot?: BulkProductTaxonomy,
  ) {
    const name = String(input.name || '').trim();
    if (!name) {
      throw new BadRequestException('Product title is required to publish');
    }

    const description = String(input.description || '').trim();
    if (!description) {
      throw new BadRequestException(
        'Product description is required to publish',
      );
    }

    const categoryId = String(input.categoryId || '').trim();
    if (!categoryId) {
      throw new BadRequestException('Choose what this item is.');
    }

    const categoryTypeId = String(input.categoryTypeId || '').trim();
    if (!categoryTypeId) {
      throw new BadRequestException('Choose a garment type.');
    }

    await this.assertProductTaxonomy(
      tx,
      categoryId,
      categoryTypeId,
      taxonomySnapshot,
    );
    this.assertProductAudienceForPublish(input.gender);

    const tags = this.buildTagSet(input.tags || []);
    if (tags.length === 0) {
      throw new BadRequestException('Add at least one hashtag.');
    }

    const price = Number(input.price ?? 0);
    if (!Number.isFinite(price) || price <= 0) {
      throw new BadRequestException('Price must be greater than 0 to publish');
    }

    const images = Array.isArray(input.images)
      ? input.images.filter(Boolean)
      : [];
    if (images.length < this.minPublishProductMediaCount) {
      throw new BadRequestException(
        `Upload at least ${this.minPublishProductMediaCount} images to publish: front, left, right, and back`,
      );
    }
    if (images.length > this.maxProductMediaCount) {
      throw new BadRequestException(
        `You can upload up to ${this.maxProductMediaCount} images`,
      );
    }

    const thumbnail = String(input.thumbnail || '').trim();
    if (!thumbnail) {
      throw new BadRequestException('Cover image is required to publish');
    }
    if (!images.includes(thumbnail)) {
      throw new BadRequestException(
        'Cover image must be one of the uploaded product images',
      );
    }

    const variants = Array.isArray(input.variants)
      ? input.variants.filter((variant): variant is NonNullable<typeof variant> => Boolean(variant))
      : [];
    if (variants.length < this.minPublishVariantCount) {
      throw new BadRequestException('At least one size variant is required to publish');
    }

    // A saved draft did not necessarily run strict size/tuple checks. Apply the
    // existing commercial and normalized variant rules before publishing it.
    const variantRows = variants.map(variant => ({
      size: variant.size ?? undefined,
      color: variant.color ?? undefined,
      sku: variant.sku ?? undefined,
      price: variant.price == null ? undefined : Number(variant.price),
      stock: variant.stock ?? 0,
      colorHex: variant.colorHex ?? undefined,
    }));
    validateProductCommercialInput({ variants: variantRows });
    this.computeVariantDerived(variantRows, { strictValidation: true });

    if (input.trackInventory !== false) {
      const totalStock = Number(input.totalStock ?? 0);
      if (!Number.isFinite(totalStock) || totalStock < 0) {
        throw new BadRequestException(
          'Inventory stock must be 0 or greater to publish',
        );
      }
      if (totalStock <= 0 && input.customOrderEnabled !== true) {
        throw new BadRequestException(
          'Published products must have stock unless custom order is enabled.',
        );
      }
    }
  }

  private async resolveProductDisplayUrl(file: {
    id?: string | null;
    s3Url?: string | null;
    s3Key?: string | null;
    isPublic?: boolean | null;
    productAttachmentPendingAt?: Date | null;
  }): Promise<string | null> {
    if (file.productAttachmentPendingAt || ((isProductAttachmentReference(file.s3Key) || isProductAttachmentReference(file.s3Url)) && file.productAttachmentPendingAt !== null)) return null;
    const raw = typeof file?.s3Url === 'string' ? file.s3Url.trim() : '';
    try {
      const publicUrl = this.uploadService.getPublicDisplayUrl(file);
      if (publicUrl) return publicUrl;
      const signed = await this.uploadService.getTemporarySignedDisplayUrl(
        file,
        3600,
      );
      if (signed) return signed;
    } catch {
      // Fall through to the raw URL — never break the payload over signing.
    }
    return raw || null;
  }

  private normalizedMediaDimension(value: unknown): number | null {
    return typeof value === 'number' && Number.isFinite(value) && value > 0
      ? value
      : null;
  }

  private resolveMediaAspectRatio(
    file?: {
      width?: number | null;
      height?: number | null;
    } | null,
  ): number | null {
    const width = this.normalizedMediaDimension(file?.width);
    const height = this.normalizedMediaDimension(file?.height);
    return width && height ? width / height : null;
  }

  private async resolveCardVariantUrlsByFileId(
    fileIds: string[],
  ): Promise<Map<string, string>> {
    const uniqueIds = Array.from(
      new Set(fileIds.filter((id) => typeof id === 'string' && id.length > 0)),
    );
    const out = new Map<string, string>();
    if (uniqueIds.length === 0) return out;

    const rows = await (this.prisma as any).fileVariant.findMany({
      where: {
        fileUploadId: { in: uniqueIds },
        variantKind: 'CARD',
      },
      select: {
        fileUploadId: true,
        s3Url: true,
        s3Key: true,
        format: true,
      },
    });

    const formatRank = (format: unknown): number => {
      const value = String(format ?? '').toUpperCase();
      if (value === 'WEBP') return 0;
      if (value === 'AVIF') return 1;
      if (value === 'JPEG' || value === 'JPG') return 2;
      return 3;
    };

    const byFile = new Map<string, any[]>();
    for (const row of rows ?? []) {
      const fileId = String(row.fileUploadId ?? '');
      if (!fileId) continue;
      const list = byFile.get(fileId) ?? [];
      list.push(row);
      byFile.set(fileId, list);
    }

    await Promise.all(
      Array.from(byFile.entries()).map(async ([fileId, list]) => {
        list.sort((a, b) => formatRank(a.format) - formatRank(b.format));
        const best = list[0];
        if (!best) return;
        const url = await this.resolveProductDisplayUrl({
          id: fileId,
          s3Url: best.s3Url,
          s3Key: best.s3Key,
          isPublic: true,
          productAttachmentPendingAt: null,
        });
        if (url) {
          out.set(fileId, url);
        } else if (typeof best.s3Url === 'string' && best.s3Url.trim()) {
          out.set(fileId, best.s3Url.trim());
        }
      }),
    );

    return out;
  }

  private async blockedPublicTags(names: readonly string[]): Promise<Set<string>> {
    const unique = [...new Set(names)];
    if (!unique.length || !this.prisma.tag?.findMany) return new Set();
    const rows = await this.prisma.tag.findMany({
      where: {
        normalizedName: { in: unique },
        OR: [{ status: { not: 'APPROVED' } }, { isBanned: true }],
      },
      select: { normalizedName: true },
    });
    return new Set(rows.map(({ normalizedName }) => normalizedName));
  }

  private async attachProductMedia(
    product: any,
    options?: { includeOwnerFinancials?: boolean },
  ) {
    const tags: string[] = product.tags ?? [];
    const blocked = options?.includeOwnerFinancials ? new Set<string>() : await this.blockedPublicTags(tags);
    const base = this.transformProduct(
      { ...product, tags: tags.filter((tag) => !blocked.has(tag)) },
      options,
    );
    const baseWithFilters = await this.attachProductFiltersToView(
      base,
      product.id,
    );

    const structuredMedia = await (this.prisma as any).productMedia.findMany({
      where: { productId: product.id, file: { productAttachmentPendingAt: null } },
      include: { file: true },
      orderBy: [{ orderIndex: 'asc' }, { createdAt: 'asc' }],
    });
    if (Array.isArray(structuredMedia) && structuredMedia.length > 0) {
      const displayableMedia = structuredMedia.filter(
        (entry: any) => entry.file?.s3Url && !entry.file.productAttachmentPendingAt && (!isProductAttachmentReference(entry.file.s3Url) || entry.file.productAttachmentPendingAt === null),
      );
      const fileIds = displayableMedia
        .map((entry: any) => entry.fileUploadId || entry.file?.id)
        .filter(Boolean);
      const cardUrls = await this.resolveCardVariantUrlsByFileId(fileIds);

      const thumbnailIndex = product?.thumbnail
        ? displayableMedia.findIndex(
            (entry: any) => entry.file.s3Url === product.thumbnail,
          )
        : -1;
      const primaryIndex = thumbnailIndex >= 0 ? thumbnailIndex : 0;

      const media = await Promise.all(
        displayableMedia.map(async (entry, index) => {
          const fileId = entry.fileUploadId || entry.file?.id;
          const cardUrl =
            typeof fileId === 'string' ? cardUrls.get(fileId) : undefined;
          const width = this.normalizedMediaDimension(entry.file?.width);
          const height = this.normalizedMediaDimension(entry.file?.height);
          return {
            id: entry.id,
            fileUploadId: entry.fileUploadId,
            url:
              cardUrl ??
              (await this.resolveProductDisplayUrl(entry.file)) ??
              entry.file.s3Url,
            type:
              entry.file.fileType === FileType.POST_VIDEO ? 'video' : 'image',
            viewSlot: entry.viewSlot,
            reviewStatus: entry.reviewStatus,
            width,
            height,
            aspectRatio: this.resolveMediaAspectRatio(entry.file),
            isPrimary: index === primaryIndex,
          };
        }),
      );
      const allowedStageUrls = new Set(displayableMedia.map((entry: any) => entry.file.s3Url));
      const safeReference = (url: string) => !isProductAttachmentReference(url) || allowedStageUrls.has(url);
      return {
        ...baseWithFilters,
        images: Array.isArray(product.images) ? product.images.filter(safeReference) : [],
        thumbnail: safeReference(product.thumbnail) ? product.thumbnail : null,
        media,
        mediaIds: media.map((m) => m.fileUploadId),
      };
    }

    const images: string[] = Array.isArray(product?.images)
      ? product.images.filter(Boolean)
      : [];

    if (images.length === 0) {
      if (!isProductAttachmentReference(product?.thumbnail)) return { ...baseWithFilters, media: [], mediaIds: [] };
      const committedThumbnail = await this.prisma.fileUpload.findFirst({
        where: { s3Url: product.thumbnail, productAttachmentPendingAt: null },
        select: { id: true, s3Url: true, s3Key: true, isPublic: true, productAttachmentPendingAt: true },
      });
      return { ...baseWithFilters, thumbnail: committedThumbnail?.productAttachmentPendingAt === null ? await this.resolveProductDisplayUrl(committedThumbnail) : null, media: [], mediaIds: [] };
    }

    const uploads = await this.prisma.fileUpload.findMany({
      where: { s3Url: { in: images }, productAttachmentPendingAt: null },
      select: {
        id: true,
        s3Url: true,
        s3Key: true,
        productAttachmentPendingAt: true,
        isPublic: true,
        mimeType: true,
        width: true,
        height: true,
      },
    });

    const uploadByUrl = new Map<string, (typeof uploads)[number]>();
    for (const u of uploads) uploadByUrl.set(u.s3Url, u);
    const cardUrls = await this.resolveCardVariantUrlsByFileId(
      uploads.map((u) => u.id),
    );

    const media = await Promise.all(
      images.filter(url => !isProductAttachmentReference(url) || uploadByUrl.get(url)?.productAttachmentPendingAt === null).map(async (url) => {
        const upload = uploadByUrl.get(url);
        const cardUrl = upload?.id ? cardUrls.get(upload.id) : undefined;
        return {
          id: upload?.id ?? url,
          fileUploadId: upload?.id ?? null,
          url: upload
            ? (cardUrl ?? (await this.resolveProductDisplayUrl(upload)) ?? url)
            : url,
          type: 'image',
          width: this.normalizedMediaDimension(upload?.width),
          height: this.normalizedMediaDimension(upload?.height),
          aspectRatio: this.resolveMediaAspectRatio(upload),
          isPrimary: !!product?.thumbnail && url === product.thumbnail,
        };
      }),
    );

    return {
      ...baseWithFilters,
      images: images.filter(url => !isProductAttachmentReference(url) || uploadByUrl.get(url)?.productAttachmentPendingAt === null),
      thumbnail: !isProductAttachmentReference(product.thumbnail) || uploadByUrl.get(product.thumbnail)?.productAttachmentPendingAt === null ? product.thumbnail : null,
      media,
      mediaIds: media.map((m) => m.id),
    };
  }

  private async recalculateCollectionPriceRanges(
    collectionIds: readonly string[],
  ) {
    if (!collectionIds.length) return;
    await withSecurityTransaction(this.prisma, (tx) =>
      refreshCollectionPriceRanges(tx, collectionIds),
    );
  }

  /**
   * Product categories. With a brand, only the categories in which that store
   * has at least one product a shopper can see, so its list never leads to an
   * empty result.
   */
  async getProductCategories(brandIdOrOwner?: string) {
    const requested = String(brandIdOrOwner ?? '').trim();
    let brandFilter: Prisma.CollectionCategoryWhereInput = {};
    if (requested) {
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(requested)) return [];
      const brand = await this.resolveBrandByIdOrOwner(requested);
      if (!brand) return [];
      brandFilter = { products: { some: { AND: [{ brandId: brand.id }, eligibleProductWhere()] } } };
    }
    return this.prisma.collectionCategory.findMany({
      where: { isActive: true, ...brandFilter },
      orderBy: [{ order: 'asc' }, { createdAt: 'asc' }],
      select: { id: true, slug: true, name: true, description: true },
    });
  }

  private async assertBrandOwnsProduct(
    brandOwnerId: string,
    productId: string,
    permission: BrandPermissionCode = BRAND_PERMISSIONS.CATALOG_WRITE,
  ) {
    const product = await this.prisma.product.findFirst({
      where: { id: productId },
      include: { brand: true },
    });

    if (!product) throw new NotFoundException('Product not found');
    await this.assertCanManageBrandCatalog(
      brandOwnerId,
      product.brandId,
      product.brand.ownerId,
      permission,
      'You can only modify your own products',
    );

    return product;
  }

  private async assertCanManageBrandCatalog(
    actorUserId: string,
    brandId: string,
    legacyOwnerId: string | null | undefined,
    permission: BrandPermissionCode = BRAND_PERMISSIONS.CATALOG_WRITE,
    message = 'You can only modify your own products',
  ) {
    if (this.brandAccessService) {
      await this.brandAccessService.assertCanManageCatalog(
        actorUserId,
        brandId,
        permission,
      );
      return;
    }

    if (legacyOwnerId !== actorUserId) {
      throw new ForbiddenException(message);
    }
  }

  private async resolveCatalogBrandForActor(actorUserId: string) {
    if (this.brandAccessService) {
      const context =
        await this.brandAccessService.getPrimaryBrandContext(actorUserId);
      if (!context.activeBrandId) {
        throw new ForbiddenException(
          'You must have an active brand membership to create products',
        );
      }

      await this.brandAccessService.assertCanManageCatalog(
        actorUserId,
        context.activeBrandId,
        BRAND_PERMISSIONS.CATALOG_WRITE,
      );

      const brand = await this.prisma.brand.findUnique({
        where: { id: context.activeBrandId },
        select: { id: true, currency: true, ownerId: true, policy: { select: { shippingRules: true } } },
      });
      if (!brand) {
        throw new ForbiddenException(
          'You must have an active brand membership to create products',
        );
      }
      return brand;
    }

    const brand = await this.prisma.brand.findFirst({
      where: { ownerId: actorUserId },
      select: { id: true, currency: true, ownerId: true, policy: { select: { shippingRules: true } } },
    });
    if (!brand) {
      throw new ForbiddenException(
        'You must be a brand owner to create products',
      );
    }
    return brand;
  }

  private async resolveBrandByIdOrOwner(brandIdOrOwnerId: string) {
    let brand = await this.prisma.brand.findUnique({
      where: { id: brandIdOrOwnerId },
      select: { id: true, isStoreOpen: true, ownerId: true },
    });

    if (!brand) {
      brand = await this.prisma.brand.findUnique({
        where: { ownerId: brandIdOrOwnerId },
        select: { id: true, isStoreOpen: true, ownerId: true },
      });
    }

    if (!brand && this.brandAccessService) {
      const context =
        await this.brandAccessService.getPrimaryBrandContext(brandIdOrOwnerId);
      if (context.activeBrandId) {
        brand = await this.prisma.brand.findUnique({
          where: { id: context.activeBrandId },
          select: { id: true, isStoreOpen: true, ownerId: true },
        });
      }
    }

    if (brand) assertOperationBrand(brand.id);
    return brand;
  }

  private async resolveBrandForPayoutRead(actorUserId: string) {
    const resolvedBrand = await this.resolveBrandByIdOrOwner(actorUserId);
    if (!resolvedBrand) {
      throw new NotFoundException('Brand not found');
    }

    if (this.brandPermissionService) {
      await this.brandPermissionService.assertPermission(
        actorUserId,
        resolvedBrand.id,
        BRAND_PERMISSIONS.PAYOUTS_READ,
      );
      return resolvedBrand;
    }

    if (resolvedBrand.ownerId !== actorUserId) {
      throw new ForbiddenException(
        'You do not have permission to view brand payouts',
      );
    }

    return resolvedBrand;
  }

  async uploadProductMedia(
    brandOwnerId: string,
    productId: string,
    file: Express.Multer.File,
    isPrimary: boolean,
    viewSlotRaw?: string,
    replaceMediaId?: string,
  ) {
    if (!file) throw new BadRequestException('No file uploaded');

    const ownedProduct = await this.assertBrandOwnsProduct(brandOwnerId, productId);
    assertMediaAdditionAllowed(ownedProduct.publicationStatus);
    if (replaceMediaId) {
      await this.assertBrandOwnsProduct(brandOwnerId, productId, BRAND_PERMISSIONS.CATALOG_DELETE);
    }

    const uploaded = await this.uploadService.uploadFile(
      file,
      brandOwnerId,
      FileType.POST_IMAGE,
      {
        maxSizeConfigKey: 'upload.maxSize.productMedia',
        hardMaxSizeBytes: DIRECT_UPLOAD_HARD_LIMIT_BYTES[FileType.POST_IMAGE],
        productAttachmentPending: true,
      },
    );

    // A nested critical/admin security transaction may still own the commit.
    // In that case the durable processing request is recovered only after commit.
    const enclosingTransaction = Boolean(getLiveSecurityContext()?.transaction);
    try {
      await withSecurityTransaction(this.prisma, async (tx) => {
        await tx.$queryRaw`
          SELECT 1
          FROM "Product"
          WHERE "_id" = ${productId}::uuid
          FOR UPDATE
        `;

        const product = await tx.product.findUnique({
          where: { id: productId },
          select: {
            id: true,
            brandId: true,
            images: true,
            thumbnail: true,
            publicationStatus: true,
          },
        });

        if (!product) {
          throw new NotFoundException('Product not found');
        }
        assertMediaAdditionAllowed(product.publicationStatus);

        // Lock and consume only this new direct upload's marker in the same transaction
        // as current product attachment. A losing cleanup or failed attach cannot commit
        // partial media changes; rollback restores the pending marker for guarded cleanup.
        const staged = await tx.fileUpload.updateMany({
          where: { id: uploaded.id, userId: brandOwnerId, fileType: FileType.POST_IMAGE,
            productAttachmentPendingAt: { not: null } },
          data: { productAttachmentPendingAt: null },
        });
        if (staged.count !== 1) {
          throw new ConflictException('The new image is no longer available. Please upload it again.');
        }

        const processing = await tx.presignedUpload.updateMany({
          where: { id: uploaded.id, userId: brandOwnerId, status: 'USED', processingRequestedAt: null, processingEnqueuedAt: null },
          data: { processingRequestedAt: new Date() },
        });
        if (processing.count !== 1) {
          throw new ConflictException('The new image is no longer available. Please upload it again.');
        }

        const nextImages = Array.isArray(product.images)
          ? [...product.images]
          : [];
        if (replaceMediaId) {
          if (!this.contentIntegrity) throw new Error('Content integrity service unavailable');
          const previous = await tx.productMedia.findFirst({
            where: { productId, fileUploadId: replaceMediaId },
            select: { id: true, orderIndex: true, viewSlot: true },
          });
          const previousFile = await tx.fileUpload.findFirst({
            where: { id: replaceMediaId },
            select: { s3Url: true },
          });
          const imageIndex = previousFile ? nextImages.indexOf(previousFile.s3Url) : -1;
          if (!previous || !previousFile || imageIndex < 0) {
            throw new ConflictException('The selected image changed. Reopen the product before replacing it.');
          }
          const requestedSlot = this.contentIntegrity.normalizeViewSlot(viewSlotRaw ?? previous.viewSlot, previous.orderIndex);
          if (requestedSlot !== previous.viewSlot) {
            throw new ConflictException('Save the new photo order before replacing an image.');
          }
          nextImages[imageIndex] = uploaded.url;
          const nextThumbnail = isPrimary || product.thumbnail === previousFile.s3Url || !product.thumbnail
            ? uploaded.url : product.thumbnail;
          // Keep the older upload available to historical review snapshots; only swap the current reference.
          await tx.productMedia.update({
            where: { id: previous.id },
            data: {
              fileUploadId: uploaded.id,
              createdById: brandOwnerId,
              reviewStatus: 'APPROVED',
            },
          });
          await tx.product.update({
            where: { id: productId },
            data: { images: nextImages, thumbnail: nextThumbnail },
          });
          return;
        }
        if (nextImages.length >= this.maxProductMediaCount) {
          throw new BadRequestException(
            `You can upload up to ${this.maxProductMediaCount} images`,
          );
        }

        nextImages.push(uploaded.url);
        const nextThumbnail =
          isPrimary || !product.thumbnail ? uploaded.url : product.thumbnail;
        if (this.contentIntegrity) {
          const orderIndex = nextImages.length - 1;

          const occupied = await (tx as any).productMedia.findMany({
            where: { productId },
            select: { viewSlot: true },
          });
          const takenSlots: string[] = (occupied ?? []).map((row: any) =>
            String(row.viewSlot),
          );

          const requestedSlotRaw = String(viewSlotRaw ?? '').trim();
          let viewSlot: any;

          if (requestedSlotRaw) {
            viewSlot = this.contentIntegrity.normalizeViewSlot(
              requestedSlotRaw,
              orderIndex,
            );
            if (takenSlots.includes(String(viewSlot))) {
              throw new BadRequestException(
                `Product media already has a ${viewSlot} view. Replace or delete that media before uploading another.`,
              );
            }
          } else {
            const available =
              this.contentIntegrity.firstAvailableViewSlot(takenSlots);
            if (!available) {
              throw new BadRequestException(
                `You can upload up to ${this.maxProductMediaCount} images`,
              );
            }
            viewSlot = available;
          }
          await (tx as any).productMedia.create({
            data: {
              id: uuidv4(),
              productId,
              fileUploadId: uploaded.id,
              brandId: product.brandId,
              createdById: brandOwnerId,
              viewSlot,
              mediaPurpose: this.contentIntegrity.mediaPurposeForSlot(viewSlot),
              reviewStatus: 'APPROVED',
              orderIndex,
            },
          });
        }

        await tx.product.update({
          where: { id: productId },
          data: {
            images: nextImages,
            thumbnail: nextThumbnail,
          },
        });
      });
    } catch (error) {
      // The marker was committed with the upload record before this transaction.
      // Queue exact-key deletion only after the reference/processing guards prove
      // the staged file is unreferenced and idle; otherwise the bounded sweeper retries.
      try {
        await this.prisma.$transaction(
          (tx) => deletePendingProductAttachment(tx, uploaded.id, brandOwnerId),
          { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
        );
      } catch {
        this.logger?.warn('Deferred guarded product attachment cleanup for retry');
      }
      throw error;
    }

    if (!enclosingTransaction) {
      try { await this.uploadService.dispatchPresignedImageProcessing(uploaded.id); }
      catch { this.logger?.warn('Deferred product image processing to durable recovery'); }
    }
    return { id: uploaded.id, url: uploaded.url };
  }

  async deleteProductMedia(
    brandOwnerId: string,
    productId: string,
    mediaId: string,
  ) {
    await this.assertBrandOwnsProduct(
      brandOwnerId,
      productId,
      BRAND_PERMISSIONS.CATALOG_DELETE,
    );
    await withSecurityTransaction(this.prisma, async (tx) => {
      await lockContentReviewTarget(tx, { productId });
      const product = await tx.product.findUniqueOrThrow({
        where: { id: productId },
        select: { images: true, thumbnail: true, publicationStatus: true },
      });
      const upload = await tx.fileUpload.findFirst({
        where: { id: mediaId },
        select: { id: true, s3Url: true, userId: true },
      });

      if (!upload) throw new NotFoundException('Media not found');

      const existingImages = Array.isArray(product.images)
        ? product.images
        : [];
      if (!existingImages.includes(upload.s3Url)) {
        throw new NotFoundException('Media not found');
      }
      const nextImages = existingImages.filter((u) => u !== upload.s3Url);

      let nextThumbnail = product.thumbnail ?? null;
      if (nextThumbnail === upload.s3Url) {
        nextThumbnail = nextImages[0] ?? null;
      }

      const structuredMedia = await tx.productMedia.findFirst({
        where: { productId, fileUploadId: mediaId },
        select: { id: true, viewSlot: true },
      });
      if (
        product.publicationStatus === CollectionStatus.PUBLISHED &&
        structuredMedia?.viewSlot &&
        REQUIRED_CONTENT_MEDIA_VIEW_SLOTS.includes(structuredMedia.viewSlot)
      ) {
        throw new BadRequestException(
          'Published products cannot remove required front, back, left side, or right side media until replacement media is reviewed.',
        );
      }

      await tx.productMedia.deleteMany({
        where: { productId, fileUploadId: mediaId },
      });
      await tx.product.update({
        where: { id: productId },
        data: { images: nextImages, thumbnail: nextThumbnail },
      });
      await deleteOwnedFile(tx, mediaId, upload.userId, false);
    });

    return { success: true };
  }

  async reorderProductMedia(
    brandOwnerId: string,
    productId: string,
    mediaIds: string[],
    expectedMediaIds?: string[],
  ) {
    await this.assertBrandOwnsProduct(brandOwnerId, productId);
    const valid = (ids: unknown): ids is string[] =>
      Array.isArray(ids) && ids.length > 0 && ids.length <= this.maxProductMediaCount &&
      ids.every(id => typeof id === 'string' && id.trim().length > 0) &&
      new Set(ids).size === ids.length;
    if (!valid(mediaIds) || !valid(expectedMediaIds)) {
      throw new BadRequestException('Provide the complete current and new media order. Reopen the product if needed.');
    }
    const ids = mediaIds;
    const expected = expectedMediaIds;
    if (ids.length !== expected.length || ids.some(id => !expected.includes(id))) {
      throw new BadRequestException('Reorder must preserve every current media ID.');
    }

    await withSecurityTransaction(this.prisma, async (tx) => {
      await lockContentReviewTarget(tx, { productId });
      const product = await tx.product.findUniqueOrThrow({
        where: { id: productId },
        select: { images: true, thumbnail: true },
      });
      const links = await tx.productMedia.findMany({
        where: { productId },
        select: { fileUploadId: true, file: { select: { s3Url: true } } },
        orderBy: [{ orderIndex: 'asc' }, { createdAt: 'asc' }],
      });
      const existingImages = Array.isArray(product.images) ? product.images : [];
      const byUrl = new Map(links.map(link => [link.file.s3Url, link.fileUploadId]));
      const byId = new Map(links.map(link => [link.fileUploadId, link.file.s3Url]));
      const current = existingImages.map(url => byUrl.get(url));
      // Legacy or inconsistent linkage must not be silently repaired by reorder.
      if (links.length !== existingImages.length || byUrl.size !== links.length ||
          new Set(existingImages).size !== existingImages.length ||
          current.some(id => !id) || current.length !== expected.length ||
          current.some((id, index) => id !== expected[index]) ||
          links.some((link, index) => link.fileUploadId !== expected[index])) {
        throw new ConflictException('Saved image order changed. Reopen the product before reordering.');
      }
      const nextImages = ids.map(id => byId.get(id)!);
      // Publishing derives thumbnail from the first structured image.
      // Keep the existing cover first so a later Save cannot change it.
      if (!product.thumbnail || nextImages[0] !== product.thumbnail) {
        throw new BadRequestException('Keep the current cover as the first image.');
      }
      await tx.product.update({
        where: { id: productId },
        data: { images: nextImages },
      });
      for (const [orderIndex, id] of ids.entries()) {
        await tx.productMedia.update({
          where: { productId_fileUploadId: { productId, fileUploadId: id } },
          data: { orderIndex },
        });
      }
    });
    return { success: true };
  }

  async setPrimaryProductMedia(
    brandOwnerId: string,
    productId: string,
    mediaId: string,
  ) {
    await this.assertBrandOwnsProduct(brandOwnerId, productId);
    await withSecurityTransaction(this.prisma, async (tx) => {
      await lockContentReviewTarget(tx, { productId });
      const product = await tx.product.findUniqueOrThrow({
        where: { id: productId },
        select: { images: true, thumbnail: true, publicationStatus: true },
      });
      const upload = await tx.fileUpload.findFirst({
        where: { id: mediaId },
        select: { id: true, s3Url: true },
      });

      if (!upload) throw new NotFoundException('Media not found');

      const existingImages = Array.isArray(product.images)
        ? product.images
        : [];
      if (!existingImages.includes(upload.s3Url)) {
        throw new NotFoundException('Media not found');
      }
      if (
        !existingImages.includes(upload.s3Url) &&
        existingImages.length >= this.maxProductMediaCount
      ) {
        throw new BadRequestException(
          `You can upload up to ${this.maxProductMediaCount} images`,
        );
      }
      const nextImages = existingImages.includes(upload.s3Url)
        ? existingImages
        : [...existingImages, upload.s3Url];

      await tx.product.update({
        where: { id: productId },
        data: { images: nextImages, thumbnail: upload.s3Url },
      });
    });

    return { success: true };
  }

  private normalizeTag(tag: string): string {
    return normalizeTagValue(tag);
  }

  private normalizeVariantDimension(
    value: string | null | undefined,
  ): string | null {
    const normalized = (value || '').trim().replace(/\s+/g, ' ');
    return normalized ? normalized.slice(0, 40) : null;
  }

  private normalizeRequiredVariantSize(
    value: string | null | undefined,
  ): string | null {
    const normalized = this.normalizeVariantDimension(value);
    if (!normalized) {
      return null;
    }

    const compact = normalized.toUpperCase().replace(/[\s-]+/g, '');
    const aliased = PRODUCT_VARIANT_SIZE_ALIASES[compact] ?? compact;
    return PRODUCT_VARIANT_SIZE_LABEL_SET.has(aliased) ? aliased : null;
  }

  private assertProductVariantRequirements(
    variants: Array<{
      size: string | null;
      stock: number;
    }>,
    options: {
      requireInStockVariant: boolean;
      messagePrefix: string;
      requireSupportedSize?: boolean;
    },
  ): void {
    const normalized = variants.map((variant) => ({
      size: this.normalizeRequiredVariantSize(variant.size),
      stock: Number(variant.stock ?? 0) || 0,
    }));

    if (normalized.length === 0) {
      throw new BadRequestException(
        `${options.messagePrefix} must include at least one size variant.`,
      );
    }

    if (options.requireSupportedSize !== false) {
      const hasMissingVariantSize = normalized.some((variant) => !variant.size);
      if (hasMissingVariantSize) {
        throw new BadRequestException(
          `Each variant must include a supported size: ${PRODUCT_VARIANT_SIZE_VALUES.join(', ')}`,
        );
      }
    }

    const hasInStockVariant = normalized.some((variant) => variant.stock > 0);
    if (options.requireInStockVariant && !hasInStockVariant) {
      throw new BadRequestException(
        `${options.messagePrefix} must include at least one in-stock size variant.`,
      );
    }
  }

  private computeCustomOrderOutOfStockDiscontinueAt(triggeredAt: Date): Date {
    return new Date(triggeredAt.getTime() + CUSTOM_ORDER_OUT_OF_STOCK_GRACE_MS);
  }

  private canBagOutOfStockCustomOrderProduct(product: {
    deletedAt?: Date | null;
    archivedAt?: Date | null;
    isActive?: boolean | null;
    totalStock?: number | null;
    customOrderEnabled?: boolean | null;
    variants?: Array<{ size?: string | null } | null> | null;
  }): boolean {
    if (product.deletedAt || product.archivedAt || product.isActive === false) {
      return false;
    }

    return (
      Number(product.totalStock ?? 0) <= 0 &&
      product.customOrderEnabled === true
    );
  }

  private isProductPubliclyInventoryEligible(product: {
    totalStock?: number | null;
    customOrderEnabled?: boolean | null;
    variants?: Array<{ size?: string | null } | null> | null;
  }): boolean {
    if (Number(product.totalStock ?? 0) > 0) {
      return true;
    }

    return product.customOrderEnabled === true;
  }

  private buildMarketplaceInventoryWhereFilter(): Prisma.ProductWhereInput {
    return {
      OR: [{ totalStock: { gt: 0 } }, { customOrderEnabled: true }],
    };
  }

  private buildCustomOrderStockLifecycleData(args: {
    previousTotalStock: number;
    nextTotalStock: number;
    nextCustomOrderEnabled: boolean;
    currentIsActive: boolean;
    currentTriggeredAt?: Date | null;
    currentDiscontinueAt?: Date | null;
    explicitIsActive?: boolean;
  }): Prisma.ProductUpdateInput {
    const nextData: Prisma.ProductUpdateInput = {};
    const nextHasStock = args.nextTotalStock > 0;
    const wasAutoDiscontinued =
      !args.currentIsActive &&
      Boolean(args.currentDiscontinueAt) &&
      args.previousTotalStock <= 0;

    if (args.explicitIsActive === false || !args.nextCustomOrderEnabled) {
      nextData.customOrderOutOfStockTriggeredAt = null;
      nextData.customOrderOutOfStockReminderSentAt = null;
      nextData.customOrderOutOfStockDiscontinueAt = null;
      return nextData;
    }

    if (nextHasStock) {
      nextData.customOrderOutOfStockTriggeredAt = null;
      nextData.customOrderOutOfStockReminderSentAt = null;
      nextData.customOrderOutOfStockDiscontinueAt = null;
      if (wasAutoDiscontinued && args.explicitIsActive === undefined) {
        nextData.isActive = true;
      }
      return nextData;
    }

    const triggeredAt = args.currentTriggeredAt ?? new Date();
    nextData.customOrderOutOfStockTriggeredAt = triggeredAt;
    nextData.customOrderOutOfStockDiscontinueAt =
      args.currentDiscontinueAt ??
      this.computeCustomOrderOutOfStockDiscontinueAt(triggeredAt);

    if (!args.currentTriggeredAt) {
      nextData.customOrderOutOfStockReminderSentAt = null;
    }

    return nextData;
  }

  private buildOutOfStockCustomOrderReminderMessage(product: {
    id: string;
    name?: string | null;
    customOrderOutOfStockDiscontinueAt?: Date | null;
  }): string {
    const name =
      String(product.name || 'Your product').trim() || 'Your product';
    const deadline = product.customOrderOutOfStockDiscontinueAt;
    if (!deadline) {
      return `${name} is out of stock and shoppers are still bagging it as a custom-order item. Restock it to keep it strong in the market.`;
    }

    const msRemaining = deadline.getTime() - Date.now();
    const daysRemaining = Math.max(
      0,
      Math.ceil(msRemaining / (24 * 60 * 60 * 1000)),
    );

    if (daysRemaining <= 1) {
      return `${name} is still out of stock. Restock it within 24 hours or it will be discontinued from the market.`;
    }

    return `${name} is still out of stock. Restock it within ${daysRemaining} days or it will be discontinued from the market.`;
  }

  private async notifyBrandOfOutOfStockCustomOrder(
    ownerId: string,
    product: {
      id: string;
      name?: string | null;
      customOrderOutOfStockDiscontinueAt?: Date | null;
    },
    message?: string,
  ): Promise<void> {
    if (!this.notifications) {
      return;
    }

    const event = this.outOfStockCustomOrderEvent(ownerId, product, message);
    await this.notifications.create(event.recipientId, event.type, event.opts);
  }

  private outOfStockCustomOrderEvent(
    ownerId: string,
    product: {
      id: string;
      name?: string | null;
      customOrderOutOfStockDiscontinueAt?: Date | null;
    },
    message?: string,
  ): NotificationEvent {
    const resolvedMessage =
      typeof message === 'string' && message.trim().length > 0
        ? message.trim()
        : this.buildOutOfStockCustomOrderReminderMessage(product);

    return {
      recipientId: ownerId,
      type: NotificationType.ADMIN_ACTION,
      opts: {
        payload: {
          action: 'PRODUCT_OUT_OF_STOCK_CUSTOM_ORDER',
          productId: product.id,
          productName: product.name,
          targetUrl: `/studio/products/${product.id}`,
          message: resolvedMessage,
        },
        target: {
          type: 'PRODUCT',
          id: product.id,
          preview: product.name ?? undefined,
        },
        dedupeMs: 6 * 60 * 60 * 1000,
      },
    };
  }

  private async triggerOutOfStockCustomOrderLifecycle(args: {
    tx: Prisma.TransactionClient;
    productId: string;
    ownerId: string;
    productName: string;
    currentTriggeredAt?: Date | null;
    currentDiscontinueAt?: Date | null;
  }): Promise<void> {
    if (args.currentTriggeredAt && args.currentDiscontinueAt) {
      return;
    }

    const triggeredAt = args.currentTriggeredAt ?? new Date();
    const discontinueAt =
      args.currentDiscontinueAt ??
      this.computeCustomOrderOutOfStockDiscontinueAt(triggeredAt);

    await args.tx.product.update({
      where: { id: args.productId },
      data: {
        customOrderOutOfStockTriggeredAt: triggeredAt,
        customOrderOutOfStockReminderSentAt: triggeredAt,
        customOrderOutOfStockDiscontinueAt: discontinueAt,
      },
    });

    await this.notifyBrandOfOutOfStockCustomOrder(
      args.ownerId,
      {
        id: args.productId,
        name: args.productName,
        customOrderOutOfStockDiscontinueAt: discontinueAt,
      },
      `${args.productName} is out of stock, but shoppers can still bag it as a custom-order item. Restock it within 7 days or it will be discontinued from the market.`,
    );
  }

  private computeVariantDerived(
    variants: Array<
      | null
      | undefined
      | {
          size?: string;
          color?: string;
          sku?: string;
          price?: number;
          stock?: number;
          colorHex?: string;
        }
    >,
    options?: {
      strictValidation?: boolean;
    },
  ) {
    const strictValidation = options?.strictValidation !== false;
    const normalized: Array<{
      size: string | null;
      color: string | null;
      sku: string | null;
      price: Prisma.Decimal | null;
      stock: number;
      colorHex: string | null;
    }> = [];

    const seen = new Set<string>();
    const sizesSet = new Set<string>();
    const colorsSet = new Set<string>();
    const sizeStock: Record<string, number> = {};
    const colorHexCodes: Record<string, string> = {};
    let totalStock = 0;

    for (const v of variants) {
      if (!v) continue;
      const size = strictValidation
        ? this.normalizeRequiredVariantSize(v.size)
        : this.normalizeVariantDimension(v.size);
      if (strictValidation && !size) {
        throw new BadRequestException(
          `Each variant must include a supported size: ${PRODUCT_VARIANT_SIZE_VALUES.join(', ')}`,
        );
      }
      const color = this.normalizeVariantDimension(v.color);
      const key = `${size ?? ''}::${color ?? ''}`;
      if (strictValidation && seen.has(key)) {
        throw new BadRequestException(
          `Duplicate variant detected for size="${size ?? ''}" color="${color ?? ''}"`,
        );
      }
      seen.add(key);

      const stock = Math.max(0, Number(v.stock ?? 0) || 0);
      totalStock += stock;

      if (size) {
        sizesSet.add(size);
        sizeStock[size] = (sizeStock[size] ?? 0) + stock;
      }
      if (color) {
        colorsSet.add(color);
        if (v.colorHex && typeof v.colorHex === 'string') {
          const hex = v.colorHex.trim().slice(0, 16);
          if (hex) colorHexCodes[color] = hex;
        }
      }

      const sku = (v.sku || '').trim().slice(0, 100) || null;
      const price =
        v.price === undefined || v.price === null
          ? null
          : new Prisma.Decimal(Number(v.price));

      normalized.push({
        size,
        color,
        sku,
        price,
        stock,
        colorHex: (v.colorHex || '').trim().slice(0, 16) || null,
      });
    }

    const sizes = Array.from(sizesSet);
    const colors = Array.from(colorsSet);

    return {
      variants: normalized,
      sizes,
      colors,
      sizeStock: Object.keys(sizeStock).length > 0 ? sizeStock : null,
      colorHexCodes:
        Object.keys(colorHexCodes).length > 0 ? colorHexCodes : null,
      totalStock,
    };
  }

  private generateSlug(name: string): string {
    const base = this.normalizeSlugBase(name);
    const suffix = Math.random().toString(36).slice(2, 8);
    return `${base}-${suffix}`;
  }

  private normalizeSlugBase(name: string): string {
    const base = (name || '')
      .toLowerCase()
      .trim()
      .replace(/[^\w\s-]/g, '')
      .replace(/\s+/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 72);
    return base.length > 0 ? base : 'untitled-product';
  }

  private async ensureUniqueProductSlug(
    tx: Prisma.TransactionClient,
    name: string,
  ): Promise<string> {
    const base = this.normalizeSlugBase(name);
    const existing = await tx.product.findMany({
      where: {
        slug: {
          startsWith: base,
        },
      },
      select: { slug: true },
    });

    const existingSlugs = new Set(existing.map((entry) => entry.slug));
    if (!existingSlugs.has(base)) {
      return base;
    }

    let suffix = 2;
    let candidate = `${base}-${suffix}`;
    while (existingSlugs.has(candidate)) {
      suffix += 1;
      candidate = `${base}-${suffix}`;
    }
    return candidate;
  }

  private buildTagSet(tags: Array<string | null | undefined>): string[] {
    return sanitizeTags(
      tags.map((tag) => String(tag ?? '')),
      30,
    );
  }

  private async getSystemTags(): Promise<string[]> {
    const now = Date.now();
    if (this.systemTagsCache && this.systemTagsCache.expiresAt > now) {
      return this.systemTagsCache.tags;
    }

    if (this.systemTagsCache && this.systemTagsCache.expiresAt <= now) {
      void this.refreshSystemTags();
      return this.systemTagsCache.tags;
    }

    return this.refreshSystemTags();
  }

  private async refreshSystemTags(): Promise<string[]> {
    if (this.systemTagsRefresh) return this.systemTagsRefresh;
    this.systemTagsRefresh = (async () => {
      console.warn(
        'SystemTags cache refresh attempted but systemTag table not available',
      );
      const normalized: string[] = [];
      this.systemTagsCache = {
        tags: normalized,
        expiresAt: Date.now() + this.systemTagsTtlMs,
      };
      return normalized;
    })().finally(() => {
      this.systemTagsRefresh = null;
    });
    return this.systemTagsRefresh;
  }

  private async getActiveCategories() {
    return this.prisma.collectionCategory.findMany({
      where: { isActive: true },
      orderBy: [{ order: 'asc' }, { createdAt: 'asc' }],
      select: { id: true, slug: true, name: true },
    });
  }

  private async ensureDefaultStoreCollection(
    tx: Prisma.TransactionClient,
    ownerId: string,
  ) {
    const existingDefault = await tx.storeCollection.findFirst({
      where: {
        ownerId,
        isSystemGenerated: true,
        deletedAt: null,
      },
      orderBy: { updatedAt: 'desc' },
      select: { id: true },
    });

    if (existingDefault?.id) return existingDefault.id;

    await lockForTransaction(tx, `default-store-collection-${ownerId}`);
    const concurrentDefault = await tx.storeCollection.findFirst({
      where: {
        ownerId,
        isSystemGenerated: true,
        deletedAt: null,
      },
      orderBy: { updatedAt: 'desc' },
      select: { id: true },
    });
    if (concurrentDefault?.id) return concurrentDefault.id;

    const createdDefault = await tx.storeCollection.create({
      data: {
        id: uuidv4(),
        ownerId,
        title: 'Store Products',
        description: 'System bucket for standalone products.',
        status: 'PUBLISHED',
        visibility: 'PRIVATE',
        type: 'EVERYBODY',
        isAvailableInStore: true,
        isSystemGenerated: true,
      },
      select: { id: true },
    });

    return createdDefault.id;
  }

  private async assertNonpublicProductCanJoinCollection(
    tx: Prisma.TransactionClient,
    collectionId: string,
    productStatus: CollectionStatus,
    productIsActive: boolean,
  ) {
    if (productStatus === CollectionStatus.PUBLISHED && productIsActive) return;
    const collection = await tx.storeCollection.findUnique({
      where: { id: collectionId },
      select: { status: true, isSystemGenerated: true, deletedAt: true },
    });
    if (!collection || collection.deletedAt) throw new NotFoundException('Collection not found');
    if (!collection.isSystemGenerated && collection.status === CollectionStatus.PUBLISHED)
      throw storeCollectionPublicationConflict(productStatus === CollectionStatus.IN_REVIEW);
  }

  private async assertCollectionCapacity(
    tx: Prisma.TransactionClient,
    collectionId: string,
    maxProducts?: number,
  ) {
    const limit =
      typeof maxProducts === 'number'
        ? maxProducts
        : this.maxProductsPerCollection;
    const count = await tx.storeCollectionProduct.count({
      where: {
        collectionId,
        product: {
          isActive: true,
          deletedAt: null,
          archivedAt: null,
        },
      },
    });
    if (count >= limit) {
      throw new BadRequestException(
        `Collections can contain maximum ${limit} products.`,
      );
    }
  }

  private async assertNewCollectionMembershipCapacity(
    tx: Prisma.TransactionClient,
    collectionId: string,
    hasLink: boolean,
  ) {
    if (hasLink) return;
    const collection = await tx.storeCollection.findUnique({
      where: { id: collectionId },
      select: { isSystemGenerated: true, deletedAt: true },
    });
    if (!collection || collection.deletedAt) throw new NotFoundException('Collection not found');
    if (collection.isSystemGenerated) return;

    const count = await tx.storeCollectionProduct.count({
      where: { collectionId, product: { deletedAt: null } },
    });
    if (count >= this.maxProductsPerCollection) {
      throw new BadRequestException(
        `Collections can contain maximum ${this.maxProductsPerCollection} products.`,
      );
    }
  }

  private canonicalStoreName(user: unknown, brand?: { name: string } | null) {
    return (brand?.name || '').trim();
  }

  private canonicalStoreSlug(user: { username: string }) {
    return (user.username || '').trim();
  }

  private isProductPublished(product: {
    isActive?: boolean | null;
    publicationStatus?: CollectionStatus | string | null;
    publishAt?: Date | null;
    archivedAt?: Date | null;
    deletedAt?: Date | null;
  }) {
    if (!product?.isActive) return false;
    if (
      product.publicationStatus &&
      product.publicationStatus !== CollectionStatus.PUBLISHED
    ) {
      return false;
    }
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
    if (!this.isProductPublished(product)) return [];
    const source =
      fallbackTags ?? (Array.isArray(product.tags) ? product.tags : []);
    return this.buildTagSet(source);
  }

  private areTagsEqual(a: string[], b: string[]): boolean {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (a[i] !== b[i]) return false;
    }
    return true;
  }

  private getIndexedBrandTags(
    brand: {
      isStoreOpen?: boolean | null;
      tags?: Array<string | null | undefined> | null;
    },
    fallbackTags?: Array<string | null | undefined>,
  ): string[] {
    if (!brand.isStoreOpen) return [];
    const source =
      fallbackTags ?? (Array.isArray(brand.tags) ? brand.tags : []);
    return this.buildTagSet(source);
  }

  private async dispatchDueBrandLaunches() {
    if (!this.notifications) return;
    try {
      await dispatchFollowedBrandLaunches(this.prisma, this.notifications);
    } catch (error) {
      this.logger.warn('Followed-brand launch handoff deferred to scheduled retry', error);
    }
  }

  private expiredProductDraftWhere(): Prisma.ProductWhereInput {
    const cutoff = new Date(Date.now() - 90 * 86400000);
    return {
      isActive: false,
      publicationStatus: CollectionStatus.DRAFT,
      archivedAt: null,
      deletedAt: null,
      createdAt: { lt: cutoff },
      // A historical listing restored to Draft must not disappear immediately
      // merely because its original creation date predates the draft window.
      // Preserve the existing creation-based lifetime of never-published drafts.
      OR: [
        { firstPublishedAt: null, publishNotifiedAt: null },
        { updatedAt: { lt: cutoff } },
      ],
    };
  }

  @Cron(CronExpression.EVERY_5_MINUTES)
  async cleanupExpiredProductDrafts() {
    const expired = this.expiredProductDraftWhere();
    const drafts = await this.prisma.product.findMany({
      where: expired,
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: { id: true },
      take: 500,
    });
    if (drafts.length)
      await withSecurityWrite(this.prisma, async (tx) => tx.product.deleteMany({
        where: { AND: [expired, { id: { in: drafts.map((row) => row.id) } }] },
      }));
  }

  @Cron(CronExpression.EVERY_5_MINUTES)
  async handleScheduledProductPublishNotifications() {
    const now = new Date();
    await withSecurityWrite(this.prisma, async (tx) => tx.product.updateMany({
      where: {
        isActive: false,
        publicationStatus: CollectionStatus.PUBLISHED,
        deletedAt: null,
        archivedAt: null,
        publishAt: { lte: now },
      },
      data: { isActive: true },
    }));

    if (this.notifications) await dispatchFollowedBrandLaunches(this.prisma, this.notifications, now);
  }

  @Cron(CronExpression.EVERY_6_HOURS)
  async handleCustomOrderOutOfStockLifecycle() {
    const now = new Date();
    const reminderCutoff = new Date(
      now.getTime() - CUSTOM_ORDER_OUT_OF_STOCK_REMINDER_INTERVAL_MS,
    );

    const productsToDiscontinue = await loadStockLifecycleProducts(
      this.prisma,
      now,
      'DISCONTINUE',
      reminderCutoff,
    );

    const discontinuedEvents: NotificationEvent[] = [];
    for (const product of productsToDiscontinue) {
      const updated = await withSecurityWrite(this.prisma, async (tx) => tx.product.updateMany({
        where: {
          id: product.id,
          deletedAt: null,
          archivedAt: null,
          isActive: true,
          customOrderEnabled: true,
          totalStock: { lte: 0 },
          customOrderOutOfStockTriggeredAt: { not: null },
          customOrderOutOfStockDiscontinueAt: { lte: now },
        },
        data: { isActive: false },
      }));

      if (updated.count === 0 || !product.ownerId) {
        continue;
      }

      discontinuedEvents.push(
        this.outOfStockCustomOrderEvent(
          product.ownerId!,
          { id: product.id, name: product.name },
          `${product.name} stayed out of stock for 7 days while custom orders were still allowed, so it has been discontinued from the market.`,
        ),
      );
    }
    await this.sendProductLifecycleEvents(discontinuedEvents);

    const productsNeedingReminder = await loadStockLifecycleProducts(
      this.prisma,
      now,
      'REMIND',
      reminderCutoff,
    );

    const reminderEvents = productsNeedingReminder
      .filter((product) => product.ownerId)
      .map((product) =>
        this.outOfStockCustomOrderEvent(product.ownerId!, {
          id: product.id,
          name: product.name,
          customOrderOutOfStockDiscontinueAt:
            product.customOrderOutOfStockDiscontinueAt,
        }),
      );
    const reminderOutcomes =
      await this.sendProductLifecycleEvents(reminderEvents);
    const notifiedProductIds = reminderEvents
      .filter((_, index) => reminderOutcomes[index]?.status === 'fulfilled')
      .map((event) => event.opts!.payload!.productId as string);
    if (notifiedProductIds.length) {
      await withSecurityWrite(this.prisma, async (tx) => tx.product.updateMany({
        where: {
          id: { in: notifiedProductIds },
          deletedAt: null,
          archivedAt: null,
          isActive: true,
          customOrderEnabled: true,
          totalStock: { lte: 0 },
          customOrderOutOfStockTriggeredAt: { not: null },
          customOrderOutOfStockDiscontinueAt: { gt: now },
        },
        data: { customOrderOutOfStockReminderSentAt: now },
      }));
    }
  }

  private async sendProductLifecycleEvents(events: NotificationEvent[]) {
    if (!this.notifications || !events.length) return [];
    const outcomes = await this.notifications.createEvents(events);
    outcomes.forEach((outcome, index) => {
      if (outcome.status === 'rejected')
        this.logger.warn(
          `Product lifecycle notification failed for ${events[index].recipientId}: ${String(outcome.reason)}`,
        );
    });
    return outcomes;
  }
  async createProduct(brandOwnerId: string, dto: CreateProductDto) {
    const brand = await this.resolveCatalogBrandForActor(brandOwnerId);
    return this.createProductWithContext(brandOwnerId, dto, brand);
  }

  async prepareBulkProductCreation(actorUserId: string, collectionId: string) {
    const [brand] = await this.prisma.$queryRaw<
      Array<{ id: string; ownerId: string; currency: string | null; shippingRules?: Prisma.JsonValue }>
    >(Prisma.sql`
      SELECT b."_id" AS id, b."ownerId", b.currency, p."shippingRules" FROM "StoreCollection" c
      JOIN "Brand" b ON b."ownerId" = c."ownerId"
      LEFT JOIN "StorePolicy" p ON p."brandId" = b."_id"
      WHERE c."_id" = ${collectionId}::uuid AND c."deletedAt" IS NULL
    `);
    if (!brand)
      throw new NotFoundException('Store collection not found or deleted');
    if (this.brandAccessService) {
      await this.brandAccessService.assertCanManageCatalog(
        actorUserId,
        brand.id,
        BRAND_PERMISSIONS.CATALOG_WRITE,
      );
    } else if (brand.ownerId !== actorUserId) {
      throw new ForbiddenException('You cannot manage this brand catalog');
    }
    const reviewEvents: NotificationEvent[] = [];
    const publicationIds: string[] = [];
    const createProduct = async (
      dto: CreateProductDto,
      checkpoint: BulkImportCheckpoint,
    ) => {
      if (dto.collectionId !== collectionId)
        throw new BadRequestException('Import collection changed');
      return this.createProductWithContext(
        actorUserId,
        dto,
        brand,
        checkpoint,
        reviewEvents,
        publicationIds,
      );
    };
    return Object.assign(createProduct, {
      flushNotifications: async () => {
        if (
          publicationIds.length &&
          (this.notifications || this.notificationsQueue)
        ) {
          await this.dispatchDueBrandLaunches();
          publicationIds.length = 0;
        }
        await this.contentIntegrity?.flushContentSubmittedNotifications(
          reviewEvents,
        );
      },
    });
  }

  private async createProductWithContext(
    brandOwnerId: string,
    dto: CreateProductDto,
    brand: { id: string; ownerId: string; currency: string | null; policy?: { shippingRules: unknown } | null; shippingRules?: unknown },
    checkpoint?: BulkImportCheckpoint,
    reviewEvents?: NotificationEvent[],
    publicationIds?: string[],
  ) {
    validateProductCommercialInput(dto);
    if (dto.customOrderEnabled === true) assertStoreCustomOrderCapability(brand.policy?.shippingRules ?? brand.shippingRules);
    const brandOwnerUserId = brand.ownerId;

    if ((dto as any).sizingModeDeprecatedAliasUsed) {
      this.logger.warn(
        `Deprecated sizingMode 'RTW_PLUS_CUSTOM' used by store owner ${brandOwnerId}; auto-mapped to RTW_PLUS_FITTINGS`,
      );
    }

    const requestedCollectionId = (dto.collectionId || '').trim() || null;
    const requestedCategoryId = (dto.categoryId || '').trim() || null;
    const requestedCategoryTypeId = (dto.categoryTypeId || '').trim() || null;
    const requestedFilterValueIds = this.normalizeFilterValueIds(
      dto.filterValueIds,
    );
    const nextIsActive = dto.isActive ?? true;

    if (requestedCollectionId && !checkpoint) {
      const collection = await this.prisma.storeCollection.findFirst({
        where: { id: requestedCollectionId, ownerId: brandOwnerUserId },
        select: { id: true, deletedAt: true },
      });

      if (!collection) {
        throw new NotFoundException(
          'Collection not found or does not belong to you',
        );
      }
      if (collection.deletedAt) {
        throw new BadRequestException('Collection has been deleted');
      }
    }

    const resolvedPrice = dto.price ?? 0;
    if (dto.salePrice !== undefined && dto.salePrice !== null) {
      if (dto.salePrice > resolvedPrice) {
        throw new BadRequestException('salePrice cannot be greater than price');
      }
    }
    if (dto.costPerItem !== undefined && dto.costPerItem !== null) {
      if (dto.costPerItem > resolvedPrice) {
        throw new BadRequestException(
          'costPerItem cannot be greater than price (negative margin)',
        );
      }
    }

    const derivedFromVariants = Array.isArray((dto as any).variants)
      ? this.computeVariantDerived((dto as any).variants, {
          strictValidation: nextIsActive,
        })
      : null;
    if (nextIsActive) {
      this.assertProductVariantRequirements(
        derivedFromVariants?.variants ?? [],
        {
          requireInStockVariant: true,
          messagePrefix: 'A product',
        },
      );
    }

    const currency = assertCatalogueCurrency(dto.currency ?? brand.currency);

    const structuredProductMedia =
      this.contentIntegrity &&
      (Array.isArray((dto as any).media) || nextIsActive)
        ? await this.contentIntegrity.validateProductMediaInputs({
            actorUserId: brandOwnerId,
            ownerUserId: brandOwnerUserId,
            entries: (dto as any).media,
            requireComplete: nextIsActive,
          })
        : [];
    if (
      nextIsActive &&
      structuredProductMedia.length === 0 &&
      Array.isArray(dto.images) &&
      dto.images.length > 0
    ) {
      this.contentIntegrity?.emitIntegrityAlert(
        'product_publish_raw_url_media_attempt',
        {
          actorId: brandOwnerId,
          brandId: brand.id,
          entityType: 'Product',
        },
      );
      throw new BadRequestException(
        'Publishing requires structured product media slots. Raw image URLs can only be kept on drafts for compatibility.',
      );
    }

    const normalizedImages = structuredProductMedia.length
      ? structuredProductMedia.map((media) => media.url)
      : Array.isArray(dto.images)
        ? dto.images.filter(Boolean)
        : [];
    await assertCommittedProductAttachmentReferences(this.prisma, [...normalizedImages, dto.thumbnail], [brandOwnerId,brandOwnerUserId]);
    if (normalizedImages.length > this.maxProductMediaCount) {
      throw new BadRequestException(
        `You can upload up to ${this.maxProductMediaCount} images`,
      );
    }
    let resolvedThumbnail: string | null = dto.thumbnail ?? null;
    if (normalizedImages.length > 0) {
      resolvedThumbnail = resolvedThumbnail || normalizedImages[0];
    } else {
      resolvedThumbnail = null;
    }

    const publicationDecision = nextIsActive
      ? await (this.contentIntegrity?.resolvePublicationDecision(brand.id) ??
          Promise.resolve({
            publicationStatus: CollectionStatus.PUBLISHED,
            isActive: true,
            reviewMode: null,
            requiresPreReview: false,
          }))
      : {
          publicationStatus: CollectionStatus.DRAFT,
          isActive: false,
          reviewMode: null,
          requiresPreReview: false,
        };
    const createIsActive = nextIsActive && publicationDecision.isActive;

    const resolvedName = (dto.name || 'Untitled Product').trim();
    const resolvedTags = this.buildTagSet(dto.tags || []);
    if (!checkpoint && resolvedTags.length) {
      await this.tagIndex?.registerPendingCreatorTags(resolvedTags, brandOwnerId, 30);
    }
    let validatedProductFilterValueIds = requestedFilterValueIds;
    if (nextIsActive) {
      validatedProductFilterValueIds =
        await this.assertProductStructuredFiltersForPublish(
          null,
          requestedFilterValueIds,
        );
    }
    const nextCustomOrderEnabled = dto.customOrderEnabled === true;
    const initialTotalStock =
      derivedFromVariants?.totalStock ?? (dto.totalStock || 0);
    const initialOutOfStockTriggeredAt =
      createIsActive && nextCustomOrderEnabled && initialTotalStock <= 0
        ? new Date()
        : null;
    const initialOutOfStockDiscontinueAt = initialOutOfStockTriggeredAt
      ? this.computeCustomOrderOutOfStockDiscontinueAt(
          initialOutOfStockTriggeredAt,
        )
      : null;
    let contentSubmissionId: string | null = null;

    const product = await retryProductCreation((attempt) =>
      withSecurityTransaction(
        this.prisma, async (tx) => {
          contentSubmissionId = null;
          if (checkpoint) {
            const saved = await lockBulkImportCheckpoint(tx, checkpoint);
            if (
              saved.collectionId !== requestedCollectionId ||
              saved.ownerId !== brandOwnerId
            )
              throw new ForbiddenException(
                'Import checkpoint does not match this actor and collection',
              );
            if (saved.productCreatedAt && !saved.createdProductId)
              throw new ConflictException(
                'Imported product was removed; it will not be recreated',
              );
            if (saved.createdProductId) {
              const existing = await loadBulkImportProduct(
                tx,
                saved.createdProductId,
              );
              if (
                !existing ||
                existing.brandId !== brand.id ||
                existing.deletedAt ||
                existing.archivedAt
              )
                throw new ConflictException(
                  'Imported product is unavailable; it will not be recreated',
                );
              contentSubmissionId = existing.latestSubmissionId;
              return existing;
            }
            if (resolvedTags.length) {
              await this.tagIndex?.registerPendingCreatorTags(resolvedTags, brandOwnerId, 30, tx);
            }
          }
          const slug =
            attempt > 0
              ? `${this.normalizeSlugBase(resolvedName)}-${uuidv4()}`
              : checkpoint
                ? await loadBulkProductSlug(
                    tx,
                    this.normalizeSlugBase(resolvedName),
                  )
                : await this.ensureUniqueProductSlug(tx, resolvedName);
          let collectionId = requestedCollectionId;

          if (!collectionId) {
            collectionId = await this.ensureDefaultStoreCollection(
              tx,
              brandOwnerUserId,
            );
          }

          let bulkTaxonomy: BulkProductTaxonomy | undefined;
          if (checkpoint) {
            await this.lockCollectionForUpdate(tx, collectionId);
            bulkTaxonomy = await loadBulkProductTaxonomy(
              tx,
              collectionId,
              requestedCategoryId,
              requestedCategoryTypeId,
            );
            if (
              !bulkTaxonomy.collectionId ||
              bulkTaxonomy.deletedAt ||
              bulkTaxonomy.ownerId !== brandOwnerUserId
            ) {
              throw new ConflictException(
                'Store collection changed or was deleted during import',
              );
            }
          } else {
            await this.assertCategoryTypeForCollection(
              tx,
              collectionId,
              requestedCategoryTypeId,
            );
          }
          await this.assertProductTaxonomy(
            tx,
            requestedCategoryId,
            requestedCategoryTypeId,
            bulkTaxonomy,
          );
          if (nextIsActive) {
            await this.assertProductPublishReady(
              tx,
              {
                name: resolvedName,
                description: dto.description,
                categoryId: requestedCategoryId,
                categoryTypeId: requestedCategoryTypeId,
                gender: dto.gender || 'EVERYBODY',
                tags: resolvedTags,
                price: resolvedPrice,
                images: normalizedImages,
                thumbnail: resolvedThumbnail,
                variants: derivedFromVariants?.variants ?? [],
                totalStock:
                  derivedFromVariants?.totalStock ?? (dto.totalStock || 0),
                trackInventory: dto.trackInventory ?? true,
                customOrderEnabled: nextCustomOrderEnabled,
              },
              bulkTaxonomy,
            );
          }

          if (!checkpoint) await this.lockCollectionForUpdate(tx, collectionId);
          if (requestedCollectionId) {
            await this.assertNonpublicProductCanJoinCollection(
              tx, collectionId, publicationDecision.publicationStatus, createIsActive,
            );
          }
          if (nextIsActive) {
            await this.assertCollectionCapacity(tx, collectionId);
          }
          const orderIndex = await tx.storeCollectionProduct.count({
            where: { collectionId },
          });

          const created = await tx.product.create({
            data: {
              id: uuidv4(),
              collectionId,
              categoryId: requestedCategoryId,
              categoryTypeId: requestedCategoryTypeId,
              brandId: brand.id,
              name: resolvedName,
              slug,
              description: dto.description,
              currency,
              standardCheckoutEnabled: dto.standardCheckoutEnabled !== false,
              customOrderEnabled: nextCustomOrderEnabled,
              price: new Prisma.Decimal(resolvedPrice),
              salePrice: dto.salePrice
                ? new Prisma.Decimal(dto.salePrice)
                : null,
              saleStartAt: dto.saleStartAt ? new Date(dto.saleStartAt) : null,
              saleEndAt: dto.saleEndAt ? new Date(dto.saleEndAt) : null,
              sku: dto.sku || null,
              weight: dto.weight ? new Prisma.Decimal(dto.weight) : null,
              weightUnit: dto.weightUnit || 'kg',
              materials: dto.materials || null,
              careInstructions: dto.careInstructions || null,
              costPerItem: dto.costPerItem
                ? new Prisma.Decimal(dto.costPerItem)
                : null,
              sizes: derivedFromVariants?.sizes ?? dto.sizes ?? [],
              sizeStock:
                derivedFromVariants?.sizeStock ?? dto.sizeStock ?? null,
              sizingMode: this.normalizeSizingMode(dto.sizingMode),
              rtwSizeSystem: dto.rtwSizeSystem || null,
              rtwSizeType: dto.rtwSizeType || null,
              rtwLinkedToInventory: dto.rtwLinkedToInventory ?? false,
              customGender: dto.customGender || null,
              customMeasurementKeys: this.normalizeRequiredMeasurementKeys(
                dto.customMeasurementKeys,
              ),
              customFreeformPointIds: this.normalizeRequiredMeasurementKeys(
                dto.customFreeformPointIds,
              ),
              fitPreference: dto.fitPreference || null,
              targetAgeGroup: dto.targetAgeGroup || 'ADULT',
              colors: derivedFromVariants?.colors ?? dto.colors ?? [],
              colorImages: dto.colorImages || null,
              colorHexCodes:
                derivedFromVariants?.colorHexCodes ?? dto.colorHexCodes ?? null,
              images: normalizedImages,
              thumbnail: resolvedThumbnail,
              totalStock: initialTotalStock,
              lowStockThreshold: dto.lowStockThreshold ?? 5,
              trackInventory: dto.trackInventory ?? true,
              allowBackorders: dto.allowBackorders ?? false,
              customOrderOutOfStockTriggeredAt: initialOutOfStockTriggeredAt,
              customOrderOutOfStockReminderSentAt: null,
              customOrderOutOfStockDiscontinueAt:
                initialOutOfStockDiscontinueAt,
              tags: resolvedTags,
              gender: dto.gender || 'EVERYBODY',
              isActive: createIsActive,
              publicationStatus: publicationDecision.publicationStatus,
              isPhysicalProduct: dto.isPhysicalProduct ?? true,
              customsRegion: dto.customsRegion || null,
              returnsEligible: dto.returnsEligible ?? true,
              metaTitle: dto.metaTitle || null,
              metaDescription: dto.metaDescription || null,
              publishAt: dto.publishAt ? new Date(dto.publishAt) : null,
            },
          });

          if (this.contentIntegrity && structuredProductMedia.length > 0) {
            await this.contentIntegrity.replaceProductMedia(tx, {
              productId: created.id,
              brandId: brand.id,
              actorUserId: brandOwnerId,
              media: structuredProductMedia,
            });
          }

          await tx.storeCollectionProduct.create({
            data: {
              id: uuidv4(),
              collectionId,
              productId: created.id,
              orderIndex,
              isPrimary: true,
            },
          });

          if (derivedFromVariants && derivedFromVariants.variants.length > 0) {
            await tx.productVariant.createMany({
              data: derivedFromVariants.variants.map((v) => ({
                id: uuidv4(),
                productId: created.id,
                size: v.size,
                color: v.color,
                sku: v.sku,
                price: v.price,
                stock: v.stock,
                colorHex: v.colorHex,
              })),
            });
          }

          if (this.categoriesService && (Array.isArray(dto.filterValueIds) || nextIsActive)) {
            await this.categoriesService.setEntityFilters(
              'PRODUCT', created.id, validatedProductFilterValueIds, tx,
            );
          }

          if (
            nextIsActive &&
            publicationDecision.requiresPreReview &&
            this.contentIntegrity
          ) {
            const submission = await this.contentIntegrity.createSubmission(
              tx,
              {
                entityType: ContentEntityType.PRODUCT,
                productId: created.id,
                brandId: brand.id,
                submittedById: brandOwnerId,
                previousStatus: CollectionStatus.DRAFT,
              },
            );
            contentSubmissionId = submission.id;
          }

          if (checkpoint) {
            await tx.collectionBulkUploadRow.update({
              where: { id: checkpoint.rowId },
              data: {
                createdProductId: created.id,
                productCreatedAt: created.createdAt,
                status: 'PROCESSING',
                errorMessage: null,
              },
            });
            return {
              ...created,
              collections: [{ collectionId, orderIndex }],
            };
          }

          return tx.product.findUnique({
            where: { id: created.id },
            include: {
              collections: { select: { collectionId: true, orderIndex: true } },
              brand: {
                select: { id: true, name: true, logo: true, currency: true },
              },
              variants: true,
            },
          });
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
      ),
    );

    if (!product) {
      throw new NotFoundException('Product not found');
    }

    const indexedTags = this.getIndexedProductTags(
      product,
      checkpoint ? product.tags : resolvedTags,
    );
    if (this.systemTags && indexedTags.length > 0) {
      await this.systemTags.upsertTags(indexedTags);
      this.systemTagsCache = null;
    }
    if (this.tagIndex && indexedTags.length > 0) {
      await this.tagIndex.syncEntityTags(
        TAG_ENTITY_TYPE.PRODUCT,
        product.id,
        [],
        indexedTags,
        { maxCount: 30 },
      );
    }

    const collectionIds = Array.isArray(product.collections)
      ? product.collections.map((c: any) => c.collectionId)
      : [];
    await this.recalculateCollectionPriceRanges(collectionIds);

    if (this.isProductPublished(product)) {
      if (publicationIds) publicationIds.push(product.id);
      else await this.dispatchDueBrandLaunches();
    }

    if (contentSubmissionId && this.contentIntegrity) {
      await this.contentIntegrity.notifyContentSubmitted(
        brandOwnerUserId,
        {
          submissionId: contentSubmissionId,
          entityType: ContentEntityType.PRODUCT,
          productId: product.id,
          productName: product.name,
          message: 'Your product was submitted for review.',
        },
        reviewEvents,
      );
    }

    if (checkpoint) return { id: product.id };
    const response = await this.attachProductMedia(product, {
      includeOwnerFinancials: true,
    });
    return {
      ...response,
      publicationStatus: product.publicationStatus,
      reviewMode: publicationDecision.reviewMode,
      submissionId: contentSubmissionId,
    };
  }

  async acknowledgeContentMediaPolicy(
    actorUserId: string,
    dto?: LegalActionDto | null,
    req?: Request | null,
  ) {
    if (!this.contentIntegrity) {
      throw new InternalServerErrorException(
        'Content integrity service is unavailable',
      );
    }
    return this.contentIntegrity.acknowledgeBrandContentPolicy(
      actorUserId,
      dto?.legalAcceptances,
      req,
      {
        locale: dto?.locale,
        appVersion: dto?.appVersion,
      },
    );
  }

  async submitProductForReview(actorUserId: string, productId: string) {
    await this.assertBrandOwnsProduct(
      actorUserId,
      productId,
      BRAND_PERMISSIONS.CATALOG_WRITE,
    );
    const product = await this.prisma.product.findFirst({
      where: { id: productId, deletedAt: null },
      include: { brand: { include: { policy: { select: { shippingRules: true } } } }, variants: true },
    });
    if (!product) {
      throw new NotFoundException('Product not found');
    }

    if (product.customOrderEnabled === true) assertStoreCustomOrderCapability(product.brand.policy?.shippingRules);

    const decision = await (this.contentIntegrity?.resolvePublicationDecision(
      product.brandId,
    ) ??
      Promise.resolve({
        publicationStatus: CollectionStatus.PUBLISHED,
        isActive: true,
        reviewMode: null,
        requiresPreReview: false,
      }));

    let submissionId: string | null = null;
    const updated = await withSecurityTransaction(this.prisma, async (tx) => {
      await lockContentReviewTarget(tx, { productId });
      await this.assertProductRepublishUnlocked(productId, tx);
      const mediaValidation = this.contentIntegrity
        ? await this.contentIntegrity.assertProductHasPublishableMedia(
            tx,
            productId,
          )
        : {
            urls: Array.isArray(product.images) ? product.images : [],
            thumbnail: product.thumbnail ?? null,
          };

      await this.assertProductPublishReady(tx, {
        name: product.name,
        description: product.description,
        categoryId: product.categoryId,
        categoryTypeId: product.categoryTypeId,
        gender: product.gender ?? 'EVERYBODY',
        tags: Array.isArray(product.tags) ? product.tags : [],
        price: Number(product.price || 0),
        images: mediaValidation.urls,
        thumbnail: mediaValidation.thumbnail,
        variants: Array.isArray((product as any).variants)
          ? (product as any).variants
          : [],
        totalStock: product.totalStock,
        trackInventory: product.trackInventory,
        customOrderEnabled: product.customOrderEnabled,
      });

      const updatedProduct = await tx.product.update({
        where: { id: productId },
        data: {
          isActive: decision.isActive,
          publicationStatus: decision.publicationStatus,
          images: mediaValidation.urls,
          thumbnail: mediaValidation.thumbnail,
        } as any,
        include: {
          collections: { select: { collectionId: true, orderIndex: true } },
          brand: {
            select: { id: true, name: true, logo: true, currency: true },
          },
          variants: true,
        },
      });

      if (decision.requiresPreReview && this.contentIntegrity) {
        const submission = await this.contentIntegrity.createSubmission(tx, {
          entityType: ContentEntityType.PRODUCT,
          productId,
          brandId: product.brandId,
          submittedById: actorUserId,
          previousStatus:
            ((product as any).publicationStatus as CollectionStatus) ??
            (product.isActive
              ? CollectionStatus.PUBLISHED
              : CollectionStatus.DRAFT),
        });
        submissionId = submission.id;
      }

      return updatedProduct;
    });

    if (submissionId && this.contentIntegrity) {
      await this.contentIntegrity.notifyContentSubmitted(
        product.brand.ownerId,
        {
          submissionId,
          entityType: ContentEntityType.PRODUCT,
          productId,
          message: 'Your product was submitted for review.',
        },
      );
    }

    const response = await this.attachProductMedia(updated, {
      includeOwnerFinancials: true,
    });
    return {
      ...response,
      publicationStatus: updated.publicationStatus,
      reviewMode: decision.reviewMode,
      submissionId,
    };
  }

  async updateProduct(
    brandOwnerId: string,
    productId: string,
    dto: UpdateProductDto,
  ) {
    const product = await this.prisma.product.findFirst({
      where: { id: productId, deletedAt: null },
      include: PRODUCT_UPDATE_INCLUDE,
    });

    if (!product) {
      throw new NotFoundException('Product not found');
    }

    await this.assertCanManageBrandCatalog(
      brandOwnerId,
      product.brandId,
      product.brand.ownerId,
      BRAND_PERMISSIONS.CATALOG_WRITE,
      'You can only update your own products',
    );

    return this.updateProductWithContext(brandOwnerId, product, dto);
  }

  private async updateProductWithContext(
    brandOwnerId: string,
    product: ProductUpdateContext,
    dto: UpdateProductDto,
    requireUnarchived = false,
    includeResponseMedia = true,
  ) {
    validateProductCommercialInput(dto);
    const productId = product.id;
    if ((dto as any).sizingModeDeprecatedAliasUsed) {
      this.logger.warn(
        `Deprecated sizingMode 'RTW_PLUS_CUSTOM' used by store owner ${brandOwnerId}; auto-mapped to RTW_PLUS_FITTINGS`,
      );
    }

    if (dto.isActive === true) {
      await this.assertProductRepublishUnlocked(productId);
    }

    const wasPublished = this.isProductPublished(product);
    const previousTags = Array.isArray(product.tags) ? product.tags : [];

    let resolvedCollectionId: string | null | undefined = undefined;
    if (dto.collectionId !== undefined) {
      const requestedCollectionId = (dto.collectionId || '').trim();
      if (requestedCollectionId) {
        const collection = await this.prisma.storeCollection.findFirst({
          where: { id: requestedCollectionId, ownerId: product.brand.ownerId },
          select: { id: true },
        });

        if (!collection) {
          throw new NotFoundException(
            'Collection not found or does not belong to you',
          );
        }

        resolvedCollectionId = requestedCollectionId;
      } else {
        resolvedCollectionId = null;
      }
    }

    let resolvedCategoryTypeId: string | null | undefined = undefined;
    if (dto.categoryTypeId !== undefined) {
      const requestedCategoryTypeId = (dto.categoryTypeId || '').trim();
      resolvedCategoryTypeId = requestedCategoryTypeId || null;
    }

    let resolvedCategoryId: string | null | undefined = undefined;
    if (dto.categoryId !== undefined) {
      const requestedCategoryId = (dto.categoryId || '').trim();
      resolvedCategoryId = requestedCategoryId || null;
    }

    const price = dto.price === undefined ? Number(product.price) : dto.price;
    const salePrice = dto.salePrice === undefined ? Number(product.salePrice) : dto.salePrice;
    const costPerItem = dto.costPerItem === undefined ? Number(product.costPerItem) : dto.costPerItem;
    if ((dto.price !== undefined || dto.salePrice !== undefined) && salePrice != null && salePrice > price) {
      throw new BadRequestException('salePrice cannot be greater than price');
    }
    if ((dto.price !== undefined || dto.costPerItem !== undefined) && costPerItem != null && costPerItem > price) {
      throw new BadRequestException('costPerItem cannot be greater than price (negative margin)');
    }

    const finalIsActive =
      dto.isActive !== undefined ? dto.isActive : product.isActive;
    const explicitPublish = dto.isActive === true;
    const structuredUpdateMedia = Array.isArray((dto as any).media)
      ? await this.contentIntegrity?.validateProductMediaInputs({
          actorUserId: brandOwnerId,
          ownerUserId: product.brand.ownerId,
          entries: (dto as any).media,
          requireComplete: finalIsActive || explicitPublish,
        })
      : null;
    if (Array.isArray(dto.images) || dto.thumbnail !== undefined) await assertCommittedProductAttachmentReferences(this.prisma, [...(dto.images ?? []), dto.thumbnail], [brandOwnerId,product.brand.ownerId]);
    const contentNeedsReview =
      wasPublished &&
      dto.isActive !== false &&
      publishedProductUpdateNeedsReview({
        product: product as any,
        dto: dto as any,
        nextMediaUrls: structuredUpdateMedia
          ? structuredUpdateMedia.map((media: any) => media.url)
          : null,
        currentFilterValueIds:
          dto.filterValueIds !== undefined
            ? await this.getProductEntityFilterValueIds(productId)
            : null,
      });
    // A save on a live product sends isActive: true. Keep it live when the
    // save changes only stock, price or inventory settings; anything shoppers
    // read as content still goes back through review. A save that leaves
    // isActive out is held to the same rule, so content cannot reach the
    // Market unreviewed by omitting the flag.
    const { wantsPublish } = productSavePublishDecision({
      wasPublished,
      isActive: dto.isActive,
      contentNeedsReview,
    });
    if (finalIsActive && dto.images !== undefined && !structuredUpdateMedia) {
      this.contentIntegrity?.emitIntegrityAlert(
        'product_update_publish_raw_url_media_attempt',
        {
          actorId: brandOwnerId,
          brandId: product.brandId,
          entityType: 'Product',
          entityId: productId,
        },
      );
      throw new BadRequestException(
        'Publishing requires structured product media slots. Raw image URL updates can only be saved while the product is a draft.',
      );
    }
    const updatePublicationDecision = wantsPublish
      ? await (this.contentIntegrity?.resolvePublicationDecision(
          product.brandId,
        ) ??
          Promise.resolve({
            publicationStatus: CollectionStatus.PUBLISHED,
            isActive: true,
            reviewMode: null,
            requiresPreReview: false,
          }))
      : null;
    const nextPublicationStatus =
      wantsPublish && updatePublicationDecision
        ? updatePublicationDecision.publicationStatus
        : dto.isActive === false
          ? CollectionStatus.DRAFT
          : ((product as any).publicationStatus ??
            (product.isActive
              ? CollectionStatus.PUBLISHED
              : CollectionStatus.DRAFT));
    const nextActiveState =
      wantsPublish && updatePublicationDecision
        ? updatePublicationDecision.isActive
        : finalIsActive;
    const requestedUpdateFilterValueIds =
      dto.filterValueIds !== undefined
        ? this.normalizeFilterValueIds(dto.filterValueIds)
        : undefined;
    let validatedUpdateFilterValueIds = requestedUpdateFilterValueIds;
    const derivedFromVariants = Array.isArray((dto as any).variants)
      ? this.computeVariantDerived((dto as any).variants, {
          strictValidation: finalIsActive,
        })
      : null;
    if ((dto as any).variants !== undefined && finalIsActive) {
      this.assertProductVariantRequirements(
        derivedFromVariants?.variants ?? [],
        {
          requireInStockVariant: false,
          messagePrefix: 'A product',
        },
      );
    }
    if (finalIsActive) {
      validatedUpdateFilterValueIds =
        await this.assertProductStructuredFiltersForPublish(
          productId,
          requestedUpdateFilterValueIds,
        );
    }

    const updateData: Prisma.ProductUpdateInput = {};
    const nextCustomOrderEnabled =
      dto.customOrderEnabled !== undefined
        ? dto.customOrderEnabled === true
        : product.customOrderEnabled === true;
    if (nextCustomOrderEnabled && (product.customOrderEnabled !== true || wantsPublish)) {
      assertStoreCustomOrderCapability(product.brand.policy?.shippingRules);
    }

    if (dto.name !== undefined) updateData.name = dto.name;

    if (dto.slug !== undefined) {
      const now = new Date();
      const isPublished =
        product.isActive && (!product.publishAt || product.publishAt <= now);
      const hasExistingSlug = !!product.slug;

      if (isPublished && hasExistingSlug && dto.slug !== product.slug) {
        throw new BadRequestException(
          'Slug cannot be changed after product has been published. This ensures URL stability and SEO preservation.',
        );
      }
      updateData.slug = dto.slug;
    }

    if (dto.description !== undefined) updateData.description = dto.description;
    if (dto.currency !== undefined) {
      updateData.currency = assertCatalogueCurrency(
        dto.currency ?? product.currency,
      );
    }
    if (dto.standardCheckoutEnabled !== undefined) {
      updateData.standardCheckoutEnabled = dto.standardCheckoutEnabled;
    }

    if (dto.price !== undefined)
      updateData.price = new Prisma.Decimal(dto.price);
    if (dto.salePrice !== undefined)
      updateData.salePrice = dto.salePrice
        ? new Prisma.Decimal(dto.salePrice)
        : null;
    if (dto.saleStartAt !== undefined)
      updateData.saleStartAt = dto.saleStartAt
        ? new Date(dto.saleStartAt)
        : null;
    if (dto.saleEndAt !== undefined)
      updateData.saleEndAt = dto.saleEndAt ? new Date(dto.saleEndAt) : null;

    if (dto.sku !== undefined) updateData.sku = dto.sku || null;
    if (dto.weight !== undefined)
      updateData.weight = dto.weight ? new Prisma.Decimal(dto.weight) : null;
    if (dto.weightUnit !== undefined) updateData.weightUnit = dto.weightUnit;
    if (dto.materials !== undefined)
      updateData.materials = dto.materials || null;
    if (dto.careInstructions !== undefined)
      updateData.careInstructions = dto.careInstructions || null;
    if (dto.costPerItem !== undefined)
      updateData.costPerItem = dto.costPerItem
        ? new Prisma.Decimal(dto.costPerItem)
        : null;

    if (derivedFromVariants) {
      updateData.sizes = derivedFromVariants.sizes;
      updateData.colors = derivedFromVariants.colors;
      updateData.sizeStock = derivedFromVariants.sizeStock;
      updateData.colorHexCodes = derivedFromVariants.colorHexCodes;
      updateData.totalStock = derivedFromVariants.totalStock;
    } else {
      if (dto.sizes !== undefined) updateData.sizes = dto.sizes;
      if (dto.sizeStock !== undefined) updateData.sizeStock = dto.sizeStock;
      if (dto.colors !== undefined) updateData.colors = dto.colors;
      if (dto.colorImages !== undefined)
        updateData.colorImages = dto.colorImages;
      if (dto.colorHexCodes !== undefined)
        updateData.colorHexCodes = dto.colorHexCodes;
    }
    if (dto.sizingMode !== undefined)
      updateData.sizingMode = this.normalizeSizingMode(dto.sizingMode);
    if (dto.rtwSizeSystem !== undefined)
      updateData.rtwSizeSystem = dto.rtwSizeSystem || null;
    if (dto.rtwSizeType !== undefined)
      updateData.rtwSizeType = dto.rtwSizeType || null;
    if (dto.rtwLinkedToInventory !== undefined)
      updateData.rtwLinkedToInventory = dto.rtwLinkedToInventory;
    if (dto.customGender !== undefined)
      updateData.customGender = dto.customGender || null;
    if (dto.customMeasurementKeys !== undefined)
      updateData.customMeasurementKeys = this.normalizeRequiredMeasurementKeys(
        dto.customMeasurementKeys,
      );
    if (dto.customFreeformPointIds !== undefined)
      updateData.customFreeformPointIds = this.normalizeRequiredMeasurementKeys(
        dto.customFreeformPointIds,
      );
    if (dto.fitPreference !== undefined)
      updateData.fitPreference = dto.fitPreference || null;
    if (dto.targetAgeGroup !== undefined)
      updateData.targetAgeGroup = dto.targetAgeGroup;

    if (structuredUpdateMedia) {
      const nextImages = structuredUpdateMedia.map((media) => media.url);
      updateData.images = nextImages;
      updateData.thumbnail =
        dto.thumbnail && nextImages.includes(dto.thumbnail)
          ? dto.thumbnail
          : (nextImages[0] ?? null);
    } else if (dto.images !== undefined) {
      const normalizedImages = Array.isArray(dto.images)
        ? dto.images.filter(Boolean)
        : [];
      if (normalizedImages.length > this.maxProductMediaCount) {
        throw new BadRequestException(
          `You can upload up to ${this.maxProductMediaCount} images`,
        );
      }

      let resolvedThumbnail: string | null = dto.thumbnail ?? null;
      if (normalizedImages.length === 0) {
        resolvedThumbnail = null;
      } else if (
        !resolvedThumbnail ||
        !normalizedImages.includes(resolvedThumbnail)
      ) {
        resolvedThumbnail = normalizedImages[0];
      }

      updateData.images = normalizedImages;
      updateData.thumbnail = resolvedThumbnail;
    } else if (dto.thumbnail !== undefined) {
      updateData.thumbnail = dto.thumbnail;
    }

    if (dto.totalStock !== undefined) updateData.totalStock = dto.totalStock;
    if (dto.lowStockThreshold !== undefined)
      updateData.lowStockThreshold = dto.lowStockThreshold;
    if (dto.trackInventory !== undefined)
      updateData.trackInventory = dto.trackInventory;
    if (dto.allowBackorders !== undefined)
      updateData.allowBackorders = dto.allowBackorders;
    if (dto.customOrderEnabled !== undefined) {
      updateData.customOrderEnabled = dto.customOrderEnabled;
    }

    const nextTags =
      dto.tags !== undefined ? this.buildTagSet(dto.tags || []) : undefined;
    if (nextTags !== undefined) {
      const existingTags = new Set(product.tags ?? []);
      await this.tagIndex?.registerPendingCreatorTags(
        nextTags.filter((tag) => !existingTags.has(tag)),
        brandOwnerId,
        30,
      );
      updateData.tags = nextTags;
    }
    if (dto.gender !== undefined) updateData.gender = dto.gender;
    if (resolvedCategoryId !== undefined) {
      updateData.category = resolvedCategoryId
        ? { connect: { id: resolvedCategoryId } }
        : { disconnect: true };
      if (
        resolvedCategoryTypeId === undefined &&
        resolvedCategoryId !== product.categoryId
      ) {
        updateData.categoryType = { disconnect: true };
      }
    }
    if (resolvedCategoryTypeId !== undefined) {
      updateData.categoryType = resolvedCategoryTypeId
        ? { connect: { id: resolvedCategoryTypeId } }
        : { disconnect: true };
    }
    if (dto.isActive !== undefined || wantsPublish) {
      updateData.isActive = nextActiveState;
      (updateData as any).publicationStatus = nextPublicationStatus;
    }
    if (dto.isPhysicalProduct !== undefined)
      updateData.isPhysicalProduct = dto.isPhysicalProduct;
    if (dto.customsRegion !== undefined)
      updateData.customsRegion = dto.customsRegion || null;

    if (dto.returnsEligible !== undefined)
      updateData.returnsEligible = dto.returnsEligible;

    if (dto.metaTitle !== undefined)
      updateData.metaTitle = dto.metaTitle || null;
    if (dto.metaDescription !== undefined)
      updateData.metaDescription = dto.metaDescription || null;

    if (dto.publishAt !== undefined)
      updateData.publishAt = dto.publishAt ? new Date(dto.publishAt) : null;

    let membershipChanged = false;
    let updateSubmissionId: string | null = null;
    const updated = await withSecurityTransaction(this.prisma, async (tx) => {
      if (derivedFromVariants || dto.totalStock !== undefined || dto.sizeStock !== undefined) {
        if (includeResponseMedia && !dto.expectedStockVersion) throw new ConflictException({ code: 'PRODUCT_STOCK_VERSION_REQUIRED', message: 'Reload the product before changing stock.' });
        await lockProductInventory(tx, productId, dto.expectedStockVersion ?? productStockVersion(product));
      }

      if (resolvedCollectionId !== undefined) {
        let finalCollectionId = resolvedCollectionId;
        if (finalCollectionId === null) {
          finalCollectionId = await this.ensureDefaultStoreCollection(
            tx,
            product.brand.ownerId,
          );
        }

        if (finalCollectionId) {
          await this.lockCollectionForUpdate(tx, finalCollectionId);
          await this.lockProductForUpdate(tx, productId);
          const existingLinks = await tx.storeCollectionProduct.findMany({
            where: { productId },
            select: { collectionId: true },
          });
          const hasLink = existingLinks.some(
            (l) => l.collectionId === finalCollectionId,
          );
          await this.assertNewCollectionMembershipCapacity(tx, finalCollectionId, hasLink);

          if (!hasLink) {
            if (resolvedCollectionId) {
              await this.assertNonpublicProductCanJoinCollection(
                tx, finalCollectionId, nextPublicationStatus, nextActiveState,
              );
            }
            if (existingLinks.length >= 3) {
              throw new ConflictException({
                code: 'COLLECTION_MAX_MEMBERSHIP',
                message: 'Product already belongs to maximum 3 collections.',
                conflictingCollectionIds: existingLinks.map(
                  (l) => l.collectionId,
                ),
              } as any);
            }

            const orderIndex = await tx.storeCollectionProduct.count({
              where: { collectionId: finalCollectionId },
            });

            await tx.storeCollectionProduct.create({
              data: {
                id: uuidv4(),
                collectionId: finalCollectionId,
                productId,
                orderIndex,
              },
            });
            membershipChanged = true;
          }

          updateData.collection = { connect: { id: finalCollectionId } };

          await tx.storeCollectionProduct.updateMany({
            where: { productId },
            data: { isPrimary: false },
          });
          await tx.storeCollectionProduct.updateMany({
            where: { productId, collectionId: finalCollectionId },
            data: { isPrimary: true },
          });

          if (resolvedCategoryTypeId !== undefined) {
            await this.assertCategoryTypeForCollection(
              tx,
              finalCollectionId,
              resolvedCategoryTypeId,
            );
          } else if (
            dto.collectionId !== undefined &&
            finalCollectionId !== product.collectionId
          ) {
            updateData.categoryType = { disconnect: true };
          }
        }
      } else if (resolvedCategoryTypeId !== undefined) {
        await this.assertCategoryTypeForCollection(
          tx,
          product.collectionId,
          resolvedCategoryTypeId,
        );
      }

      const finalCategoryId =
        resolvedCategoryId !== undefined
          ? resolvedCategoryId
          : (product.categoryId ?? null);
      const finalCategoryTypeId =
        updateData.categoryType && resolvedCategoryTypeId === undefined
          ? null
          : resolvedCategoryTypeId !== undefined
            ? resolvedCategoryTypeId
            : (product.categoryTypeId ?? null);
      await this.assertProductTaxonomy(
        tx,
        finalCategoryId,
        finalCategoryTypeId,
        !includeResponseMedia && (finalCategoryId || finalCategoryTypeId)
          ? await loadBulkProductTaxonomy(
              tx,
              null,
              finalCategoryId,
              finalCategoryTypeId,
            )
          : undefined,
      );
      let replaceStructuredMedia = Boolean(structuredUpdateMedia);
      if (structuredUpdateMedia || dto.images !== undefined || dto.thumbnail !== undefined) {
        await lockContentReviewTarget(tx, { productId });
        const current = await tx.product.findUniqueOrThrow({
          where: { id: productId },
          select: { publicationStatus: true, images: true, thumbnail: true },
        });
        if (current.publicationStatus === CollectionStatus.PUBLISHED) {
          const proposedImages = updateData.images as string[] | undefined;
          const imagesChanged = proposedImages !== undefined &&
            (proposedImages.length !== current.images.length ||
              proposedImages.some((url, index) => url !== current.images[index]));
          if (imagesChanged || (updateData.thumbnail !== undefined &&
            updateData.thumbnail !== current.thumbnail)) {
            assertMediaAdditionAllowed(current.publicationStatus);
          }
          if (structuredUpdateMedia) {
            const currentSlots = await tx.productMedia.findMany({
              where: { productId },
              select: { fileUploadId: true, viewSlot: true, orderIndex: true },
            });
            const slotsChanged = currentSlots.length !== structuredUpdateMedia.length ||
              structuredUpdateMedia.some((media) => !currentSlots.some((slot) =>
                slot.fileUploadId === media.fileUploadId &&
                slot.viewSlot === media.viewSlot && slot.orderIndex === media.orderIndex));
            if (slotsChanged) assertMediaAdditionAllowed(current.publicationStatus);
          }
          replaceStructuredMedia = false;
        }
      }
      if (replaceStructuredMedia && structuredUpdateMedia && this.contentIntegrity) {
        await this.contentIntegrity.replaceProductMedia(tx, {
          productId,
          brandId: product.brandId,
          actorUserId: brandOwnerId,
          media: structuredUpdateMedia,
        });
      }

      const finalTotalStock =
        derivedFromVariants?.totalStock ??
        (dto.totalStock !== undefined ? dto.totalStock : product.totalStock);
      const stockLifecyclePatch = this.buildCustomOrderStockLifecycleData({
        previousTotalStock: product.totalStock,
        nextTotalStock: finalTotalStock,
        nextCustomOrderEnabled,
        currentIsActive: product.isActive,
        currentTriggeredAt: product.customOrderOutOfStockTriggeredAt,
        currentDiscontinueAt: product.customOrderOutOfStockDiscontinueAt,
        explicitIsActive: dto.isActive,
      });
      if (finalIsActive || wantsPublish) {
        const structuredMediaValidation = this.contentIntegrity
          ? structuredUpdateMedia
            ? this.contentIntegrity.validatePublishableMediaRows(
                structuredUpdateMedia.map((media) => ({
                  ...media,
                  file: {
                    s3Url: media.url,
                    fileType: FileType.POST_IMAGE,
                    processingStatus: 'READY',
                  },
                  reviewStatus: 'APPROVED',
                })),
                'A product',
              )
            : await this.contentIntegrity.assertProductHasPublishableMedia(
                tx,
                productId,
              )
          : null;
        const nextImages = structuredMediaValidation
          ? structuredMediaValidation.urls
          : dto.images !== undefined
            ? Array.isArray(dto.images)
              ? dto.images.filter(Boolean)
              : []
            : Array.isArray(product.images)
              ? product.images
              : [];
        const nextThumbnail = structuredMediaValidation
          ? structuredMediaValidation.thumbnail
          : dto.images !== undefined
            ? (updateData.thumbnail as string | null | undefined)
            : dto.thumbnail !== undefined
              ? dto.thumbnail || null
              : (product.thumbnail ?? null);

        await this.assertProductPublishReady(tx, {
          name: dto.name !== undefined ? dto.name : product.name,
          description:
            dto.description !== undefined
              ? dto.description
              : product.description,
          categoryId: finalCategoryId,
          categoryTypeId: finalCategoryTypeId,
          gender:
            dto.gender !== undefined
              ? dto.gender
              : (product.gender ?? 'EVERYBODY'),
          tags: nextTags ?? previousTags,
          price:
            dto.price !== undefined ? dto.price : Number(product.price || 0),
          images: nextImages,
          thumbnail: nextThumbnail,
          variants:
            derivedFromVariants?.variants ??
            (Array.isArray(product.variants) ? product.variants : []),
          totalStock: finalTotalStock,
          trackInventory:
            dto.trackInventory !== undefined
              ? dto.trackInventory
              : product.trackInventory,
          customOrderEnabled: nextCustomOrderEnabled,
        });
      }

      Object.assign(updateData, stockLifecyclePatch);
      if (dto.isActive !== undefined || wantsPublish) {
        updateData.isActive = nextActiveState;
        (updateData as any).publicationStatus = nextPublicationStatus;
      }

      const savedProduct = await tx.product
        .update({
          where: {
            id: productId,
            deletedAt: null,
            ...(requireUnarchived ? { archivedAt: null } : {}),
          },
          data: updateData,
        })
        .catch((error) => {
          if (error?.code === 'P2025')
            throw new ConflictException(
              'Product changed while updating. Refresh and retry.',
            );
          throw error;
        });

      if (dto.customOrderEnabled === false) {
        await tx.customOrderConfiguration.updateMany({
          where: {
            sourceType: CustomOrderSourceType.PRODUCT,
            sourceId: productId,
            isActive: true,
          },
          data: { isActive: false },
        });
      }

      if (derivedFromVariants) {
        await replaceProductVariants(tx, productId, derivedFromVariants.variants);
      }

      if (
        wantsPublish &&
        updatePublicationDecision?.requiresPreReview &&
        this.contentIntegrity
      ) {
        const submission = await this.contentIntegrity.createSubmission(tx, {
          entityType: ContentEntityType.PRODUCT,
          productId,
          brandId: product.brandId,
          submittedById: brandOwnerId,
          previousStatus:
            ((product as any).publicationStatus as CollectionStatus) ??
            (product.isActive
              ? CollectionStatus.PUBLISHED
              : CollectionStatus.DRAFT),
        });
        updateSubmissionId = submission.id;
      }

      if (!includeResponseMedia) {
        const collections = await tx.storeCollectionProduct.findMany({
          where: { productId },
          select: { collectionId: true, orderIndex: true },
        });
        return { ...savedProduct, collections };
      }
      return tx.product.findUnique({
        where: { id: productId },
        include: {
          collections: { select: { collectionId: true, orderIndex: true } },
          brand: { select: { id: true, name: true, logo: true } },
          variants: true,
        },
      });
    });

    if (
      updated &&
      this.categoriesService &&
      Array.isArray(dto.filterValueIds)
    ) {
      await this.categoriesService.setEntityFilters(
        'PRODUCT',
        productId,
        validatedUpdateFilterValueIds ?? [],
      );
    }

    const shouldRecalc =
      membershipChanged ||
      dto.price !== undefined ||
      dto.salePrice !== undefined ||
      dto.saleStartAt !== undefined ||
      dto.saleEndAt !== undefined ||
      dto.isActive !== undefined ||
      dto.publishAt !== undefined ||
      (dto as any).variants !== undefined ||
      derivedFromVariants !== null;

    if (shouldRecalc) {
      const ids = Array.isArray(updated?.collections)
        ? updated.collections.map((c) => c.collectionId)
        : [];
      await this.recalculateCollectionPriceRanges(ids);
    }

    if (updated && !wasPublished && this.isProductPublished(updated)) {
      await this.dispatchDueBrandLaunches();
    }

    const resolvedUpdatedTags =
      nextTags ??
      this.buildTagSet(
        Array.isArray(updated?.tags)
          ? (updated?.tags as string[])
          : previousTags,
      );
    const previousIndexedTags = this.getIndexedProductTags(
      product,
      previousTags,
    );
    const nextIndexedTags = updated
      ? this.getIndexedProductTags(
          {
            isActive: updated.isActive,
            publishAt: updated.publishAt,
            archivedAt: updated.archivedAt,
            deletedAt: updated.deletedAt,
            tags: resolvedUpdatedTags,
          },
          resolvedUpdatedTags,
        )
      : [];
    const shouldSyncIndex =
      nextTags !== undefined ||
      !this.areTagsEqual(previousIndexedTags, nextIndexedTags);

    if (this.systemTags && shouldSyncIndex) {
      await this.systemTags.syncTags(previousIndexedTags, nextIndexedTags);
      this.systemTagsCache = null;
    }
    if (this.tagIndex && shouldSyncIndex) {
      await this.tagIndex.syncEntityTags(
        TAG_ENTITY_TYPE.PRODUCT,
        productId,
        previousIndexedTags,
        nextIndexedTags,
        { maxCount: 30 },
      );
    }

    if (updateSubmissionId && this.contentIntegrity) {
      await this.contentIntegrity.notifyContentSubmitted(
        product.brand.ownerId,
        {
          submissionId: updateSubmissionId,
          entityType: ContentEntityType.PRODUCT,
          productId,
          message: 'Your product was submitted for review.',
        },
      );
    }

    if (!includeResponseMedia) return updated;
    const response = await this.attachProductMedia(updated, {
      includeOwnerFinancials: true,
    });
    return {
      ...response,
      publicationStatus: (updated as any)?.publicationStatus,
      reviewMode: updatePublicationDecision?.reviewMode ?? null,
      submissionId: updateSubmissionId,
    };
  }

  private async isProductRepublishLocked(
    productId: string,
    client: Pick<Prisma.TransactionClient, 'adminAuditLog'> = this.prisma,
  ): Promise<boolean> {
    const logs = await client.adminAuditLog.findMany({
      where: {
        action: 'ADMIN_PRODUCT_MODERATE',
        targetType: 'Product',
        targetId: productId,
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
      const isActive = state.isActive;

      if (action === 'REPUBLISH' || isActive === true) return false;
      if (action === 'UNPUBLISH' || isActive === false) return true;
    }
    return false;
  }

  private async assertProductRepublishUnlocked(
    productId: string,
    client: Pick<Prisma.TransactionClient, 'adminAuditLog'> = this.prisma,
  ) {
    if (await this.isProductRepublishLocked(productId, client)) {
      throw new ForbiddenException(
        'This product was unpublished by admin and can only be republished by admin.',
      );
    }
  }

  async requestProductRepublishApproval(
    brandOwnerId: string,
    productId: string,
    reason?: string,
  ) {
    const product = await this.prisma.product.findFirst({
      where: { id: productId, deletedAt: null },
      include: { brand: true },
    });

    if (!product) {
      throw new NotFoundException('Product not found');
    }
    await this.assertCanManageBrandCatalog(
      brandOwnerId,
      product.brandId,
      product.brand.ownerId,
      BRAND_PERMISSIONS.CATALOG_WRITE,
      'You can only request republish for your own product',
    );
    if (product.isActive) {
      throw new BadRequestException('Product is already published');
    }

    let isAdminLocked = false;
    try {
      await this.assertProductRepublishUnlocked(productId);
    } catch (error) {
      if (error instanceof ForbiddenException) {
        isAdminLocked = true;
      } else {
        throw error;
      }
    }

    if (!isAdminLocked) {
      throw new BadRequestException(
        'This product is not currently blocked by admin moderation',
      );
    }

    const admins = await this.prisma.user.findMany({
      where: {
        role: { in: ['Admin', 'SuperAdmin'] as any },
        status: 'ACTIVE',
      },
      select: { id: true },
      take: 100,
    });

    if (this.notifications && admins.length > 0) {
      await Promise.all(
        admins
          .filter((admin) => admin.id !== brandOwnerId)
          .map((admin) =>
            this.notifications!.create(
              admin.id,
              NotificationType.ADMIN_ACTION,
              {
                actorId: brandOwnerId,
                payload: {
                  targetType: 'PRODUCT',
                  targetId: productId,
                  action: 'REPUBLISH_REQUEST',
                  reason: reason?.trim() || null,
                  message: `A brand requested republish approval for product "${product.name}".${reason?.trim() ? ` Reason: ${reason.trim()}` : ''}`,
                },
              },
            ).catch(() => undefined),
          ),
      );
    }

    return {
      success: true,
      message: 'Republish request sent to admin for review',
    };
  }

  async duplicateProduct(brandOwnerId: string, productId: string) {
    const product = await this.prisma.product.findFirst({
      where: { id: productId },
      include: {
        brand: true,
        variants: true,
        collections: { select: { collectionId: true, orderIndex: true } },
      },
    });

    if (!product) throw new NotFoundException('Product not found');
    await this.assertCanManageBrandCatalog(
      brandOwnerId,
      product.brandId,
      product.brand.ownerId,
      BRAND_PERMISSIONS.CATALOG_WRITE,
      'You can only modify your own products',
    );

    const copyName = `${product.name} (Copy)`;
    const derivedFromVariants = Array.isArray(product.variants)
      ? this.computeVariantDerived(
          product.variants.map((v: any) => ({
            size: v.size ?? undefined,
            color: v.color ?? undefined,
            sku: v.sku ?? undefined,
            price: v.price ? Number(v.price) : undefined,
            stock: v.stock ?? 0,
            colorHex: v.colorHex ?? undefined,
          })),
        )
      : null;

    const duplicated = await withSecurityTransaction(this.prisma, async (tx) => {
      const sourceCollections = Array.isArray(product.collections)
        ? product.collections
        : [];
      const primaryCollectionId = sourceCollections[0]?.collectionId ?? null;

      const created = await tx.product.create({
        data: {
          id: uuidv4(),
          collectionId: primaryCollectionId,
          categoryTypeId: product.categoryTypeId ?? null,
          brandId: product.brandId,
          name: copyName,
          slug: this.generateSlug(copyName),
          description: product.description,
          currency: product.currency || product.brand.currency || 'NGN',
          standardCheckoutEnabled: product.standardCheckoutEnabled !== false,
          customOrderEnabled: product.customOrderEnabled === true,
          price: product.price,
          salePrice: product.salePrice,
          saleStartAt: product.saleStartAt,
          saleEndAt: product.saleEndAt,
          sku: null, // Reset SKU for duplicate
          weight: product.weight,
          weightUnit: product.weightUnit,
          materials: product.materials,
          careInstructions: product.careInstructions,
          costPerItem: product.costPerItem,
          sizes:
            derivedFromVariants?.sizes ??
            (Array.isArray(product.sizes) ? product.sizes : []),
          sizeStock:
            derivedFromVariants?.sizeStock ?? product.sizeStock ?? null,
          colors:
            derivedFromVariants?.colors ??
            (Array.isArray(product.colors) ? product.colors : []),
          colorImages: product.colorImages ?? null,
          colorHexCodes:
            derivedFromVariants?.colorHexCodes ?? product.colorHexCodes ?? null,
          images: Array.isArray(product.images) ? product.images : [],
          thumbnail: product.thumbnail,
          totalStock: derivedFromVariants?.totalStock ?? product.totalStock,
          lowStockThreshold: product.lowStockThreshold,
          trackInventory: product.trackInventory,
          allowBackorders: product.allowBackorders,
          customOrderOutOfStockTriggeredAt: null,
          customOrderOutOfStockReminderSentAt: null,
          customOrderOutOfStockDiscontinueAt: null,
          tags: Array.isArray(product.tags) ? product.tags : [],
          gender: product.gender,
          isActive: false, // Start as draft
          isFeatured: false,
          isPhysicalProduct: product.isPhysicalProduct,
          customsRegion: product.customsRegion,
          returnsEligible: product.returnsEligible,
          metaTitle: null,
          metaDescription: null,
          viewsCount: 0,
          threadsCount: 0,
        },
      });

      const membershipIds = sourceCollections.map((link) => link.collectionId);
      if (!membershipIds.length) {
        membershipIds.push(
          await this.ensureDefaultStoreCollection(tx, product.brand.ownerId),
        );
        await tx.product.update({
          where: { id: created.id },
          data: { collectionId: membershipIds[0] },
        });
      }
      await appendProductMemberships(
        tx,
        created.id,
        membershipIds,
        membershipIds[0],
      );

      if (derivedFromVariants && derivedFromVariants.variants.length > 0) {
        await tx.productVariant.createMany({
          data: derivedFromVariants.variants.map((v) => ({
            id: uuidv4(),
            productId: created.id,
            size: v.size,
            color: v.color,
            sku: v.sku,
            price: v.price,
            stock: v.stock,
            colorHex: v.colorHex,
          })),
        });
      }

      return tx.product.findUnique({
        where: { id: created.id },
        include: {
          collections: { select: { collectionId: true, orderIndex: true } },
          brand: {
            select: { id: true, name: true, logo: true, currency: true },
          },
          variants: true,
        },
      });
    });

    if (!duplicated) {
      throw new NotFoundException('Failed to duplicate product');
    }

    const duplicatedTags = this.getIndexedProductTags(
      {
        isActive: duplicated?.isActive,
        publishAt: duplicated?.publishAt,
        archivedAt: duplicated?.archivedAt,
        deletedAt: duplicated?.deletedAt,
        tags: duplicated?.tags as string[] | undefined,
      },
      Array.isArray(duplicated?.tags) ? (duplicated.tags as string[]) : [],
    );

    if (duplicatedTags.length > 0 && this.systemTags) {
      await this.systemTags.upsertTags(duplicatedTags);
      this.systemTagsCache = null;
    }
    if (duplicatedTags.length > 0 && this.tagIndex) {
      await this.tagIndex.syncEntityTags(
        TAG_ENTITY_TYPE.PRODUCT,
        duplicated.id,
        [],
        duplicatedTags,
        { maxCount: 30 },
      );
    }

    return this.attachProductMedia(duplicated, {
      includeOwnerFinancials: true,
    });
  }


  async getDeleteImpact(brandOwnerId: string, productId: string) {
    const product = await this.prisma.product.findFirst({
      where: { id: productId },
      include: { brand: true },
    });

    if (!product) {
      throw new NotFoundException('Product not found');
    }

    await this.assertCanManageBrandCatalog(
      brandOwnerId,
      product.brandId,
      product.brand.ownerId,
      BRAND_PERMISSIONS.CATALOG_DELETE,
      'You can only check your own products',
    );

    const [activeOrders, checkouts, inCarts, inWishlists] = await Promise.all([
      loadProductActiveOrders(this.prisma, product.brandId, productId),
      countProductCheckoutsInProgress(this.prisma, productId),
      this.prisma.cartItem.count({ where: { productId } }),
      this.prisma.wishlistItem.count({ where: { productId } }),
    ]);

    const activeOrdersCount = activeOrders.length;
    const shippedOrdersCount = activeOrders.filter(
      (order) => order.status === 'SHIPPED',
    ).length;
    const hasActiveOrders = activeOrdersCount > 0;
    const blocked = hasActiveOrders || checkouts.count > 0;

    return {
      productName: product.name,
      hasActiveOrders,
      activeOrdersCount,
      shippedOrdersCount,
      checkoutsInProgress: checkouts.count,
      inCarts,
      inWishlists,
      totalViews: product.viewsCount ?? 0,
      totalThreads: product.threadsCount ?? 0,
      canDelete: !blocked,
      mustArchiveReason: hasActiveOrders
        ? 'This product has active orders and can only be archived.'
        : checkouts.count > 0
          ? 'A shopper is paying for this product right now. Archive it to stop new sales.'
          : undefined,
    };
  }


  async archiveProduct(brandOwnerId: string, productId: string) {
    return this.archiveProductCommand(brandOwnerId, productId, true);
  }

  private async archiveProductCommand(
    brandOwnerId: string,
    productId: string,
    includeResponseMedia: boolean,
  ) {
    const product = await loadProductRemovalContext(this.prisma, productId);

    if (!product) {
      throw new NotFoundException('Product not found');
    }

    await this.assertCanManageBrandCatalog(
      brandOwnerId,
      product.brandId,
      product.brand.ownerId,
      BRAND_PERMISSIONS.CATALOG_DELETE,
      'You can only archive your own products',
    );

    if (product.archivedAt) {
      throw new BadRequestException('Product is already archived');
    }

    const now = new Date();
    const expiresAt = new Date(now.getTime() + 60 * 24 * 60 * 60 * 1000); // 60 days from now

    const previousIndexedTags = this.getIndexedProductTags(
      product,
      product.tags ?? [],
    );

    const archived = await withSecurityWrite(this.prisma, async (tx) => tx.product.update({
      where: { id: productId, deletedAt: null, archivedAt: null },
      data: {
        archivedAt: now,
        archiveExpiresAt: expiresAt,
        archiveLastReminder: null,
        isActive: false,
      },
      ...(includeResponseMedia
        ? {
            include: {
              collections: { select: { collectionId: true, orderIndex: true } },
              brand: {
                select: { id: true, name: true, logo: true, currency: true },
              },
              variants: true,
            },
          }
        : {}),
    }));

    const effects = await loadProductRemovalEffects(this.prisma, productId);
    await this.recalculateCollectionPriceRanges(effects.collectionIds);

    if (previousIndexedTags.length > 0 && this.systemTags) {
      await this.systemTags.syncTags(previousIndexedTags, []);
      this.systemTagsCache = null;
    }
    if (previousIndexedTags.length > 0 && this.tagIndex) {
      await this.tagIndex.syncEntityTags(
        TAG_ENTITY_TYPE.PRODUCT,
        productId,
        previousIndexedTags,
        [],
        { maxCount: 30 },
      );
    }

    if (this.notifications) {
      try {
        await this.notifications.createForRecipients(
          effects.wishlistUserIds,
          'WISHLIST_PRODUCT_UNAVAILABLE',
          {
            actorId: brandOwnerId,
            payload: {
              productId,
              productName: product.name,
              brandName: product.brand.name,
            },
          },
        );
      } catch (err) {
        console.warn('Failed to send wishlist unavailable notifications:', err);
      }
    }

    return includeResponseMedia
      ? this.attachProductMedia(archived, { includeOwnerFinancials: true })
      : archived;
  }


  async unarchiveProduct(brandOwnerId: string, productId: string) {
    const product = await this.prisma.product.findFirst({
      where: { id: productId, deletedAt: null },
      include: { brand: true },
    });

    if (!product) {
      throw new NotFoundException('Product not found');
    }

    await this.assertCanManageBrandCatalog(
      brandOwnerId,
      product.brandId,
      product.brand.ownerId,
      BRAND_PERMISSIONS.CATALOG_DELETE,
      'You can only unarchive your own products',
    );

    if (!product.archivedAt) {
      throw new BadRequestException('Product is not archived');
    }

    const previousIndexedTags = this.getIndexedProductTags(
      product,
      product.tags ?? [],
    );

    const { product: restored, moderationLocked } = await withSecurityTransaction(this.prisma, async (tx) => {
      // Serialize against content-review decisions so restoring cannot reopen
      // an old submission or convert a newly moderated product into a draft.
      await lockContentReviewTarget(tx, { productId });
      const current = await tx.product.findFirst({
        where: { id: productId, deletedAt: null, archivedAt: { not: null } },
        select: {
          publicationStatus: true,
          createdAt: true,
          firstPublishedAt: true,
          publishNotifiedAt: true,
        },
      });
      if (!current) throw new ConflictException('Product changed while restoring. Refresh and retry.');
      // Retain moderation outcomes and unresolved changes requirements.
      const restricted = new Set<CollectionStatus>([
        CollectionStatus.CHANGES_REQUESTED,
        CollectionStatus.REJECTED,
        CollectionStatus.REMOVED,
      ]);
      const moderationLocked = await this.isProductRepublishLocked(productId, tx);
      // Admin's UNPUBLISH audit lock intentionally retains PUBLISHED/inactive;
      // only an authorized admin can republish that state. Do not convert it.
      const publicationStatus = moderationLocked || restricted.has(current.publicationStatus)
        ? current.publicationStatus
        : CollectionStatus.DRAFT;
      const now = new Date();
      const wasPublished =
        !!current.publishNotifiedAt ||
        (!!current.firstPublishedAt && current.firstPublishedAt <= now);
      if (
        publicationStatus === CollectionStatus.DRAFT &&
        !wasPublished &&
        current.createdAt < new Date(now.getTime() - 90 * 86400000)
      ) {
        // Do not make an old, never-published archive instantly eligible for
        // deletion under the existing draft lifetime. Preserve the archive.
        throw new ConflictException('This archived draft has passed its original draft lifetime and cannot be safely restored.');
      }
      const updated = await tx.product.update({
        where: { id: productId, deletedAt: null, archivedAt: { not: null } },
        data: {
          archivedAt: null,
          archiveExpiresAt: null,
          archiveLastReminder: null,
          isActive: false,
          publicationStatus,
          publishAt: null,
        },
        include: {
          collections: { select: { collectionId: true, orderIndex: true } },
          brand: { select: { id: true, name: true, logo: true, currency: true } },
          variants: true,
        },
      });
      if (publicationStatus === CollectionStatus.DRAFT && !moderationLocked) {
        await tx.contentSubmission.updateMany({
          where: {
            productId,
            entityType: ContentEntityType.PRODUCT,
            status: ContentSubmissionStatus.IN_REVIEW,
          },
          data: { status: ContentSubmissionStatus.CANCELLED },
        });
      }
      return { product: updated, moderationLocked };
    });

    const restoredCollectionIds = Array.isArray(restored.collections)
      ? restored.collections.map((c) => c.collectionId)
      : [];
    await this.recalculateCollectionPriceRanges(restoredCollectionIds);

    const nextIndexedTags = this.getIndexedProductTags(
      restored,
      restored.tags ?? [],
    );
    if (
      this.systemTags &&
      !this.areTagsEqual(previousIndexedTags, nextIndexedTags)
    ) {
      await this.systemTags.syncTags(previousIndexedTags, nextIndexedTags);
      this.systemTagsCache = null;
    }
    if (
      this.tagIndex &&
      !this.areTagsEqual(previousIndexedTags, nextIndexedTags)
    ) {
      await this.tagIndex.syncEntityTags(
        TAG_ENTITY_TYPE.PRODUCT,
        productId,
        previousIndexedTags,
        nextIndexedTags,
        { maxCount: 30 },
      );
    }

    if (this.notifications && restored.isActive) {
      try {
        const wishlistItems = await this.prisma.wishlistItem.findMany({
          where: { productId },
          select: { userId: true },
        });
        await this.notifications.createForRecipients(
          wishlistItems.map((item) => item.userId),
          'WISHLIST_PRODUCT_AVAILABLE',
          {
            actorId: brandOwnerId,
            payload: {
              productId,
              productName: product.name,
              brandName: product.brand.name,
            },
          },
        );
      } catch (err) {
        console.warn('Failed to send wishlist available notifications:', err);
      }
    }
    const response = await this.attachProductMedia(restored, { includeOwnerFinancials: true });
    return { ...response, moderationLocked };
  }



  async deleteProduct(
    brandOwnerId: string,
    productId: string,
    cancelPendingOrders = false,
  ) {
    const product = await loadProductRemovalContext(
      this.prisma,
      productId,
      true,
    );

    if (!product) {
      throw new NotFoundException('Product not found');
    }

    await this.assertCanManageBrandCatalog(
      brandOwnerId,
      product.brandId,
      product.brand.ownerId,
      BRAND_PERMISSIONS.CATALOG_DELETE,
      'You can only delete your own products',
    );

    const previousIndexedTags = this.getIndexedProductTags(
      product,
      product.tags ?? [],
    );

    if (product.deletedAt) {
      return {
        success: true,
        message: 'Product already deleted',
        affectedCollections: [],
        cancelledOrders: [],
      };
    }

    const effects = await loadProductRemovalEffects(
      this.prisma,
      productId,
      false,
    );

    const affectedCollections = effects.collectionTitles;

    const cancelledOrders: Array<{
      id: string;
      buyerId: string | null;
      refund: { amount: Prisma.Decimal; currency: string } | null;
    }> = [];

    const deleted = await withSecurityTransaction(this.prisma, async (tx) => {
      const [current] = await tx.$queryRaw<Array<{ deletedAt: Date | null }>>`
        SELECT "deletedAt" FROM "Product" WHERE "_id" = ${productId}::uuid FOR UPDATE`;
      if (!current || current.deletedAt) return false;

      const orders = await loadProductActiveOrders(
        tx,
        product.brandId,
        productId,
      );
      if (orders.some((order) => order.status === 'SHIPPED')) {
        throw new ConflictException({
          code: 'PRODUCT_HAS_SHIPPED_ORDERS',
          message:
            'This product has orders on their way to shoppers. Archive it now to stop new sales; it can be deleted once those orders are delivered.',
        });
      }
      const checkouts = await countProductCheckoutsInProgress(tx, productId);
      if (checkouts.count > 0) {
        throw new ConflictException({
          code: 'PRODUCT_CHECKOUT_IN_PROGRESS',
          message:
            'A shopper is paying for this product right now. Archive it to stop new sales, then try deleting again shortly.',
          retryAfter: checkouts.until,
        });
      }
      if (orders.length > 0 && !cancelPendingOrders) {
        throw new BadRequestException(
          'Cannot delete product with active orders. Pass cancelPendingOrders=true to cancel pending orders and request their refunds.',
        );
      }

      for (const order of orders) {
        let refund: { amount: Prisma.Decimal; currency: string } | null = null;
        if (order.paymentStatus === PaymentStatus.PAID) {
          if (!this.standardOrderRefunds)
            throw new InternalServerErrorException(
              'Refund processing is unavailable',
            );
          const requested =
            await this.standardOrderRefunds.requestInTransaction(tx, {
              orderId: order.id,
              trigger: 'PRODUCT_REMOVAL',
              reason: 'PRODUCT_REMOVED_BY_BRAND',
              actorId: brandOwnerId,
            });
          refund = {
            amount: requested.amount,
            currency: requested.currency,
          };
        }
        const cancelled = await tx.order.updateMany({
          where: { id: order.id, status: { in: ['PENDING', 'PROCESSING'] } },
          data: { status: 'CANCELLED' },
        });
        if (cancelled.count === 1) {
          cancelledOrders.push({
            id: order.id,
            buyerId: order.buyerId,
            refund,
          });
        }
      }

      await tx.storeCollectionProduct.deleteMany({ where: { productId } });
      await tx.product.update({
        where: { id: productId },
        data: { deletedAt: new Date(), isActive: false, collectionId: null },
      });
      await tx.cartItem.deleteMany({ where: { productId } });
      return true;
    });

    if (!deleted) {
      return {
        success: true,
        message: 'Product already deleted',
        affectedCollections: [],
        cancelledOrders: [],
      };
    }

    for (const order of cancelledOrders) {
      if (!order.buyerId) continue;
      try {
        await this.notifications?.create(
          order.buyerId,
          NotificationType.ORDER_STATUS_UPDATED,
          {
            payload: {
              orderId: order.id,
              status: 'CANCELLED',
              reason: 'Product removed by the brand',
              ...(order.refund
                ? {
                    refundStatus: 'PENDING',
                    message: `Your order was cancelled because the brand removed the product. ${StandardOrderRefundsService.pendingMessage(order.refund.currency, order.refund.amount)}`,
                  }
                : {}),
              targetUrl: `/orders/${order.id}`,
            },
          },
        );
      } catch {
        this.logger.warn(
          `Failed to notify buyer about cancellation of order ${order.id}`,
        );
      }
    }

    await this.recalculateCollectionPriceRanges(effects.collectionIds);

    if (previousIndexedTags.length > 0 && this.systemTags) {
      await this.systemTags.syncTags(previousIndexedTags, []);
      this.systemTagsCache = null;
    }
    if (previousIndexedTags.length > 0 && this.tagIndex) {
      await this.tagIndex.syncEntityTags(
        TAG_ENTITY_TYPE.PRODUCT,
        productId,
        previousIndexedTags,
        [],
        { maxCount: 30 },
      );
    }

    if (affectedCollections.length > 0) {
      try {
        console.log('[ProductDeletion] Notification would be sent:', {
          recipientId: brandOwnerId,
          type: 'PRODUCT_DELETED_FROM_COLLECTION',
          payload: {
            productName: product.name,
            affectedCollections,
            targetUrl: '/studio/products?view=deleted',
          },
        });
      } catch (e) {
        console.error('[ProductDeletion] Failed to send notification:', e);
      }
    }

    return {
      success: true,
      message: cancelledOrders.some((order) => order.refund)
        ? 'Product deleted. Affected orders were cancelled and their refunds are pending provider confirmation.'
        : 'Product deleted',
      affectedCollections,
      cancelledOrders: cancelledOrders.map((order) => ({
        orderId: order.id,
        refundStatus: order.refund ? 'PENDING' : null,
      })),
    };
  }

  async bulkDeleteProducts(brandOwnerId: string, dto: BulkDeleteProductsDto) {
    const productIds = this.normalizeBulkProductIds(dto.productIds);

    if (productIds.length === 0) {
      throw new BadRequestException('Select at least one product');
    }

    const cancelPendingOrders = dto.cancelPendingOrders === true;
    const successIds: string[] = [];
    const failures: Array<{ productId: string; message: string }> = [];

    for (const productId of productIds) {
      try {
        await this.deleteProduct(brandOwnerId, productId, cancelPendingOrders);
        successIds.push(productId);
      } catch (error: any) {
        const message =
          typeof error?.message === 'string' && error.message.length > 0
            ? error.message
            : 'Failed to delete product';
        failures.push({ productId, message });
      }
    }

    return {
      requestedCount: productIds.length,
      deletedCount: successIds.length,
      failedCount: failures.length,
      successIds,
      failures,
      message:
        failures.length === 0
          ? 'Products deleted'
          : 'Some products could not be deleted',
    };
  }

  async bulkArchiveProducts(brandOwnerId: string, dto: BulkArchiveProductsDto) {
    const productIds = this.normalizeBulkProductIds(dto.productIds);

    if (productIds.length === 0) {
      throw new BadRequestException('Select at least one product');
    }

    const successIds: string[] = [];
    const failures: Array<{ productId: string; message: string }> = [];

    for (const productId of productIds) {
      try {
        await this.archiveProductCommand(brandOwnerId, productId, false);
        successIds.push(productId);
      } catch (error: any) {
        const message =
          typeof error?.message === 'string' && error.message.length > 0
            ? error.message
            : 'Failed to archive product';
        failures.push({ productId, message });
      }
    }

    return {
      requestedCount: productIds.length,
      archivedCount: successIds.length,
      failedCount: failures.length,
      successIds,
      failures,
      message:
        failures.length === 0
          ? 'Products archived'
          : 'Some products could not be archived',
    };
  }

  async bulkUnpublishProducts(
    brandOwnerId: string,
    dto: BulkUnpublishProductsDto,
  ) {
    const productIds = this.normalizeBulkProductIds(dto.productIds);

    if (productIds.length === 0) {
      throw new BadRequestException('Select at least one product');
    }

    const successIds: string[] = [];
    const failures: Array<{ productId: string; message: string }> = [];

    const products = await this.prisma.product.findMany({
      where: { id: { in: productIds }, deletedAt: null },
      include: PRODUCT_UPDATE_INCLUDE,
    });
    if (!this.brandPermissionService)
      throw new InternalServerErrorException(
        'Brand permission service is unavailable',
      );
    const allowedBrands =
      await this.brandPermissionService.getPermittedBrandIds(
        brandOwnerId,
        products.map((product) => product.brandId),
        BRAND_PERMISSIONS.CATALOG_WRITE,
      );
    const byId = new Map(products.map((product) => [product.id, product]));

    for (const productId of productIds) {
      try {
        const product = byId.get(productId);
        if (!product) throw new NotFoundException('Product not found');
        if (!allowedBrands.has(product.brandId))
          throw new ForbiddenException(
            'You can only unpublish your own products',
          );
        if (product.archivedAt) {
          throw new BadRequestException(
            'Product is archived. Unarchive it first before unpublishing.',
          );
        }

        if (product.isActive) {
          await this.updateProductWithContext(
            brandOwnerId,
            product,
            {
              isActive: false,
              publishAt: null,
            },
            true,
            false,
          );
        }
        successIds.push(productId);
      } catch (error: any) {
        const message =
          typeof error?.message === 'string' && error.message.length > 0
            ? error.message
            : 'Failed to unpublish product';
        failures.push({ productId, message });
      }
    }

    return {
      requestedCount: productIds.length,
      unpublishedCount: successIds.length,
      failedCount: failures.length,
      successIds,
      failures,
      message:
        failures.length === 0
          ? 'Products unpublished'
          : 'Some products could not be unpublished',
    };
  }

  private normalizeBulkProductIds(rawIds?: string[] | null): string[] {
    const source = Array.isArray(rawIds) ? rawIds : [];
    return Array.from(
      new Set(
        source
          .map((id) => String(id || '').trim())
          .filter((id) => id.length > 0),
      ),
    );
  }


  async getProductPriceChangePreview(
    brandOwnerId: string,
    productId: string,
    newPrice: number,
    newSalePrice?: number,
  ) {
    const product = await this.prisma.product.findFirst({
      where: { id: productId, deletedAt: null },
      include: { brand: true },
    });

    if (!product) {
      throw new NotFoundException('Product not found');
    }

    await this.assertCanManageBrandCatalog(
      brandOwnerId,
      product.brandId,
      product.brand.ownerId,
      BRAND_PERMISSIONS.CATALOG_DELETE,
      'You can only preview your own products',
    );

    const memberships = await this.prisma.storeCollectionProduct.findMany({
      where: { productId },
      include: {
        collection: {
          select: {
            id: true,
            title: true,
            minPrice: true,
            maxPrice: true,
            saleMinPrice: true,
            saleMaxPrice: true,
          },
        },
      },
    });

    const affectedCollections: any[] = [];

    const collectionIds = memberships.map((m) => m.collectionId);
    const linksByCollection = new Map<
      string,
      Array<{
        productId: string;
        product: {
          id: string;
          price: any;
          salePrice: any;
          isActive: boolean;
          deletedAt: Date | null;
          archivedAt: Date | null;
        } | null;
      }>
    >();

    if (collectionIds.length > 0) {
      const links = await this.prisma.storeCollectionProduct.findMany({
        where: { collectionId: { in: collectionIds } },
        include: {
          product: {
            select: {
              id: true,
              price: true,
              salePrice: true,
              isActive: true,
              deletedAt: true,
              archivedAt: true,
            },
          },
        },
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

      const activePrices = links
        .filter(
          (l) =>
            l.product &&
            l.product.isActive &&
            !l.product.deletedAt &&
            !l.product.archivedAt,
        )
        .map((l) =>
          l.productId === productId ? newPrice : Number(l.product?.price || 0),
        )
        .filter((p) => p > 0);

      const activeSalePrices = links
        .filter(
          (l) =>
            l.product &&
            l.product.isActive &&
            !l.product.deletedAt &&
            !l.product.archivedAt,
        )
        .map((l) => {
          if (l.productId === productId) return newSalePrice || null;
          return l.product?.salePrice ? Number(l.product.salePrice) : null;
        })
        .filter((p): p is number => p !== null && p > 0);

      const newMinPrice =
        activePrices.length > 0 ? Math.min(...activePrices) : null;
      const newMaxPrice =
        activePrices.length > 0 ? Math.max(...activePrices) : null;
      const newSaleMinPrice =
        activeSalePrices.length > 0 ? Math.min(...activeSalePrices) : null;
      const newSaleMaxPrice =
        activeSalePrices.length > 0 ? Math.max(...activeSalePrices) : null;

      affectedCollections.push({
        collectionId: m.collection.id,
        collectionTitle: m.collection.title || 'Untitled',
        currentMinPrice: m.collection.minPrice,
        currentMaxPrice: m.collection.maxPrice,
        currentSaleMinPrice: m.collection.saleMinPrice,
        currentSaleMaxPrice: m.collection.saleMaxPrice,
        newMinPrice,
        newMaxPrice,
        newSaleMinPrice,
        newSaleMaxPrice,
        priceRangeChanged:
          m.collection.minPrice !== newMinPrice ||
          m.collection.maxPrice !== newMaxPrice,
        saleRangeChanged:
          m.collection.saleMinPrice !== newSaleMinPrice ||
          m.collection.saleMaxPrice !== newSaleMaxPrice,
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
      currentSalePrice: product.salePrice ? Number(product.salePrice) : null,
      newSalePrice: newSalePrice || null,
      affectedCollections,
      collectionsAffectedCount: affectedCollections.filter(
        (c) => c.priceRangeChanged || c.saleRangeChanged,
      ).length,
    };
  }

  async permanentlyDeleteProduct(brandOwnerId: string, productId: string) {
    const product = await this.prisma.product.findFirst({
      where: { id: productId },
      include: { brand: true },
    });

    if (!product) {
      throw new NotFoundException('Product not found');
    }

    await this.assertCanManageBrandCatalog(
      brandOwnerId,
      product.brandId,
      product.brand.ownerId,
      BRAND_PERMISSIONS.CATALOG_DELETE,
      'You can only delete your own products',
    );

    if (!product.deletedAt) {
      throw new BadRequestException(
        'Product must be deleted before permanent removal',
      );
    }

    const previousIndexedTags = this.getIndexedProductTags(
      product,
      product.tags ?? [],
    );

    await withSecurityTransaction(this.prisma, async (tx) => {
      await tx.cartItem.deleteMany({ where: { productId } });
      await tx.wishlistItem.deleteMany({ where: { productId } });
      await tx.productVariant.deleteMany({ where: { productId } });
      await tx.product.delete({ where: { id: productId } });
    });

    if (previousIndexedTags.length > 0 && this.systemTags) {
      await this.systemTags.syncTags(previousIndexedTags, []);
      this.systemTagsCache = null;
    }
    if (previousIndexedTags.length > 0 && this.tagIndex) {
      await this.tagIndex.syncEntityTags(
        TAG_ENTITY_TYPE.PRODUCT,
        productId,
        previousIndexedTags,
        [],
        { maxCount: 30 },
      );
    }

    return { success: true, message: 'Product permanently deleted' };
  }

  async getProduct(
    productId: string,
    userId?: string,
    includeDeleted = false,
    viewContext?: {
      viewerRole?: string | null;
      deviceId?: string | null;
      ipAddress?: string | null;
      userAgent?: string | null;
    },
  ) {
    const product = await this.prisma.product.findFirst({
      where: includeDeleted
        ? { id: productId }
        : { id: productId, deletedAt: null },
      include: {
        categoryType: {
          select: {
            id: true,
            categoryId: true,
            slug: true,
            name: true,
          },
        },
        collection: {
          select: {
            id: true,
            title: true,
            description: true,
            status: true,
            visibility: true,
            isAvailableInStore: true,
            deletedAt: true,
          },
        },
        collections: {
          select: {
            collectionId: true,
            orderIndex: true,
            collection: {
              select: {
                id: true,
                title: true,
                description: true,
                status: true,
                visibility: true,
                isAvailableInStore: true,
                deletedAt: true,
              },
            },
          },
        },
        brand: {
          select: {
            id: true,
            name: true,
            logo: true,
            currency: true,
            ownerId: true,
            verificationStatus: true,
            ...PRODUCT_ELIGIBILITY_BRAND_FIELDS,
            owner: { select: { ...PRODUCT_ELIGIBILITY_BRAND_FIELDS.owner.select, deactivatedAt: true } },
          },
        },
        wishlistItems: userId
          ? { where: { userId }, take: 1, select: { id: true } }
          : false,
        variants: true,
      },
    });

    if (!product) {
      throw new NotFoundException('Product not found');
    }

    const isOwner = userId && product.brand.ownerId === userId;

    if (product.deletedAt && includeDeleted && !isOwner) {
      throw new ForbiddenException(
        'You can only view your own deleted products',
      );
    }

    if (!isOwner) {
      if (!product.brand.isStoreOpen) {
        throw new NotFoundException('Store is closed');
      }
      if (!this.isProductPubliclyAvailable(product)) {
        throw new NotFoundException('Product not available');
      }
    }

    const isWishlisted =
      Array.isArray(product.wishlistItems) && product.wishlistItems.length > 0;

    void this.viewCounting
      .record({
        target: 'PRODUCT',
        targetId: productId,
        ownerId: product.brand?.ownerId ?? null,
        viewerId: userId ?? null,
        viewerRole: viewContext?.viewerRole ?? null,
        deviceId: viewContext?.deviceId ?? null,
        ipAddress: viewContext?.ipAddress ?? null,
        userAgent: viewContext?.userAgent ?? null,
      })
      .catch(() => {
        // Counting must never fail a product read.
      });

    const { wishlistItems, ...productData } = product;
    void wishlistItems;
    const withMedia = await this.attachProductMedia(productData, {
      includeOwnerFinancials: Boolean(isOwner),
    });
    return { ...withMedia, isWishlisted };
  }

  async getProductBagStatus(
    productId: string,
    userId?: string,
  ): Promise<
    BagStatusDto & {
      baggable: boolean;
      reason: string | null;
      modes: { standard: boolean; customOrder: boolean };
      customOrder: {
        enabled: boolean;
        inBag: boolean;
        sessionId: string | null;
        checkoutIntentId: string | null;
        configurationId: string | null;
        requiredMeasurementKeys: string[];
        requiredFreeformPointIds: string[];
        fittingsComplete: boolean;
        missingMeasurementKeys: string[];
      };
    }
  > {
    if (this.bagEligibilityService) {
      return this.bagEligibilityService.getProductBagStatus(productId, userId);
    }

    const product = await this.prisma.product.findFirst({
      where: { id: productId, deletedAt: null },
      include: {
        brand: {
          select: {
            ownerId: true,
            isStoreOpen: true,
          },
        },
        collection: {
          select: {
            status: true,
            visibility: true,
            isAvailableInStore: true,
            deletedAt: true,
          },
        },
        collections: {
          select: {
            collection: {
              select: {
                status: true,
                visibility: true,
                isAvailableInStore: true,
                deletedAt: true,
              },
            },
          },
        },
        variants: true,
      },
    });

    if (!product) {
      throw new NotFoundException('Product not found');
    }

    const isOwner = Boolean(userId && product.brand?.ownerId === userId);
    const publicProduct =
      !product.deletedAt &&
      !product.archivedAt &&
      product.isActive !== false &&
      (product.publicationStatus ?? CollectionStatus.PUBLISHED) ===
        CollectionStatus.PUBLISHED &&
      Boolean(product.brand?.isStoreOpen) &&
      this.hasPublicStoreAccess(product);
    const inStock =
      !product.trackInventory ||
      product.allowBackorders ||
      Number(product.totalStock || 0) > 0 ||
      (Array.isArray((product as any).variants) &&
        ((product as any).variants as any[]).some(
          (variant) => Number(variant.stock || 0) > 0,
        ));

    const variants = Array.isArray((product as any).variants)
      ? ((product as any).variants as any[])
      : [];
    const inStockVariants = variants.filter(
      (variant) => Number(variant.stock || 0) > 0,
    );
    const variantSource =
      inStockVariants.length > 0 ? inStockVariants : variants;
    const requiresSize =
      variantSource.some((variant) => Boolean(variant.size)) ||
      product.sizes.length > 0;
    const requiresColor =
      variantSource.some((variant) => Boolean(variant.color)) ||
      product.colors.length > 0;
    const sizes = Array.from(
      new Set([
        ...variantSource
          .map((variant) => String(variant.size || '').trim())
          .filter(Boolean),
        ...product.sizes,
      ]),
    );
    const colors = Array.from(
      new Set([
        ...variantSource
          .map((variant) => String(variant.color || '').trim())
          .filter(Boolean),
        ...product.colors,
      ]),
    );

    const [cartItem, customConfiguration, sizeFitProfile] = userId
      ? await Promise.all([
          this.prisma.cartItem.findFirst({
            where: { userId, productId },
            select: {
              id: true,
              selectedSize: true,
              selectedColor: true,
              quantity: true,
            },
            orderBy: { createdAt: 'desc' },
          }),
          this.prisma.customOrderConfiguration.findFirst({
            where: {
              sourceType: CustomOrderSourceType.PRODUCT,
              sourceId: productId,
              isActive: true,
            },
            select: {
              id: true,
              requiredMeasurementKeys: true,
              requiredFreeformPointIds: true,
            },
          }),
          this.prisma.userSizeFitProfile.findUnique({
            where: { userId },
            select: { measurements: true },
          }),
        ])
      : await Promise.all([
          Promise.resolve(null),
          this.prisma.customOrderConfiguration.findFirst({
            where: {
              sourceType: CustomOrderSourceType.PRODUCT,
              sourceId: productId,
              isActive: true,
            },
            select: {
              id: true,
              requiredMeasurementKeys: true,
              requiredFreeformPointIds: true,
            },
          }),
          Promise.resolve(null),
        ]);

    const customBagLine =
      userId && customConfiguration
        ? await this.prisma.customOrderCheckoutSession.findFirst({
            where: {
              buyerId: userId,
              customOrderId: null,
              checkoutIntent: {
                configurationId: customConfiguration.id,
                consumedAt: null,
                expiresAt: { gt: new Date() },
              },
            },
            select: { id: true, checkoutIntentId: true },
            orderBy: { createdAt: 'desc' },
          })
        : null;

    const [previousStandardOrder, previousCustomOrder] = userId
      ? await Promise.all([
          this.prisma.orderItem.findFirst({
            where: { buyerId: userId, productId },
            select: { id: true },
          }),
          this.prisma.customOrder.findFirst({
            where: {
              buyerId: userId,
              sourceType: CustomOrderSourceType.PRODUCT,
              sourceId: productId,
            },
            select: { id: true },
          }),
        ])
      : await Promise.all([Promise.resolve(null), Promise.resolve(null)]);

    const measurementRecord =
      sizeFitProfile?.measurements &&
      typeof sizeFitProfile.measurements === 'object' &&
      !Array.isArray(sizeFitProfile.measurements)
        ? (sizeFitProfile.measurements as Record<string, unknown>)
        : {};
    const requiredMeasurementKeys =
      customConfiguration?.requiredMeasurementKeys ?? [];
    const missingMeasurementKeys = requiredMeasurementKeys.filter((key) => {
      const raw = measurementRecord[key];
      const value =
        raw &&
        typeof raw === 'object' &&
        'value' in (raw as Record<string, unknown>)
          ? (raw as Record<string, unknown>).value
          : raw;
      const numeric = Number(value);
      return !Number.isFinite(numeric) || numeric <= 0;
    });

    const fittingState: BagFittingState =
      !customConfiguration || requiredMeasurementKeys.length === 0
        ? 'NOT_REQUIRED'
        : missingMeasurementKeys.length === 0
          ? 'COMPLETE'
          : missingMeasurementKeys.length === requiredMeasurementKeys.length
            ? 'MISSING'
            : 'PARTIAL';

    const standardEnabled =
      product.standardCheckoutEnabled !== false &&
      publicProduct &&
      inStock &&
      !isOwner;
    const customEnabled =
      product.customOrderEnabled === true &&
      Boolean(customConfiguration) &&
      publicProduct &&
      !isOwner;

    const canBag = standardEnabled || customEnabled;
    const bagMode: BagMode =
      standardEnabled && customEnabled
        ? 'STANDARD_OR_CUSTOM'
        : standardEnabled
          ? 'STANDARD'
          : customEnabled
            ? 'CUSTOM'
            : 'UNAVAILABLE';
    const stockState: BagStockState = !publicProduct
      ? 'UNAVAILABLE'
      : inStock
        ? 'IN_STOCK'
        : customEnabled
          ? 'CUSTOM_ONLY'
          : 'OUT_OF_STOCK';
    const hasPreviouslyBaggedOrOrdered = Boolean(
      cartItem || customBagLine || previousStandardOrder || previousCustomOrder,
    );
    const disabledReason = isOwner
      ? 'Brands cannot bag their own products.'
      : !publicProduct
        ? 'This product is unavailable.'
        : !standardEnabled &&
            !customEnabled &&
            product.customOrderEnabled === true &&
            !customConfiguration
          ? 'This product needs an active custom-order configuration before it can be bagged.'
          : !standardEnabled && !customEnabled && !inStock
            ? 'This product is out of stock.'
            : !standardEnabled && !customEnabled
              ? 'This product is not available for bagging.'
              : null;
    const heartbeatState: BagHeartbeatState = !canBag
      ? 'disabled'
      : cartItem || customBagLine
        ? 'currently_bagged'
        : hasPreviouslyBaggedOrOrdered
          ? 'previously_bagged'
          : 'not_bagged';
    const defaultAction: BagDefaultAction = !canBag
      ? 'DISABLED'
      : standardEnabled && customEnabled
        ? 'OPEN_SELECTOR'
        : standardEnabled && (requiresSize || requiresColor)
          ? 'OPEN_SELECTOR'
          : standardEnabled
            ? 'ADD_STANDARD'
            : fittingState === 'MISSING' || fittingState === 'PARTIAL'
              ? 'OPEN_FITTINGS'
              : 'OPEN_CUSTOM_FLOW';

    const response: BagStatusDto = {
      productId,
      canBag,
      bagMode,
      standard: {
        available: standardEnabled,
        alreadyBagged: Boolean(cartItem),
        cartItemId: cartItem?.id ?? null,
        requiresSize,
        requiresColor,
        selectedSize: cartItem?.selectedSize ?? null,
        selectedColor: cartItem?.selectedColor ?? null,
        sizes,
        colors,
        quantity: cartItem?.quantity ?? 0,
        stock: Number(product.totalStock || 0),
      },
      custom: {
        available: customEnabled,
        alreadyBagged: Boolean(customBagLine),
        checkoutSessionId: customBagLine?.id ?? null,
        checkoutIntentId: customBagLine?.checkoutIntentId ?? null,
        configurationId: customConfiguration?.id ?? null,
        requiredMeasurementKeys,
        requiredFreeformPointIds:
          customConfiguration?.requiredFreeformPointIds ?? [],
        fittingState,
        missingMeasurementKeys,
      },
      stockState,
      userState: {
        authenticated: Boolean(userId),
        isOwner,
        hasPreviouslyBaggedOrOrdered,
      },
      ui: {
        heartbeatState,
        defaultAction,
        disabledReason,
      },
    };

    return {
      ...response,
      baggable: response.canBag,
      reason: disabledReason
        ? disabledReason
        : !response.canBag
          ? 'NO_BAG_MODE'
          : null,
      modes: {
        standard: response.standard.available,
        customOrder: response.custom.available,
      },
      customOrder: {
        enabled: response.custom.available,
        inBag: response.custom.alreadyBagged,
        sessionId: response.custom.checkoutSessionId,
        checkoutIntentId: response.custom.checkoutIntentId,
        configurationId: response.custom.configurationId,
        requiredMeasurementKeys: response.custom.requiredMeasurementKeys,
        requiredFreeformPointIds: response.custom.requiredFreeformPointIds,
        fittingsComplete:
          response.custom.fittingState === 'COMPLETE' ||
          response.custom.fittingState === 'NOT_REQUIRED',
        missingMeasurementKeys: response.custom.missingMeasurementKeys,
      },
    };
  }

  async resolvePublicProductBySlug(slug: string, userId?: string) {
    const normalizedSlug = slug.trim();
    if (!normalizedSlug) {
      throw new NotFoundException('Product not found');
    }

    const product = await this.prisma.product.findFirst({
      where: {
        slug: normalizedSlug,
        deletedAt: null,
      },
      select: {
        ...PRODUCT_ELIGIBILITY_FIELDS,
        id: true,
        slug: true,
        name: true,
        isActive: true,
        publicationStatus: true,
        publishAt: true,
        archivedAt: true,
        deletedAt: true,
        totalStock: true,
        customOrderEnabled: true,
        collectionId: true,
        collection: {
          select: {
            id: true,
            title: true,
            description: true,
            status: true,
            visibility: true,
            isAvailableInStore: true,
            deletedAt: true,
          },
        },
        collections: {
          select: {
            collectionId: true,
            orderIndex: true,
            collection: {
              select: {
                id: true,
                title: true,
                description: true,
                status: true,
                visibility: true,
                isAvailableInStore: true,
                deletedAt: true,
              },
            },
          },
        },
        brand: {
          select: {
            ownerId: true,
            ...PRODUCT_ELIGIBILITY_BRAND_FIELDS,
          },
        },
        variants: {
          select: {
            size: true,
          },
        },
      },
    });

    if (!product) {
      throw new NotFoundException('Product not found');
    }

    const isOwner = Boolean(userId && product.brand.ownerId === userId);

    if (!isOwner) {
      if (!product.brand.isStoreOpen) {
        throw new NotFoundException('Store is closed');
      }
      if (!this.isProductPubliclyAvailable(product)) {
        throw new NotFoundException('Product not available');
      }
    }

    return {
      id: product.id,
      slug: product.slug,
      name: product.name,
    };
  }

  async resolvePublicStorefrontBySlug(slug: string) {
    const normalizedSlug = slug.trim();
    if (!normalizedSlug) {
      throw new NotFoundException('Storefront not found');
    }

    const user = await this.prisma.user.findUnique({
      where: { username: normalizedSlug },
      select: {
        id: true,
        username: true,
        type: true,
        brand: {
          select: {
            name: true,
            isStoreOpen: true,
          },
        },
      },
    });

    if (!user || user.type !== UserType.BRAND || !user.brand?.isStoreOpen) {
      throw new NotFoundException('Storefront not found');
    }

    return {
      ownerId: user.id,
      slug: this.canonicalStoreSlug(user),
      displayName: this.canonicalStoreName(user, user.brand),
    };
  }

  async getBrandProducts(
    brandId: string,
    options: {
      page?: number;
      limit?: number;
      cursor?: string;
      collectionId?: string;
      isActive?: boolean;
      category?: string;
      gender?: string;
      minPrice?: number;
      maxPrice?: number;
      sizes?: string[];
      colors?: string[];
      tags?: string[];
      onSale?: boolean;
      isFeatured?: boolean;
      sortBy?: 'newest' | 'price_asc' | 'price_desc' | 'popular';
      search?: string;
      requesterId?: string;
      includeDeleted?: boolean;
      onlyDeleted?: boolean;
      publicationStatus?: CollectionStatus;
      stock?: 'all' | 'in_stock' | 'out_of_stock' | 'low_stock';
    } = {},
  ) {
    const {
      page = 1,
      limit = 20,
      cursor,
      collectionId,
      isActive,
      publicationStatus,
      category,
      gender,
      minPrice,
      maxPrice,
      sizes,
      colors,
      tags,
      onSale,
      isFeatured,
      sortBy = 'newest',
      search,
      requesterId,
      includeDeleted,
      onlyDeleted,
      stock,
    } = options;

    const safePage = Math.max(1, Number(page) || 1);
    const safeLimit = Math.min(100, Math.max(1, Number(limit) || 20));

    const brand = await this.resolveBrandByIdOrOwner(brandId);
    if (!brand) {
      throw new NotFoundException('Store not found');
    }

    const isOwner = requesterId && brand.ownerId === requesterId;

    if (!isOwner && !brand.isStoreOpen) {
      throw new NotFoundException('Store is closed');
    }

    const where: Prisma.ProductWhereInput = {
      brandId: brand.id,
    };

    const andFilters: Prisma.ProductWhereInput[] = [];

    // Studio stock labels use aggregate totalStock, with an inclusive fixed
    // threshold of five (not an individual product's alert threshold).
    // This owner-only predicate must be shared by count and page.
    if (isOwner) {
      if (stock === 'in_stock') where.totalStock = { gt: 0 };
      else if (stock === 'out_of_stock') where.totalStock = 0;
      else if (stock === 'low_stock') where.totalStock = { gt: 0, lte: 5 };
    }

    if (isOwner) {
      andFilters.push({ NOT: this.expiredProductDraftWhere() });
      if (collectionId) {
        andFilters.push({
          collections: { some: { collectionId } },
        });
      }
      if (publicationStatus) {
        where.publicationStatus = publicationStatus;
      } else if (typeof isActive === 'boolean') {
        where.isActive = isActive;
      }
      if (onlyDeleted) {
        where.deletedAt = { not: null };
      } else if (!includeDeleted) {
        where.deletedAt = null;
      }
    } else {
      andFilters.push(eligibleProductWhere());
    }

    if (
      gender &&
      ['MALE', 'FEMALE', 'EVERYBODY'].includes(gender.toUpperCase())
    ) {
      where.gender = gender.toUpperCase() as CollectionType;
    }

    if (minPrice !== undefined || maxPrice !== undefined) {
      where.price = {};
      if (minPrice !== undefined) where.price.gte = minPrice;
      if (maxPrice !== undefined) where.price.lte = maxPrice;
    }

    if (sizes && sizes.length > 0) {
      where.sizes = { hasSome: sizes };
    }

    if (colors && colors.length > 0) {
      where.colors = { hasSome: colors };
    }

    if (tags && tags.length > 0) {
      const normalized = this.buildTagSet(tags);
      if (normalized.length > 0) {
        const blocked = isOwner ? new Set<string>() : await this.blockedPublicTags(normalized);
        where.tags = { hasSome: normalized.filter((tag) => !blocked.has(tag)) };
      }
    }

    if (typeof isFeatured === 'boolean') {
      where.isFeatured = isFeatured;
    }

    if (onSale) {
      const now = new Date();
      andFilters.push({
        salePrice: { not: null },
        OR: [
          { saleStartAt: null, saleEndAt: null },
          { saleStartAt: { lte: now }, saleEndAt: { gte: now } },
          { saleStartAt: { lte: now }, saleEndAt: null },
          { saleStartAt: null, saleEndAt: { gte: now } },
        ],
      });
    }

    if (search) {
      const normalizedSearch = this.normalizeTag(search).toLowerCase();
      const blocked = isOwner ? new Set<string>() : await this.blockedPublicTags([normalizedSearch]);
      andFilters.push({
        OR: [
          { name: { contains: search, mode: 'insensitive' } },
          { description: { contains: search, mode: 'insensitive' } },
          ...(normalizedSearch && !blocked.has(normalizedSearch)
            ? [{ tags: { hasSome: [normalizedSearch] } }]
            : []),
        ],
      });
    }

    if (category) {
      andFilters.push({
        collections: {
          some: {
            collection: { category: { slug: category } },
          },
        },
      });
    }

    if (andFilters.length > 0) {
      const existingAnd = Array.isArray(where.AND)
        ? where.AND
        : where.AND
          ? [where.AND]
          : [];
      where.AND = [...existingAnd, ...andFilters];
    }

    let orderBy: any = [{ createdAt: 'desc' }, { id: 'desc' }];
    switch (sortBy) {
      case 'price_asc':
        orderBy = [{ price: 'asc' }, { id: 'asc' }];
        break;
      case 'price_desc':
        orderBy = [{ price: 'desc' }, { id: 'desc' }];
        break;
      case 'popular':
        orderBy = [{ viewsCount: 'desc' }, { id: 'desc' }];
        break;
      default:
        orderBy = [{ createdAt: 'desc' }, { id: 'desc' }];
    }

    const useCursor = typeof cursor === 'string' && cursor.trim().length > 0;
    const skipValue = useCursor ? 1 : (safePage - 1) * safeLimit;

    const [products, total] = await Promise.all([
      this.prisma.product.findMany({
        where,
        orderBy,
        ...(useCursor ? { cursor: { id: cursor.trim() } } : {}),
        skip: skipValue,
        take: safeLimit,
        include: {
          collection: {
            select: {
              id: true,
              title: true,
              status: true,
              visibility: true,
              isAvailableInStore: true,
              deletedAt: true,
            },
          },
          collections: {
            select: {
              ...PRODUCT_ELIGIBILITY_FIELDS.collections.select,
              collectionId: true,
              orderIndex: true,
            },
          },
          brand: {
            select: {
              ...PRODUCT_ELIGIBILITY_BRAND_FIELDS,
              verificationStatus: true,
              id: true,
              name: true,
              logo: true,
              currency: true,
            },
          },
          categoryType: {
            select: { id: true, categoryId: true, slug: true, name: true },
          },
          variants: {
            select: {
              id: true,
              size: true,
              color: true,
              stock: true,
              price: true,
              sku: true,
              colorHex: true,
            },
          },
        },
      }),
      this.prisma.product.count({ where }),
    ]);

    const nextCursor =
      products.length > 0 ? products[products.length - 1].id : null;

    const blockedTags = isOwner
      ? new Set<string>()
      : await this.blockedPublicTags(products.flatMap((product) => product.tags ?? []));
    const baseItems = products
      .filter((p) => isOwner || (isEligibleProduct(p) && usableProductImage(p)))
      .map((p) =>
        this.transformProduct(
          { ...p, tags: (p.tags ?? []).filter((tag) => !blockedTags.has(tag)) },
          { includePrivateCollections: Boolean(isOwner) },
        ),
      );
    const productFilterRows = await this.getProductFilterRows(
      baseItems.map((item: any) => item.id).filter(Boolean),
    );
    const productFilterMap =
      this.buildProductFilterPayloadByProductId(productFilterRows);
    const urls = Array.from(
      new Set(
        baseItems
          .flatMap((p) =>
            Array.isArray((p as any).images) ? (p as any).images : [],
          )
          .filter((u) => typeof u === 'string' && u.length > 0),
      ),
    );

    const uploadByUrl = new Map<
      string,
      {
        id: string;
        s3Url: string;
        s3Key: string | null;
        productAttachmentPendingAt: Date | null;
        isPublic: boolean;
        width: number | null;
        height: number | null;
      }
    >();
    if (urls.length > 0) {
      const uploads = await this.prisma.fileUpload.findMany({
        where: { s3Url: { in: urls }, productAttachmentPendingAt: null },
        select: {
          id: true,
          s3Url: true,
          s3Key: true,
          productAttachmentPendingAt: true,
          isPublic: true,
          width: true,
          height: true,
        },
      });
      for (const u of uploads) uploadByUrl.set(u.s3Url, u);
    }

    const displayUrlByRawUrl = new Map<string, string>();
    await Promise.all(
      urls.map(async (url) => {
        const upload = uploadByUrl.get(url);
        if (!upload) return;
        const resolved = await this.resolveProductDisplayUrl(upload);
        if (resolved) displayUrlByRawUrl.set(url, resolved);
      }),
    );

    const itemsWithMedia = baseItems.map((base: any) => {
      const images: string[] = Array.isArray(base.images)
        ? base.images.filter((url: string) => Boolean(url) && (!isProductAttachmentReference(url) || uploadByUrl.get(url)?.productAttachmentPendingAt === null))
        : [];
      const filterPayload = productFilterMap.get(base.id) ?? {
        filters: [],
        filterValueIds: [],
        filterSelection: {},
      };
      if (images.length === 0) {
        return {
          ...base,
          ...filterPayload,
          images,
          thumbnail: !isProductAttachmentReference(base.thumbnail) || uploadByUrl.get(base.thumbnail)?.productAttachmentPendingAt === null ? base.thumbnail : null,
          media: [],
          mediaIds: [],
        };
      }
      const media = images.map((url: string) => {
        const upload = uploadByUrl.get(url);
        return {
          id: upload?.id ?? url,
          fileUploadId: upload?.id ?? null,
          url: displayUrlByRawUrl.get(url) ?? url,
          sourceUrl: url,
          type: 'image',
          width: this.normalizedMediaDimension(upload?.width),
          height: this.normalizedMediaDimension(upload?.height),
          aspectRatio: this.resolveMediaAspectRatio(upload),
          isPrimary: !!base.thumbnail && url === base.thumbnail,
        };
      });
      return {
        ...base,
        ...filterPayload,
        images,
        media,
        mediaIds: media.map((m) => m.id),
        thumbnail: base.thumbnail && (!isProductAttachmentReference(base.thumbnail) || uploadByUrl.get(base.thumbnail)?.productAttachmentPendingAt === null)
          ? (displayUrlByRawUrl.get(base.thumbnail) ?? base.thumbnail)
          : (isProductAttachmentReference(base.thumbnail) ? null : base.thumbnail),
      };
    });

    return {
      catalogScope: { brandId: brand.id, ownerId: brand.ownerId },
      items: itemsWithMedia,
      total,
      page: safePage,
      limit: safeLimit,
      totalPages: Math.ceil(total / safeLimit),
      hasNextPage: safePage * safeLimit < total,
      nextCursor,
    };
  }

  async restoreProduct(brandOwnerId: string, productId: string) {
    const product = await this.prisma.product.findFirst({
      where: { id: productId },
      include: { brand: true },
    });

    if (!product) {
      throw new NotFoundException('Product not found');
    }

    await this.assertCanManageBrandCatalog(
      brandOwnerId,
      product.brandId,
      product.brand.ownerId,
      BRAND_PERMISSIONS.CATALOG_DELETE,
      'You can only restore your own products',
    );

    if (!product.deletedAt) {
      throw new BadRequestException('Product is not deleted');
    }

    const previousIndexedTags = this.getIndexedProductTags(
      product,
      product.tags ?? [],
    );

    const restored = await withSecurityWrite(this.prisma, async (tx) => tx.product.update({
      where: { id: productId },
      data: { deletedAt: null, isActive: false },
      include: {
        collections: { select: { collectionId: true, orderIndex: true } },
        brand: { select: { id: true, name: true, logo: true, currency: true } },
        variants: true,
      },
    }));

    const nextIndexedTags = this.getIndexedProductTags(
      restored,
      restored.tags ?? [],
    );
    if (
      this.systemTags &&
      !this.areTagsEqual(previousIndexedTags, nextIndexedTags)
    ) {
      await this.systemTags.syncTags(previousIndexedTags, nextIndexedTags);
      this.systemTagsCache = null;
    }
    if (
      this.tagIndex &&
      !this.areTagsEqual(previousIndexedTags, nextIndexedTags)
    ) {
      await this.tagIndex.syncEntityTags(
        TAG_ENTITY_TYPE.PRODUCT,
        productId,
        previousIndexedTags,
        nextIndexedTags,
        { maxCount: 30 },
      );
    }

    return this.attachProductMedia(restored, { includeOwnerFinancials: true });
  }


  private toMoneyNumber(value: unknown): number | null {
    if (value === null || value === undefined) return null;
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }

  private buildBagVariantLabel(args: {
    selectedSize?: string | null;
    selectedColor?: string | null;
  }): string {
    return [args.selectedSize, args.selectedColor]
      .map((value) => String(value ?? '').trim())
      .filter(Boolean)
      .join(', ');
  }

  private buildSingleItemBagMessage(args: {
    productName: string;
    brandName?: string | null;
    selectedSize?: string | null;
    selectedColor?: string | null;
  }): string {
    const variant = this.buildBagVariantLabel(args);
    const variantText = variant ? ` (${variant})` : '';
    const brandText = args.brandName ? ` by ${args.brandName}` : '';
    return `You've successfully bagged ${args.productName}${brandText}${variantText}. Check out soon before your size sells out or the price changes.`;
  }

  private async notifyBuyerBagItemAdded(args: {
    userId: string;
    productId: string;
    productName: string;
    brandName?: string | null;
    brandId?: string | null;
    currency?: string | null;
    price?: number | null;
    quantity: number;
    selectedSize?: string | null;
    selectedColor?: string | null;
  }): Promise<void> {
    if (!this.notifications) return;

    const message = this.buildSingleItemBagMessage(args);

    try {
      await this.notifications.create(args.userId, NT_BAG_ITEM_ADDED, {
        payload: {
          action: 'BAG_ITEM_ADDED',
          productId: args.productId,
          productName: args.productName,
          brandName: args.brandName ?? undefined,
          brandId: args.brandId ?? undefined,
          quantity: args.quantity,
          selectedSize: args.selectedSize ?? null,
          selectedColor: args.selectedColor ?? null,
          currency: args.currency ?? undefined,
          price: args.price ?? undefined,
          targetUrl: '/bag',
          message,
        },
        target: {
          type: 'SYSTEM',
          id: BAG_NOTIFICATION_TARGET_ID,
          // No `preview`. It is a CONTENT TITLE (clients render it as the thing
          // acted upon, and native feeds it to an image loader), so the literal
          // "Bag" surfaced as a stray word at the end of the row. The item's
          // name is in `productName` and in the message itself.
        },
        dedupeMs: 60_000,
      });
    } catch (error) {
      this.logger.warn(
        `Failed to create bag confirmation notification for user=${args.userId} product=${args.productId}: ${String(error)}`,
      );
    }
  }

  @Cron(CronExpression.EVERY_30_MINUTES)
  async handleBagCheckoutReminders() {
    if (!this.notifications) return;

    const cutoff = new Date(Date.now() - BAG_CHECKOUT_REMINDER_INTERVAL_MS);
    const cartItems = await this.prisma.cartItem.findMany({
      where: {
        updatedAt: { lte: cutoff },
        product: {
          deletedAt: null,
          archivedAt: null,
          isActive: true,
          publicationStatus: CollectionStatus.PUBLISHED,
          brand: { isStoreOpen: true },
        },
      },
      select: {
        userId: true,
        quantity: true,
        updatedAt: true,
        product: {
          select: {
            id: true,
            name: true,
          },
        },
      },
      orderBy: { updatedAt: 'asc' },
      take: 500,
    });

    if (cartItems.length === 0) return;

    const byUser = new Map<
      string,
      Array<{
        quantity: number;
        updatedAt: Date;
        product: { id: string; name: string };
      }>
    >();

    for (const item of cartItems) {
      const bucket = byUser.get(item.userId) ?? [];
      bucket.push({
        quantity: item.quantity,
        updatedAt: item.updatedAt,
        product: item.product,
      });
      byUser.set(item.userId, bucket);
    }

    const events: NotificationEvent[] = [];
    for (const [userId, items] of byUser) {
      const sorted = [...items].sort(
        (a, b) => a.updatedAt.getTime() - b.updatedAt.getTime(),
      );
      const itemCount = sorted.reduce(
        (sum, item) => sum + Math.max(1, Number(item.quantity ?? 1)),
        0,
      );
      const topItemTitle = sorted[0]?.product?.name || 'Your item';
      const message =
        itemCount > 1
          ? `${topItemTitle} and ${itemCount - 1} more item${itemCount - 1 === 1 ? '' : 's'} are still in your bag. Check out soon before sizes sell out or prices change.`
          : `${topItemTitle} is still in your bag. Check out soon before it sells out or the price changes.`;

      events.push({
        recipientId: userId,
        type: NT_BAG_CHECKOUT_REMINDER,
        opts: {
          payload: {
            action: 'BAG_CHECKOUT_REMINDER',
            itemCount,
            topItemTitle,
            otherItemCount: Math.max(0, itemCount - 1),
            targetUrl: '/bag',
            message,
          },
          target: {
            type: 'SYSTEM',
            id: BAG_NOTIFICATION_TARGET_ID,
            preview: 'Bag',
          },
          dedupeMs: BAG_CHECKOUT_REMINDER_INTERVAL_MS,
        },
      });
    }
    const outcomes = await this.notifications.createEvents(events);
    outcomes.forEach((outcome, index) => {
      if (outcome.status === 'rejected') {
        this.logger.warn(
          `Failed to create bag checkout reminder for user=${events[index].recipientId}: ${String(outcome.reason)}`,
        );
      }
    });
  }

  private nudgeBrandUnverifiedOrderAttempt(
    brandId: string,
    ownerId?: string | null,
  ): void {
    void (async () => {
      try {
        const recipientId =
          ownerId ??
          (
            await this.prisma.brand.findUnique({
              where: { id: brandId },
              select: { ownerId: true },
            })
          )?.ownerId;
        if (!recipientId) return;
        await this.notifications?.create(
          recipientId,
          NotificationType.VERIFICATION_NUDGE,
          {
            payload: {
              brandId,
              targetUrl: '/studio/verification',
              message: BRAND_ORDER_VERIFICATION_NUDGE_MESSAGE,
            },
            dedupeMs: 24 * 60 * 60 * 1000,
          },
        );
      } catch (error) {
        this.logger.warn(
          `Failed to send unverified-order-attempt nudge for brand=${brandId}: ${String(error)}`,
        );
      }
    })();
  }

  async addToCart(userId: string, dto: AddToCartDto) {
    const quantityToAdd = requireCartQuantity(dto.quantity === undefined ? 1 : dto.quantity);
    const actingUser = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { type: true },
    });
    if (actingUser?.type === 'BRAND') {
      throw new ForbiddenException(
        'Brand accounts cannot bag items. Use a buyer account to shop.',
      );
    }

    const product = await this.prisma.product.findFirst({
      where: {
        id: dto.productId,
        deletedAt: null,
        isActive: true,
        publicationStatus: CollectionStatus.PUBLISHED,
        brand: { isStoreOpen: true, owner: ownerInGoodStandingWhere() },
        OR: [
          { collections: { none: {} } },
          {
            collections: {
              some: {
                collection: {
                  isAvailableInStore: true,
                  status: 'PUBLISHED',
                  deletedAt: null,
                },
              },
            },
          },
        ],
      },
      include: {
        variants: true,
        brand: {
          select: {
            ownerId: true,
            name: true,
            currency: true,
            verificationStatus: true,
          },
        },
      },
    });

    if (!product) {
      throw new NotFoundException('Product not found or unavailable');
    }
    if (!isBrandStoreVerified(product.brand?.verificationStatus)) {
      this.nudgeBrandUnverifiedOrderAttempt(
        product.brandId,
        product.brand?.ownerId,
      );
      throw new ForbiddenException(BRAND_ORDER_VERIFICATION_MESSAGE);
    }
    const resolvedBrandOwnerId =
      product.brand?.ownerId ??
      (
        await this.prisma.brand.findUnique({
          where: { id: product.brandId },
          select: { ownerId: true },
        })
      )?.ownerId;

    if (resolvedBrandOwnerId === userId || product.brandId === userId) {
      throw new ForbiddenException('You cannot add your own product to cart');
    }

    const variants = Array.isArray((product as any).variants)
      ? ((product as any).variants as any[])
      : [];
    const hasVariantSizes = variants.some((v) => v.size);
    const hasVariantColors = variants.some((v) => v.color);
    const availableProductSizes = new Set<string>([
      ...(Array.isArray(product.sizes) ? product.sizes : []),
      ...variants
        .map((variant) => variant.size)
        .filter(
          (size): size is string =>
            typeof size === 'string' && size.trim().length > 0,
        ),
    ]);
    let resolvedSelectedSize = dto.selectedSize || null;
    let recommendationSnapshot: Record<string, any> | null =
      dto.sizeRecommendationSnapshot &&
      typeof dto.sizeRecommendationSnapshot === 'object'
        ? dto.sizeRecommendationSnapshot
        : null;
    const sizeFitProfile = await (
      this.prisma as any
    ).userSizeFitProfile.findUnique({
      where: { userId },
      select: {
        autoSizeRecommendation: true,
        measurements: true,
        lastUpdatedAt: true,
        updatedAt: true,
        requireUpdateEveryDays: true,
      },
    });

    if (!resolvedSelectedSize && this.sizeComputationService) {
      if (sizeFitProfile?.autoSizeRecommendation === 'ON') {
        const recommendation = await this.sizeComputationService
          .computeProductRecommendation(userId, product.id)
          .catch(() => null);
        if (
          recommendation?.recommendedSize &&
          (availableProductSizes.size === 0 ||
            availableProductSizes.has(recommendation.recommendedSize))
        ) {
          resolvedSelectedSize = recommendation.recommendedSize;
          recommendationSnapshot = this.sizeComputationService.toSnapshotJson(
            recommendation,
            { selectedSize: resolvedSelectedSize },
          );
        }
      }
    }

    if (
      (hasVariantSizes || product.sizes.length > 0) &&
      !resolvedSelectedSize
    ) {
      throw new BadRequestException('Please select a size');
    }
    if (
      resolvedSelectedSize &&
      availableProductSizes.size > 0 &&
      !availableProductSizes.has(resolvedSelectedSize)
    ) {
      throw new BadRequestException('Invalid size selected');
    }

    if ((hasVariantColors || product.colors.length > 0) && !dto.selectedColor) {
      throw new BadRequestException('Please select a color');
    }
    if (dto.selectedColor && !product.colors.includes(dto.selectedColor)) {
      throw new BadRequestException('Invalid color selected');
    }

    const sizingPayload = this.resolveCartItemSizing(
      product,
      {
        sizingMode: dto.sizingMode,
        requiredMeasurementKeys: dto.requiredMeasurementKeys,
        sizeFitData: dto.sizeFitData ?? null,
        measurementOverrideAccepted: dto.measurementOverrideAccepted,
        sizeFitProfile,
      },
      product.name,
    );

    if (!recommendationSnapshot && this.sizeComputationService) {
      const recommendation = await this.sizeComputationService
        .computeProductRecommendation(userId, product.id, {
          selectedSize: resolvedSelectedSize,
          measurementsOverride:
            sizingPayload.sizeFitData?.measurements ??
            sizingPayload.sizeFitData ??
            null,
        })
        .catch(() => null);
      if (recommendation) {
        recommendationSnapshot = this.sizeComputationService.toSnapshotJson(
          recommendation,
          { selectedSize: resolvedSelectedSize },
        );
      }
    }

    const resultingQuantity = await withCartTransaction(
      this.prisma,
      userId,
      async (tx) => {
        const existingItem = await tx.cartItem.findFirst({
          where: {
            userId,
            productId: dto.productId,
            selectedSize: resolvedSelectedSize,
            selectedColor: dto.selectedColor || null,
          },
        });

        const resultingQuantity = existingItem
          ? existingItem.quantity + quantityToAdd
          : quantityToAdd;
        const selectedVariant =
          variants.length > 0
            ? variants.find(
                (v) =>
                  (v.size || null) === resolvedSelectedSize &&
                  (v.color || null) === (dto.selectedColor || null),
              )
            : null;

        requireCartQuantity(resultingQuantity);

        if (variants.length > 0 && !selectedVariant) {
          throw new BadRequestException('Selected variant is not available');
        }

        if (product.trackInventory && !product.allowBackorders) {
          if (selectedVariant) {
            const available = Number(selectedVariant.stock || 0);
            if (available < resultingQuantity) {
              throw new BadRequestException(
                `Only ${available} items available for the selected variant`,
              );
            }
          } else if (resolvedSelectedSize && product.sizeStock) {
            const sizeStock = product.sizeStock as Record<string, number>;
            const available = sizeStock[resolvedSelectedSize] || 0;
            if (available < resultingQuantity) {
              throw new BadRequestException(
                `Only ${available} items available in size ${resolvedSelectedSize}`,
              );
            }
          } else if (product.totalStock < resultingQuantity) {
            throw new BadRequestException(
              `Only ${product.totalStock} items available`,
            );
          }
        }

        if (dto.sizeFitData) {
          await this.syncMeasurementsToProfile(userId, dto.sizeFitData, tx);
        }
        if (existingItem) {
          await tx.cartItem.update({
            where: { id: existingItem.id },
            data: {
              quantity: resultingQuantity,
              sizingMode: sizingPayload.sizingMode,
              requiredMeasurementKeys: sizingPayload.requiredMeasurementKeys,
              sizeFitData: sizingPayload.sizeFitData,
              sizeRecommendationSnapshot: recommendationSnapshot,
            },
          });
        } else {
          await tx.cartItem.create({
            data: {
              id: uuidv4(),
              userId,
              productId: dto.productId,
              quantity: quantityToAdd,
              selectedSize: resolvedSelectedSize,
              selectedColor: dto.selectedColor || null,
              sizingMode: sizingPayload.sizingMode,
              requiredMeasurementKeys: sizingPayload.requiredMeasurementKeys,
              sizeFitData: sizingPayload.sizeFitData,
              sizeRecommendationSnapshot: recommendationSnapshot,
              ...resolveDiscoveryAttribution(dto),
            },
          });
        }
        return resultingQuantity;
      },
    );

    await this.notifyBuyerBagItemAdded({
      userId,
      productId: product.id,
      productName: product.name,
      brandName: product.brand?.name ?? null,
      brandId: product.brandId,
      currency: product.currency ?? product.brand?.currency ?? null,
      price: this.toMoneyNumber(
        resolveProductPrice(product)?.effectivePrice ?? product.price,
      ),
      quantity: resultingQuantity,
      selectedSize: resolvedSelectedSize,
      selectedColor: dto.selectedColor || null,
    });

    return this.getCart(userId);
  }

  async getCart(userId: string) {
    const items = await this.prisma.cartItem.findMany({
      where: { userId },
      include: {
        product: {
          include: {
            brand: {
              select: {
                id: true,
                name: true,
                currency: true,
                isStoreOpen: true,
                ownerId: true,
                owner: { select: { ...OWNER_STANDING_SELECT, deactivatedAt: true } },
                policy: { select: { shippingRules: true } },
              },
            },
            collections: {
              select: {
                collectionId: true,
                collection: {
                  select: {
                    id: true,
                    status: true,
                    visibility: true,
                    isAvailableInStore: true,
                    deletedAt: true,
                  },
                },
              },
            },
            variants: true,
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });

    const unavailableItemIds: string[] = [];
    const availableItems = items.filter((item) => {
      const product = item.product;
      if (!product) {
        unavailableItemIds.push(item.id);
        return false;
      }

      // Preserve the owned cart selection when stock dries up. Keep existing
      // storefront publication/access checks and reject withdrawn/revoked owners,
      // but do not turn catalog merchandising (e.g. missing image) into deletion
      // of an existing cart line. Inventory is projected separately.
      const isProductVisible =
        !product.deletedAt &&
        !product.archivedAt &&
        product.isActive &&
        product.publicationStatus === CollectionStatus.PUBLISHED &&
        (!product.publishAt || product.publishAt <= new Date()) &&
        Boolean(product.brand?.isStoreOpen) &&
        product.brand?.ownerId !== userId &&
        !product.brand?.owner?.deactivatedAt &&
        ownerInGoodStanding(product.brand?.owner) &&
        this.hasPublicStoreAccess(product);

      if (!isProductVisible) {
        unavailableItemIds.push(item.id);
        return false;
      }

      return true;
    });

    if (unavailableItemIds.length > 0) {
      await withSecurityWrite(this.prisma, async (tx) => tx.cartItem.deleteMany({
        where: { userId, id: { in: unavailableItemIds } },
      }));
    }

    const cartItems = availableItems.map((item) => {
      const product = item.product;
      const isOnSale = this.isProductOnSale(product);

      const variants = Array.isArray((product as any).variants)
        ? ((product as any).variants as any[])
        : [];
      const selectedVariant =
        variants.length > 0
          ? variants.find(
              (v) =>
                (v.size || null) === (item.selectedSize || null) &&
                (v.color || null) === (item.selectedColor || null),
            )
          : null;

      const staleSelection = (variants.length > 0 && !selectedVariant) ||
        (product.sizes.length > 0 && (!item.selectedSize || !product.sizes.includes(item.selectedSize))) ||
        (product.colors.length > 0 && (!item.selectedColor || !product.colors.includes(item.selectedColor)));
      const stockLimit =
        staleSelection
          ? 0
          : product.trackInventory && !product.allowBackorders
            ? Number(selectedVariant
                ? selectedVariant.stock
                : item.selectedSize && product.sizeStock
                  ? (product.sizeStock as Record<string, number>)[item.selectedSize] ?? 0
                  : product.totalStock)
            : MAX_CART_QUANTITY;
      const maxQuantity = Number.isSafeInteger(stockLimit)
        ? Math.max(0, Math.min(MAX_CART_QUANTITY, stockLimit))
        : 0;

      const basePrice = selectedVariant?.price
        ? Number(selectedVariant.price)
        : Number(product.price);

      const effectivePrice = selectedVariant?.price
        ? basePrice
        : isOnSale && product.salePrice
          ? Number(product.salePrice)
          : basePrice;

      return {
        id: item.id,
        productId: item.productId,
        quantity: item.quantity,
        maxQuantity,
        selectedSize: item.selectedSize,
        selectedColor: item.selectedColor,
        sizingMode: item.sizingMode,
        requiredMeasurementKeys: item.requiredMeasurementKeys,
        sizeFitData:
          item.sizeFitData && typeof item.sizeFitData === 'object'
            ? item.sizeFitData
            : null,
        sizeRecommendationSnapshot:
          item.sizeRecommendationSnapshot &&
          typeof item.sizeRecommendationSnapshot === 'object'
            ? item.sizeRecommendationSnapshot
            : null,
        product: {
          id: product.id,
          name: product.name,
          thumbnail: product.thumbnail,
          price: Number(product.price),
          salePrice: product.salePrice ? Number(product.salePrice) : null,
          isOnSale,
          effectivePrice,
          sizes: product.sizes,
          colors: product.colors,
          totalStock: product.totalStock,
          sizeStock: product.sizeStock,
          currency: product.currency || item.product.brand.currency || 'NGN',
          variants: variants.map((v) => ({
            id: v.id,
            size: v.size,
            color: v.color,
            sku: v.sku,
            price: v.price ? Number(v.price) : null,
            stock: v.stock,
            colorHex: v.colorHex,
          })),
        },
        brand: { id: product.brand.id, name: product.brand.name, currency: product.brand.currency,
          isStoreOpen: product.brand.isStoreOpen, ownerId: product.brand.ownerId,
          orderCancellationWindow: readCancellationWindow(product.brand.policy?.shippingRules) },
        itemTotal: effectivePrice * item.quantity,
      };
    });

    const subtotal = cartItems.reduce((sum, item) => sum + item.itemTotal, 0);

    return {
      items: cartItems,
      itemCount: cartItems.length,
      totalQuantity: cartItems.reduce((sum, item) => sum + item.quantity, 0),
      subtotal,
      currency: cartItems[0]?.brand?.currency || 'NGN',
    };
  }

  async updateCartItem(
    userId: string,
    cartItemId: string,
    dto: UpdateCartItemDto,
  ) {
    requireCartQuantity(dto.quantity);
    await withCartTransaction(this.prisma, userId, async (tx) => {
      const item = await tx.cartItem.findFirst({
        where: { id: cartItemId, userId },
        include: { product: { include: { variants: true } } },
      });

      if (!item) {
        throw new NotFoundException('Cart item not found');
      }

      const variants = Array.isArray((item.product as any).variants)
        ? ((item.product as any).variants as any[])
        : [];
      const match = variants.find(
        (v) =>
          (v.size || null) === (item.selectedSize || null) &&
          (v.color || null) === (item.selectedColor || null),
      );
      if ((variants.length > 0 && !match) ||
          (item.product.sizes?.length > 0 && (!item.selectedSize || !item.product.sizes.includes(item.selectedSize))) ||
          (item.product.colors?.length > 0 && (!item.selectedColor || !item.product.colors.includes(item.selectedColor)))) {
        throw new BadRequestException('Selected variant is not available');
      }
      if (item.product.trackInventory && !item.product.allowBackorders) {
        if (variants.length > 0) {
          const available = Number(match.stock || 0);
          if (available < dto.quantity) {
            throw new BadRequestException(`Only ${available} items available`);
          }
        } else if (item.selectedSize && item.product.sizeStock) {
          const sizeStock = item.product.sizeStock as Record<string, number>;
          const available = sizeStock[item.selectedSize] || 0;
          if (available < dto.quantity) {
            throw new BadRequestException(`Only ${available} items available`);
          }
        } else if (item.product.totalStock < dto.quantity) {
          throw new BadRequestException(
            `Only ${item.product.totalStock} items available`,
          );
        }
      }

      await tx.cartItem.update({
        where: { id: cartItemId },
        data: { quantity: dto.quantity },
      });
    });

    return this.getCart(userId);
  }

  async removeFromCart(userId: string, cartItemId: string) {
    await withCartTransaction(this.prisma, userId, async (tx) => {
      const item = await tx.cartItem.findFirst({
        where: { id: cartItemId, userId },
      });

      if (!item) {
        throw new NotFoundException('Cart item not found');
      }

      await tx.cartItem.delete({ where: { id: cartItemId } });
    });

    return this.getCart(userId);
  }

  async clearCart(userId: string) {
    await withCartTransaction(this.prisma, userId, (tx) =>
      tx.cartItem.deleteMany({ where: { userId } }),
    );
    return { success: true, message: 'Cart cleared' };
  }


  private resolveWishlistAvailability(
    product: any,
    userId: string,
  ): {
    status:
      | 'AVAILABLE'
      | 'OUT_OF_STOCK'
      | 'ARCHIVED'
      | 'DELETED'
      | 'UNPUBLISHED'
      | 'STORE_CLOSED'
      | 'OWN_PRODUCT';
    reason:
      | 'available'
      | 'out_of_stock'
      | 'archived'
      | 'deleted'
      | 'not_in_store'
      | 'store_closed'
      | 'own_product';
    isAvailable: boolean;
    canAddToCart: boolean;
  } {
    if (product.deletedAt) {
      return {
        status: 'DELETED',
        reason: 'deleted',
        isAvailable: false,
        canAddToCart: false,
      };
    }

    if (product.archivedAt || !product.isActive) {
      return {
        status: 'ARCHIVED',
        reason: 'archived',
        isAvailable: false,
        canAddToCart: false,
      };
    }

    if (!product.brand?.isStoreOpen) {
      return {
        status: 'STORE_CLOSED',
        reason: 'store_closed',
        isAvailable: false,
        canAddToCart: false,
      };
    }

    if (product.brand?.ownerId === userId) {
      return {
        status: 'OWN_PRODUCT',
        reason: 'own_product',
        isAvailable: false,
        canAddToCart: false,
      };
    }

    if (!this.isProductPubliclyAvailable(product)) {
      const onlyStockMissing = this.isProductPubliclyAvailable({
        ...product,
        totalStock: 1,
      });
      return {
        status: onlyStockMissing ? 'OUT_OF_STOCK' : 'UNPUBLISHED',
        reason: onlyStockMissing ? 'out_of_stock' : 'not_in_store',
        isAvailable: false,
        canAddToCart: false,
      };
    }

    const isOutOfStock =
      Boolean(product.trackInventory) &&
      !product.allowBackorders &&
      Number(product.totalStock ?? 0) <= 0 &&
      !this.shouldAllowCustomOrderCarry(product);

    if (isOutOfStock) {
      return {
        status: 'OUT_OF_STOCK',
        reason: 'out_of_stock',
        isAvailable: false,
        canAddToCart: false,
      };
    }

    return {
      status: 'AVAILABLE',
      reason: 'available',
      isAvailable: true,
      canAddToCart: true,
    };
  }

  async addToWishlist(userId: string, dto: AddToWishlistDto) {
    const product = await this.prisma.product.findFirst({
      where: {
        id: dto.productId,
        deletedAt: null,
        isActive: true,
        publicationStatus: CollectionStatus.PUBLISHED,
        brand: { isStoreOpen: true },
        OR: [
          { collections: { none: {} } },
          {
            collections: {
              some: {
                collection: {
                  isAvailableInStore: true,
                  status: 'PUBLISHED',
                  deletedAt: null,
                },
              },
            },
          },
        ],
      },
      include: {
        brand: {
          select: {
            ownerId: true,
          },
        },
        variants: {
          select: {
            size: true,
          },
        },
      },
    });

    if (!product) {
      throw new NotFoundException('Product not found');
    }
    if (!this.isProductPubliclyInventoryEligible(product)) {
      throw new NotFoundException('Product not found');
    }
    if (product.brand?.ownerId === userId) {
      throw new ForbiddenException(
        'You cannot add your own product to wishlist',
      );
    }

    const existing = await this.prisma.wishlistItem.findUnique({
      where: { userId_productId: { userId, productId: dto.productId } },
    });

    if (existing) {
      return {
        success: true,
        message: 'Already in wishlist',
        isWishlisted: true,
      };
    }

    await withSecurityWrite(this.prisma, async (tx) => tx.wishlistItem.createMany({
      data: [{ id: uuidv4(), userId, productId: dto.productId }],
      skipDuplicates: true,
    }));

    return { success: true, message: 'Added to wishlist', isWishlisted: true };
  }

  async removeFromWishlist(userId: string, productId: string) {
    const deleted = await withSecurityWrite(this.prisma, async (tx) => tx.wishlistItem.deleteMany({
      where: { userId, productId },
    }));

    return {
      success: true,
      message:
        deleted.count > 0 ? 'Removed from wishlist' : 'Item already removed',
      isWishlisted: false,
    };
  }

  async getWishlist(userId: string, page = 1, limit = 20) {
    const [items, total] = await Promise.all([
      this.prisma.wishlistItem.findMany({
        where: { userId },
        include: {
          product: {
            include: {
              brand: {
                select: {
                  id: true,
                  name: true,
                  logo: true,
                  currency: true,
                  isStoreOpen: true,
                  ownerId: true,
                  verificationStatus: true,
                  ...PRODUCT_ELIGIBILITY_BRAND_FIELDS,
                },
              },
              collections: {
                select: {
                  collectionId: true,
                  collection: {
                    select: {
                      id: true,
                      status: true,
                      visibility: true,
                      isAvailableInStore: true,
                      deletedAt: true,
                    },
                  },
                },
              },
              variants: true,
            },
          },
        },
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.wishlistItem.count({ where: { userId } }),
    ]);

    const blockedTags = await this.blockedPublicTags(
      items.flatMap((item) => item.product.tags ?? []),
    );
    const wishlistItems = items.map((item) => {
      const availability = this.resolveWishlistAvailability(
        item.product,
        userId,
      );
      return {
        id: item.id,
        addedAt: item.createdAt,
        product: this.isProductPubliclyAvailable(item.product)
          ? this.transformProduct({
              ...item.product,
              tags: (item.product.tags ?? []).filter((tag) => !blockedTags.has(tag)),
            })
          : this.transformProduct({
              id: item.productId,
              name: 'Unavailable piece',
              price: 0,
              currency: 'NGN',
              images: [],
              thumbnail: null,
              sizes: [],
              variants: [],
              collections: [],
            }),
        availabilityStatus: availability.status,
        availabilityReason: availability.reason,
        isAvailable: availability.isAvailable,
        canAddToCart: availability.canAddToCart,
      };
    });

    return {
      items: wishlistItems,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    };
  }

  async isInWishlist(userId: string, productId: string) {
    const item = await this.prisma.wishlistItem.findUnique({
      where: {
        userId_productId: { userId, productId },
      },
      select: { id: true },
    });
    return { isWishlisted: Boolean(item) };
  }


  private isProductOnSale(
    product: ProductPriceInput,
    now = new Date(),
  ): boolean {
    return resolveProductPrice(product, now)?.isOnSale ?? false;
  }

  private hasPublicStoreAccess(
    product: { collections?: Array<any> } | null | undefined,
  ): boolean {
    const links = Array.isArray(product?.collections)
      ? product.collections
      : [];
    if (links.length === 0) return true;

    return links.some((link: any) => {
      const collection = link?.collection;
      if (!collection) return false;
      if (collection.deletedAt) return false;
      return collection.isAvailableInStore && collection.status === 'PUBLISHED';
    });
  }

  private isProductPubliclyAvailable(product: ProductEligibilityRow): boolean {
    return isEligibleProduct(product) && Boolean(usableProductImage(product));
  }

  private shouldAllowCustomOrderCarry(product: {
    totalStock?: number | null;
    customOrderEnabled?: boolean | null;
    variants?: Array<{ size?: string | null } | null> | null;
  }): boolean {
    return this.canBagOutOfStockCustomOrderProduct(product);
  }

  private transformProduct(
    product: any,
    options?: {
      includeOwnerFinancials?: boolean;
      includePrivateCollections?: boolean;
    },
  ) {
    const collectionLinks = Array.isArray(product?.collections)
      ? product.collections.filter(
          (link: any) =>
            options?.includePrivateCollections ||
            options?.includeOwnerFinancials ||
            isPublicStoreCollectionMembership(link?.collection),
        )
      : [];
    const sortedCollections = [...collectionLinks].sort(
      (a, b) => (a.orderIndex ?? 0) - (b.orderIndex ?? 0),
    );
    const primaryCollectionId = sortedCollections[0]?.collectionId ?? null;
    const collectionIds = sortedCollections.map((c) => c.collectionId);
    const pricing = resolveProductPrice(product);
    const isOnSale = pricing?.isOnSale ?? false;
    const effectivePrice = Number(pricing?.effectivePrice ?? product.price);

    let discountPercent: number | null = null;
    if (isOnSale && product.salePrice) {
      discountPercent = Math.round(
        ((Number(product.price) - Number(product.salePrice)) /
          Number(product.price)) *
          100,
      );
    }

    const variants = Array.isArray(product?.variants) ? product.variants : [];

    const sizeAvailability = (product.sizes || []).map((size: string) => {
      if (variants.length > 0) {
        const stock = variants
          .filter((v: any) => (v.size || null) === size)
          .reduce((sum: number, v: any) => sum + Number(v.stock || 0), 0);
        return { size, inStock: stock > 0, quantity: stock };
      }

      const stock = product.sizeStock?.[size] ?? product.totalStock;
      return { size, inStock: stock > 0, quantity: stock };
    });

    let profitMargin: number | null = null;
    if (product.costPerItem && Number(product.price) > 0) {
      const cost = Number(product.costPerItem);
      const price = Number(product.price);
      profitMargin = Math.round(((price - cost) / price) * 100);
    }

    return {
      id: product.id,
      entityType: 'PRODUCT',
      collectionId: primaryCollectionId,
      collectionIds,
      brandId: product.brandId,
      categoryId: product.categoryId ?? null,
      name: product.name,
      slug: product.slug,
      description: product.description,
      currency: product.currency || product?.brand?.currency || 'NGN',
      price: Number(product.price),
      salePrice: product.salePrice ? Number(product.salePrice) : null,
      effectivePrice,
      isOnSale,
      discountPercent,
      saleStartAt: product.saleStartAt,
      saleEndAt: product.saleEndAt,
      sku: product.sku,
      weight: product.weight ? Number(product.weight) : null,
      weightUnit: product.weightUnit,
      materials: product.materials,
      careInstructions: product.careInstructions,
      ...(options?.includeOwnerFinancials
        ? {
            costPerItem: product.costPerItem
              ? Number(product.costPerItem)
              : null,
            profitMargin,
          }
        : {}),
      sizes: product.sizes || [],
      sizeStock: product.sizeStock,
      sizeAvailability,
      sizingMode: this.normalizeSizingMode(product.sizingMode),
      customMeasurementKeys: this.normalizeRequiredMeasurementKeys(
        product.customMeasurementKeys,
      ),
      standardCheckoutEnabled: product.standardCheckoutEnabled !== false,
      customOrderEnabled: product.customOrderEnabled === true,
      customAvailable: product.customOrderEnabled === true,
      customOrderOutOfStockTriggeredAt:
        product.customOrderOutOfStockTriggeredAt ?? null,
      customOrderOutOfStockReminderSentAt:
        product.customOrderOutOfStockReminderSentAt ?? null,
      customOrderOutOfStockDiscontinueAt:
        product.customOrderOutOfStockDiscontinueAt ?? null,
      isCustomOrderOnly: this.shouldAllowCustomOrderCarry(product),
      canBagWhenOutOfStock: this.shouldAllowCustomOrderCarry(product),
      colors: product.colors || [],
      colorImages: product.colorImages,
      colorHexCodes: product.colorHexCodes,
      variants: variants.map((v: any) => ({
        id: v.id,
        size: v.size,
        color: v.color,
        sku: v.sku,
        price: v.price ? Number(v.price) : null,
        stock: v.stock,
        colorHex: v.colorHex,
      })),
      images: product.images || [],
      thumbnail: usableProductImage(product),
      totalStock: product.totalStock,
      stockVersion: productStockVersion(product),
      lowStockThreshold: product.lowStockThreshold,
      trackInventory: product.trackInventory,
      allowBackorders: product.allowBackorders,
      isLowStock:
        product.totalStock > 0 &&
        product.totalStock <= product.lowStockThreshold,
      isOutOfStock: product.totalStock === 0,
      tags: product.tags || [],
      gender: product.gender,
      subCategoryId: product.categoryTypeId ?? null,
      categoryTypeId: product.categoryTypeId ?? null,
      categoryType: product.categoryType
        ? {
            id: product.categoryType.id,
            categoryId: product.categoryType.categoryId,
            slug: product.categoryType.slug,
            name: product.categoryType.name,
          }
        : null,
      isActive: product.isActive,
      publicationStatus:
        product.publicationStatus ??
        (product.isActive
          ? CollectionStatus.PUBLISHED
          : CollectionStatus.DRAFT),
      isFeatured: product.isFeatured,
      isPhysicalProduct: product.isPhysicalProduct,
      customsRegion: product.customsRegion,
      archivedAt: product.archivedAt,
      archiveExpiresAt: product.archiveExpiresAt,
      deletedAt: product.deletedAt,
      returnsEligible: product.returnsEligible,
      metaTitle: product.metaTitle,
      metaDescription: product.metaDescription,
      publishAt: product.publishAt,
      viewsCount: product.viewsCount,
      threadsCount: product.threadsCount,
      createdAt: product.createdAt,
      updatedAt: product.updatedAt,
      collection:
        options?.includePrivateCollections ||
        options?.includeOwnerFinancials ||
        isPublicStoreCollectionMembership(product.collection)
          ? product.collection
          : (sortedCollections.find(
              (link: any) =>
                typeof link.collection?.id === 'string' &&
                typeof link.collection?.title === 'string',
            )?.collection ?? null),
      brand: product.brand
        ? {
            ...Object.fromEntries(
              Object.entries(product.brand).filter(
                ([key]) =>
                  key !== 'owner' &&
                  key !== 'verificationStatus' &&
                  key !== 'isVerified' &&
                  key !== 'policy' &&
                  !PRIVATE_BRAND_IDENTITY_FIELDS.has(key),
              ),
            ),
            ...('verificationStatus' in product.brand
              ? {
                  acceptsOrders: isBrandStoreVerified(
                    product.brand.verificationStatus,
                  ),
                  // Only an explicitly selected current authority can establish
                  // a public seal. Order availability and verification differ.
                  ...(product.brand.owner &&
                    (product.brand.owner.deactivatedAt === null || product.brand.owner.deactivatedAt instanceof Date)
                    ? {
                        isVerified: getBrandVerificationTruth({
                          verificationStatus: product.brand.verificationStatus,
                          isStoreOpen: product.brand.isStoreOpen,
                          ownerStatus: product.brand.owner.status,
                          ownerSuspendedReason: product.brand.owner.adminSuspendedReason,
                          ownerDeactivatedAt: product.brand.owner.deactivatedAt,
                        }).verificationBadgeVisible,
                      }
                    : {}),
                }
              : {}),
          }
        : product.brand,
    };
  }

  private normalizeSizingMode(value?: string | null): SizingMode {
    const normalized = String(value ?? '')
      .trim()
      .toUpperCase();
    switch (normalized) {
      case 'RTW':
        return SizingMode.RTW;
      case 'CUSTOM':
      case 'RTW_PLUS_FITTINGS':
      case 'RTW_PLUS_CUSTOM':
        return SizingMode.RTW_PLUS_FITTINGS;
      default:
        return SizingMode.NONE;
    }
  }

  private normalizeRequiredMeasurementKeys(raw?: unknown): string[] {
    if (!Array.isArray(raw)) return [];
    return Array.from(
      new Set(
        raw
          .map((entry) => (typeof entry === 'string' ? entry.trim() : ''))
          .filter((entry) => entry.length > 0),
      ),
    );
  }

  private normalizeSizeFitData(raw?: unknown): Record<string, any> | null {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return null;
    }
    return raw as Record<string, any>;
  }

  private resolveCartItemSizing(
    product: any,
    payload: {
      sizingMode?: string | null;
      requiredMeasurementKeys?: string[] | null;
      sizeFitData?: Record<string, any> | null;
      measurementOverrideAccepted?: boolean | null;
      sizeFitProfile?: any;
    },
    productNameForError?: string,
  ): {
    sizingMode: SizingMode;
    requiredMeasurementKeys: string[];
    sizeFitData: Record<string, any> | null;
  } {
    const productName = productNameForError || product?.name || 'product';
    const productSizingMode = this.normalizeSizingMode(product?.sizingMode);
    const requestSizingMode = this.normalizeSizingMode(payload?.sizingMode);
    const sizingMode =
      requestSizingMode === SizingMode.NONE
        ? productSizingMode
        : requestSizingMode;

    const productRequiredKeys = this.normalizeRequiredMeasurementKeys(
      product?.customMeasurementKeys,
    );
    const requiredMeasurementKeys =
      sizingMode === SizingMode.RTW_PLUS_FITTINGS ? productRequiredKeys : [];

    if (
      sizingMode === SizingMode.RTW_PLUS_FITTINGS &&
      requiredMeasurementKeys.length > 0
    ) {
      const currentMeasurements =
        this.normalizeSizeFitData(payload?.sizeFitProfile?.measurements) ?? {};
      const rawIncoming =
        payload?.sizeFitData?.measurements &&
        typeof payload.sizeFitData.measurements === 'object'
          ? (payload.sizeFitData.measurements as Record<string, any>)
          : (payload?.sizeFitData ?? {});

      const mergedMeasurements = { ...currentMeasurements };
      for (const [key, val] of Object.entries(rawIncoming)) {
        if (val !== undefined && val !== null) {
          mergedMeasurements[key] = val;
        }
      }

      const mergedProfile = payload?.sizeFitProfile
        ? { ...payload.sizeFitProfile, measurements: mergedMeasurements }
        : { measurements: mergedMeasurements };

      const freshness = this.fittingFreshnessPolicy.evaluate({
        requiredMeasurementKeys,
        profile: mergedProfile,
      });
      if (
        freshness.fittingState === 'MISSING' ||
        freshness.fittingState === 'PARTIAL'
      ) {
        throw new BadRequestException(
          `Missing required measurements for ${productName}: ${freshness.missingMeasurementKeys.join(', ')}`,
        );
      }
      if (
        freshness.requiresStaleConfirmation &&
        payload?.measurementOverrideAccepted !== true
      ) {
        throw new BadRequestException(
          `Review saved measurements for ${productName} before bagging.`,
        );
      }

      return {
        sizingMode,
        requiredMeasurementKeys,
        sizeFitData: this.buildRequiredMeasurementSnapshot({
          requiredMeasurementKeys,
          profile: mergedProfile,
          freshnessState: freshness.freshnessState,
          measurementOverrideAccepted:
            payload?.measurementOverrideAccepted === true,
        }),
      };
    }

    return {
      sizingMode,
      requiredMeasurementKeys,
      sizeFitData: null,
    };
  }

  private buildRequiredMeasurementSnapshot(input: {
    requiredMeasurementKeys: string[];
    profile: any;
    freshnessState: string;
    measurementOverrideAccepted: boolean;
  }): Record<string, any> {
    const measurementRecord = this.normalizeSizeFitData(
      input.profile?.measurements,
    );
    const measurements = input.requiredMeasurementKeys.reduce<
      Record<string, { value: number; unit: string; source: string }>
    >((acc, key) => {
      const raw = measurementRecord?.[key];
      const value =
        raw && typeof raw === 'object' && !Array.isArray(raw)
          ? (raw as Record<string, any>).value
          : raw;
      const numeric = Number(value);
      if (Number.isFinite(numeric) && numeric > 0) {
        acc[key] = {
          value: numeric,
          unit:
            raw && typeof raw === 'object' && !Array.isArray(raw)
              ? String((raw as Record<string, any>).unit ?? 'CM')
              : 'CM',
          source: input.measurementOverrideAccepted
            ? 'override'
            : 'saved_profile',
        };
      }
      return acc;
    }, {});
    const now = new Date().toISOString();

    return {
      measurements,
      measurementSnapshot: {
        requiredMeasurementKeys: input.requiredMeasurementKeys,
        profileUpdatedAt:
          input.profile?.lastUpdatedAt?.toISOString?.() ??
          input.profile?.lastUpdatedAt ??
          input.profile?.updatedAt?.toISOString?.() ??
          input.profile?.updatedAt ??
          null,
        freshnessState: input.freshnessState,
        capturedAt: now,
        measurementOverrideAccepted: input.measurementOverrideAccepted,
        overrideAcceptedAt: input.measurementOverrideAccepted ? now : null,
      },
    };
  }

  private collectOrderItemImages(item: any): string[] {
    const candidates = [
      item?.thumbnailAtPurchase,
      ...(Array.isArray(item?.product?.images) ? item.product.images : []),
      item?.product?.thumbnail,
    ];
    const seen = new Set<string>();
    const urls: string[] = [];
    for (const candidate of candidates) {
      if (typeof candidate === 'string') {
        const trimmed = candidate.trim();
        if (trimmed && !seen.has(trimmed)) {
          seen.add(trimmed);
          urls.push(trimmed);
        }
      }
    }
    return urls;
  }

  private getOrderLineItems(order: any): Array<{
    productId?: string;
    name?: string;
    thumbnail?: string | null;
    images?: string[];
    price?: number;
    quantity?: number;
    selectedSize?: string | null;
    selectedColor?: string | null;
    sizingMode?: SizingMode | string;
    requiredMeasurementKeys?: string[];
    sizeFitSnapshot?: Record<string, any> | null;
  }> {
    const relationalItems = Array.isArray(order?.orderItems)
      ? order.orderItems
      : [];
    if (relationalItems.length > 0) {
      return relationalItems.map((item: any) => ({
        productId: item.productId,
        name: item.nameAtPurchase ?? undefined,
        thumbnail: item.thumbnailAtPurchase ?? null,
        images: this.collectOrderItemImages(item),
        price:
          typeof item.unitPrice === 'number'
            ? item.unitPrice
            : Number(item.unitPrice ?? 0),
        quantity: item.quantity,
        selectedSize: item.selectedSize ?? null,
        selectedColor: item.selectedColor ?? null,
        sizingMode: item.sizingMode,
        requiredMeasurementKeys: this.normalizeRequiredMeasurementKeys(
          item.requiredMeasurementKeys,
        ),
        sizeFitSnapshot:
          item.sizeFitSnapshot &&
          typeof item.sizeFitSnapshot === 'object' &&
          !Array.isArray(item.sizeFitSnapshot)
            ? item.sizeFitSnapshot
            : null,
      }));
    }

    return Array.isArray(order?.items) ? (order.items as any[]) : [];
  }

  private orderContainsProduct(order: any, productId: string): boolean {
    const items = this.getOrderLineItems(order);
    return items.some((item) => item?.productId === productId);
  }


  async checkout(_userId: string, _dto: CheckoutDto) {
    void _userId;
    void _dto;
    throw new BadRequestException(
      'Legacy /store/checkout has been permanently removed. Use /payment/initialize-unified from bag checkout.',
    );
  }


  async getMyOrdersVersion(userId: string) {
    const [standard, custom] = await Promise.all([
      this.prisma.order.aggregate({
        where: { buyerId: userId },
        _max: { updatedAt: true },
        _count: { _all: true },
      }),
      this.prisma.customOrder.aggregate({
        where: { buyerId: userId },
        _max: { updatedAt: true },
        _count: { _all: true },
      }),
    ]);

    const maxStandard = standard._max.updatedAt?.getTime() ?? 0;
    const maxCustom = custom._max.updatedAt?.getTime() ?? 0;
    const count = (standard._count._all ?? 0) + (custom._count._all ?? 0);
    const lastUpdatedMs = Math.max(maxStandard, maxCustom);

    return {
      statusCode: 200,
      message: 'Orders version',
      data: {
        version: `${count}:${lastUpdatedMs}`,
        count,
        lastUpdated: lastUpdatedMs
          ? new Date(lastUpdatedMs).toISOString()
          : null,
      },
    };
  }

  async getMyOrders(userId: string, page = 1, limit = 20) {
    const [orders, total] = await Promise.all([
      this.prisma.order.findMany({
        where: { buyerId: userId },
        include: {
          brand: {
            select: { id: true, name: true, logo: true, currency: true },
          },
          orderItems: {
            select: {
              id: true,
              productId: true,
              quantity: true,
              unitPrice: true,
              selectedSize: true,
              selectedColor: true,
              sizingMode: true,
              requiredMeasurementKeys: true,
              sizeFitSnapshot: true,
              thumbnailAtPurchase: true,
              nameAtPurchase: true,
            },
          },
        },
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.order.count({ where: { buyerId: userId } }),
    ]);

    const reviewStatesByOrderItemId = await this.getReviewStateByOrderItemId(
      userId,
      orders.flatMap((order) => order.orderItems),
      orders,
    );
    const paymentStatusByOrderId = await reconcileStandardOrderPaymentStatuses(
      this.prisma,
      orders,
    );
    const paidOrderIds = orders
      .filter(
        (order) => paymentStatusByOrderId.get(order.id) === PaymentStatus.PAID,
      )
      .map((order) => order.id);
    if (paidOrderIds.length > 0 && this.standardOrderFinanceSyncService) {
      await this.standardOrderFinanceSyncService.syncPaidOrdersByOrderIds(
        paidOrderIds,
      );
    }

    const normalizedOrders = orders.map((order) => ({
      ...order,
      paymentStatus:
        paymentStatusByOrderId.get(order.id) ?? order.paymentStatus,
      items: this.getOrderLineItems(order),
      orderItems: order.orderItems.map((item) => ({
        ...item,
        orderItemId: item.id,
        productName: item.nameAtPurchase,
        thumbnail: item.thumbnailAtPurchase,
        reviewState:
          reviewStatesByOrderItemId.get(item.id)?.reviewState ??
          'NOT_DELIVERED',
        existingReviewId:
          reviewStatesByOrderItemId.get(item.id)?.existingReviewId ?? null,
      })),
    }));

    return {
      items: normalizedOrders,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
      hasNextPage: page * limit < total,
    };
  }

  async getMyOrder(userId: string, orderId: string) {
    const order = await this.prisma.order.findFirst({
      where: { id: orderId, buyerId: userId },
      include: {
        brand: {
          select: orderBrandSelect,
        },
        orderItems: {
          select: {
            id: true,
            productId: true,
            quantity: true,
            unitPrice: true,
            selectedSize: true,
            selectedColor: true,
            sizingMode: true,
            requiredMeasurementKeys: true,
            sizeFitSnapshot: true,
            thumbnailAtPurchase: true,
            nameAtPurchase: true,
            product: { select: { images: true, thumbnail: true } },
          },
        },
      },
    });

    if (!order) {
      throw new NotFoundException('Order not found');
    }

    const reviewStatesByOrderItemId = await this.getReviewStateByOrderItemId(
      userId,
      order.orderItems,
      [order],
    );
    const paymentStatusByOrderId = await reconcileStandardOrderPaymentStatuses(
      this.prisma,
      [order],
    );
    if (
      paymentStatusByOrderId.get(order.id) === PaymentStatus.PAID &&
      this.standardOrderFinanceSyncService
    ) {
      await this.standardOrderFinanceSyncService.syncPaidOrdersByOrderIds([
        order.id,
      ]);
    }

    const financeSnapshot = await this.buildStandardOrderFinanceSnapshot(order, userId);
    // Owner-scoped detail only. Expose whether review remains open, never the
    // reporter, private evidence, staff notes or review contents.
    const activeOrderDispute = await this.prisma.dispute.findFirst({
      where: {
        type: DisputeType.ORDER,
        targetType: 'ORDER',
        targetId: order.id,
        status: { in: [
          AdminDisputeStatus.OPEN, AdminDisputeStatus.ASSIGNED,
          AdminDisputeStatus.IN_PROGRESS, AdminDisputeStatus.REOPENED,
        ] },
      },
      select: { id: true },
    });

    return {
      ...order,
      brand: order.brand ? toPublicOrderBrand(order.brand) : order.brand,
      paymentStatus:
        paymentStatusByOrderId.get(order.id) ?? order.paymentStatus,
      cancellationWindow: normalizeCancellationWindow(order.cancellationWindow),
      cancellableUntil:
        cancellableUntil({
          ...order,
          paymentStatus:
            paymentStatusByOrderId.get(order.id) ?? order.paymentStatus,
        })?.toISOString() ?? null,
      paymentBreakdown: financeSnapshot.paymentBreakdown,
      financeBreakdown: financeSnapshot.breakdown,
      buyerReceipt: financeSnapshot.receipt,
      hasActiveOrderDispute: Boolean(activeOrderDispute),
      items: this.getOrderLineItems(order),
      orderItems: order.orderItems.map((item) => ({
        ...item,
        orderItemId: item.id,
        productName: item.nameAtPurchase,
        thumbnail: item.thumbnailAtPurchase,
        reviewState:
          reviewStatesByOrderItemId.get(item.id)?.reviewState ??
          'NOT_DELIVERED',
        existingReviewId:
          reviewStatesByOrderItemId.get(item.id)?.existingReviewId ?? null,
      })),
    };
  }

  private async buildStandardOrderFinanceSnapshot(order: {
    id: string;
    paymentReference?: string | null;
    paymentStatus?: PaymentStatus | string | null;
    totalAmount: Prisma.Decimal | number;
    shippingCost?: Prisma.Decimal | number | null;
    discountAmount?: Prisma.Decimal | number | null;
    currency?: string | null;
    paidAt?: Date | string | null;
    createdAt?: Date | string | null;
    orderItems?: Array<{
      quantity?: number | null;
      unitPrice?: Prisma.Decimal | number | null;
      totalPrice?: Prisma.Decimal | number | null;
      nameAtPurchase?: string | null;
    }>;
  }, buyerId: string) {
    const paymentAttempt = order.paymentReference
      ? await this.prisma.paymentAttempt.findFirst({
          where: { reference: order.paymentReference, buyerId },
          select: {
            id: true,
            reference: true,
            amount: true,
            currency: true,
            settlementAmount: true,
            settlementCurrency: true,
            confirmedAt: true,
            provider: true,
            providerMode: true,
            providerTransactionId: true,
            status: true,
            requestSnapshot: true,
            responseSnapshot: true,
          },
        })
      : null;

    const [hold, receipt, ledgerTransactions] = await Promise.all([
      this.prisma.escrowHold.findUnique({
        where: { orderId: order.id },
        select: {
          totalAmount: true,
          commissionRate: true,
          commissionAmount: true,
          netBrandAmount: true,
          currency: true,
          status: true,
          firstReleaseAmount: true,
          firstReleaseCommissionAmount: true,
          firstReleaseNetAmount: true,
          firstReleasedAt: true,
          secondReleaseAmount: true,
          secondReleaseCommissionAmount: true,
          secondReleaseNetAmount: true,
          secondReleaseEligibleAt: true,
          secondReleaseCondition: true,
          secondReleasedAt: true,
          refundedAt: true,
          refundReason: true,
        },
      }),
      (this.prisma as any).financialDocument.findFirst({
        where: {
          type: 'BUYER_RECEIPT',
          OR: [
            ...(paymentAttempt?.id
              ? [{ paymentAttemptId: paymentAttempt.id }]
              : []),
            { orderId: order.id },
          ],
        },
        orderBy: { issuedAt: 'desc' },
      }),
      (this.prisma as any).ledgerTransaction.findMany({
        where: {
          referenceType: 'Order',
          referenceId: order.id,
        },
        orderBy: { createdAt: 'asc' },
        include: {
          entries: {
            include: {
              account: {
                select: {
                  code: true,
                  name: true,
                  type: true,
                  subType: true,
                  entityType: true,
                  entityId: true,
                },
              },
            },
          },
        },
      }),
    ]);

    const itemSubtotal = this.roundCurrency(
      Array.isArray(order.orderItems)
        ? order.orderItems.reduce((sum, item) => {
            if (item.totalPrice != null) {
              return sum + Number(item.totalPrice);
            }
            return (
              sum + Number(item.unitPrice ?? 0) * Number(item.quantity ?? 0)
            );
          }, 0)
        : 0,
    );
    const shippingAmount = this.roundCurrency(Number(order.shippingCost ?? 0));
    const discountAmount = this.roundCurrency(
      Number(order.discountAmount ?? 0),
    );
    const grossAmount = this.roundCurrency(Number(order.totalAmount ?? 0));
    const receiptMetadata = this.asJsonObject(receipt?.metadataJson);

    const paymentBreakdown = presentPaymentBreakdown(paymentAttempt);
    return {
      paymentBreakdown,
      breakdown: {
        currency: String(
          order.currency || paymentAttempt?.currency || hold?.currency || 'NGN',
        ),
        itemSubtotal,
        shippingAmount,
        discountAmount,
        grossAmount,
        paymentReference:
          order.paymentReference ?? paymentAttempt?.reference ?? null,
        paymentStatus: order.paymentStatus ?? null,
        paidAt: order.paidAt ?? paymentAttempt?.confirmedAt ?? null,
        escrowStatus: hold?.status ?? null,
        commissionRate: hold ? Number(hold.commissionRate ?? 0) : null,
        commissionAmount: hold
          ? this.roundCurrency(Number(hold.commissionAmount ?? 0))
          : null,
        netBrandAmount: hold
          ? this.roundCurrency(Number(hold.netBrandAmount ?? 0))
          : null,
        releaseSchedule: hold
          ? [
              {
                stage: 'SHIPPED_RELEASE',
                grossAmount: this.roundCurrency(
                  Number(hold.firstReleaseAmount ?? 0),
                ),
                commissionAmount: this.roundCurrency(
                  Number(hold.firstReleaseCommissionAmount ?? 0),
                ),
                netAmount: this.roundCurrency(
                  Number(hold.firstReleaseNetAmount ?? 0),
                ),
                releasedAt: hold.firstReleasedAt ?? null,
              },
              {
                stage: 'DELIVERED_RELEASE',
                grossAmount: this.roundCurrency(
                  Number(hold.secondReleaseAmount ?? 0),
                ),
                commissionAmount: this.roundCurrency(
                  Number(hold.secondReleaseCommissionAmount ?? 0),
                ),
                netAmount: this.roundCurrency(
                  Number(hold.secondReleaseNetAmount ?? 0),
                ),
                eligibleAt: hold.secondReleaseEligibleAt ?? null,
                condition: hold.secondReleaseCondition ?? null,
                releasedAt: hold.secondReleasedAt ?? null,
              },
            ]
          : [],
        ledgerTransactions: Array.isArray(ledgerTransactions)
          ? ledgerTransactions.map((transaction: any) => ({
              id: transaction.id,
              type: transaction.type,
              description: transaction.description,
              totalAmount: this.roundCurrency(
                Number(transaction.totalAmount ?? 0),
              ),
              currency: transaction.currency,
              createdAt: transaction.createdAt,
              entries: Array.isArray(transaction.entries)
                ? transaction.entries.map((entry: any) => ({
                    id: entry.id,
                    direction: entry.direction,
                    amount: this.roundCurrency(Number(entry.amount ?? 0)),
                    accountCode: entry.account?.code ?? null,
                    accountName: entry.account?.name ?? null,
                    accountType: entry.account?.type ?? null,
                    accountSubType: entry.account?.subType ?? null,
                  }))
                : [],
            }))
          : [],
      },
      receipt: receipt
        ? {
            id: receipt.id,
            documentNumber: receipt.documentNumber,
            paymentBreakdown: receipt.paymentAttemptId === paymentAttempt?.id ? paymentBreakdown : undefined,
            type: receipt.type,
            issuedAt: receipt.issuedAt,
            currency: receipt.currency,
            grossAmount: this.roundCurrency(Number(receipt.grossAmount ?? 0)),
            commissionAmount:
              receipt.commissionAmount != null
                ? this.roundCurrency(Number(receipt.commissionAmount))
                : null,
            netAmount:
              receipt.netAmount != null
                ? this.roundCurrency(Number(receipt.netAmount))
                : null,
            paymentAttemptId:
              receipt.paymentAttemptId ?? paymentAttempt?.id ?? null,
            paymentReference:
              paymentAttempt?.reference ?? order.paymentReference ?? null,
            settlementCurrency:
              typeof receiptMetadata?.settlementCurrency === 'string'
                ? receiptMetadata.settlementCurrency
                : (paymentAttempt?.settlementCurrency ?? null),
            settlementAmount:
              receiptMetadata?.settlementAmount != null
                ? this.roundCurrency(Number(receiptMetadata.settlementAmount))
                : paymentAttempt?.settlementAmount != null
                  ? this.roundCurrency(Number(paymentAttempt.settlementAmount))
                  : null,
            issuedToName:
              typeof receiptMetadata?.issuedToName === 'string'
                ? receiptMetadata.issuedToName
                : null,
            lineItems: Array.isArray(receiptMetadata?.lineItems)
              ? receiptMetadata.lineItems
                  .map((item) => {
                    const raw = this.asJsonObject(item);
                    return {
                      label:
                        typeof raw?.label === 'string'
                          ? raw.label
                          : `Order ${order.id.slice(0, 8)}`,
                      amount: this.roundCurrency(Number(raw?.amount ?? 0)),
                    };
                  })
                  .filter((item) => item.amount >= 0)
              : [],
          }
        : null,
    };
  }

  private asJsonObject(value: unknown): Record<string, any> | null {
    return value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, any>)
      : null;
  }

  private roundCurrency(value: number) {
    return Math.round((value + Number.EPSILON) * 100) / 100;
  }

  async confirmOrderDelivery(userId: string, orderId: string, note?: string) {
    const order = await this.prisma.order.findFirst({
      where: { id: orderId, buyerId: userId },
      select: {
        id: true,
        status: true,
        paymentStatus: true,
        buyerConfirmedDeliveryAt: true,
        brandId: true,
        brand: {
          select: {
            ownerId: true,
            name: true,
          },
        },
      },
    });

    if (!order) {
      throw new NotFoundException('Order not found');
    }

    if (
      order.status !== OrderStatus.SHIPPED &&
      order.status !== OrderStatus.DELIVERED
    ) {
      throw new BadRequestException(
        'Only shipped or delivered orders can be confirmed',
      );
    }

    if (order.paymentStatus !== PaymentStatus.PAID) {
      throw new BadRequestException('Only paid orders can be confirmed');
    }

    if (order.buyerConfirmedDeliveryAt) {
      throw new ConflictException('Order delivery has already been confirmed');
    }

    const previousStatus = order.status;
    await withSecurityTransaction(this.prisma, async (tx) => {
      const immediate = this.standardOrderEscrowService
        ? await this.standardOrderEscrowService.prepareBuyerDeliveryConfirmation(tx, orderId) : false;
      const moved = await tx.order.updateMany({
        where: {
          id: orderId,
          buyerId: userId,
          status: previousStatus,
          paymentStatus: PaymentStatus.PAID,
          buyerConfirmedDeliveryAt: null,
        },
        data: {
          status: OrderStatus.DELIVERED,
          deliveredAt: new Date(),
          buyerConfirmedDeliveryAt: new Date(),
        },
      });
      if (moved.count !== 1) {
        throw new ConflictException('ORDER_STATUS_CHANGED');
      }

      if (this.standardOrderEscrowService) {
        if (immediate) await this.standardOrderEscrowService.releaseBuyerConfirmedFinalPortion(tx, orderId, userId);
        else await this.standardOrderEscrowService.markBuyerDeliveryConfirmed(tx, orderId);
      }
    });

    if (this.notifications && order.brand?.ownerId) {
      await this.notifications
        .create(order.brand.ownerId, NotificationType.ORDER_STATUS_UPDATED, {
          actorId: userId,
          payload: {
            orderId,
            status: 'DELIVERED',
            previousStatus,
            buyerConfirmedDelivery: true,
            note: note?.trim() || null,
            targetUrl: `/studio?tab=orders&orderId=${orderId}`,
          },
        })
        .catch(() => undefined);
    }

    await this.reviewEligibilityService
      ?.createPromptsForCompletedStandardOrder(orderId)
      .catch((error) => {
        this.logger.warn(
          'Failed to create standard-order review prompts for orderId=' +
            orderId +
            ': ' +
            (error instanceof Error ? error.message : 'unknown error'),
        );
      });

    return this.getMyOrder(userId, orderId);
  }

  async cancelMyOrder(userId: string, orderId: string, _reason?: string) {
    void _reason;
    const order = await this.prisma.order.findFirst({
      where: { id: orderId, buyerId: userId },
      select: {
        id: true,
        status: true,
        paymentStatus: true,
        cancellationWindow: true,
        createdAt: true,
        brand: { select: { ownerId: true } },
      },
    });

    if (!order) {
      throw new NotFoundException('Order not found');
    }
    if (order.status === OrderStatus.CANCELLED) {
      return this.getMyOrder(userId, orderId);
    }
    if (!cancellableUntil(order)) {
      throw new ConflictException({
        code: 'CANCEL_WINDOW_CLOSED',
        message:
          'This order can no longer be cancelled. Message the brand if something is wrong.',
      });
    }
    if (!this.standardOrderRefunds) {
      throw new ServiceUnavailableException(
        'Cancelling is not available right now. Please try again.',
      );
    }
    const refunds = this.standardOrderRefunds;

    // The refund is requested in the same transaction: an order is never
    // cancelled without its refund, or refunded without being cancelled.
    await withSecurityTransaction(this.prisma, async (tx) => {
      const moved = await tx.order.updateMany({
        where: {
          id: orderId,
          buyerId: userId,
          status: { in: SHOPPER_CANCELLABLE_STATUSES },
          paymentStatus: PaymentStatus.PAID,
        },
        data: { status: OrderStatus.CANCELLED },
      });
      if (moved.count !== 1) {
        throw new ConflictException('ORDER_STATUS_CHANGED');
      }
      await refunds.requestInTransaction(tx, {
        orderId,
        reason: 'SHOPPER_CANCELLED_IN_WINDOW',
        trigger: 'SHOPPER_CANCEL',
        actorId: userId,
      });
      // The request above holds the lock on this money. If a dispute or a bank
      // claim has it frozen, ARU decides, so everything here is undone.
      const hold = await tx.escrowHold.findUnique({
        where: { orderId },
        select: { frozenAt: true },
      });
      if (hold?.frozenAt) {
        throw new ConflictException({
          code: 'ORDER_UNDER_REVIEW',
          message:
            "ARU is looking into this order, so it can't be cancelled here.",
        });
      }
    });

    if (this.notifications && order.brand?.ownerId) {
      await this.notifications
        .create(order.brand.ownerId, NotificationType.ORDER_STATUS_UPDATED, {
          actorId: userId,
          payload: {
            orderId,
            status: 'CANCELLED',
            previousStatus: order.status,
            cancelledByShopper: true,
            message:
              'The shopper cancelled this order inside your cancellation window. ARU refunds them in full; please do not send it.',
            targetUrl: `/studio?tab=orders&orderId=${orderId}`,
          },
        })
        .catch(() => undefined);
      await this.notifications.emitOrderUpdated(
        [userId, order.brand.ownerId],
        { kind: 'STANDARD', orderId, status: OrderStatus.CANCELLED },
      );
    }

    return this.getMyOrder(userId, orderId);
  }

  private async getReviewStateByOrderItemId(
    userId: string,
    orderItems: Array<{ id: string; productId: string | null }>,
    orders: Array<{
      id: string;
      status: string;
      orderItems: Array<{ id: string }>;
    }>,
  ) {
    if (orderItems.length === 0) {
      return new Map<
        string,
        { reviewState: string; existingReviewId: string | null }
      >();
    }

    const productIds = Array.from(
      new Set(
        orderItems
          .map((item) => item.productId)
          .filter((productId): productId is string => Boolean(productId)),
      ),
    );
    const orderItemIds = orderItems.map((item) => item.id);
    const deliveredOrderIds = new Set(
      orders
        .filter((order) => order.status === 'DELIVERED')
        .map((order) => order.id),
    );

    const [existingReviews, openDisputes] = await Promise.all([
      productIds.length > 0
        ? this.prisma.productReview.findMany({
            where: {
              userId,
              productId: { in: productIds },
              status: { not: 'DELETED_BY_USER' as any },
            },
            select: {
              id: true,
              productId: true,
            },
            orderBy: { createdAt: 'desc' },
          })
        : Promise.resolve([]),
      this.prisma.sizingDispute.findMany({
        where: {
          orderItemId: { in: orderItemIds },
          status: { in: ['OPEN', 'IN_PROGRESS'] as any },
        },
        select: { orderItemId: true },
      }),
    ]);

    const reviewByProductId = new Map<string, string>();
    for (const review of existingReviews) {
      if (!reviewByProductId.has(review.productId)) {
        reviewByProductId.set(review.productId, review.id);
      }
    }

    const disputeOrderItemIds = new Set(
      openDisputes.map((dispute) => dispute.orderItemId),
    );
    const orderIdByOrderItemId = new Map<string, string>();
    for (const order of orders) {
      for (const item of order.orderItems) {
        orderIdByOrderItemId.set(item.id, order.id);
      }
    }

    const states = new Map<
      string,
      { reviewState: string; existingReviewId: string | null }
    >();
    for (const item of orderItems) {
      const orderId = orderIdByOrderItemId.get(item.id);
      const existingReviewId = item.productId
        ? (reviewByProductId.get(item.productId) ?? null)
        : null;

      if (!orderId || !deliveredOrderIds.has(orderId)) {
        states.set(item.id, { reviewState: 'NOT_DELIVERED', existingReviewId });
        continue;
      }

      if (existingReviewId) {
        states.set(item.id, {
          reviewState: 'ALREADY_REVIEWED',
          existingReviewId,
        });
        continue;
      }

      if (disputeOrderItemIds.has(item.id)) {
        states.set(item.id, {
          reviewState: 'BLOCKED_BY_DISPUTE',
          existingReviewId: null,
        });
        continue;
      }

      states.set(item.id, {
        reviewState: 'CAN_CREATE',
        existingReviewId: null,
      });
    }

    return states;
  }

  async resolveOrderAccess(
    user: { id: string; role?: string; type?: UserType },
    orderId: string,
  ) {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      select: {
        id: true,
        buyerId: true,
        brandId: true,
        brand: {
          select: {
            ownerId: true,
          },
        },
      },
    });

    if (!order) {
      throw new NotFoundException('Order not found');
    }

    if (order.buyerId && order.buyerId === user.id) {
      return {
        orderId: order.id,
        viewerRole: 'BUYER' as const,
        destination: `/orders/${order.id}`,
      };
    }

    if (order.brand?.ownerId === user.id) {
      return {
        orderId: order.id,
        viewerRole: 'BRAND' as const,
        destination: `/studio?tab=orders&orderId=${encodeURIComponent(order.id)}`,
      };
    }

    if (
      this.brandPermissionService &&
      (await this.brandPermissionService.hasPermission(
        user.id,
        order.brandId,
        BRAND_PERMISSIONS.ORDERS_READ,
      ))
    ) {
      return {
        orderId: order.id,
        viewerRole: 'BRAND' as const,
        destination: `/studio?tab=orders&orderId=${encodeURIComponent(order.id)}`,
      };
    }

    throw new ForbiddenException('You do not have access to this order');
  }


  async getStoreWizardPrefill(ownerId: string) {
    const [user, brand, policy, categories, tags] = await Promise.all([
      this.prisma.user.findUnique({
        where: { id: ownerId },
        select: {
          id: true,
          username: true,
          email: true,
          isEmailVerified: true,
        },
      }),
      this.prisma.brand.findUnique({
        where: { ownerId },
        select: {
          id: true,
          name: true,
          description: true,
          tagline: true,
          tags: true,
          contactEmail: true,
          contactEmailPublic: true,
          socialInstagram: true,
          socialFacebook: true,
          socialTwitter: true,
          socialTiktok: true,
          socialWebsite: true,
          responseTimeSla: true,
          isStoreOpen: true,
        },
      }),
      this.prisma.storePolicy.findFirst({
        where: { brand: { ownerId } },
        select: { responseTimeSla: true },
      }),
      this.getActiveCategories(),
      this.getSystemTags(),
    ]);

    if (!user) throw new NotFoundException('User not found');

    const storeName = this.canonicalStoreName(user, brand);
    const slug = this.canonicalStoreSlug(user);

    const rawTags = brand?.tags ?? [];
    const normalizedTags = rawTags
      .map((t) => this.normalizeTag(t))
      .filter(Boolean);

    const description = (brand?.description || '').trim();
    const contactEmail = brand?.contactEmail || user.email || '';
    const instagram = brand?.socialInstagram || '';
    const facebook = brand?.socialFacebook || '';
    const twitter = brand?.socialTwitter || '';
    const website = brand?.socialWebsite || '';
    const tiktok = brand?.socialTiktok || '';
    const tagline = (brand?.tagline || '').trim();
    const responseTimeSla =
      policy?.responseTimeSla || brand?.responseTimeSla || '24h';

    const taglineFromDescription =
      description.split(/(?<=[.!?])\s+/)[0]?.trim() || '';
    const suggestedTagline = (
      tagline ||
      taglineFromDescription ||
      normalizedTags.slice(0, 3).join(' â€¢ ')
    ).slice(0, 60);

    return {
      brand: {
        storeName,
        slug,
        contactEmail,
        contactEmailPublic: brand?.contactEmailPublic === true,
        description,
        instagram,
        facebook,
        twitter,
        tiktok,
        website,
        tags: normalizedTags,
        tagline: suggestedTagline,
        responseTimeSla,
      },
      system: {
        categories,
        tags,
      },
      flags: {
        isEmailVerified: user.isEmailVerified,
        hasLiveStore: Boolean(brand?.isStoreOpen),
        essentialsComplete: Boolean(description) && normalizedTags.length > 0,
      },
    };
  }

  async getStoreGeneralSettings(ownerId: string) {
    const [user, brand, policy] = await Promise.all([
      this.prisma.user.findUnique({
        where: { id: ownerId },
        select: {
          id: true,
          username: true,
          email: true,
          isEmailVerified: true,
        },
      }),
      this.prisma.brand.findUnique({
        where: { ownerId },
        select: {
          id: true,
          name: true,
          description: true,
          contactEmail: true,
          tagline: true,
          logo: true,
          banner: true,
          tags: true,
          storeNameLastChangedAt: true,
          isStoreOpen: true,
          storePublishedAt: true,
          responseTimeSla: true,
          businessHoursConfiguredAt: true,
        },
      }),
      this.prisma.storePolicy.findFirst({
        where: { brand: { ownerId } },
        select: { responseTimeSla: true },
      }),
    ]);

    if (!user) throw new NotFoundException('User not found');

    const storeName = this.canonicalStoreName(user, brand);
    const slug = this.canonicalStoreSlug(user);

    const lastChangedAt = brand?.storeNameLastChangedAt ?? null;
    const nextAllowedAt = lastChangedAt
      ? new Date(lastChangedAt.getTime() + 90 * 24 * 60 * 60 * 1000)
      : null;

    const paymentAccount =
      brand?.id != null
        ? await this.getStorePaymentAccountModel().findUnique({
            where: { brandId: brand.id },
          })
        : null;
    const completeness = brand
      ? this.computeStoreCompleteness(brand, paymentAccount)
      : {
          isComplete: false,
          missingFields: [
            'name',
            'description',
            'tags',
            'paymentAccount',
            'businessHours',
          ],
        };

    return {
      brandId: brand?.id,
      storeName,
      slug,
      description: brand?.description || '',
      tagline: brand?.tagline || '',
      logo: brand?.logo || '',
      banner: brand?.banner || '',
      tags: brand?.tags || [],
      contactEmail: brand?.contactEmail || user.email,
      isEmailVerified: user.isEmailVerified,
      isStoreOpen: Boolean(brand?.isStoreOpen),
      isSetupComplete:
        completeness.isComplete && Boolean(brand?.storePublishedAt),
      isReadyToPublish: completeness.isComplete,
      isPublished: Boolean(brand?.storePublishedAt),
      missingFields: completeness.missingFields,
      storeNameLastChangedAt: lastChangedAt,
      storeNameNextAllowedAt: nextAllowedAt,
      responseTimeSla:
        policy?.responseTimeSla || brand?.responseTimeSla || '24h',
      paymentAccount: this.summarizePaymentAccount(paymentAccount),
    };
  }

  async updateStoreName(ownerId: string, dto: UpdateStoreNameDto) {
    const [user, brand] = await Promise.all([
      this.prisma.user.findUnique({
        where: { id: ownerId },
        select: {
          id: true,
          password: true,
          isEmailVerified: true,
        },
      }),
      this.prisma.brand.findUnique({
        where: { ownerId },
        select: { id: true, storeNameLastChangedAt: true },
      }),
    ]);

    if (!user) throw new NotFoundException('User not found');
    if (!brand) throw new NotFoundException('Brand not found');

    if (!user.isEmailVerified) {
      throw new ForbiddenException(
        'Verify your email before changing your store name.',
      );
    }

    const ok = await this.passwordService.verifyPassword(
      user.password,
      dto.currentPassword,
    );
    if (!ok) {
      throw new ForbiddenException('Password verification failed.');
    }

    const now = new Date();
    const last = brand.storeNameLastChangedAt;
    if (last) {
      const nextAllowedAt = new Date(last.getTime() + 90 * 24 * 60 * 60 * 1000);
      if (now < nextAllowedAt) {
        const daysRemaining = Math.ceil(
          (nextAllowedAt.getTime() - now.getTime()) / (24 * 60 * 60 * 1000),
        );
        throw new BadRequestException(
          `Store name can only be changed once every 3 months. Try again in ~${daysRemaining} day(s).`,
        );
      }
    }

    const newName = dto.newName.trim();
    if (!newName) throw new BadRequestException('Store name cannot be empty');

    await withSecurityWrite(this.prisma, async (tx) => tx.brand.update({
      where: { id: brand.id },
      data: {
        name: newName,
        storeNameLastChangedAt: now,
      },
    }));

    return this.getStoreGeneralSettings(ownerId);
  }

  private getStorePaymentAccountModel() {
    return (this.prisma as any).storePaymentAccount;
  }

  private getStorePaymentAccountSecret() {
    const secret = String(
      process.env.STORE_PAYMENT_ACCOUNT_SECRET ?? '',
    ).trim();
    if (!secret) {
      throw new BadRequestException(
        'STORE_PAYMENT_ACCOUNT_SECRET is required before brand payout accounts can be encrypted',
      );
    }
    return secret;
  }

  private getStorePaymentAccountEncryptionKey() {
    return createHash('sha256')
      .update(this.getStorePaymentAccountSecret())
      .digest();
  }

  private getStorePaymentAccountDecryptionKeys() {
    const secrets = [
      String(process.env.STORE_PAYMENT_ACCOUNT_SECRET ?? '').trim(),
      String(process.env.VERIFICATION_DRAFT_SECRET ?? '').trim(),
    ].filter((value): value is string => Boolean(value));

    return Array.from(new Set(secrets)).map((secret) =>
      createHash('sha256').update(secret).digest(),
    );
  }

  private resolvePrimaryContactPhone(
    dtoPhone: unknown,
    existingPhone: string | null | undefined,
    ownerPhone: string | null | undefined,
  ): string | null {
    const candidates = [dtoPhone, existingPhone, ownerPhone];
    for (let i = 0; i < candidates.length; i += 1) {
      const candidate = candidates[i];
      if (isEmptyPhone(candidate)) continue;
      const e164 = normalizePhoneToE164(candidate);
      if (e164) return e164;
      if (i === 0) {
        throw new BadRequestException(PHONE_INVALID_MESSAGE);
      }
    }
    return null;
  }

  private encryptStorePaymentValue(value: string) {
    const iv = randomBytes(12);
    const cipher = createCipheriv(
      'aes-256-gcm',
      this.getStorePaymentAccountEncryptionKey(),
      iv,
    );
    const encrypted = Buffer.concat([
      cipher.update(value, 'utf8'),
      cipher.final(),
    ]);
    const tag = cipher.getAuthTag();
    return `${iv.toString('base64')}.${tag.toString('base64')}.${encrypted.toString('base64')}`;
  }

  private decryptStorePaymentValue(value?: string | null) {
    if (!value) return null;
    try {
      if (value.length > 4096) return null;
      const [ivText, tagText, encryptedText, extra] = value.split('.');
      if (!ivText || !tagText || !encryptedText || extra !== undefined) return null;
      const iv = Buffer.from(ivText, 'base64'), tag = Buffer.from(tagText, 'base64'), encrypted = Buffer.from(encryptedText, 'base64');
      if (iv.length !== 12 || tag.length !== 16 || !encrypted.length || iv.toString('base64') !== ivText ||
        tag.toString('base64') !== tagText || encrypted.toString('base64') !== encryptedText) return null;
      for (const key of this.getStorePaymentAccountDecryptionKeys()) {
        try {
          const decipher = createDecipheriv(
            'aes-256-gcm',
            key,
            iv,
            { authTagLength: 16 },
          );
          decipher.setAuthTag(tag);
          return Buffer.concat([
            decipher.update(encrypted),
            decipher.final(),
          ]).toString('utf8');
        } catch {
          continue;
        }
      }
      return null;
    } catch {
      return null;
    }
  }

  private getRequiredPaystackSecret() {
    const secret = resolvePaystackSecret();
    if (!secret) {
      throw new BadRequestException(
        `Paystack secret is missing. Configure one of: ${describePaystackSecretEnvKeys()}`,
      );
    }
    return secret;
  }

  private normalizeBrandShippingRules(
    shippingRules: Record<string, any> | null | undefined,
  ): Prisma.JsonObject | null {
    if (
      !shippingRules ||
      typeof shippingRules !== 'object' ||
      Array.isArray(shippingRules)
    ) {
      return null;
    }

    const nextRules = { ...shippingRules } as Record<string, any>;
    const nextOrderSettings =
      nextRules.orderSettings &&
      typeof nextRules.orderSettings === 'object' &&
      !Array.isArray(nextRules.orderSettings)
        ? { ...(nextRules.orderSettings as Record<string, unknown>) }
        : {};

    nextRules.orderSettings = {
      ...nextOrderSettings,
      orderProcessingMode: 'auto-confirm',
    };

    const normalizedCustomOrderSettings = normalizeCustomOrderSettings(
      nextRules.customOrderSettings as Record<string, unknown> | undefined,
    );
    if (normalizedCustomOrderSettings) {
      nextRules.customOrderSettings = normalizedCustomOrderSettings;
    }

    return nextRules as Prisma.JsonObject;
  }

  private async callPaystack<T = any>(
    path: string,
    init?: RequestInit & { bodyJson?: Record<string, unknown> },
  ): Promise<T> {
    const secret = this.getRequiredPaystackSecret();
    if ((init?.method ?? 'GET').toUpperCase() !== 'GET') requirePaystackExecution('DESTINATION');
    const { bodyJson, headers, ...rest } = init ?? {};
    const requestHeaders: Record<string, string> = {
      Authorization: `Bearer ${secret}`,
      Accept: 'application/json',
      ...(headers as Record<string, string> | undefined),
    };
    if (bodyJson) {
      requestHeaders['Content-Type'] = 'application/json';
    }

    const response = await fetch(`https://api.paystack.co${path}`, {
      ...rest,
      headers: requestHeaders,
      body: bodyJson ? JSON.stringify(bodyJson) : rest.body,
      signal: rest.signal ?? AbortSignal.timeout(20_000),
    });

    let payload: any = null;
    try {
      payload = await response.json();
    } catch {
      payload = null;
    }

    if (!response.ok || payload?.status === false) {
      const error = new BadRequestException(
        String(payload?.message || 'Paystack request failed'),
      );
      Object.defineProperty(error, STORE_PAYMENT_PROVIDER_STATUS, { value: response.status });
      throw error;
    }

    return (payload?.data ?? payload) as T;
  }

  private maskAccountNumber(value: string | null | undefined) {
    const digits = String(value ?? '').replace(/\D+/g, '');
    if (!digits) {
      return null;
    }
    if (digits.length <= 4) {
      return digits;
    }
    return `${'*'.repeat(Math.max(0, digits.length - 4))}${digits.slice(-4)}`;
  }

  private summarizePaymentAccount(account: any) {
    const decryptedAccountNumber = this.decryptStorePaymentValue(
      account?.accountNumberEncrypted,
    );
    const metadata =
      account?.metadata &&
      typeof account.metadata === 'object' &&
      !Array.isArray(account.metadata)
        ? (account.metadata as Record<string, any>)
        : {};
    return {
      id: account?.id ?? null,
      provider: account?.provider ?? 'PAYSTACK',
      status: account?.status ?? 'PENDING_SETUP',
      isReady: account?.status === 'ACTIVE',
      businessName: account?.businessName ?? null,
      primaryContactName: account?.primaryContactName ?? null,
      primaryContactEmail: account?.primaryContactEmail ?? null,
      primaryContactPhone: account?.primaryContactPhone ?? null,
      bankCode: account?.bankCode ?? null,
      bankName: account?.bankName ?? null,
      accountName: account?.accountName ?? null,
      maskedAccountNumber:
        account?.accountNumberLast4 &&
        typeof account.accountNumberLast4 === 'string'
          ? `******${account.accountNumberLast4}`
          : decryptedAccountNumber
            ? `******${decryptedAccountNumber.slice(-4)}`
            : null,
      subaccountCode: account?.subaccountCode ?? null,
      subaccountId: account?.subaccountId ?? null,
      subaccountActive: Boolean(account?.subaccountActive),
      subaccountVerified: Boolean(account?.subaccountVerified),
      transferRecipientCode: account?.transferRecipientCode ?? null,
      transferRecipientId: account?.transferRecipientId ?? null,
      transferRecipientActive: Boolean(account?.transferRecipientActive),
      lastSyncError: account?.lastSyncError ?? null,
      accountResolvedAt: account?.accountResolvedAt ?? null,
      subaccountLastSyncAt: account?.subaccountLastSyncAt ?? null,
      transferRecipientLastSyncAt: account?.transferRecipientLastSyncAt ?? null,
      lastProviderSyncAt:
        typeof metadata.lastProviderSyncAt === 'string'
          ? metadata.lastProviderSyncAt
          : null,
      lastSuccessfulSyncAt:
        typeof metadata.lastSuccessfulSyncAt === 'string'
          ? metadata.lastSuccessfulSyncAt
          : null,
      paystackBankId:
        metadata.paystackBankId != null
          ? String(metadata.paystackBankId)
          : null,
      updatedAt: account?.updatedAt ?? null,
    };
  }

  private isPaystackTestModeKey() {
    return resolvePaystackSecret().startsWith('sk_test_');
  }

  private getPaystackTestBankOption(): SupportedPaymentBank {
    return {
      id: -1,
      code: PAYSTACK_TEST_BANK_CODE,
      name: 'Paystack Test Bank',
      currency: 'NGN',
    };
  }

  private withTemporaryPaystackTestBank(
    banks: SupportedPaymentBank[],
  ): SupportedPaymentBank[] {
    if (!this.isTestAccountBypassEligible(PAYSTACK_TEST_BANK_CODE)) {
      return banks.filter(bank => bank.code !== PAYSTACK_TEST_BANK_CODE);
    }

    if (banks.some((bank) => bank.code === PAYSTACK_TEST_BANK_CODE)) {
      return banks;
    }

    return [this.getPaystackTestBankOption(), ...banks];
  }

  private throwUnsupportedBankCode(bankCode: string): never {
    if (bankCode === PAYSTACK_TEST_BANK_CODE) {
      throw new BadRequestException(
        `Bank code 001 (Paystack test bank) is only available on a sandbox deployment with a Paystack test key.`,
      );
    }

    throw new BadRequestException('Selected bank is not supported by Paystack');
  }

  private isTestAccountBypassEligible(bankCode: string) {
    return bankCode === PAYSTACK_TEST_BANK_CODE
      && isPaystackSandbox()
      && this.isPaystackTestModeKey();
  }

  private shouldBypassPaystackSyncForDevTestAccount(bankCode: string) {
    return this.isTestAccountBypassEligible(bankCode);
  }

  @Cron(CronExpression.EVERY_5_MINUTES)
  async retireUnusedPayoutRecipients() {
    if (!(await this.prisma.storePayoutRecipientRetirement.count({ where: { retiredAt: null } }))) return;
    const sync = new StorePaymentAccountSynchronizer(this.prisma,
      (path, options) => this.callPaystack(path, options),
      [this.getStorePaymentAccountEncryptionKey(), ...this.getStorePaymentAccountDecryptionKeys()]);
    await sync.retireUnusedRecipients();
  }

  async listSupportedPaymentBanks() {
    const now = Date.now();
    if (
      this.supportedPaymentBanksCache &&
      this.supportedPaymentBanksCache.expiresAt > now
    ) {
      return this.withTemporaryPaystackTestBank(
        this.supportedPaymentBanksCache.banks,
      );
    }

    if (this.supportedPaymentBanksRefresh) {
      return this.supportedPaymentBanksRefresh;
    }

    this.supportedPaymentBanksRefresh = this.fetchSupportedPaymentBanks()
      .then((banks) => {
        this.supportedPaymentBanksCache = {
          banks,
          expiresAt: Date.now() + this.supportedPaymentBanksTtlMs,
        };
        return this.withTemporaryPaystackTestBank(banks);
      })
      .finally(() => {
        this.supportedPaymentBanksRefresh = null;
      });

    return this.supportedPaymentBanksRefresh;
  }

  private async fetchSupportedPaymentBanks() {
    const rows = await this.callPaystack<
      Array<{
        id: number;
        name: string;
        code: string;
        active?: boolean;
        currency?: string;
        type?: string;
      }>
    >('/bank?country=nigeria&currency=NGN');

    return rows
      .filter(
        (row) =>
          row &&
          row.active !== false &&
          String(row.type || 'nuban') === 'nuban',
      )
      .map((row) => ({
        id: row.id,
        code: row.code,
        name: row.name,
        currency: row.currency || 'NGN',
      }))
      .sort((left, right) => left.name.localeCompare(right.name));
  }

  async getStorePaymentAccount(ownerId: string) {
    const [resolvedBrand, owner] = await Promise.all([
      this.resolveBrandByIdOrOwner(ownerId),
      this.prisma.user.findUnique({
        where: { id: ownerId },
        select: {
          id: true,
          email: true,
          userProfile: {
            select: {
              firstName: true,
              lastName: true,
              phoneNumber: true,
            },
          },
        },
      }),
    ]);

    if (!resolvedBrand) {
      throw new NotFoundException('Brand not found');
    }

    const brand = await this.prisma.brand.findUnique({
      where: { id: resolvedBrand.id },
      select: {
        id: true,
        name: true,
      },
    });

    if (!brand) {
      throw new NotFoundException('Brand not found');
    }

    const account = await this.getStorePaymentAccountModel().findUnique({
      where: { brandId: brand.id },
    });

    const suggestedContactName =
      `${owner?.userProfile?.firstName ?? ''} ${owner?.userProfile?.lastName ?? ''}`.trim() ||
      brand.name;

    return {
      brandId: brand.id,
      provider: 'PAYSTACK',
      isRequiredForStoreOpen: true,
      suggestedDefaults: {
        businessName: brand.name,
        primaryContactName: account?.primaryContactName ?? suggestedContactName,
        primaryContactEmail:
          account?.primaryContactEmail ?? owner?.email ?? null,
        primaryContactPhone:
          account?.primaryContactPhone ??
          owner?.userProfile?.phoneNumber ??
          null,
      },
      account: account
        ? {
            ...this.summarizePaymentAccount(account),
            ...(await this.presentDestinationStates(brand.id, account)),
          }
        : this.summarizePaymentAccount(account),
    };
  }

  private async presentDestinationStates(
    brandId: string,
    account: {
      destinationRevision: number;
      bankCode: string | null;
      bankName: string | null;
      accountNumberLast4: string | null;
      isAccountResolved: boolean;
      bankClaimFingerprint: string | null;
      status: string;
    },
  ) {
    const state = await readDestinationState(this.prisma, brandId, account.destinationRevision);
    const synthetic = state.ownership?.reasonCode === 'SYNTHETIC_RESOLUTION_NOT_AUTHORITATIVE';
    return {
      destination: account.bankClaimFingerprint
        ? {
            revision: account.destinationRevision,
            bankCode: account.bankCode,
            bankName: account.bankName,
            maskedAccountNumber: account.accountNumberLast4 ? `******${account.accountNumberLast4}` : null,
          }
        : null,
      resolution: {
        status: synthetic ? 'SYNTHETIC' : account.isAccountResolved ? 'RESOLVED' : 'UNKNOWN',
      },
      ...presentOwnership(state),
      synchronization: { status: account.status },
    };
  }

  async verifyStorePaymentAccount(
    ownerId: string,
    dto: VerifyStorePaymentAccountDto,
  ) {
    await this.assertEmailVerifiedForStoreSetup(ownerId, 'continue');

    const resolvedBrand = await this.resolveBrandByIdOrOwner(ownerId);
    if (!resolvedBrand) {
      throw new NotFoundException('Brand not found');
    }

    const bankCode = String(dto.bankCode ?? '').trim();
    const accountNumber = String(dto.accountNumber ?? '')
      .replace(/\D+/g, '')
      .trim();

    if (!bankCode) {
      throw new BadRequestException('Select the settlement bank first');
    }
    if (!/^\d{10}$/.test(accountNumber)) {
      throw new BadRequestException(
        'Account number must be a valid 10-digit NUBAN',
      );
    }

    const banks = await this.listSupportedPaymentBanks();
    const selectedBank = banks.find((bank) => bank.code === bankCode);
    if (!selectedBank) {
      this.throwUnsupportedBankCode(bankCode);
    }

    const brand = await this.prisma.brand.findUnique({
      where: { id: resolvedBrand.id },
      select: {
        id: true,
        name: true,
      },
    });

    if (!brand) {
      throw new NotFoundException('Brand not found');
    }

    if (this.shouldBypassPaystackSyncForDevTestAccount(bankCode)) {
      return this.presentAccountLookup(brand.id, selectedBank!, accountNumber, brand.name, null, true);
    }

    await this.consumeAccountLookupAllowance(ownerId, brand.id);
    const resolved = await this.callPaystack<{
      account_number: string;
      account_name: string;
      bank_id?: number;
    }>(
      `/bank/resolve?account_number=${encodeURIComponent(accountNumber)}&bank_code=${encodeURIComponent(bankCode)}`,
      { method: 'GET' },
    );

    const resolvedAccountNumber = String(resolved?.account_number ?? '').trim();
    const holderName = String(resolved?.account_name ?? '').trim();
    if (resolvedAccountNumber && resolvedAccountNumber !== accountNumber) {
      throw new BadRequestException(
        'Verified account number does not match the submitted value',
      );
    }
    if (!resolvedAccountNumber || !holderName) {
      throw new UnprocessableEntityException({
        code: 'PAYMENT_ACCOUNT_UNRESOLVED',
        message:
          "We couldn't confirm the account name for this account. Check the number and bank, then try again.",
      });
    }

    return this.presentAccountLookup(
      brand.id,
      selectedBank!,
      accountNumber,
      holderName,
      resolved.bank_id ?? null,
      false,
    );
  }

  private async consumeAccountLookupAllowance(userId: string, brandId: string) {
    if (!this.throttlerStorage) return;
    const day = 24 * 60 * 60 * 1000;
    const scopes = [
      { key: `brand:${brandId}`, limit: ACCOUNT_LOOKUPS_PER_BRAND_PER_DAY },
      { key: `user:${userId}`, limit: ACCOUNT_LOOKUPS_PER_USER_PER_DAY },
    ];
    for (const scope of scopes) {
      const record = await this.throttlerStorage.increment(
        scope.key,
        day,
        scope.limit,
        day,
        'payout-account-lookup-daily',
      );
      if (record.isBlocked || record.totalHits > scope.limit) {
        throw new HttpException(
          {
            code: 'PAYMENT_ACCOUNT_LOOKUP_DAILY_LIMIT',
            message:
              "You've reached today's limit for account lookups. Try again tomorrow or contact support.",
            retryAfterSeconds: Math.max(record.timeToBlockExpire, record.timeToExpire),
          },
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }
    }
  }

  private presentAccountLookup(
    brandId: string,
    bank: { code: string; name: string },
    accountNumber: string,
    holderName: string,
    paystackBankId: number | null,
    synthetic: boolean,
  ) {
    const now = Date.now();
    const confirmation = issueDestinationConfirmation(
      destinationConfirmationKey(this.getStorePaymentAccountEncryptionKey()),
      { brandId, bankCode: bank.code, accountNumber, holderName },
      now,
    );
    const resolvedAt = new Date(now).toISOString();
    return {
      bankCode: bank.code,
      bankName: bank.name,
      paystackBankId,
      maskedAccountNumber: this.maskAccountNumber(accountNumber),
      accountName: holderName,
      accountNumber,
      resolution: {
        status: synthetic ? ('SYNTHETIC' as const) : ('RESOLVED' as const),
        authoritative: !synthetic,
      },
      ownership: {
        status: 'UNVERIFIED' as const,
        reasonCode: 'LOOKUP_IS_NOT_OWNERSHIP',
      },
      confirmationToken: confirmation.token,
      confirmationExpiresAt: confirmation.expiresAt.toISOString(),
      message: 'Account name found. Confirm this is your payout account.',
      resolvedAt,
      verifiedAt: resolvedAt,
    };
  }

  async updateStorePaymentAccount(
    ownerId: string,
    dto: UpdateStorePaymentAccountDto,
  ) {
    await this.assertEmailVerifiedForStoreSetup(ownerId, 'continue');

    const [resolvedBrand, owner] = await Promise.all([
      this.resolveBrandByIdOrOwner(ownerId),
      this.prisma.user.findUnique({
        where: { id: ownerId },
        select: {
          id: true,
          email: true,
          userProfile: {
            select: {
              firstName: true,
              lastName: true,
              phoneNumber: true,
            },
          },
        },
      }),
    ]);

    if (!resolvedBrand) {
      throw new NotFoundException('Brand not found');
    }

    const brand = await this.prisma.brand.findUnique({
      where: { id: resolvedBrand.id },
      select: {
        id: true,
        name: true,
      },
    });

    if (!brand) {
      throw new NotFoundException('Brand not found');
    }

    const existingAccount = await this.prisma.storePaymentAccount.findUnique({ where: { brandId: brand.id } });
    const bankCode = String(dto.bankCode || existingAccount?.bankCode || '').trim();
    const accountNumber = String(dto.accountNumber || this.decryptStorePaymentValue(existingAccount?.accountNumberEncrypted) || '').trim();
    if (!bankCode || !/^\d{10}$/.test(accountNumber)) {
      throw new BadRequestException('Select a bank and enter a valid 10-digit NUBAN');
    }
    const banks = await this.listSupportedPaymentBanks();
    const selectedBank = banks.find((bank) => bank.code === bankCode);
    if (!selectedBank) this.throwUnsupportedBankCode(bankCode);
    this.assertDestinationConfirmed(brand.id, existingAccount, bankCode, accountNumber, dto.confirmationToken);
    const synchronizer = new StorePaymentAccountSynchronizer(this.prisma,
      (path, options) => this.callPaystack(path, options),
      [this.getStorePaymentAccountEncryptionKey(), ...this.getStorePaymentAccountDecryptionKeys()]);
    await synchronizer.synchronize({ brandId: brand.id, actorId: ownerId, businessName: brand.name,
      bankCode, bankName: selectedBank!.name, accountNumber,
      primaryContactName: String(dto.primaryContactName || '').trim() || existingAccount?.primaryContactName ||
        `${owner?.userProfile?.firstName ?? ''} ${owner?.userProfile?.lastName ?? ''}`.trim() || brand.name,
      primaryContactEmail: String(dto.primaryContactEmail || '').trim() || existingAccount?.primaryContactEmail || owner?.email || null,
      primaryContactPhone: this.resolvePrimaryContactPhone(dto.primaryContactPhone, existingAccount?.primaryContactPhone, owner?.userProfile?.phoneNumber),
      previous: existingAccount ? { updatedAt: existingAccount.updatedAt.toISOString(),
        subaccountCode: existingAccount.paystackMerchantId === paystackMerchant() ? existingAccount.subaccountCode : null,
        recipientCode: existingAccount.paystackMerchantId === paystackMerchant() ? existingAccount.transferRecipientCode : null, bankFingerprint: existingAccount.bankClaimFingerprint } : null,
      devBypass: this.shouldBypassPaystackSyncForDevTestAccount(bankCode),
    }, (value) => this.encryptStorePaymentValue(value));
    const context = getLiveSecurityContext();
    if (context) await securityRequestContext.exit(() => this.prisma.$transaction(async (tx) => {
      await lockCurrentSecurityActor(tx, context.operation.actor);
      await assertMandatoryAdaptiveScope(tx, context.operation);
    }));
    await evaluateDestinationOwnership(this.prisma, {
      brandId: brand.id,
      actorId: ownerId,
      synthetic: this.shouldBypassPaystackSyncForDevTestAccount(bankCode),
    }).catch((error) =>
      this.logger.warn(`Payout destination evaluation deferred for brand ${brand.id}: ${error?.name ?? 'Error'}`),
    );
    return this.getStorePaymentAccount(ownerId);
  }

  private assertDestinationConfirmed(
    brandId: string,
    existing: { bankCode: string | null; accountNumberEncrypted: string | null } | null,
    bankCode: string,
    accountNumber: string,
    token: string | undefined,
  ) {
    const unchanged =
      existing?.bankCode === bankCode &&
      this.decryptStorePaymentValue(existing?.accountNumberEncrypted) === accountNumber;
    if (unchanged && !token) return;
    const confirmed = verifyDestinationConfirmation(
      destinationConfirmationKey(this.getStorePaymentAccountEncryptionKey()),
      token,
      { brandId, bankCode, accountNumber },
      Date.now(),
    );
    if (!confirmed)
      throw new BadRequestException({
        code: 'PAYMENT_DESTINATION_CONFIRMATION_REQUIRED',
        message: 'Look up this account again and confirm it before saving.',
      });
  }

  private toMoney(value: unknown) {
    const numeric = Number(value ?? 0);
    if (!Number.isFinite(numeric)) {
      return 0;
    }
    return Math.round(numeric * 100) / 100;
  }

  private getEscrowRemainingAmount(hold: {
    netBrandAmount: unknown;
    firstReleaseNetAmount: unknown;
    secondReleaseNetAmount: unknown;
    firstReleasedAt?: Date | null;
    secondReleasedAt?: Date | null;
  }) {
    let remaining = this.toMoney(hold.netBrandAmount);
    if (hold.firstReleasedAt) {
      remaining -= this.toMoney(hold.firstReleaseNetAmount);
    }
    if (hold.secondReleasedAt) {
      remaining -= this.toMoney(hold.secondReleaseNetAmount);
    }
    return Math.max(0, this.toMoney(remaining));
  }

  async getStoreWallet(ownerId: string) {
    const resolvedBrand = await this.resolveBrandForPayoutRead(ownerId);

    const brandId = resolvedBrand.id;
    const pendingStatuses = [
      'PENDING_APPROVAL',
      'APPROVED',
      'PROCESSING',
      'ON_HOLD',
      'RECONCILIATION_REVIEW',
    ];

    const [
      paymentAccount,
      availableAccount,
      pendingPayouts,
      paidOut,
      heldHolds,
      customHeldAllocations,
      recentPayouts,
    ] = await Promise.all([
      this.getStorePaymentAccountModel().findUnique({
        where: { brandId },
      }),
      this.prisma.ledgerAccount.findFirst({
        where: {
          entityType: 'BRAND',
          entityId: brandId,
          subType: 'BRAND_AVAILABLE',
          isActive: true,
        },
        select: { currentBalance: true },
      }),
      this.prisma.payout.aggregate({
        where: {
          brandId,
          status: { in: pendingStatuses as any },
        },
        _sum: { amount: true },
        _count: { id: true },
      }),
      this.prisma.payout.aggregate({
        where: {
          brandId,
          status: 'PAID' as any,
        },
        _sum: { amount: true },
        _count: { id: true },
      }),
      this.prisma.escrowHold.findMany({
        where: {
          brandId,
          status: {
            in: ['HELD', 'PARTIALLY_RELEASED', 'FROZEN'] as any,
          },
        },
        select: {
          netBrandAmount: true,
          firstReleaseNetAmount: true,
          secondReleaseNetAmount: true,
          firstReleasedAt: true,
          secondReleasedAt: true,
        },
      }),
      this.prisma.customOrderLedgerAllocation.aggregate({
        where: {
          customOrder: { brandId },
          status: 'HELD' as any,
        },
        _sum: { netBrandAmount: true },
      }),
      this.prisma.payout.findMany({
        where: { brandId },
        orderBy: { createdAt: 'desc' },
        take: 8,
        select: {
          id: true,
          amount: true,
          currency: true,
          status: true,
          providerTransferStatus: true,
          createdAt: true,
          processedAt: true,
          paidAt: true,
        },
      }),
    ]);

    const payoutIds = recentPayouts.map((payout) => payout.id);
    const statementRows =
      payoutIds.length > 0
        ? await (this.prisma as any).financialDocument.findMany({
            where: {
              payoutId: { in: payoutIds },
              type: 'BRAND_SETTLEMENT_STATEMENT',
              status: 'GENERATED',
            },
            select: {
              id: true,
              payoutId: true,
              documentNumber: true,
              issuedAt: true,
            },
          })
        : [];

    const statementByPayoutId = new Map<string, any>(
      statementRows.map((row: any) => [String(row.payoutId), row]),
    );

    const availableForPayout = this.toMoney(
      availableAccount?.currentBalance ?? 0,
    );
    const pendingPayoutTotal = this.toMoney(pendingPayouts?._sum?.amount ?? 0);
    const totalPaidOut = this.toMoney(paidOut?._sum?.amount ?? 0);
    const standardHeldInEscrow = heldHolds.reduce(
      (sum, hold) => sum + this.getEscrowRemainingAmount(hold),
      0,
    );
    const customHeldInEscrow = Number(
      customHeldAllocations?._sum?.netBrandAmount ?? 0,
    );
    const heldInEscrow = this.toMoney(
      standardHeldInEscrow + customHeldInEscrow,
    );
    const totalEarnings = this.toMoney(
      availableForPayout + pendingPayoutTotal + totalPaidOut + heldInEscrow,
    );

    return {
      brandId,
      currency: 'NGN',
      paymentAccount: this.summarizePaymentAccount(paymentAccount),
      summary: {
        availableForPayout,
        heldInEscrow,
        totalEarnings,
        totalPaidOut,
        pendingPayoutTotal,
        pendingPayoutCount: Number(pendingPayouts?._count?.id ?? 0),
      },
      recentPayouts: recentPayouts.map((payout) => {
        const statement = statementByPayoutId.get(String(payout.id));
        return {
          id: payout.id,
          amount: this.toMoney(payout.amount),
          currency: payout.currency,
          status: payout.status,
          providerTransferStatus: payout.providerTransferStatus ?? null,
          createdAt: payout.createdAt,
          processedAt: payout.processedAt,
          paidAt: payout.paidAt,
          statement:
            statement != null
              ? {
                  id: String(statement.id),
                  documentNumber: String(statement.documentNumber),
                  issuedAt: statement.issuedAt,
                  downloadPath: `/store/payouts/${payout.id}/statement`,
                }
              : null,
        };
      }),
    };
  }

  async listStorePayouts(
    ownerId: string,
    params?: { page?: number; limit?: number; status?: string },
  ) {
    const resolvedBrand = await this.resolveBrandForPayoutRead(ownerId);

    const page = Math.max(1, Number(params?.page ?? 1));
    const limit = Math.min(100, Math.max(1, Number(params?.limit ?? 20)));
    const skip = (page - 1) * limit;
    const normalizedStatus = String(params?.status ?? '')
      .trim()
      .toUpperCase();
    const validStatuses = new Set([
      'PENDING_APPROVAL',
      'APPROVED',
      'PROCESSING',
      'PAID',
      'FAILED',
      'REJECTED',
      'ON_HOLD',
      'RECONCILIATION_REVIEW',
    ]);
    const statusFilter =
      normalizedStatus && validStatuses.has(normalizedStatus)
        ? normalizedStatus
        : null;

    const where = {
      brandId: resolvedBrand.id,
      ...(statusFilter ? { status: statusFilter as any } : {}),
    };

    const [total, payouts] = await Promise.all([
      this.prisma.payout.count({ where }),
      this.prisma.payout.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
        select: {
          id: true,
          amount: true,
          currency: true,
          status: true,
          providerTransferStatus: true,
          providerTransferFailureMessage: true,
          providerTransferReference: true,
          createdAt: true,
          processedAt: true,
          paidAt: true,
        },
      }),
    ]);

    const payoutIds = payouts.map((payout) => payout.id);
    const statementRows =
      payoutIds.length > 0
        ? await (this.prisma as any).financialDocument.findMany({
            where: {
              payoutId: { in: payoutIds },
              type: 'BRAND_SETTLEMENT_STATEMENT',
              status: 'GENERATED',
            },
            select: {
              id: true,
              payoutId: true,
              documentNumber: true,
              issuedAt: true,
            },
          })
        : [];

    const statementByPayoutId = new Map<string, any>(
      statementRows.map((row: any) => [String(row.payoutId), row]),
    );

    return {
      items: payouts.map((payout) => {
        const statement = statementByPayoutId.get(String(payout.id));
        return {
          id: payout.id,
          amount: this.toMoney(payout.amount),
          currency: payout.currency,
          status: payout.status,
          providerTransferStatus: payout.providerTransferStatus ?? null,
          providerTransferFailureMessage:
            payout.providerTransferFailureMessage ?? null,
          providerTransferReference: payout.providerTransferReference ?? null,
          createdAt: payout.createdAt,
          processedAt: payout.processedAt,
          paidAt: payout.paidAt,
          statement:
            statement != null
              ? {
                  id: String(statement.id),
                  documentNumber: String(statement.documentNumber),
                  issuedAt: statement.issuedAt,
                  downloadPath: `/store/payouts/${payout.id}/statement`,
                }
              : null,
        };
      }),
      total,
      page,
      totalPages: Math.max(1, Math.ceil(total / limit)),
      hasNextPage: skip + payouts.length < total,
    };
  }

  async getStorePayoutDetail(ownerId: string, payoutId: string) {
    const resolvedBrand = await this.resolveBrandForPayoutRead(ownerId);

    const payout = await this.prisma.payout.findFirst({
      where: {
        id: payoutId,
        brandId: resolvedBrand.id,
      },
      select: {
        id: true,
        brandId: true,
        amount: true,
        currency: true,
        status: true,
        provider: true,
        reference: true,
        providerTransferStatus: true,
        providerTransferReference: true,
        providerTransferFailureMessage: true,
        providerTransferInitiatedAt: true,
        providerTransferFinalizedAt: true,
        providerTransferReversedAt: true,
        failureReason: true,
        statusReason: true,
        createdAt: true,
        processedAt: true,
        paidAt: true,
        ledgerSourceAllocations: {
          orderBy: { createdAt: 'asc' },
          select: {
            id: true,
            amount: true,
            currency: true,
            createdAt: true,
            releaseStage: true,
            ledgerEntry: {
              select: {
                id: true,
                amount: true,
                createdAt: true,
                transaction: {
                  select: {
                    referenceId: true,
                    referenceType: true,
                    description: true,
                    totalAmount: true,
                    currency: true,
                    createdAt: true,
                  },
                },
              },
            },
            escrowHold: {
              select: {
                id: true,
                order: {
                  select: {
                    id: true,
                    customerName: true,
                    orderItems: {
                      take: 1,
                      orderBy: { createdAt: 'asc' },
                      select: {
                        nameAtPurchase: true,
                      },
                    },
                  },
                },
              },
            },
          },
        },
        ledgerAllocations: {
          orderBy: { createdAt: 'asc' },
          select: {
            id: true,
            allocationType: true,
            amount: true,
            commissionAmount: true,
            netBrandAmount: true,
            currency: true,
            eligibleAt: true,
            createdAt: true,
            customOrderId: true,
            customOrder: {
              select: {
                id: true,
                sourceTitleSnapshot: true,
                buyer: {
                  select: {
                    username: true,
                    userProfile: {
                      select: {
                        firstName: true,
                        lastName: true,
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    });

    if (!payout) {
      throw new NotFoundException('Payout not found');
    }

    const statement = await (this.prisma as any).financialDocument.findFirst({
      where: {
        payoutId,
        type: 'BRAND_SETTLEMENT_STATEMENT',
        status: 'GENERATED',
      },
      select: {
        id: true,
        documentNumber: true,
        issuedAt: true,
      },
    });

    return {
      id: payout.id,
      brandId: payout.brandId,
      amount: this.toMoney(payout.amount),
      currency: payout.currency,
      status: payout.status,
      provider: payout.provider,
      reference: payout.reference ?? null,
      providerTransferStatus: payout.providerTransferStatus ?? null,
      providerTransferReference: payout.providerTransferReference ?? null,
      providerTransferFailureMessage:
        payout.providerTransferFailureMessage ?? null,
      providerTransferInitiatedAt: payout.providerTransferInitiatedAt,
      providerTransferFinalizedAt: payout.providerTransferFinalizedAt,
      providerTransferReversedAt: payout.providerTransferReversedAt,
      failureReason: payout.failureReason ?? null,
      statusReason: payout.statusReason ?? null,
      createdAt: payout.createdAt,
      processedAt: payout.processedAt,
      paidAt: payout.paidAt,
      statement:
        statement != null
          ? {
              id: String(statement.id),
              documentNumber: String(statement.documentNumber),
              issuedAt: statement.issuedAt,
              downloadPath: `/store/payouts/${payout.id}/statement`,
            }
          : null,
      sourceBreakdown: buildPayoutSourceBreakdown(payout),
    };
  }

  async getStorePayoutStatement(ownerId: string, payoutId: string) {
    const resolvedBrand = await this.resolveBrandForPayoutRead(ownerId);

    const payout = await this.prisma.payout.findFirst({
      where: {
        id: payoutId,
        brandId: resolvedBrand.id,
      },
      select: { id: true },
    });
    if (!payout) {
      throw new NotFoundException('Payout not found');
    }

    const document = await (this.prisma as any).financialDocument.findFirst({
      where: {
        payoutId,
        type: 'BRAND_SETTLEMENT_STATEMENT',
        status: 'GENERATED',
      },
      select: {
        id: true,
        documentNumber: true,
        issuedAt: true,
        currency: true,
        grossAmount: true,
        netAmount: true,
        contentHtml: true,
      },
    });

    if (!document) {
      throw new NotFoundException('Settlement statement is not available yet');
    }

    return {
      id: String(document.id),
      payoutId,
      documentNumber: String(document.documentNumber),
      issuedAt: document.issuedAt,
      currency: document.currency,
      grossAmount: this.toMoney(document.grossAmount),
      netAmount: this.toMoney(document.netAmount),
      contentHtml: String(document.contentHtml || ''),
    };
  }


  private computeStoreCompleteness(
    brand: {
      name: string;
      description?: string | null;
      tags?: string[];
      logo?: string | null;
      banner?: string | null;
      businessHoursConfiguredAt?: Date | null;
    },
    paymentAccount?: { status?: string | null } | null,
  ): { isComplete: boolean; missingFields: string[] } {
    const missingFields: string[] = [];

    if (!brand.name?.trim()) missingFields.push('name');
    if (!brand.description?.trim()) missingFields.push('description');
    if (!brand.tags || brand.tags.length === 0) missingFields.push('tags');
    if (
      String(paymentAccount?.status || '')
        .trim()
        .toUpperCase() !== 'ACTIVE'
    ) {
      missingFields.push('paymentAccount');
    }
    if (this.isWorkingHoursRequired() && !brand.businessHoursConfiguredAt) {
      missingFields.push('businessHours');
    }

    return {
      isComplete: missingFields.length === 0,
      missingFields,
    };
  }

  private computeBrandProfileCompleteness(brand: {
    description?: string | null;
    tags?: string[] | null;
    country?: string | null;
    state?: string | null;
  }): { isComplete: boolean; missingFields: string[] } {
    const missingFields: string[] = [];
    const description = brand.description ?? null;
    const tags = brand.tags ?? [];
    const country = brand.country ?? null;
    const state = brand.state ?? null;

    if ((description ?? '').trim().length < 20) {
      missingFields.push('description');
    }
    if (!tags || tags.length === 0) {
      missingFields.push('tags');
    }
    if (!String(country ?? '').trim() && !String(state ?? '').trim()) {
      missingFields.push('location');
    }

    return {
      isComplete: missingFields.length === 0,
      missingFields,
    };
  }

  private async assertEmailVerifiedForStoreSetup(
    ownerId: string,
    phase: 'start' | 'continue' | 'complete' = 'continue',
  ) {
    const user = await this.prisma.user.findUnique({
      where: { id: ownerId },
      select: { id: true, isEmailVerified: true },
    });

    if (!user) {
      throw new NotFoundException('User not found');
    }

    if (user.isEmailVerified) {
      return;
    }

    if (phase === 'start') {
      throw new ForbiddenException(
        'Verify your email before starting store setup. Check your inbox and click the verification link.',
      );
    }

    if (phase === 'complete') {
      throw new ForbiddenException(
        'Verify your email before completing store setup. Check your inbox and click the verification link.',
      );
    }

    throw new ForbiddenException(
      'Verify your email before continuing store setup. Check your inbox and click the verification link.',
    );
  }

  private async resolveStoreProfileMutationBrand(actorUserId: string) {
    let brand = await this.prisma.brand.findUnique({
      where: { ownerId: actorUserId },
      select: { id: true, ownerId: true, tags: true, isStoreOpen: true, socialInstagram: true, socialTwitter: true, socialTiktok: true, socialWebsite: true },
    });

    if (brand) {
      return brand;
    }

    const accessibleBrandIds =
      (await this.brandAccessService?.getAccessibleBrandIds(actorUserId)) ?? [];

    if (accessibleBrandIds.length === 0) {
      throw new ForbiddenException('Not authorized for this brand');
    }

    if (accessibleBrandIds.length > 1) {
      throw new BadRequestException(
        'Multiple accessible brands found. Use a brand-scoped store profile endpoint.',
      );
    }

    brand = await this.prisma.brand.findUnique({
      where: { id: accessibleBrandIds[0] },
      select: { id: true, ownerId: true, tags: true, isStoreOpen: true, socialInstagram: true, socialTwitter: true, socialTiktok: true, socialWebsite: true },
    });

    if (!brand) {
      throw new NotFoundException('Brand not found');
    }

    await this.assertDelegatedBrandPermission(
      actorUserId,
      brand,
      BRAND_PERMISSIONS.BRAND_PROFILE_UPDATE,
    );

    return brand;
  }

  private async assertDelegatedBrandPermission(
    actorUserId: string,
    brand: { id: string; ownerId: string },
    permission: BrandPermissionCode,
  ): Promise<void> {
    if (brand.ownerId === actorUserId) return;
    if (!this.brandPermissionService) {
      throw new ForbiddenException(
        'You do not have permission for this brand action',
      );
    }
    await this.brandPermissionService.assertPermission(
      actorUserId,
      brand.id,
      permission,
    );
  }

  private async canReadBrandPayouts(
    actorUserId: string,
    brand: { id: string; ownerId: string },
  ): Promise<boolean> {
    if (brand.ownerId === actorUserId) return true;
    if (!this.brandPermissionService) return false;
    return this.brandPermissionService.hasPermission(
      actorUserId,
      brand.id,
      BRAND_PERMISSIONS.PAYOUTS_READ,
    );
  }

  async getStoreStatus(ownerId: string) {
    let brand = await this.prisma.brand.findUnique({
      where: { ownerId },
      select: {
        id: true,
        name: true,
        description: true,
        tagline: true,
        logo: true,
        banner: true,
        tags: true,
        country: true,
        state: true,
        city: true,
        contactEmail: true,
        socialInstagram: true,
        socialFacebook: true,
        socialTwitter: true,
        socialTiktok: true,
        socialWebsite: true,
        responseTimeSla: true,
        isStoreOpen: true,
        storePublishedAt: true,
        workingHours: true,
        timezone: true,
        businessHoursConfiguredAt: true,
        ownerId: true,
      },
    });

    if (!brand) {
      const resolved = await this.resolveBrandByIdOrOwner(ownerId);
      if (resolved) {
        brand = await this.prisma.brand.findUnique({
          where: { id: resolved.id },
          select: {
            id: true,
            name: true,
            description: true,
            tagline: true,
            logo: true,
            banner: true,
            tags: true,
            country: true,
            state: true,
            city: true,
            contactEmail: true,
            socialInstagram: true,
            socialFacebook: true,
            socialTwitter: true,
            socialTiktok: true,
            socialWebsite: true,
            responseTimeSla: true,
            isStoreOpen: true,
            storePublishedAt: true,
            workingHours: true,
            timezone: true,
            businessHoursConfiguredAt: true,
            ownerId: true,
          },
        });
      }
    }

    if (!brand) {
      throw new NotFoundException('Brand not found');
    }

    const [policy, paymentAccount, owner] = await Promise.all([
      this.prisma.storePolicy.findUnique({
        where: { brandId: brand.id },
        select: { responseTimeSla: true },
      }),
      this.getStorePaymentAccountModel().findUnique({
        where: { brandId: brand.id },
      }),
      this.prisma.user.findUnique({
        where: { id: brand.ownerId },
        select: {
          isEmailVerified: true,
        },
      }),
    ]);
    const profileCompleteness = this.computeBrandProfileCompleteness(brand);
    const { isComplete, missingFields } = this.computeStoreCompleteness(
      brand,
      paymentAccount,
    );
    const paymentAccountSummary = this.summarizePaymentAccount(paymentAccount);
    const visiblePaymentAccount = (await this.canReadBrandPayouts(
      ownerId,
      brand,
    ))
      ? paymentAccountSummary
      : this.redactPaymentAccountSummary(paymentAccountSummary);

    return {
      brandId: brand.id,
      isStoreOpen: brand.isStoreOpen,
      isEmailVerified: owner?.isEmailVerified ?? true,
      isProfileComplete: profileCompleteness.isComplete,
      profileMissingFields: profileCompleteness.missingFields,
      isSetupComplete: isComplete && Boolean(brand.storePublishedAt),
      isReadyToPublish: isComplete,
      isPublished: Boolean(brand.storePublishedAt),
      businessHoursConfigured: Boolean(brand.businessHoursConfiguredAt),
      workingHoursRequired: this.isWorkingHoursRequired(),
      missingFields,
      profile: {
        name: brand.name,
        description: brand.description,
        tagline: brand.tagline,
        logo: brand.logo,
        banner: brand.banner,
        tags: brand.tags,
        contactEmail: brand.contactEmail,
        socialInstagram: brand.socialInstagram,
        socialFacebook: brand.socialFacebook,
        socialTwitter: brand.socialTwitter,
        socialTiktok: brand.socialTiktok,
        socialWebsite: brand.socialWebsite,
        responseTimeSla: policy?.responseTimeSla || brand.responseTimeSla,
        workingHours: brand.workingHours ?? null,
        timezone: brand.timezone ?? null,
      },
      paymentAccount: visiblePaymentAccount,
    };
  }

  private redactPaymentAccountSummary(
    summary: ReturnType<StoreService['summarizePaymentAccount']>,
  ): ReturnType<StoreService['summarizePaymentAccount']> {
    const redacted = Object.fromEntries(
      Object.entries(summary).map(([key, value]): [string, boolean | null] => [
        key,
        typeof value === 'boolean' ? false : null,
      ]),
    ) as unknown as ReturnType<StoreService['summarizePaymentAccount']>;
    return {
      ...redacted,
      provider: summary.provider,
      status: summary.status,
      isReady: summary.isReady,
    };
  }

  private isWorkingHoursRequired(): boolean {
    return (
      String(process.env.STORE_WORKING_HOURS_REQUIRED ?? 'true')
        .trim()
        .toLowerCase() !== 'false'
    );
  }

  async updateWorkingHours(
    ownerId: string,
    dto: { workingHours: unknown; timezone: string },
  ) {
    const brand = await this.prisma.brand.findUnique({
      where: { ownerId },
      select: { id: true },
    });
    if (!brand) {
      throw new NotFoundException('Brand not found');
    }
    if (!isValidIanaTimeZone(dto.timezone)) {
      throw new BadRequestException(
        'A valid timezone is required (e.g. Africa/Lagos).',
      );
    }
    let schedule: WorkingHoursSchedule;
    try {
      schedule = validateWorkingHours(dto.workingHours);
    } catch (error) {
      throw new BadRequestException(
        error instanceof Error ? error.message : 'Invalid working hours.',
      );
    }

    const updated = await withSecurityWrite(this.prisma, async (tx) => tx.brand.update({
      where: { id: brand.id },
      data: {
        workingHours: schedule as unknown as Prisma.InputJsonValue,
        timezone: dto.timezone.trim(),
        businessHoursConfiguredAt: new Date(),
      },
      select: {
        workingHours: true,
        timezone: true,
        businessHoursConfiguredAt: true,
      },
    }));

    return {
      statusCode: 200,
      message: 'Working hours saved',
      data: {
        workingHours: updated.workingHours,
        timezone: updated.timezone,
        businessHoursConfiguredAt: updated.businessHoursConfiguredAt,
      },
    };
  }

  async openStore(
    ownerId: string,
    dto?: LegalActionDto | null,
    req?: Request | null,
  ) {
    await this.assertEmailVerifiedForStoreSetup(ownerId, 'complete');
    await this.legalService?.ensureCurrentAcceptancesForUser({
      userId: ownerId,
      requiredKeys: [
        LegalDocumentKey.SELLER_TERMS,
        LegalDocumentKey.STORE_GUIDELINES,
      ],
      acceptances: dto?.legalAcceptances,
      source: LegalAcceptanceSource.STORE_PUBLISH,
      surface: 'store-open',
      req,
      accountType: UserType.BRAND,
      locale: dto?.locale,
      appVersion: dto?.appVersion,
    });

    const brand = await this.prisma.brand.findUnique({
      where: { ownerId },
      select: {
        id: true,
        name: true,
        description: true,
        tags: true,
        logo: true,
        banner: true,
        isStoreOpen: true,
        storePublishedAt: true,
        businessHoursConfiguredAt: true,
      },
    });

    if (!brand) {
      throw new NotFoundException('Brand not found');
    }

    if (brand.isStoreOpen) {
      return {
        success: true,
        message: 'Store is already open',
        brandId: brand.id,
      };
    }

    const paymentAccount = await this.getStorePaymentAccountModel().findUnique({
      where: { brandId: brand.id },
    });
    const { isComplete, missingFields } = this.computeStoreCompleteness(
      brand,
      paymentAccount,
    );

    if (!isComplete) {
      throw new BadRequestException({
        message:
          'Store setup is incomplete. Please complete all required fields before opening.',
        missingFields,
      });
    }

    await withSecurityWrite(this.prisma, async (tx) => tx.brand.update({
      where: { id: brand.id },
      data: {
        isStoreOpen: true,
        ...(brand.storePublishedAt ? {} : { storePublishedAt: new Date() }),
      },
    }));

    const nextIndexedTags = this.getIndexedBrandTags(
      { isStoreOpen: true, tags: brand.tags ?? [] },
      brand.tags ?? [],
    );
    if (nextIndexedTags.length > 0 && this.systemTags) {
      await this.systemTags.syncTags([], nextIndexedTags);
      this.systemTagsCache = null;
    }
    if (nextIndexedTags.length > 0 && this.tagIndex) {
      await this.tagIndex.syncEntityTags(
        TAG_ENTITY_TYPE.BRAND,
        brand.id,
        [],
        nextIndexedTags,
        { maxCount: 30 },
      );
    }

    void this.notifications
      ?.create(ownerId, NotificationType.VERIFICATION_NUDGE, {
        payload: {
          brandId: brand.id,
          brandName: brand.name,
          targetUrl: '/studio/verification',
          message:
            'Your store is live. Verify your brand to start making sales and build buyer trust.',
        },
        dedupeMs: 24 * 60 * 60 * 1000,
      })
      .catch((error) => {
        this.logger.warn(
          `Failed to send store-setup verification notification for brand=${brand.id}: ${String(error)}`,
        );
      });

    return { success: true, message: 'Store is now open!', brandId: brand.id };
  }

  async closeStore(ownerId: string) {
    const brand = await this.prisma.brand.findUnique({
      where: { ownerId },
      select: {
        id: true,
        isStoreOpen: true,
        tags: true,
      },
    });

    if (!brand) {
      throw new NotFoundException('Brand not found');
    }

    if (!brand.isStoreOpen) {
      return {
        success: true,
        message: 'Store is already closed',
        brandId: brand.id,
      };
    }

    const previousIndexedTags = this.getIndexedBrandTags(
      { isStoreOpen: true, tags: brand.tags ?? [] },
      brand.tags ?? [],
    );

    await withSecurityWrite(this.prisma, async (tx) => tx.brand.update({
      where: { id: brand.id },
      data: { isStoreOpen: false },
    }));

    if (previousIndexedTags.length > 0 && this.systemTags) {
      await this.systemTags.syncTags(previousIndexedTags, []);
      this.systemTagsCache = null;
    }
    if (previousIndexedTags.length > 0 && this.tagIndex) {
      await this.tagIndex.syncEntityTags(
        TAG_ENTITY_TYPE.BRAND,
        brand.id,
        previousIndexedTags,
        [],
        { maxCount: 30 },
      );
    }

    return { success: true, message: 'Store is now closed', brandId: brand.id };
  }

  async updateStoreProfile(ownerId: string, dto: UpdateStoreProfileDto) {
    const brand = await this.resolveStoreProfileMutationBrand(ownerId);
    const ownerUserId = brand.ownerId;
    await this.assertEmailVerifiedForStoreSetup(ownerId, 'continue');
    // Validate all new links before tag registration or any write.
    const social = {
      socialInstagram: brandSocialProfileUpdate('instagram', dto.socialInstagram, brand.socialInstagram),
      socialTwitter: brandSocialProfileUpdate('twitter', dto.socialTwitter, brand.socialTwitter),
      socialTiktok: brandSocialProfileUpdate('tiktok', dto.socialTiktok, brand.socialTiktok),
      socialWebsite: brandSocialProfileUpdate('website', dto.socialWebsite, brand.socialWebsite),
    };

    const previousStoreTags = Array.isArray(brand.tags) ? brand.tags : [];
    const previousIndexedTags = this.getIndexedBrandTags(
      { isStoreOpen: brand.isStoreOpen, tags: previousStoreTags },
      previousStoreTags,
    );
    let nextStoreTags: string[] | undefined;
    const updateData: any = {};

    if (dto.description !== undefined) updateData.description = dto.description;
    if (dto.tagline !== undefined) updateData.tagline = dto.tagline;
    if (dto.tags !== undefined) {
      nextStoreTags = this.buildTagSet(dto.tags || []);
      const existingTags = new Set(previousStoreTags);
      await this.tagIndex?.registerPendingCreatorTags(
        nextStoreTags.filter((tag) => !existingTags.has(tag)),
        ownerId,
        30,
      );
      updateData.tags = nextStoreTags;
    }
    if (dto.contactEmail !== undefined)
      updateData.contactEmail = dto.contactEmail;
    if (dto.contactEmailPublic !== undefined)
      updateData.contactEmailPublic = Boolean(dto.contactEmailPublic);
    for (const [key,value] of Object.entries(social)) {
      if (value !== undefined) updateData[key] = value;
    }
    if (dto.socialFacebook !== undefined)
      updateData.socialFacebook = dto.socialFacebook;

    if (Object.keys(updateData).length === 0) {
      return this.getStoreStatus(ownerUserId);
    }

    await withSecurityTransaction(this.prisma, async (tx) => {
      await tx.brand.update({
        where: { id: brand.id },
        data: updateData,
      });
    });
    if (nextStoreTags !== undefined) {
      const nextIndexedTags = this.getIndexedBrandTags(
        { isStoreOpen: brand.isStoreOpen, tags: nextStoreTags },
        nextStoreTags,
      );
      if (this.systemTags) {
        await this.systemTags.syncTags(previousIndexedTags, nextIndexedTags);
        this.systemTagsCache = null;
      }
      if (this.tagIndex) {
        await this.tagIndex.syncEntityTags(
          TAG_ENTITY_TYPE.BRAND,
          brand.id,
          previousIndexedTags,
          nextIndexedTags,
          { maxCount: 30 },
        );
      }
    }

    return this.getStoreStatus(ownerUserId);
  }

  async getStorePolicies(ownerId: string) {
    let brand = await this.prisma.brand.findUnique({
      where: { ownerId },
      select: { id: true, responseTimeSla: true },
    });

    if (!brand) {
      const resolved = await this.resolveBrandByIdOrOwner(ownerId);
      if (resolved) {
        brand = await this.prisma.brand.findUnique({
          where: { id: resolved.id },
          select: { id: true, responseTimeSla: true },
        });
      }
    }

    if (!brand) {
      throw new NotFoundException('Brand not found');
    }

    const policy = await this.prisma.storePolicy.findUnique({
      where: { brandId: brand.id },
    });

    const normalizedShippingRules = this.normalizeBrandShippingRules(
      policy?.shippingRules &&
        typeof policy.shippingRules === 'object' &&
        !Array.isArray(policy.shippingRules)
        ? (policy.shippingRules as Record<string, any>)
        : null,
    );

    return {
      brandId: brand.id,
      shippingRegions: policy?.shippingRegions || [],
      processingTime: policy?.processingTime || '',
      standardDeliveryRules: parseSellerDeliveryRules(policy?.standardDeliveryRules) ?? [],
      shippingMethods: policy?.shippingMethods || [],
      freeShippingThreshold:
        policy?.freeShippingThreshold !== null &&
        policy?.freeShippingThreshold !== undefined
          ? Number(policy.freeShippingThreshold)
          : null,
      returnsAccepted: policy?.returnsAccepted ?? true,
      returnWindow: policy?.returnWindow || '14',
      returnConditions: policy?.returnConditions || [],
      refundMethod: policy?.refundMethod || 'original',
      responseTimeSla:
        policy?.responseTimeSla || brand.responseTimeSla || '24h',
      sizeChart: policy?.sizeChart && typeof policy.sizeChart === 'object' && !Array.isArray(policy.sizeChart) && policy.sizeChart.fileUploadId
        ? { ...policy.sizeChart, url: await this.resolveSizeChartUrl(brand.id, String(policy.sizeChart.fileUploadId)) }
        : policy?.sizeChart || null,
      shippingRules: normalizedShippingRules,
    };
  }

  private async resolveSizeChartUrl(brandId: string, fileUploadId: string): Promise<string | null> {
    if (!/^[0-9a-f-]{36}$/i.test(fileUploadId)) return null;
    const asset = await this.prisma.storeSizeChartAsset.findUnique({ where: { brandId_fileUploadId: { brandId, fileUploadId } }, include: { file: true } });
    const file = asset?.file;
    if (!file || file.productAttachmentPendingAt || file.fileType !== 'POST_IMAGE' || !/^image\/(jpeg|png|webp)$/.test(file.mimeType) || file.originalDeletedAt || file.processingStatus === 'FAILED') return null;
    return this.uploadService.getTemporarySignedDisplayUrl(file, 3600);
  }

  private async normalizeSizeChart(ownerId: string, brandId: string, chart: Record<string, any> | null, brandOwnerId?: string): Promise<Record<string, any> | null> {
    if (!chart) return null;
    const url = typeof chart.url === 'string' ? chart.url : '';
    if (!url) return { presetKey: chart.presetKey ?? null, system: chart.system ?? null };
    const inline = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/]+={0,2})$/.exec(url);
    if (inline) {
      const buffer = Buffer.from(inline[2], 'base64');
      if (!buffer.length || buffer.length > 7 * 1024 * 1024) throw new BadRequestException('Size chart image is too large');
      const uploaded = await this.uploadService.uploadFile({ buffer, size: buffer.length, mimetype: inline[1], originalname: `size-chart.${inline[1] === 'image/jpeg' ? 'jpg' : inline[1].slice(6)}` } as Express.Multer.File, ownerId, FileType.POST_IMAGE);
      return { presetKey: null, system: 'custom', fileUploadId: uploaded.id, url: uploaded.url };
    }
    let parsed: URL;
    try { parsed = new URL(url); } catch { throw new BadRequestException('Invalid size chart URL'); }
    if (!['https:', 'http:'].includes(parsed.protocol) || url.length > 8192) throw new BadRequestException('Invalid size chart URL');
    await assertCommittedProductAttachmentReferences(this.prisma, [url], brandOwnerId ? [ownerId,brandOwnerId] : ownerId);
    const previous = await this.prisma.storePolicy.findUnique({ where: { brandId }, select: { sizeChart: true } });
    const previousChart = previous?.sizeChart as Record<string, any> | null;
    if (previousChart?.fileUploadId && typeof previousChart.url === 'string') {
      try {
        const oldUrl = new URL(previousChart.url);
        if (oldUrl.origin === parsed.origin && oldUrl.pathname === parsed.pathname) {
          const known = await this.prisma.storeSizeChartAsset.findUnique({ where: { brandId_fileUploadId: { brandId, fileUploadId: String(previousChart.fileUploadId) } } });
          if (known) return { ...previousChart, url };
        }
      } catch {}
    }
    return { url, presetKey: chart.presetKey ?? null, system: chart.system ?? null };
  }

  async getCustomOrderLeadTimeImpact(ownerId: string, leadTime: string) {
    const requested = String(leadTime ?? '').trim();
    const cap = resolveCustomOrderLeadTimeCap({
      customOrderSettings: { leadTime: requested },
    });
    if (!cap || cap.leadTime !== requested) {
      throw new BadRequestException(
        'Choose a custom-order lead time of 1-2, 2-4 or 4-7 days.',
      );
    }
    const brand = await this.resolveBrandByIdOrOwner(ownerId);
    if (!brand) {
      throw new NotFoundException('Brand not found');
    }
    const where = {
      brandId: brand.id,
      productionLeadDays: { gt: cap.maxDays },
    };
    const [bySource, affected] = await Promise.all([
      this.prisma.customOrderConfiguration.groupBy({
        by: ['sourceType'],
        where,
        _count: { _all: true },
      }),
      this.prisma.customOrderConfiguration.findMany({
        where,
        select: {
          id: true,
          title: true,
          sourceType: true,
          productionLeadDays: true,
        },
        orderBy: [{ productionLeadDays: 'desc' }, { title: 'asc' }],
        take: 20,
      }),
    ]);
    const countFor = (sourceType: CustomOrderSourceType) =>
      bySource.find((row) => row.sourceType === sourceType)?._count._all ?? 0;
    const designCount = countFor(CustomOrderSourceType.DESIGN);
    const productCount = countFor(CustomOrderSourceType.PRODUCT);
    return {
      leadTime: cap.leadTime,
      maxDays: cap.maxDays,
      affectedCount: designCount + productCount,
      designCount,
      productCount,
      affected,
    };
  }

  async getStandardDeliverySettings(ownerId: string) {
    const accessible = await this.getStorePolicies(ownerId);
    const policy = await this.prisma.storePolicy.findUnique({ where: { brandId: accessible.brandId } });
    return standardDeliverySettingsContract(policy, await this.standardDeliverySettingsConfig(this.prisma, accessible.brandId, ownerId));
  }

  private async standardDeliverySettingsConfig(db: Prisma.TransactionClient | PrismaService, brandId: string, ownerId: string) {
    if (process.env.STANDARD_DELIVERY_SETTINGS_ENABLED === 'true') return { enabled: true,
      destinationCatalog: process.env.STANDARD_DELIVERY_DESTINATION_CATALOG };
    const pilot = await readSellerPilot(db, brandId, ownerId);
    return { enabled: Boolean(pilot), destinationCatalog: pilot ? JSON.stringify(pilot.destinationCatalog) : undefined };
  }

  async updateStorePolicies(ownerId: string, dto: UpdateStorePoliciesDto) {
    await this.assertEmailVerifiedForStoreSetup(ownerId, 'continue');

    let brand = await this.prisma.brand.findUnique({
      where: { ownerId },
      select: { id: true, ownerId: true, responseTimeSla: true },
    });

    if (!brand) {
      const resolved = await this.resolveBrandByIdOrOwner(ownerId);
      if (resolved) {
        await this.assertDelegatedBrandPermission(
          ownerId,
          resolved,
          BRAND_PERMISSIONS.SETTINGS_UPDATE,
        );
        brand = await this.prisma.brand.findUnique({
          where: { id: resolved.id },
          select: { id: true, ownerId: true, responseTimeSla: true },
        });
      }
    }

    if (!brand) {
      throw new NotFoundException('Brand not found');
    }

    try {
      assertStorePolicyConstraints({
        shippingRegions: dto.shippingRegions,
        returnWindow: dto.returnWindow,
        responseTimeSla: dto.responseTimeSla,
        processingTime: dto.processingTime,
        shippingRules: dto.shippingRules as Record<string, any> | null,
      });
    } catch (error) {
      throw new BadRequestException(
        error instanceof Error ? error.message : 'Invalid store policy values.',
      );
    }

    const updateData: Prisma.StorePolicyUpdateInput = {};
    const createData: Prisma.StorePolicyCreateInput = {
      id: uuidv4(),
      brand: { connect: { id: brand.id } },
    };

    if (dto.shippingRegions !== undefined) {
      const sanitizedRegions = sanitizeShippingRegions(dto.shippingRegions);
      updateData.shippingRegions = { set: sanitizedRegions };
      createData.shippingRegions = sanitizedRegions;
    }
    if (dto.processingTime !== undefined) {
      const processingTime = sanitizeProcessingTime(dto.processingTime);
      updateData.processingTime = processingTime;
      createData.processingTime = processingTime;
    }
    if (dto.shippingMethods !== undefined) {
      updateData.shippingMethods = { set: dto.shippingMethods };
      createData.shippingMethods = dto.shippingMethods;
    }
    if (dto.freeShippingThreshold !== undefined) {
      updateData.freeShippingThreshold = dto.freeShippingThreshold;
      createData.freeShippingThreshold = dto.freeShippingThreshold;
    }
    if (dto.returnsAccepted !== undefined) {
      updateData.returnsAccepted = dto.returnsAccepted;
      createData.returnsAccepted = dto.returnsAccepted;
    }
    if (dto.returnWindow !== undefined) {
      const sanitizedReturnWindow = sanitizeReturnWindow(dto.returnWindow);
      updateData.returnWindow = sanitizedReturnWindow;
      createData.returnWindow = sanitizedReturnWindow;
    }
    if (dto.returnConditions !== undefined) {
      updateData.returnConditions = { set: dto.returnConditions };
      createData.returnConditions = dto.returnConditions;
    }
    if (dto.refundMethod !== undefined) {
      updateData.refundMethod = dto.refundMethod;
      createData.refundMethod = dto.refundMethod;
    }
    if (dto.responseTimeSla !== undefined) {
      const sanitizedResponseTimeSla = sanitizeResponseTimeSla(
        dto.responseTimeSla,
      );
      updateData.responseTimeSla = sanitizedResponseTimeSla;
      createData.responseTimeSla = sanitizedResponseTimeSla;
    }
    if (dto.sizeChart !== undefined) {
      const sizeChart = await this.normalizeSizeChart(ownerId, brand.id, dto.sizeChart, brand.ownerId);
      updateData.sizeChart = sizeChart;
      createData.sizeChart = sizeChart;
    }
    if (dto.shippingRules !== undefined) {
      const normalizedShippingRules = this.normalizeBrandShippingRules(
        dto.shippingRules as Record<string, any> | null,
      );
      updateData.shippingRules = normalizedShippingRules;
      createData.shippingRules = normalizedShippingRules;
    }

    const deliveryRules = dto.standardDeliveryRules === undefined ? undefined : parseSellerDeliveryRules(dto.standardDeliveryRules);
    if (deliveryRules === null) throw new BadRequestException('Invalid or duplicate destination and method delivery rules.');
    if (deliveryRules !== undefined && (dto.shippingMethods !== undefined || dto.shippingRegions !== undefined)) {
      throw new BadRequestException('Save regions and methods before editing their delivery rules.');
    }
    if (deliveryRules !== undefined) {
      updateData.standardDeliveryRules = deliveryRules;
      createData.standardDeliveryRules = deliveryRules;
    }

    if (Object.keys(updateData).length === 0) {
      return this.getStorePolicies(ownerId);
    }

    await withSecurityTransaction(this.prisma, async (tx) => {
      if (deliveryRules !== undefined) {
        await tx.$queryRaw`SELECT "_id" FROM "StorePolicy" WHERE "brandId" = ${brand.id}::uuid FOR UPDATE`;
        const persisted = await tx.storePolicy.findUnique({ where: { brandId: brand.id } });
        const contract = standardDeliverySettingsContract(persisted, await this.standardDeliverySettingsConfig(tx, brand.id, ownerId));
        if (!contract.enabled || !contract.revision || contract.revision !== dto.standardDeliveryRulesExpectedRevision) {
          throw new ConflictException({ code: 'STANDARD_DELIVERY_RULES_CHANGED',
            message: 'Delivery options or rules changed. Reload and review before saving.' });
        }
        if (!sellerRulesFitSettingsContract(deliveryRules, contract)) {
          throw new BadRequestException('Select a configured shipping destination and method for each delivery rule.');
        }
      }
      await tx.storePolicy.upsert({ where: { brandId: brand.id }, create: createData, update: updateData });
      if (dto.shippingRules !== undefined) {
        await clampCustomOrderProductionToStoreLeadTime(tx, {
          brandId: brand.id,
          shippingRules: updateData.shippingRules,
          actorId: ownerId,
        });
      }
      if (dto.sizeChart !== undefined) {
        const chart = updateData.sizeChart as Record<string, unknown> | null;
        const fileUploadId = typeof chart?.fileUploadId === 'string' ? chart.fileUploadId : null;
        if (fileUploadId) await tx.storeSizeChartAsset.upsert({ where: { brandId_fileUploadId: { brandId: brand.id, fileUploadId } }, create: { brandId: brand.id, fileUploadId }, update: {} });
        await tx.storeSizeChartAsset.deleteMany({ where: { brandId: brand.id, ...(fileUploadId ? { fileUploadId: { not: fileUploadId } } : {}) } });
      }
    });

    return this.getStorePolicies(ownerId);
  }

  private async syncMeasurementsToProfile(
    userId: string,
    measurementData: Record<string, any> | null | undefined,
    tx: any,
  ) {
    if (!measurementData || typeof measurementData !== 'object') {
      return;
    }

    const rawMeasurements =
      measurementData.measurements &&
      typeof measurementData.measurements === 'object'
        ? (measurementData.measurements as Record<string, any>)
        : measurementData;

    const measurementValues: Record<string, number> = {};
    for (const [key, value] of Object.entries(rawMeasurements)) {
      if (!key || key.startsWith('_')) continue;
      let numericValue: number | null = null;
      if (typeof value === 'number') {
        numericValue = value;
      } else if (typeof value === 'string') {
        const parsed = Number(value.trim());
        if (Number.isFinite(parsed)) {
          numericValue = parsed;
        }
      } else if (value && typeof value === 'object' && !Array.isArray(value)) {
        const nestedValue = (value as any).value;
        const parsed =
          typeof nestedValue === 'number'
            ? nestedValue
            : Number(String(nestedValue ?? '').trim());
        if (Number.isFinite(parsed)) {
          numericValue = parsed;
        }
      }

      if (numericValue !== null && numericValue > 0) {
        measurementValues[key] = numericValue;
      }
    }

    if (Object.keys(measurementValues).length === 0) {
      return;
    }
    await lockForTransaction(tx, `size-fit-${userId}`);

    try {
      let profile = await tx.userSizeFitProfile.findUnique({
        where: { userId },
      });
      if (!profile) {
        const now = new Date();
        await tx.userSizeFitProfile.createMany({
          data: [
            {
              id: uuidv4(),
              userId,
              visibility: 'PRIVATE',
              sharePolicy: 'REQUIRE_PERMISSION',
              notifyOnShare: true,
              requireUpdateEveryDays: 14,
              version: 0,
              preferredLengthUnit: 'CM',
              preferredWeightUnit: 'KG',
              fitPreference: 'REGULAR',
              label: 'My Measurements',
              measurements: {},
              lastUpdatedAt: null,
              nextReminderAt: now,
            },
          ],
          skipDuplicates: true,
        });
        profile = await tx.userSizeFitProfile.findUniqueOrThrow({
          where: { userId },
        });
      }

      const currentMeasurements =
        profile.measurements &&
        typeof profile.measurements === 'object' &&
        !Array.isArray(profile.measurements)
          ? (profile.measurements as Record<string, any>)
          : {};

      const updatedMeasurements = { ...currentMeasurements };
      let changed = false;

      for (const [key, val] of Object.entries(measurementValues)) {
        const existing = currentMeasurements[key];
        let existingVal: number | null = null;
        let existingUnit = 'CM';

        if (typeof existing === 'number') {
          existingVal = existing;
        } else if (
          existing &&
          typeof existing === 'object' &&
          !Array.isArray(existing)
        ) {
          existingVal = Number(existing.value);
          existingUnit = String(existing.unit || 'CM');
        }

        if (existingVal !== val) {
          if (
            existing &&
            typeof existing === 'object' &&
            !Array.isArray(existing)
          ) {
            updatedMeasurements[key] = { value: val, unit: existingUnit };
          } else {
            updatedMeasurements[key] = { value: val, unit: 'CM' };
          }
          changed = true;
        }
      }

      if (changed) {
        const now = new Date();
        const nextReminderAt = new Date(
          now.getTime() +
            (profile.requireUpdateEveryDays || 14) * 24 * 60 * 60 * 1000,
        );

        await tx.userSizeFitProfile.update({
          where: { id: profile.id },
          data: {
            measurements: updatedMeasurements as any,
            version: profile.version + 1,
            lastUpdatedAt: now,
            nextReminderAt,
          },
        });

        const latestRevision = await tx.userSizeFitRevision.findFirst({
          where: { profileId: profile.id },
          orderBy: { version: 'desc' },
          select: { version: true },
        });
        const nextVersion = (latestRevision?.version ?? 0) + 1;

        const changedKeys: string[] = [];
        const allKeys = new Set([
          ...Object.keys(currentMeasurements),
          ...Object.keys(updatedMeasurements),
        ]);
        for (const k of allKeys) {
          if (
            JSON.stringify(currentMeasurements[k]) !==
            JSON.stringify(updatedMeasurements[k])
          ) {
            changedKeys.push(k);
          }
        }
        changedKeys.sort();

        await tx.userSizeFitRevision.create({
          data: {
            id: uuidv4(),
            profileId: profile.id,
            version: nextVersion,
            measurements: updatedMeasurements as any,
            changedKeys,
            createdById: userId,
          },
        });
      }
    } catch (err) {
      this.logger.warn(
        `Failed to sync measurements to profile for user ${userId}: ${err.message}`,
      );
    }
  }
}
