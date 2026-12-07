import { lockForTransaction } from 'src/common/transaction-lock.util';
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
  CheckoutSessionStatus,
  CustomOrderCheckoutStatus,
  CustomOrderActorType,
  CustomOrderDisputeStatus,
  CustomOrderExtensionResponseStatus,
  CustomOrderIssueType,
  CustomOrderLedgerAllocationStatus,
  CustomOrderLedgerAllocationType,
  CustomOrderProgressStage,
  CustomOrderSourceType,
  CustomOrderStatus,
  FileType,
  Gender,
  MeasurementPointSource,
  NotificationType,
  PaymentMethod,
  PaymentStatus,
  Prisma,
} from '@prisma/client';
import { createHash, randomUUID } from 'crypto';
import { validate as isUuid } from 'uuid';
import { CustomOrderQueueService } from './queue/custom-order-queue.service';
import { PrismaService } from 'src/prisma/prisma.service';
import {
  BRAND_ORDER_VERIFICATION_MESSAGE,
  BRAND_ORDER_VERIFICATION_NUDGE_MESSAGE,
  isBrandStoreVerified,
} from 'src/brand-verification/verification-truth.util';
import { isPaymentReferencePaystackDisputed } from 'src/finance/brand-financial-safety';
import { CustomOrderPricingService } from 'src/custom-order-pricing/custom-order-pricing.service';
import { BrandBalanceService } from 'src/finance/brand-balance.service';
import { LedgerService } from 'src/finance/ledger.service';
import { resolveWebAppBaseUrl } from 'src/common/utils/web-app-url';
import { CustomOrderRefundService } from './custom-order-refund.service';
import { CustomOrderSideEffectsService } from './custom-order-side-effects.service';
import { CustomOrderAccessService } from './custom-order-access.service';
import { assertBrandPermissionInTransaction } from 'src/brands/permissions/brand-permission-tx';
import { BRAND_PERMISSIONS } from 'src/brands/permissions/brand-permissions';
import {
  clearAdminAttention,
  getCachedActiveAdminIds,
  loadActiveAdminIds,
  markAdminAttention,
  type AdminAttentionReason,
} from './custom-order-admin-attention';
import {
  measurementKeysContainOppositeGender,
  normalizeIdList as normalizeIdArray,
  normalizeMeasurementKeyList as normalizeMeasurementKeyArray,
  resolveGarmentMeasurementTemplate,
  resolveSourceMeasurementGender,
} from './custom-order-measurement-contract.util';
// Extension policy: the rush-fee block, the day budget, and the response
// deadline all live in one module so the brand, buyer and cron paths agree.
import {
  assertExtensionGrantAllowed,
  assertExtensionRequestAllowed,
  EXTENSION_POLICY,
  isRushOrder,
  isExtensionTargetPending,
  readExtensionBudget,
  resolveExtensionTargetDate,
  resolveRespondByAt,
} from './custom-order-extension.policy';
// Dispute policy: which complaints need a photograph, and when an order is late
// enough to escalate at all.
import {
  DISPUTE_POLICY,
  isDelayClassIssue,
  OPEN_DISPUTE_STATUSES,
  resolveDelayEligibility,
} from './custom-order-dispute.policy';
import {
  resolveOrderSchedule,
  serializeOrderSchedule,
} from './custom-order-schedule.policy';
import { resolveClaimDueAt } from './custom-order-dispute-resolution.policy';
import {
  AcceptCustomOrderDto,
  BrandRespondToCustomOrderExtensionCounterDto,
  ConfirmCustomOrderDeliveryDto,
  CreateExceptionReviewRequestDto,
  CreateCustomOrderDto,
  CreateCustomOrderExtensionRequestDto,
  CustomOrderChartFamily,
  CustomOrderPricePreviewDto,
  CustomOrderResolverPolicy,
  QueryCustomOrdersDto,
  ReportCustomOrderIssueDto,
  RespondToCustomOrderDisputeDto,
  RespondToCustomOrderExtensionDto,
  UpdateDisplayChartPreferenceDto,
  UpdateCustomOrderMeasurementsDto,
  UpdateCustomOrderLifecycleStatusDto,
  UpdateCustomOrderProgressStageDto,
} from './dto/custom-orders.dto';
import {
  canonicalUserProfileSelect,
  resolveRequiredProfileField,
} from 'src/common/user-profile-source.helper';
import { BagValidationService } from 'src/bagging/bag-validation.service';
import { ReviewEligibilityService } from 'src/reviews/review-eligibility.service';
import { NotificationsService } from 'src/notifications/notifications.service';

const BUYER_ACCEPTANCE_WINDOW_HOURS = 72;
const EXCEPTION_REVIEW_MONTHLY_QUOTA = 2;
const EXCEPTION_REVIEW_SLA_HOURS = 24;
const DEFAULT_PRICING_CHART_FAMILY: CustomOrderChartFamily =
  'HYBRID_UK_NIGERIA';
const DEFAULT_DISPLAY_CHART_FAMILY: CustomOrderChartFamily = 'UK';
const DEFAULT_RESOLVER_POLICY: CustomOrderResolverPolicy = 'MAX_OF_BOTH';
const NT_BAG_ITEM_ADDED = 'BAG_ITEM_ADDED' as NotificationType;
const CUSTOM_ORDER_BAG_NOTIFICATION_TARGET_PREFIX = 'custom-order-bag';

type ChartBand = {
  label: string;
  bustMin: number;
  bustMax: number;
  waistMin: number;
  waistMax: number;
  hipsMin: number;
  hipsMax: number;
};

type ComputedChartCandidate = {
  family: CustomOrderChartFamily;
  label: string;
  bandIndex: number;
  noDirectMatch: boolean;
  nearestLabel?: string;
};

const CHART_BANDS: Record<
  Exclude<CustomOrderChartFamily, 'HYBRID_UK_NIGERIA' | 'HYBRID_US_NIGERIA'>,
  ChartBand[]
> = {
  UK: [
    {
      label: 'UK 8',
      bustMin: 80,
      bustMax: 84,
      waistMin: 62,
      waistMax: 66,
      hipsMin: 88,
      hipsMax: 92,
    },
    {
      label: 'UK 10',
      bustMin: 84,
      bustMax: 88,
      waistMin: 66,
      waistMax: 70,
      hipsMin: 92,
      hipsMax: 96,
    },
    {
      label: 'UK 12',
      bustMin: 88,
      bustMax: 92,
      waistMin: 70,
      waistMax: 74,
      hipsMin: 96,
      hipsMax: 100,
    },
    {
      label: 'UK 14',
      bustMin: 92,
      bustMax: 98,
      waistMin: 74,
      waistMax: 80,
      hipsMin: 100,
      hipsMax: 106,
    },
    {
      label: 'UK 16',
      bustMin: 98,
      bustMax: 104,
      waistMin: 80,
      waistMax: 86,
      hipsMin: 106,
      hipsMax: 112,
    },
    {
      label: 'UK 18',
      bustMin: 104,
      bustMax: 112,
      waistMin: 86,
      waistMax: 94,
      hipsMin: 112,
      hipsMax: 120,
    },
  ],
  US: [
    {
      label: 'US 4',
      bustMin: 80,
      bustMax: 84,
      waistMin: 62,
      waistMax: 66,
      hipsMin: 88,
      hipsMax: 92,
    },
    {
      label: 'US 6',
      bustMin: 84,
      bustMax: 88,
      waistMin: 66,
      waistMax: 70,
      hipsMin: 92,
      hipsMax: 96,
    },
    {
      label: 'US 8',
      bustMin: 88,
      bustMax: 92,
      waistMin: 70,
      waistMax: 74,
      hipsMin: 96,
      hipsMax: 100,
    },
    {
      label: 'US 10',
      bustMin: 92,
      bustMax: 98,
      waistMin: 74,
      waistMax: 80,
      hipsMin: 100,
      hipsMax: 106,
    },
    {
      label: 'US 12',
      bustMin: 98,
      bustMax: 104,
      waistMin: 80,
      waistMax: 86,
      hipsMin: 106,
      hipsMax: 112,
    },
    {
      label: 'US 14',
      bustMin: 104,
      bustMax: 112,
      waistMin: 86,
      waistMax: 94,
      hipsMin: 112,
      hipsMax: 120,
    },
  ],
  NIGERIA: [
    {
      label: 'NG 8',
      bustMin: 80,
      bustMax: 85,
      waistMin: 62,
      waistMax: 67,
      hipsMin: 88,
      hipsMax: 93,
    },
    {
      label: 'NG 10',
      bustMin: 85,
      bustMax: 90,
      waistMin: 67,
      waistMax: 72,
      hipsMin: 93,
      hipsMax: 98,
    },
    {
      label: 'NG 12',
      bustMin: 90,
      bustMax: 96,
      waistMin: 72,
      waistMax: 78,
      hipsMin: 98,
      hipsMax: 104,
    },
    {
      label: 'NG 14',
      bustMin: 96,
      bustMax: 102,
      waistMin: 78,
      waistMax: 84,
      hipsMin: 104,
      hipsMax: 110,
    },
    {
      label: 'NG 16',
      bustMin: 102,
      bustMax: 110,
      waistMin: 84,
      waistMax: 92,
      hipsMin: 110,
      hipsMax: 118,
    },
    {
      label: 'NG 18',
      bustMin: 110,
      bustMax: 120,
      waistMin: 92,
      waistMax: 102,
      hipsMin: 118,
      hipsMax: 128,
    },
  ],
  ASIA: [
    {
      label: 'ASIA M',
      bustMin: 78,
      bustMax: 84,
      waistMin: 60,
      waistMax: 66,
      hipsMin: 84,
      hipsMax: 92,
    },
    {
      label: 'ASIA L',
      bustMin: 84,
      bustMax: 90,
      waistMin: 66,
      waistMax: 72,
      hipsMin: 92,
      hipsMax: 98,
    },
    {
      label: 'ASIA XL',
      bustMin: 90,
      bustMax: 96,
      waistMin: 72,
      waistMax: 78,
      hipsMin: 98,
      hipsMax: 104,
    },
    {
      label: 'ASIA XXL',
      bustMin: 96,
      bustMax: 102,
      waistMin: 78,
      waistMax: 84,
      hipsMin: 104,
      hipsMax: 110,
    },
    {
      label: 'ASIA 3XL',
      bustMin: 102,
      bustMax: 110,
      waistMin: 84,
      waistMax: 92,
      hipsMin: 110,
      hipsMax: 118,
    },
    {
      label: 'ASIA 4XL',
      bustMin: 110,
      bustMax: 120,
      waistMin: 92,
      waistMax: 102,
      hipsMin: 118,
      hipsMax: 128,
    },
  ],
};
const BASELINE_KEY_CANDIDATES: Record<'MEN' | 'WOMEN', string[]> = {
  MEN: [
    'MEN_HEIGHT',
    'MEN_SHOULDER',
    'MEN_CHEST',
    'MEN_WAIST',
    'MEN_HIP',
    'MEN_INSEAM',
    'MEN_SLEEVE_LENGTH',
  ],
  WOMEN: [
    'WOMEN_HEIGHT',
    'WOMEN_SHOULDER_WIDTH',
    'WOMEN_CHEST_FULL_BUST',
    'WOMEN_WAIST',
    'WOMEN_HIP',
    'WOMEN_INSEAM',
    'WOMEN_SLEEVE_LENGTH_LONG',
  ],
};

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const objectValue = value as Record<string, unknown>;
  const keys = Object.keys(objectValue).sort();
  return `{${keys
    .map((key) => `${JSON.stringify(key)}:${stableStringify(objectValue[key])}`)
    .join(',')}}`;
}

type CustomOrderRequestSnapshot = {
  queueJumpSelected: boolean;
  measurementValues: Record<string, number>;
  rushSelected: boolean;
  shippingAddress: Record<string, unknown> | null;
  matchedFabricRuleId: string | null;
  chartLock: {
    pricingChartFamily: CustomOrderChartFamily;
    displayChartFamily: CustomOrderChartFamily;
    resolverPolicy: CustomOrderResolverPolicy;
    chartVersionId: string;
    computedSize: string | null;
    noDirectMatch: boolean;
    conversionGuidance: string | null;
    quoteStatus: 'AUTO_PRICED' | 'MANUAL_QUOTE_REQUIRED';
  };
};

type CustomOrderSubmissionMeta = {
  previousOrderId: string | null;
  contactInfo: Record<string, unknown> | null;
  customerName: string | null;
  submissionIdempotencyKey: string | null;
  submittedAt: string | null;
  noDirectMatchAcknowledged: boolean;
};

type CheckoutBagLine = {
  sessionId: string;
  status: string;
  checkoutIntentId: string;
  customOrderId: string | null;
  sourceType: CustomOrderSourceType;
  sourceId: string;
  sourceTitle: string;
  sourcePrimaryMediaUrl: string | null;
  sourceBrandName: string | null;
  configurationId: string;
  configurationVersionId: string;
  quoteStatus: 'AUTO_PRICED' | 'MANUAL_QUOTE_REQUIRED';
  pricingChartFamily: CustomOrderChartFamily;
  displayChartFamily: CustomOrderChartFamily;
  rushSelected: boolean;
  measurementCount: number;
  buyerPriceSummary: {
    queueJumpFee: number;
    vatAmount: number;
    fabricCharge: number;
    subtotal: number;
    shippingFee: number;
    rushFee: number;
    grandTotal: number;
    currency: string;
  };
  priceLockExpiresAt: string;
  isPriceLockExpired: boolean;
  canRelockPrice: boolean;
  canProceedToPayment: boolean;
  lastAttemptReference: string | null;
  lastAttemptStatus: string | null;
  attemptsCount: number;
  submittedAt: string;
  updatedAt: string;
  resumePath: string | null;
};

/**
 * True when the brand has an admin notice (reminder / dispute) it hasn't
 * acknowledged yet — drives the studio queue 📣 flag. A newer notice than the
 * last acknowledgement re-raises the flag.
 */
const hasUnreadBrandAdminNotice = (order: {
  brandAdminNoticeAt?: Date | string | null;
  brandAdminNoticeAckAt?: Date | string | null;
}): boolean => {
  if (!order.brandAdminNoticeAt) return false;
  const noticeAt = new Date(order.brandAdminNoticeAt).getTime();
  if (!order.brandAdminNoticeAckAt) return true;
  return new Date(order.brandAdminNoticeAckAt).getTime() < noticeAt;
};

/**
 * The shopper's equivalent of the brand flag above. Same shape, same rule: a
 * notice newer than the last acknowledgement re-raises it.
 */
const hasUnreadBuyerAdminNotice = (order: {
  buyerAdminNoticeAt?: Date | string | null;
  buyerAdminNoticeAckAt?: Date | string | null;
}): boolean => {
  if (!order.buyerAdminNoticeAt) return false;
  const noticeAt = new Date(order.buyerAdminNoticeAt).getTime();
  if (!order.buyerAdminNoticeAckAt) return true;
  return new Date(order.buyerAdminNoticeAckAt).getTime() < noticeAt;
};

const hasEphemeralMediaSignature = (value: unknown) => {
  if (typeof value !== 'string') return true;
  const trimmed = value.trim();
  if (!trimmed) return true;
  const lower = trimmed.toLowerCase();
  const regionMatch = lower.match(/\.s3\.([^.]+)\.amazonaws\.com/);
  const hasMalformedRegionSegment =
    !!regionMatch && !/^[a-z0-9-]+$/.test(regionMatch[1]);
  return (
    lower.includes('async () =>') ||
    lower.includes('const providedregion') ||
    lower.includes('[object promise]') ||
    hasMalformedRegionSegment ||
    lower.includes('x-amz-algorithm=') ||
    lower.includes('x-amz-signature=') ||
    lower.includes('x-amz-credential=') ||
    lower.includes('awsaccesskeyid=') ||
    lower.includes('signature=') ||
    /[?&]expires=/.test(lower)
  );
};

const normalizeCheckoutMediaUrlCandidate = (value: unknown): string | null => {
  if (typeof value !== 'string') {
    return null;
  }

  const trimmed = value.trim();
  if (!trimmed) {
    return null;
  }

  const lower = trimmed.toLowerCase();
  if (
    lower.includes('async () =>') ||
    lower.includes('const providedregion') ||
    lower.includes('[object promise]')
  ) {
    return null;
  }

  if (hasEphemeralMediaSignature(trimmed)) {
    const [withoutQuery] = trimmed.split('?');
    return withoutQuery?.trim() || null;
  }

  return trimmed;
};

const pickFirstRenderableMediaUrl = (candidates: unknown[]): string | null => {
  for (const candidate of candidates) {
    const normalized = normalizeCheckoutMediaUrlCandidate(candidate);
    if (normalized) {
      return normalized;
    }
  }
  return null;
};

// All renderable source angles (deduped, order preserved). Same normalization as
// pickFirstRenderableMediaUrl so the buyer/brand order view can show every angle
// the designer posted, not just the cover.
const pickRenderableMediaUrls = (candidates: unknown[]): string[] => {
  const seen = new Set<string>();
  const urls: string[] = [];
  for (const candidate of candidates) {
    const normalized = normalizeCheckoutMediaUrlCandidate(candidate);
    if (normalized && !seen.has(normalized)) {
      seen.add(normalized);
      urls.push(normalized);
    }
  }
  return urls;
};

@Injectable()
export class CustomOrdersService {
  private readonly logger = new Logger(CustomOrdersService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly pricingService: CustomOrderPricingService,
    private readonly sideEffects: CustomOrderSideEffectsService,
    private readonly refundService: CustomOrderRefundService,
    private readonly ledgerService: LedgerService,
    private readonly customOrderAccessService: CustomOrderAccessService,
    private readonly bagValidationService: BagValidationService,
    private readonly brandBalance: BrandBalanceService,
    @Optional()
    private readonly reviewEligibilityService?: ReviewEligibilityService,
    @Optional()
    private readonly notifications?: NotificationsService,
    @Optional()
    private readonly queue?: CustomOrderQueueService,
  ) {}

  private async notifyBuyerCustomOrderBagged(args: {
    userId: string;
    checkoutSessionId: string;
    checkoutIntentId: string;
    configurationId: string;
    configurationTitle: string;
    brandId?: string | null;
    sourceType: CustomOrderSourceType;
    sourceId: string;
  }): Promise<void> {
    if (!this.notifications) return;

    // Kept separate: an untitled configuration must not produce "your custom
    // order for your custom order".
    const title = args.configurationTitle?.trim() || null;
    const message = title
      ? `You've successfully bagged your custom order for ${title}. Complete checkout soon so your price lock does not expire.`
      : `You've successfully bagged your custom order. Complete checkout soon so your price lock does not expire.`;

    try {
      await this.notifications.create(args.userId, NT_BAG_ITEM_ADDED, {
        payload: {
          action: 'BAG_ITEM_ADDED',
          checkoutSessionId: args.checkoutSessionId,
          checkoutIntentId: args.checkoutIntentId,
          configurationId: args.configurationId,
          brandId: args.brandId ?? undefined,
          sourceType: args.sourceType,
          sourceId: args.sourceId,
          productName: title ?? 'Custom order',
          itemCount: 1,
          targetUrl: '/bag',
          message,
        },
        target: {
          type: 'SYSTEM',
          // A bag can contain multiple custom-order checkout sessions. Using
          // the shared `buyer-bag` target made NotificationsService treat a
          // newly submitted custom order as a duplicate of any bag event in
          // the preceding minute, so neither its inbox row nor email outbox
          // row was created.
          id: `${CUSTOM_ORDER_BAG_NOTIFICATION_TARGET_PREFIX}:${args.checkoutSessionId}`,
          // No `preview` — see the note in `store.service.notifyBuyerBagItemAdded`.
        },
        dedupeMs: 60_000,
      });
    } catch (error) {
      this.logger.warn(
        `Failed to create custom-order bag notification for user=${args.userId} session=${args.checkoutSessionId}: ${String(error)}`,
      );
    }
  }

  /**
   * Fire-and-forget nudge to the brand owner when a shopper is blocked from a
   * custom order because the store isn't verified. Deduped ~24h. Never throws.
   */
  private nudgeBrandUnverifiedOrderAttempt(brandId: string): void {
    void (async () => {
      try {
        const owner = await this.prisma.brand.findUnique({
          where: { id: brandId },
          select: { ownerId: true },
        });
        if (!owner?.ownerId) return;
        await this.notifications?.create(
          owner.ownerId,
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

  async createPricePreview(userId: string, dto: CustomOrderPricePreviewDto) {
    const submittedMeasurementValues = this.normalizeMeasurementValues(
      dto.measurementValues,
    );
    const configuration = await this.getActiveConfiguration(
      dto.configurationId,
      dto.configurationVersionId,
    );
    if (!isBrandStoreVerified(configuration.brand?.verificationStatus)) {
      this.nudgeBrandUnverifiedOrderAttempt(configuration.brandId);
      throw new ForbiddenException(BRAND_ORDER_VERIFICATION_MESSAGE);
    }
    const duplicateContext = await this.resolveCustomOrderDuplicateContext(
      userId,
      {
        sourceType: configuration.sourceType,
        sourceId: configuration.sourceId,
      },
    );
    this.assertCustomOrderDuplicateAllowsNewCustomFlow(duplicateContext);

    if (this.queue)
      await this.queue.assertIntake(userId, configuration.brandId);

    const requiredMeasurementKeys = await this.resolveRequiredMeasurementKeys(
      configuration.requiredMeasurementKeys,
      configuration.requiredFreeformPointIds,
    );
    await this.validateMeasurementRanges(
      requiredMeasurementKeys,
      submittedMeasurementValues,
    );
    const buyerSavedMeasurements =
      await this.getBuyerSavedMeasurementValues(userId);

    const chartEvaluation = this.resolveChartEvaluation({
      measurementValues: {
        ...buyerSavedMeasurements,
        ...submittedMeasurementValues,
      },
      pricingChartFamily:
        dto.pricingChartFamily ?? DEFAULT_PRICING_CHART_FAMILY,
      displayChartFamily:
        dto.displayChartFamily ?? DEFAULT_DISPLAY_CHART_FAMILY,
      resolverPolicy: dto.resolverPolicy ?? DEFAULT_RESOLVER_POLICY,
    });
    const yardProfile = this.parseConfigurationYardProfile(configuration.notes);

    if (chartEvaluation.manualQuoteRequired) {
      return {
        statusCode: 200,
        message: 'Manual quote required for this measurement profile',
        data: {
          checkoutIntentId: null,
          configurationId: configuration.id,
          configurationVersionId: configuration.version.id,
          currency: configuration.brand.currency,
          buyerPriceSummary: null,
          priceLockExpiresAt: null,
          quoteStatus: 'MANUAL_QUOTE_REQUIRED' as const,
          pricingChartFamily: chartEvaluation.pricingChartFamily,
          displayChartFamily: chartEvaluation.displayChartFamily,
          resolverPolicy: chartEvaluation.resolverPolicy,
          computedSize: null,
          chartVersionId: chartEvaluation.chartVersionId,
          noDirectMatch: chartEvaluation.noDirectMatch,
          conversionGuidance: chartEvaluation.conversionGuidance,
        },
      };
    }

    const preview = this.pricingService.buildPricePreview({
      baseProductionCharge: String(configuration.baseProductionCharge),
      fabricCostPerYard: String(configuration.fabricCostPerYard),
      rushEnabled: configuration.rushEnabled,
      rushFee: configuration.rushFee
        ? String(configuration.rushFee)
        : undefined,
      baseYardsOverride: yardProfile?.averageBaseYards,
      additionalYards: this.resolveAdditionalYardsFromProfile(
        yardProfile,
        chartEvaluation.computedSize,
      ),
      rules: this.pricingService.validateConfigurationRules(
        configuration.rules.map((rule) => ({
          priority: rule.priority,
          outputYards: String(rule.outputYards),
          isFallback: rule.isFallback,
          conditionsJson: rule.conditionsJson as Record<string, unknown>,
        })),
      ),
      requiredMeasurementKeys,
      measurementValues: submittedMeasurementValues,
      rushSelected: dto.rushSelected,
      shippingAddress: dto.shippingAddress,
      currency: configuration.brand.currency,
    });
    const matchedRuleRecord = configuration.rules.find(
      (rule) =>
        rule.priority === preview.matchedRule.priority &&
        rule.isFallback === preview.matchedRule.isFallback,
    );

    const queueSummary = this.queue
      ? await this.queue.summary(configuration.brandId, userId)
      : null;
    if (dto.queueJumpSelected && !queueSummary?.jumpAvailable)
      throw new BadRequestException('CUSTOM_ORDER_QUEUE_JUMP_UNAVAILABLE');
    const jumpFee = dto.queueJumpSelected
      ? Math.round(Number(preview.buyerPriceSummary.outfitTotal) * 20) / 100
      : 0;
    preview.buyerPriceSummary.queueJumpFee = jumpFee.toFixed(2);
    preview.buyerPriceSummary.grandTotal = (
      Number(preview.buyerPriceSummary.grandTotal) + jumpFee
    ).toFixed(2);

    const requestSnapshot = this.buildCheckoutIntentRequestSnapshot(
      submittedMeasurementValues,
      dto.rushSelected,
      dto.shippingAddress,
      matchedRuleRecord?.id ?? null,
      chartEvaluation,
      Boolean(dto.queueJumpSelected),
    );
    const previewHash = createHash('sha256')
      .update(
        stableStringify({
          userId,
          configurationId: configuration.id,
          configurationVersionId: configuration.version.id,
          requestSnapshot,
        }),
      )
      .digest('hex');

    const expiresAt = new Date(Date.now() + 15 * 60 * 1000);
    const existing = await this.prisma.customOrderCheckoutIntent.findUnique({
      where: { previewHash },
    });

    const checkoutIntent =
      existing && existing.expiresAt > new Date() && !existing.consumedAt
        ? existing
        : await this.prisma.customOrderCheckoutIntent.upsert({
            where: { previewHash },
            update: {
              requestSnapshotJson: requestSnapshot as Prisma.InputJsonValue,
              buyerPriceSummaryJson:
                preview.buyerPriceSummary as unknown as Prisma.InputJsonValue,
              expiresAt,
              consumedAt: null,
            },
            create: {
              buyerId: userId,
              configurationId: configuration.id,
              configurationVersionId: configuration.version.id,
              previewHash,
              requestSnapshotJson: requestSnapshot as Prisma.InputJsonValue,
              buyerPriceSummaryJson:
                preview.buyerPriceSummary as unknown as Prisma.InputJsonValue,
              expiresAt,
            },
          });

    return {
      statusCode: 200,
      message: 'Custom order price preview created',
      data: {
        checkoutIntentId: checkoutIntent.id,
        configurationId: configuration.id,
        configurationVersionId: configuration.version.id,
        currency: configuration.brand.currency,
        brandId: configuration.brandId,
        queueSummary,
        buyerPriceSummary: {
          queueJumpFee: jumpFee,
          vatAmount: Number(preview.buyerPriceSummary.vatAmount ?? 0),
          fabricCharge: Number(preview.buyerPriceSummary.fabricCharge),
          subtotal: Number(preview.buyerPriceSummary.outfitTotal),
          shippingFee: Number(preview.buyerPriceSummary.delivery),
          rushFee: Number(preview.buyerPriceSummary.rush),
          grandTotal: Number(preview.buyerPriceSummary.grandTotal),
          currency: preview.buyerPriceSummary.currency,
        },
        priceLockExpiresAt: checkoutIntent.expiresAt.toISOString(),
        quoteStatus: 'AUTO_PRICED' as const,
        pricingChartFamily: chartEvaluation.pricingChartFamily,
        displayChartFamily: chartEvaluation.displayChartFamily,
        resolverPolicy: chartEvaluation.resolverPolicy,
        computedSize: chartEvaluation.computedSize,
        chartVersionId: chartEvaluation.chartVersionId,
        noDirectMatch: chartEvaluation.noDirectMatch,
        conversionGuidance: chartEvaluation.conversionGuidance,
      },
    };
  }

  async createOrder(userId: string, dto: CreateCustomOrderDto) {
    // Brand accounts are sellers only — the bag/eligibility UI already blocks
    // them, but the submission API must be the authority (project rule).
    const actingUser = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { type: true },
    });
    if (actingUser?.type === 'BRAND') {
      throw new ForbiddenException(
        'Brand accounts cannot bag items. Use a buyer account to shop.',
      );
    }
    const submittedMeasurementValues = this.normalizeMeasurementValues(
      dto.measurementValues,
    );
    const existingOrder = await this.prisma.customOrder.findFirst({
      where: {
        buyerId: userId,
        OR: [
          { idempotencyKey: dto.idempotencyKey },
          { checkoutIntentId: dto.checkoutIntentId },
        ],
      },
      select: {
        id: true,
        checkoutIntentId: true,
      },
    });
    if (existingOrder) {
      return {
        statusCode: 200,
        message: 'Custom order already placed for this checkout intent',
        data: {
          status: 'ALREADY_PLACED' as const,
          checkoutIntentId:
            existingOrder.checkoutIntentId ?? dto.checkoutIntentId,
          customOrderId: existingOrder.id,
        },
      };
    }

    const intent = await this.prisma.customOrderCheckoutIntent.findFirst({
      where: { id: dto.checkoutIntentId, buyerId: userId },
    });
    if (!intent) {
      throw new NotFoundException('Custom order checkout intent not found');
    }
    if (intent.expiresAt <= new Date()) {
      throw new BadRequestException('CUSTOM_ORDER_CHECKOUT_INTENT_EXPIRED');
    }
    if (intent.consumedAt) {
      throw new BadRequestException(
        'Checkout intent has already been consumed',
      );
    }
    if (intent.configurationId !== dto.configurationId) {
      throw new BadRequestException(
        'CUSTOM_ORDER_CONFIGURATION_VERSION_MISMATCH',
      );
    }
    if (
      dto.configurationVersionId &&
      intent.configurationVersionId !== dto.configurationVersionId
    ) {
      throw new BadRequestException(
        'CUSTOM_ORDER_CONFIGURATION_VERSION_MISMATCH',
      );
    }

    const intentSnapshot = this.normalizeCheckoutIntentRequestSnapshot(
      intent.requestSnapshotJson,
    );
    const submittedSnapshot = this.buildCheckoutIntentRequestSnapshot(
      submittedMeasurementValues,
      dto.rushSelected,
      dto.shippingAddress,
      intentSnapshot.matchedFabricRuleId,
      intentSnapshot.chartLock,
      Boolean(dto.queueJumpSelected),
    );
    if (
      stableStringify(intentSnapshot) !== stableStringify(submittedSnapshot)
    ) {
      throw new BadRequestException(
        'Checkout intent payload does not match current order request',
      );
    }
    if (intentSnapshot.chartLock.quoteStatus === 'MANUAL_QUOTE_REQUIRED') {
      throw new BadRequestException('MANUAL_QUOTE_REQUIRED');
    }
    if (
      intentSnapshot.chartLock.noDirectMatch &&
      !dto.noDirectMatchAcknowledged
    ) {
      throw new BadRequestException('NO_DIRECT_MATCH_ACK_REQUIRED');
    }

    const submissionMeta = this.extractCheckoutIntentSubmissionMeta(
      intent.requestSnapshotJson,
    );
    const alreadySubmitted =
      submissionMeta.submissionIdempotencyKey === dto.idempotencyKey;
    if (
      alreadySubmitted &&
      submissionMeta.previousOrderId !== (dto.previousOrderId ?? null)
    )
      throw new BadRequestException('CUSTOM_ORDER_PREDECESSOR_MISMATCH');

    const configuration = await this.getConfigurationVersion(
      intent.configurationId,
      intent.configurationVersionId,
    );
    if (this.queue)
      await this.queue.assertIntake(
        userId,
        configuration.configuration.brandId,
      );
    if (dto.previousOrderId)
      await this.assertOrderPredecessor(
        userId,
        dto.previousOrderId,
        configuration.configuration,
      );

    if (
      !isBrandStoreVerified(
        configuration.configuration.brand?.verificationStatus,
      )
    ) {
      throw new ForbiddenException(BRAND_ORDER_VERIFICATION_MESSAGE);
    }
    if (!alreadySubmitted) {
      const sourceConfigIds = (
        await this.prisma.customOrderConfiguration.findMany({
          where: {
            sourceType: configuration.configuration.sourceType,
            sourceId: configuration.configuration.sourceId,
          },
          select: { id: true },
        })
      ).map((item) => item.id);

      if (sourceConfigIds.length > 0) {
        const duplicateContext = await this.resolveCustomOrderDuplicateContext(
          userId,
          {
            sourceType: configuration.configuration.sourceType,
            sourceId: configuration.configuration.sourceId,
          },
          intent.id,
        );

        if (duplicateContext.existingBagLine) {
          return {
            statusCode: 200,
            message: 'Custom order checkout already exists in your bag',
            data: {
              status: 'READY_FOR_PAYMENT' as const,
              checkoutIntentId:
                duplicateContext.existingBagLine.checkoutIntentId,
              priceLockExpiresAt:
                duplicateContext.existingBagLine.checkoutIntent.expiresAt.toISOString(),
              checkoutSessionId: duplicateContext.existingBagLine.id,
              resumeUrl: this.buildCheckoutResumeUrl(
                duplicateContext.existingBagLine.resumeToken,
              ),
            },
          };
        }

        this.assertCustomOrderDuplicateAllowsNewCustomFlow(duplicateContext);
      }
    }

    const requiredMeasurementKeys = await this.resolveRequiredMeasurementKeys(
      configuration.snapshot.requiredMeasurementKeys ?? [],
      configuration.snapshot.requiredFreeformPointIds ?? [],
    );
    await this.validateMeasurementRanges(
      requiredMeasurementKeys,
      submittedMeasurementValues,
    );

    // Automatically update/sync measurements to profile (no IDOR - using authenticated userId)
    await this.syncMeasurementsToProfile(userId, submittedMeasurementValues);

    if (!alreadySubmitted) {
      await this.prisma.customOrderCheckoutIntent.update({
        where: { id: intent.id },
        data: {
          requestSnapshotJson: this.buildCheckoutIntentSubmissionSnapshot(
            intentSnapshot,
            {
              previousOrderId: dto.previousOrderId,
              contactInfo: dto.contactInfo,
              customerName: dto.customerName,
              idempotencyKey: dto.idempotencyKey,
              noDirectMatchAcknowledged: dto.noDirectMatchAcknowledged,
            },
          ) as Prisma.InputJsonValue,
        },
      });
    }

    const submittedAt =
      alreadySubmitted && submissionMeta.submittedAt
        ? new Date(submissionMeta.submittedAt)
        : new Date();
    const session = await this.prisma.customOrderCheckoutSession.upsert({
      where: { checkoutIntentId: intent.id },
      update: {
        status: CustomOrderCheckoutStatus.SUBMITTED,
        submittedAt,
        abandonedAt: null,
        uiStateJson: {
          step: 'SUBMITTED',
          measurementCount: Object.keys(submittedMeasurementValues).length,
          rushSelected: intentSnapshot.rushSelected,
          pricingChartFamily: intentSnapshot.chartLock.pricingChartFamily,
          displayChartFamily: intentSnapshot.chartLock.displayChartFamily,
          shippingCity: String(
            (dto.shippingAddress as Record<string, unknown>)?.city ?? '',
          ),
        } as Prisma.InputJsonValue,
      },
      create: {
        buyerId: userId,
        checkoutIntentId: intent.id,
        status: CustomOrderCheckoutStatus.SUBMITTED,
        submittedAt,
        resumeToken: this.generateCheckoutResumeToken(),
        uiStateJson: {
          step: 'SUBMITTED',
          measurementCount: Object.keys(submittedMeasurementValues).length,
          rushSelected: intentSnapshot.rushSelected,
          pricingChartFamily: intentSnapshot.chartLock.pricingChartFamily,
          displayChartFamily: intentSnapshot.chartLock.displayChartFamily,
          shippingCity: String(
            (dto.shippingAddress as Record<string, unknown>)?.city ?? '',
          ),
        } as Prisma.InputJsonValue,
      },
      select: {
        id: true,
        resumeToken: true,
      },
    });

    if (alreadySubmitted) {
      return {
        statusCode: 200,
        message: 'Custom order checkout already submitted',
        data: {
          status: 'READY_FOR_PAYMENT' as const,
          checkoutIntentId: intent.id,
          priceLockExpiresAt: intent.expiresAt.toISOString(),
          checkoutSessionId: session.id,
          resumeUrl: this.buildCheckoutResumeUrl(session.resumeToken),
        },
      };
    }

    await this.notifyBuyerCustomOrderBagged({
      userId,
      checkoutSessionId: session.id,
      checkoutIntentId: intent.id,
      configurationId: configuration.configuration.id,
      configurationTitle: configuration.configuration.title,
      brandId: configuration.configuration.brandId,
      sourceType: configuration.configuration.sourceType,
      sourceId: configuration.configuration.sourceId,
    });

    return {
      statusCode: 201,
      message:
        'Custom order checkout submitted. Complete payment to place the order.',
      data: {
        status: 'READY_FOR_PAYMENT' as const,
        checkoutIntentId: intent.id,
        priceLockExpiresAt: intent.expiresAt.toISOString(),
        checkoutSessionId: session.id,
        resumeUrl: this.buildCheckoutResumeUrl(session.resumeToken),
      },
    };
  }

  async prepareForUnifiedCheckout(userId: string, customOrderId: string) {
    const order = await this.prisma.customOrder.findFirst({
      where: { id: customOrderId, buyerId: userId },
      select: {
        id: true,
        paymentStatus: true,
        checkoutIntentId: true,
        checkoutSession: {
          select: {
            id: true,
            resumeToken: true,
          },
        },
      },
    });

    if (!order) {
      throw new NotFoundException('Custom order not found');
    }

    if (order.paymentStatus === PaymentStatus.PAID) {
      throw new BadRequestException('Custom order has already been paid');
    }

    const checkoutIntentId = String(order.checkoutIntentId ?? '').trim();
    if (!checkoutIntentId) {
      throw new BadRequestException(
        'This custom order cannot be routed to unified checkout because no checkout intent is attached.',
      );
    }

    const intent = await this.prisma.customOrderCheckoutIntent.findFirst({
      where: {
        id: checkoutIntentId,
        buyerId: userId,
      },
      select: {
        id: true,
      },
    });

    if (!intent) {
      throw new NotFoundException('Custom order checkout intent not found');
    }

    const now = new Date();
    const expiresAt = new Date(now.getTime() + 30 * 60 * 1000);
    await this.prisma.customOrderCheckoutIntent.update({
      where: { id: intent.id },
      data: {
        consumedAt: null,
        expiresAt,
      },
    });

    const preparedSession = order.checkoutSession
      ? await this.prisma.customOrderCheckoutSession.update({
          where: { id: order.checkoutSession.id },
          data: {
            checkoutIntentId: intent.id,
            customOrderId: null,
            status: CustomOrderCheckoutStatus.SUBMITTED,
            submittedAt: now,
            paymentInitiatedAt: null,
            paidConfirmedAt: null,
            abandonedAt: null,
            lastAttemptId: null,
            lastAttemptReference: null,
            lastAttemptStatus: null,
            attemptsCount: 0,
            resumePath: null,
          },
          select: {
            id: true,
            resumeToken: true,
          },
        })
      : await this.prisma.customOrderCheckoutSession.upsert({
          where: { checkoutIntentId: intent.id },
          update: {
            buyerId: userId,
            customOrderId: null,
            status: CustomOrderCheckoutStatus.SUBMITTED,
            submittedAt: now,
            paymentInitiatedAt: null,
            paidConfirmedAt: null,
            abandonedAt: null,
            lastAttemptId: null,
            lastAttemptReference: null,
            lastAttemptStatus: null,
            attemptsCount: 0,
            resumePath: null,
          },
          create: {
            buyerId: userId,
            checkoutIntentId: intent.id,
            customOrderId: null,
            status: CustomOrderCheckoutStatus.SUBMITTED,
            submittedAt: now,
            resumeToken: this.generateCheckoutResumeToken(),
            uiStateJson: {
              step: 'SUBMITTED',
              preparedFromCustomOrderId: customOrderId,
            } as Prisma.InputJsonValue,
          },
          select: {
            id: true,
            resumeToken: true,
          },
        });

    const relocked = await this.relockCheckoutBagLine(
      userId,
      preparedSession.id,
    );
    const refreshedSession =
      await this.prisma.customOrderCheckoutSession.findUnique({
        where: { id: preparedSession.id },
        select: {
          id: true,
          checkoutIntentId: true,
          resumeToken: true,
        },
      });

    return {
      statusCode: 200,
      message:
        'Custom order moved to bag checkout. Continue through unified checkout.',
      data: {
        customOrderId,
        checkoutSessionId: refreshedSession?.id ?? preparedSession.id,
        checkoutIntentId: refreshedSession?.checkoutIntentId ?? intent.id,
        resumeUrl: this.buildCheckoutResumeUrl(
          refreshedSession?.resumeToken ?? preparedSession.resumeToken,
        ),
        bagLine: relocked.data,
      },
    };
  }

  async buildPaidOrderCreateInput(params: {
    intent: Prisma.CustomOrderCheckoutIntentGetPayload<Prisma.CustomOrderCheckoutIntentDefaultArgs>;
    buyerId: string;
    paymentReference: string;
    paymentMethod: PaymentMethod;
    confirmedAt?: Date | null;
  }) {
    const intentSnapshot = this.normalizeCheckoutIntentRequestSnapshot(
      params.intent.requestSnapshotJson,
    );
    const submissionMeta = this.extractCheckoutIntentSubmissionMeta(
      params.intent.requestSnapshotJson,
    );

    if (intentSnapshot.chartLock.quoteStatus === 'MANUAL_QUOTE_REQUIRED') {
      throw new BadRequestException('MANUAL_QUOTE_REQUIRED');
    }
    if (
      intentSnapshot.chartLock.noDirectMatch &&
      !submissionMeta.noDirectMatchAcknowledged
    ) {
      throw new BadRequestException('NO_DIRECT_MATCH_ACK_REQUIRED');
    }
    if (!submissionMeta.contactInfo || !submissionMeta.customerName) {
      throw new BadRequestException('CUSTOM_ORDER_CHECKOUT_INCOMPLETE');
    }

    const submittedMeasurementValues = this.normalizeMeasurementValues(
      intentSnapshot.measurementValues,
    );
    const configuration = await this.getConfigurationVersion(
      params.intent.configurationId,
      params.intent.configurationVersionId,
    );
    if (submissionMeta.previousOrderId)
      await this.assertOrderPredecessor(
        params.buyerId,
        submissionMeta.previousOrderId,
        configuration.configuration,
      );
    const requiredMeasurementKeys = await this.resolveRequiredMeasurementKeys(
      configuration.snapshot.requiredMeasurementKeys ?? [],
      configuration.snapshot.requiredFreeformPointIds ?? [],
    );
    await this.validateMeasurementRanges(
      requiredMeasurementKeys,
      submittedMeasurementValues,
    );
    const snapshotYardProfile = this.parseConfigurationYardProfile(
      typeof configuration.snapshot.notes === 'string'
        ? configuration.snapshot.notes
        : null,
    );
    const pricePreview = this.pricingService.buildPricePreview({
      baseProductionCharge: configuration.snapshot.baseProductionCharge,
      fabricCostPerYard: configuration.snapshot.fabricCostPerYard,
      rushEnabled: configuration.snapshot.rushEnabled,
      rushFee: configuration.snapshot.rushFee,
      baseYardsOverride: snapshotYardProfile?.averageBaseYards,
      additionalYards: this.resolveAdditionalYardsFromProfile(
        snapshotYardProfile,
        intentSnapshot.chartLock.computedSize,
      ),
      rules: this.pricingService.validateConfigurationRules(
        (configuration.snapshot.rules ?? []).map(
          (rule: Record<string, unknown>) => ({
            priority: Number(rule.priority),
            outputYards: String(rule.outputYards),
            isFallback: Boolean(rule.isFallback),
            conditionsJson: this.conditionsFromSnapshot(rule.conditions),
          }),
        ),
      ),
      requiredMeasurementKeys,
      measurementValues: submittedMeasurementValues,
      rushSelected: intentSnapshot.rushSelected,
      shippingAddress: intentSnapshot.shippingAddress ?? undefined,
      currency: configuration.configuration.brand.currency,
    });
    const requiredMeasurementSnapshot = requiredMeasurementKeys.reduce<
      Record<string, number>
    >((accumulator, key) => {
      const value = Number(submittedMeasurementValues[key]);
      if (Number.isFinite(value)) {
        accumulator[key] = value;
      }
      return accumulator;
    }, {});
    const sourceSnapshot = await this.resolveSourceSnapshot(
      configuration.configuration.sourceType,
      configuration.configuration.sourceId,
    );
    const retainedUntil = new Date(Date.now() + 180 * 24 * 60 * 60 * 1000);
    const acceptedAt = params.confirmedAt ?? new Date();
    const promisedProductionAt = new Date(
      acceptedAt.getTime() +
        configuration.snapshot.productionLeadDays * 24 * 60 * 60 * 1000,
    );
    const promisedDispatchAt = promisedProductionAt;
    const promisedDeliveryAt = new Date(
      promisedDispatchAt.getTime() +
        configuration.snapshot.deliveryMaxDays * 24 * 60 * 60 * 1000,
    );

    return {
      brandId: configuration.configuration.brandId,
      buyerId: params.buyerId,
      predecessorOrderId: submissionMeta.previousOrderId,
      sourceType: configuration.configuration.sourceType,
      sourceId: configuration.configuration.sourceId,
      sourceTitleSnapshot: sourceSnapshot.title,
      sourceSlugSnapshot: sourceSnapshot.slug,
      sourcePrimaryMediaUrlSnapshot: sourceSnapshot.primaryMediaUrl,
      sourceBrandNameSnapshot: sourceSnapshot.brandName,
      configurationId: configuration.configuration.id,
      configurationVersionId: configuration.version.id,
      status: CustomOrderStatus.ACCEPTED,
      paymentStatus: PaymentStatus.PAID,
      paymentMethod: params.paymentMethod,
      paymentReference: params.paymentReference,
      currency: configuration.configuration.brand.currency,
      checkoutIntentId: params.intent.id,
      baseProductionChargeSnapshot: new Prisma.Decimal(
        configuration.snapshot.baseProductionCharge,
      ),
      fabricCostPerYardSnapshot: new Prisma.Decimal(
        configuration.snapshot.fabricCostPerYard,
      ),
      computedYards: new Prisma.Decimal(pricePreview.computedYards),
      matchedFabricRuleId:
        typeof intentSnapshot.matchedFabricRuleId === 'string'
          ? intentSnapshot.matchedFabricRuleId
          : null,
      internalPriceBreakdownJson: {
        ...pricePreview.internalPriceBreakdown,
        chartLock: intentSnapshot.chartLock,
        noDirectMatchAcknowledged: submissionMeta.noDirectMatchAcknowledged,
        requiredMeasurementSnapshot,
        measurementAttachmentMeta: {
          attachedAt: new Date().toISOString(),
          requiredMeasurementKeys,
          requiredMeasurementCount: Object.keys(requiredMeasurementSnapshot)
            .length,
        },
      } as Prisma.InputJsonValue,
      buyerPriceSummaryJson: params.intent.buyerPriceSummaryJson,
      measurementSnapshotJson:
        submittedMeasurementValues as Prisma.InputJsonValue,
      measurementConfirmedAt: submissionMeta.submittedAt
        ? new Date(submissionMeta.submittedAt)
        : acceptedAt,
      rushSelected: intentSnapshot.rushSelected,
      rushFeeSnapshot: configuration.snapshot.rushFee
        ? new Prisma.Decimal(configuration.snapshot.rushFee)
        : null,
      productionLeadDaysSnapshot: configuration.snapshot.productionLeadDays,
      deliveryMinDaysSnapshot: configuration.snapshot.deliveryMinDays,
      deliveryMaxDaysSnapshot: configuration.snapshot.deliveryMaxDays,
      shippingAddressJson:
        intentSnapshot.shippingAddress as Prisma.InputJsonValue,
      contactInfoJson: {
        ...submissionMeta.contactInfo,
        customerName: submissionMeta.customerName,
      } as Prisma.InputJsonValue,
      idempotencyKey: submissionMeta.submissionIdempotencyKey,
      measurementRetentionUntil: retainedUntil,
      acceptedAt,
      promisedProductionAt,
      promisedDispatchAt,
      promisedDeliveryAt,
      currentProgressStage: CustomOrderProgressStage.ORDER_RECEIVED,
      currentProgressStageEnteredAt: acceptedAt,
      lastBrandProgressUpdateAt: acceptedAt,
      timelineEvents: {
        create: [
          {
            actorType: CustomOrderActorType.SYSTEM,
            eventType: 'CONFIGURATION_VERSION_LOCKED',
            payloadJson: {
              configurationId: configuration.configuration.id,
              configurationVersionId: configuration.version.id,
              checkoutIntentId: params.intent.id,
              chartVersionId: intentSnapshot.chartLock.chartVersionId,
              pricingChartFamily: intentSnapshot.chartLock.pricingChartFamily,
              displayChartFamily: intentSnapshot.chartLock.displayChartFamily,
              resolverPolicy: intentSnapshot.chartLock.resolverPolicy,
              computedSize: intentSnapshot.chartLock.computedSize,
              noDirectMatch: intentSnapshot.chartLock.noDirectMatch,
            },
          },
          {
            actorType: CustomOrderActorType.BUYER,
            actorId: params.buyerId,
            eventType: 'ORDER_CREATED',
            payloadJson: {
              checkoutIntentId: params.intent.id,
              customerName: submissionMeta.customerName,
              requiredMeasurementKeys,
              requiredMeasurementCount: Object.keys(requiredMeasurementSnapshot)
                .length,
            },
          },
        ],
      },
    } satisfies Prisma.CustomOrderUncheckedCreateInput;
  }

  async listBuyerOrders(userId: string, query: QueryCustomOrdersDto) {
    // Include PENDING_PAYMENT orders so that legacy orders created before the
    // payment-first refactor remain visible and retriable by buyers.  In the
    // current flow CustomOrder rows are only materialised after payment (ACCEPTED
    // status), so PENDING_PAYMENT records are exclusively legacy rows.
    return this.listOrders({ buyerId: userId }, query);
  }

  async getBuyerOrder(userId: string, customOrderId: string) {
    const order = await this.prisma.customOrder.findFirst({
      where: { id: customOrderId, buyerId: userId },
      include: this.detailIncludes,
    });
    if (!order) {
      throw new NotFoundException('Custom order not found');
    }
    const hydratedOrder = await this.hydrateSingleOrderSourceSnapshot(order);
    const sourceMediaUrls = await this.resolveSourceMediaUrlsSafe(
      order.sourceType,
      order.sourceId,
      hydratedOrder.sourcePrimaryMediaUrlSnapshot,
    );

    return {
      statusCode: 200,
      message: 'Custom order retrieved',
      data: {
        ...this.mapDetail(hydratedOrder, { sourceMediaUrls }),
        queue: this.queue
          ? (await this.queue.present([customOrderId]))[customOrderId]
          : undefined,
      },
    };
  }

  async getCheckoutSession(userId: string, sessionId: string) {
    const session = await this.prisma.customOrderCheckoutSession.findFirst({
      where: { id: sessionId, buyerId: userId },
      select: {
        id: true,
        status: true,
        checkoutIntentId: true,
        customOrderId: true,
        submittedAt: true,
        paymentInitiatedAt: true,
        paidConfirmedAt: true,
        abandonedAt: true,
        lastAttemptReference: true,
        lastAttemptStatus: true,
        attemptsCount: true,
        resumeToken: true,
        resumePath: true,
        uiStateJson: true,
      },
    });

    if (!session) {
      throw new NotFoundException('Custom order checkout session not found');
    }

    return {
      statusCode: 200,
      message: 'Custom order checkout session retrieved',
      data: this.mapCheckoutSession(session),
    };
  }

  async getCheckoutSessionByToken(userId: string, token: string) {
    const session = await this.prisma.customOrderCheckoutSession.findFirst({
      where: { resumeToken: token, buyerId: userId },
      select: {
        id: true,
        status: true,
        checkoutIntentId: true,
        customOrderId: true,
        submittedAt: true,
        paymentInitiatedAt: true,
        paidConfirmedAt: true,
        abandonedAt: true,
        lastAttemptReference: true,
        lastAttemptStatus: true,
        attemptsCount: true,
        resumeToken: true,
        resumePath: true,
        uiStateJson: true,
      },
    });

    if (!session) {
      throw new NotFoundException('Custom order checkout session not found');
    }

    return {
      statusCode: 200,
      message: 'Custom order checkout session retrieved',
      data: this.mapCheckoutSession(session),
    };
  }

  async listCheckoutBagLines(userId: string) {
    const sessions = await this.prisma.customOrderCheckoutSession.findMany({
      where: {
        buyerId: userId,
        customOrderId: null,
      },
      include: {
        checkoutIntent: {
          select: {
            id: true,
            configurationId: true,
            configurationVersionId: true,
            currency: true,
            requestSnapshotJson: true,
            buyerPriceSummaryJson: true,
            expiresAt: true,
            consumedAt: true,
          },
        },
      },
      orderBy: { submittedAt: 'asc' },
    });

    if (sessions.length === 0) {
      return {
        statusCode: 200,
        message: 'Custom checkout bag is empty',
        data: {
          items: [] as CheckoutBagLine[],
          total: 0,
        },
      };
    }

    const configurationIds = Array.from(
      new Set(
        sessions.map((session) => session.checkoutIntent.configurationId),
      ),
    );
    const configurations = await this.prisma.customOrderConfiguration.findMany({
      where: { id: { in: configurationIds } },
      select: {
        id: true,
        sourceType: true,
        sourceId: true,
        title: true,
      },
    });
    const configurationById = new Map(
      configurations.map((entry) => [entry.id, entry]),
    );

    const items: CheckoutBagLine[] = [];
    const sourceSnapshots =
      await this.loadCheckoutBagSourceSnapshots(configurations);
    for (const session of sessions) {
      const mapped = await this.mapCheckoutBagLine(
        session,
        configurationById,
        sourceSnapshots,
      );
      if (mapped) {
        items.push(mapped);
      }
    }

    return {
      statusCode: 200,
      message: 'Custom checkout bag retrieved',
      data: {
        items,
        total: items.length,
      },
    };
  }

  async removeCheckoutBagLine(userId: string, sessionId: string) {
    const session = await this.prisma.customOrderCheckoutSession.findFirst({
      where: {
        id: sessionId,
        buyerId: userId,
      },
      select: {
        id: true,
        customOrderId: true,
        checkoutIntentId: true,
      },
    });

    if (!session) {
      throw new NotFoundException('Custom order checkout session not found');
    }
    if (session.customOrderId) {
      throw new BadRequestException(
        'This checkout session is already linked to a placed order',
      );
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "CustomOrderCheckoutIntent" WHERE "id" = ${session.checkoutIntentId}::uuid FOR UPDATE`;

      /*
        A bag line is locked only while a payment still has a CLAIM on it.

        These three queries used to select `status` and then ignore it: the guard
        fired on the mere existence of a row, so one declined or abandoned
        attempt pinned the item in the buyer's bag forever — "this checkout line
        cannot be removed because payment processing has started for it", with no
        payment in progress and no way out. Selecting a field and never reading
        it is the tell that the status check was intended and never written.

        What must stay protected is a payment that is still in flight or has
        already succeeded. A dead attempt is history, not a lock.
      */
      const LIVE_ATTEMPT_STATUSES = [
        'PENDING',
        'REQUIRES_ACTION',
        'PROCESSING',
        // PAID blocks too: the money moved, so the line is no longer the
        // buyer's to discard.
        'PAID',
      ];
      const LIVE_CHECKOUT_SESSION_STATUSES: CheckoutSessionStatus[] = [
        CheckoutSessionStatus.PENDING_PAYMENT,
        CheckoutSessionStatus.PAYMENT_PROCESSING,
        CheckoutSessionStatus.PAID,
        CheckoutSessionStatus.COMPLETED,
      ];

      const [linkedAttemptUsage, legacyAttemptUsage, checkoutLineUsage] =
        await Promise.all([
          tx.paymentAttemptCheckoutIntentLink.findFirst({
            where: {
              checkoutIntentId: session.checkoutIntentId,
              // 'RELEASED' is written when an attempt is abandoned; anything
              // else ('PENDING', 'COMMITTED') still claims the intent.
              status: { not: 'RELEASED' },
            },
            select: {
              id: true,
              paymentAttemptId: true,
              status: true,
            },
          }),
          tx.paymentAttempt.findFirst({
            where: {
              checkoutIntentId: session.checkoutIntentId,
              status: { in: LIVE_ATTEMPT_STATUSES },
            },
            select: {
              id: true,
              status: true,
              subjectType: true,
            },
          }),
          tx.checkoutSessionLine.findFirst({
            where: {
              checkoutIntentId: session.checkoutIntentId,
              checkoutSession: {
                status: { in: LIVE_CHECKOUT_SESSION_STATUSES },
              },
            },
            select: {
              id: true,
              checkoutSession: {
                select: {
                  id: true,
                  status: true,
                },
              },
            },
          }),
        ]);

      if (linkedAttemptUsage || legacyAttemptUsage || checkoutLineUsage) {
        throw new BadRequestException(
          'This checkout line cannot be removed because payment processing has started for it.',
        );
      }

      await tx.customOrderCheckoutSession.delete({
        where: { id: session.id },
      });

      const [
        orderUsage,
        paymentUsage,
        linkedUsageAfterDelete,
        checkoutLineUsageAfterDelete,
      ] = await Promise.all([
        tx.customOrder.findFirst({
          where: { checkoutIntentId: session.checkoutIntentId },
          select: { id: true },
        }),
        tx.paymentAttempt.findFirst({
          where: { checkoutIntentId: session.checkoutIntentId },
          select: { id: true },
        }),
        tx.paymentAttemptCheckoutIntentLink.findFirst({
          where: { checkoutIntentId: session.checkoutIntentId },
          select: { id: true },
        }),
        tx.checkoutSessionLine.findFirst({
          where: { checkoutIntentId: session.checkoutIntentId },
          select: { id: true },
        }),
      ]);

      if (
        !orderUsage &&
        !paymentUsage &&
        !linkedUsageAfterDelete &&
        !checkoutLineUsageAfterDelete
      ) {
        await tx.customOrderCheckoutIntent.deleteMany({
          where: {
            id: session.checkoutIntentId,
            consumedAt: null,
          },
        });
      }
    });

    return {
      statusCode: 200,
      message: 'Custom checkout bag line removed',
      data: { removed: true },
    };
  }

  async relockCheckoutBagLine(userId: string, sessionId: string) {
    const session = await this.prisma.customOrderCheckoutSession.findFirst({
      where: {
        id: sessionId,
        buyerId: userId,
      },
      include: {
        checkoutIntent: true,
      },
    });

    if (!session) {
      throw new NotFoundException('Custom order checkout session not found');
    }
    if (session.customOrderId) {
      throw new BadRequestException(
        'This checkout session is already linked to a placed order',
      );
    }

    const existingIntent = session.checkoutIntent;
    if (existingIntent.consumedAt) {
      throw new BadRequestException(
        'Checkout intent has already been consumed',
      );
    }

    const intentSnapshot = this.normalizeCheckoutIntentRequestSnapshot(
      existingIntent.requestSnapshotJson,
    );
    if (intentSnapshot.chartLock.quoteStatus === 'MANUAL_QUOTE_REQUIRED') {
      throw new BadRequestException('MANUAL_QUOTE_REQUIRED');
    }

    const submissionMeta = this.extractCheckoutIntentSubmissionMeta(
      existingIntent.requestSnapshotJson,
    );
    const configuration = await this.getConfigurationVersion(
      existingIntent.configurationId,
      existingIntent.configurationVersionId,
    );

    const sourceConfigIds = (
      await this.prisma.customOrderConfiguration.findMany({
        where: {
          sourceType: configuration.configuration.sourceType,
          sourceId: configuration.configuration.sourceId,
        },
        select: { id: true },
      })
    ).map((item) => item.id);

    if (sourceConfigIds.length > 0) {
      const duplicateContext = await this.resolveCustomOrderDuplicateContext(
        userId,
        {
          sourceType: configuration.configuration.sourceType,
          sourceId: configuration.configuration.sourceId,
        },
        existingIntent.id,
        session.id,
      );
      if (duplicateContext.existingBagLine) {
        throw new BadRequestException('CUSTOM_ORDER_DUPLICATE_IN_BAG');
      }
      this.assertCustomOrderDuplicateAllowsNewCustomFlow(duplicateContext);
    }

    const requiredMeasurementKeys = await this.resolveRequiredMeasurementKeys(
      configuration.snapshot.requiredMeasurementKeys ?? [],
      configuration.snapshot.requiredFreeformPointIds ?? [],
    );
    await this.validateMeasurementRanges(
      requiredMeasurementKeys,
      intentSnapshot.measurementValues,
    );

    const snapshotYardProfile = this.parseConfigurationYardProfile(
      typeof configuration.snapshot.notes === 'string'
        ? configuration.snapshot.notes
        : null,
    );
    const preview = this.pricingService.buildPricePreview({
      baseProductionCharge: configuration.snapshot.baseProductionCharge,
      fabricCostPerYard: configuration.snapshot.fabricCostPerYard,
      rushEnabled: configuration.snapshot.rushEnabled,
      rushFee: configuration.snapshot.rushFee,
      baseYardsOverride: snapshotYardProfile?.averageBaseYards,
      additionalYards: this.resolveAdditionalYardsFromProfile(
        snapshotYardProfile,
        intentSnapshot.chartLock.computedSize,
      ),
      rules: this.pricingService.validateConfigurationRules(
        (configuration.snapshot.rules ?? []).map(
          (rule: Record<string, unknown>) => ({
            priority: Number(rule.priority),
            outputYards: String(rule.outputYards),
            isFallback: Boolean(rule.isFallback),
            conditionsJson: this.conditionsFromSnapshot(rule.conditions),
          }),
        ),
      ),
      requiredMeasurementKeys,
      measurementValues: intentSnapshot.measurementValues,
      rushSelected: intentSnapshot.rushSelected,
      shippingAddress: intentSnapshot.shippingAddress ?? undefined,
      currency: configuration.configuration.brand.currency,
    });
    const matchedRuleRecord = (configuration.snapshot.rules ?? []).find(
      (rule: Record<string, unknown>) =>
        Number(rule.priority) === preview.matchedRule.priority &&
        Boolean(rule.isFallback) === preview.matchedRule.isFallback,
    );

    const now = new Date();
    const expiresAt = new Date(now.getTime() + 30 * 60 * 1000);
    const queueSummary = this.queue
      ? await this.queue.summary(configuration.configuration.brandId, userId)
      : null;
    if (intentSnapshot.queueJumpSelected && !queueSummary?.jumpAvailable)
      throw new BadRequestException('CUSTOM_ORDER_QUEUE_JUMP_UNAVAILABLE');
    const jumpFee = intentSnapshot.queueJumpSelected
      ? Math.round(Number(preview.buyerPriceSummary.outfitTotal) * 20) / 100
      : 0;
    preview.buyerPriceSummary.queueJumpFee = jumpFee.toFixed(2);
    preview.buyerPriceSummary.grandTotal = (
      Number(preview.buyerPriceSummary.grandTotal) + jumpFee
    ).toFixed(2);
    const requestSnapshot = this.buildCheckoutIntentRequestSnapshot(
      intentSnapshot.measurementValues,
      intentSnapshot.rushSelected,
      intentSnapshot.shippingAddress,
      typeof matchedRuleRecord?.id === 'string' ? matchedRuleRecord.id : null,
      {
        pricingChartFamily: intentSnapshot.chartLock.pricingChartFamily,
        displayChartFamily: intentSnapshot.chartLock.displayChartFamily,
        resolverPolicy: intentSnapshot.chartLock.resolverPolicy,
        chartVersionId: intentSnapshot.chartLock.chartVersionId,
        computedSize: intentSnapshot.chartLock.computedSize,
        noDirectMatch: intentSnapshot.chartLock.noDirectMatch,
        conversionGuidance: intentSnapshot.chartLock.conversionGuidance,
        quoteStatus: intentSnapshot.chartLock.quoteStatus,
      },
      intentSnapshot.queueJumpSelected,
    );

    const finalSnapshot =
      submissionMeta.contactInfo || submissionMeta.customerName
        ? this.buildCheckoutIntentSubmissionSnapshot(requestSnapshot, {
            previousOrderId: submissionMeta.previousOrderId,
            contactInfo: submissionMeta.contactInfo,
            customerName: submissionMeta.customerName,
            idempotencyKey: submissionMeta.submissionIdempotencyKey,
            noDirectMatchAcknowledged: submissionMeta.noDirectMatchAcknowledged,
          })
        : requestSnapshot;

    const previewHash = createHash('sha256')
      .update(
        stableStringify({
          userId,
          configurationId: configuration.configuration.id,
          configurationVersionId: configuration.version.id,
          requestSnapshot,
        }),
      )
      .digest('hex');

    const reusableIntent =
      await this.prisma.customOrderCheckoutIntent.findUnique({
        where: { previewHash },
        select: {
          id: true,
          expiresAt: true,
          consumedAt: true,
          checkoutSession: {
            select: { id: true },
          },
        },
      });

    if (
      reusableIntent?.checkoutSession?.id &&
      reusableIntent.checkoutSession.id !== session.id &&
      reusableIntent.expiresAt > now &&
      !reusableIntent.consumedAt
    ) {
      throw new BadRequestException('CUSTOM_ORDER_DUPLICATE_IN_BAG');
    }

    const nextIntent =
      reusableIntent &&
      reusableIntent.expiresAt > now &&
      !reusableIntent.consumedAt
        ? await this.prisma.customOrderCheckoutIntent.findUniqueOrThrow({
            where: { id: reusableIntent.id },
          })
        : await this.prisma.customOrderCheckoutIntent.upsert({
            where: { previewHash },
            update: {
              configurationId: configuration.configuration.id,
              configurationVersionId: configuration.version.id,
              requestSnapshotJson: finalSnapshot as Prisma.InputJsonValue,
              buyerPriceSummaryJson: {
                queueJumpFee: jumpFee,
                vatAmount: 0,
                fabricCharge: Number(preview.buyerPriceSummary.fabricCharge),
                subtotal: Number(preview.buyerPriceSummary.outfitTotal),
                shippingFee: Number(preview.buyerPriceSummary.delivery),
                rushFee: Number(preview.buyerPriceSummary.rush),
                grandTotal: Number(preview.buyerPriceSummary.grandTotal),
              } as Prisma.InputJsonValue,
              expiresAt,
              consumedAt: null,
            },
            create: {
              buyerId: userId,
              configurationId: configuration.configuration.id,
              configurationVersionId: configuration.version.id,
              currency: configuration.configuration.brand.currency,
              previewHash,
              requestSnapshotJson: finalSnapshot as Prisma.InputJsonValue,
              buyerPriceSummaryJson: {
                queueJumpFee: jumpFee,
                vatAmount: 0,
                fabricCharge: Number(preview.buyerPriceSummary.fabricCharge),
                subtotal: Number(preview.buyerPriceSummary.outfitTotal),
                shippingFee: Number(preview.buyerPriceSummary.delivery),
                rushFee: Number(preview.buyerPriceSummary.rush),
                grandTotal: Number(preview.buyerPriceSummary.grandTotal),
              } as Prisma.InputJsonValue,
              expiresAt,
            },
          });

    const updatedSession = await this.prisma.customOrderCheckoutSession.update({
      where: { id: session.id },
      data: {
        checkoutIntentId: nextIntent.id,
        status: CustomOrderCheckoutStatus.SUBMITTED,
        submittedAt: now,
        paymentInitiatedAt: null,
        abandonedAt: null,
        lastAttemptId: null,
        lastAttemptReference: null,
        lastAttemptStatus: null,
        attemptsCount: 0,
        resumePath: null,
      },
      include: {
        checkoutIntent: {
          select: {
            id: true,
            configurationId: true,
            configurationVersionId: true,
            currency: true,
            requestSnapshotJson: true,
            buyerPriceSummaryJson: true,
            expiresAt: true,
            consumedAt: true,
          },
        },
      },
    });

    const configMap = new Map([
      [
        configuration.configuration.id,
        {
          id: configuration.configuration.id,
          sourceType: configuration.configuration.sourceType,
          sourceId: configuration.configuration.sourceId,
          title: configuration.configuration.title,
        },
      ],
    ]);

    const mapped = await this.mapCheckoutBagLine(updatedSession, configMap);
    if (!mapped) {
      throw new BadRequestException(
        'Unable to re-lock this custom checkout line',
      );
    }

    return {
      statusCode: 200,
      message: 'Custom checkout line re-locked successfully',
      data: mapped,
    };
  }

  async confirmDelivery(
    userId: string,
    customOrderId: string,
    dto: ConfirmCustomOrderDeliveryDto,
  ) {
    const order = await this.requireBuyerOrder(userId, customOrderId);
    if (
      order.status !== CustomOrderStatus.DELIVERED_PENDING_BUYER_CONFIRMATION
    ) {
      throw new BadRequestException('CUSTOM_ORDER_INVALID_STATE');
    }
    if (order.paymentStatus !== PaymentStatus.PAID) {
      throw new BadRequestException('CUSTOM_ORDER_PAYMENT_REQUIRED');
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      const confirmedAt = this.queue
        ? await this.queue.lockBrand(tx, order.brandId)
        : new Date();
      if (typeof (tx as { $queryRaw?: unknown }).$queryRaw === 'function') {
        await tx.$queryRaw`SELECT "id" FROM "CustomOrder" WHERE "id" = ${customOrderId}::uuid FOR UPDATE`;
      }
      const current = await tx.customOrder.findUniqueOrThrow({
        where: { id: customOrderId },
      });
      if (
        current.status !==
        CustomOrderStatus.DELIVERED_PENDING_BUYER_CONFIRMATION
      )
        throw new BadRequestException('CUSTOM_ORDER_INVALID_STATE');
      if (current.paymentStatus !== PaymentStatus.PAID) {
        throw new BadRequestException('CUSTOM_ORDER_PAYMENT_REQUIRED');
      }
      const paystackDisputed = await isPaymentReferencePaystackDisputed(
        tx,
        current.paymentReference,
      );
      const canRelease =
        !paystackDisputed &&
        (!this.queue ||
          (await this.queue.capacity(tx, order.brandId, confirmedAt))
            .safetyAllowed);
      const next = await tx.customOrder.update({
        where: { id: customOrderId },
        data: {
          status: CustomOrderStatus.COMPLETED,
          lane: 'TERMINAL',
          orderRevision: { increment: 1 },
          buyerAcceptedAt: confirmedAt,
          completedAt: confirmedAt,
          timelineEvents: {
            create: {
              actorType: CustomOrderActorType.BUYER,
              actorId: userId,
              eventType: 'BUYER_CONFIRMED_DELIVERY',
              payloadJson: dto.note ? { note: dto.note } : Prisma.JsonNull,
            },
          },
        },
        include: this.detailIncludes,
      });

      if (canRelease)
        await tx.customOrderLedgerAllocation.updateMany({
          where: {
            customOrderId,
            allocationType:
              CustomOrderLedgerAllocationType.FINAL_COMPLETION_PORTION,
            status: CustomOrderLedgerAllocationStatus.HELD,
          },
          data: {
            status: CustomOrderLedgerAllocationStatus.PAYOUT_ELIGIBLE,
            eligibleAt: confirmedAt,
          },
        });

      const finalAllocation = await tx.customOrderLedgerAllocation.findFirst({
        where: {
          customOrderId,
          allocationType:
            CustomOrderLedgerAllocationType.FINAL_COMPLETION_PORTION,
        },
        select: {
          amount: true,
          commissionAmount: true,
          netBrandAmount: true,
          currency: true,
        },
      });

      if (finalAllocation && canRelease) {
        await this.ledgerService.postCustomOrderFinalRelease(tx, {
          customOrderId,
          brandId: order.brandId,
          currency: finalAllocation.currency,
          amount: Number(finalAllocation.amount),
          commissionAmount: Number(finalAllocation.commissionAmount),
          netBrandAmount: Number(finalAllocation.netBrandAmount),
        });
      }

      if (this.queue) await this.queue.drain(tx, order.brandId, confirmedAt);
      return next;
    });

    await this.reviewEligibilityService
      ?.createPromptsForCompletedCustomOrder(customOrderId)
      .catch((error) => {
        this.logger.warn(
          'Failed to create custom-order review prompts for customOrderId=' +
            customOrderId +
            ': ' +
            (error instanceof Error ? error.message : 'unknown error'),
        );
      });

    // Terminal completion self-resolves any leftover attention flag.
    await clearAdminAttention(this.prisma, customOrderId, userId);

    return {
      statusCode: 200,
      message: 'Custom order delivery confirmed',
      data: this.mapDetail(updated),
    };
  }

  async reportIssue(
    userId: string,
    customOrderId: string,
    dto: ReportCustomOrderIssueDto,
  ) {
    const order = await this.requireBuyerOrder(userId, customOrderId);
    const now = new Date();
    const disputeEligibleStates = new Set<CustomOrderStatus>([
      CustomOrderStatus.PENDING_BRAND_ACCEPTANCE,
      CustomOrderStatus.ACCEPTED,
      CustomOrderStatus.IN_PRODUCTION,
      CustomOrderStatus.READY_FOR_DISPATCH,
      CustomOrderStatus.IN_TRANSIT,
      CustomOrderStatus.DELIVERED_PENDING_BUYER_CONFIRMATION,
      CustomOrderStatus.DELIVERY_ISSUE_REPORTED,
    ]);
    if (!disputeEligibleStates.has(order.status)) {
      throw new BadRequestException('CUSTOM_ORDER_DISPUTE_WINDOW_CLOSED');
    }

    /*
      A complaint about lateness is not a complaint about a garment.

      Everything below this was written for something that arrived and is wrong:
      it demands a photograph, flips the order to DELIVERY_ISSUE_REPORTED, and
      forfeits the final payout tranche. Applied to an order still in production
      that is simply overdue, the photograph is impossible (there is nothing to
      photograph), the status is a lie, and stopping the maker is the opposite
      of what the shopper wants — they want the thing they paid for.

      So delay-class takes its own path: the order keeps its status and the brand
      keeps working, while the dispute and the admin intervention are raised
      around it.
    */
    const delayClass = isDelayClassIssue(dto.issueType);
    if (delayClass) {
      return this.openDelayDispute(userId, order, dto, now);
    }

    const normalizedEvidence = this.validateAndNormalizeIssueEvidence(
      dto.evidenceJson,
    );
    const disputeIntakeQuestions = this.buildDisputeIntakeQuestions(
      dto.issueType,
    );

    const updated = await this.prisma.$transaction(async (tx) => {
      const current = await this.lockBuyerOrderForIssue(
        tx,
        userId,
        customOrderId,
      );
      if (!disputeEligibleStates.has(current.status))
        throw new BadRequestException('CUSTOM_ORDER_DISPUTE_WINDOW_CLOSED');
      const now = new Date();

      await tx.customOrderIssue.create({
        data: {
          customOrderId,
          issueType: dto.issueType,
          description: dto.description.trim(),
          evidenceJson: normalizedEvidence as Prisma.InputJsonValue,
          openedById: userId,
        },
      });

      const openDispute = await tx.customOrderDispute.findFirst({
        where: {
          customOrderId,
          status: { in: ['OPEN', 'BRAND_RESPONDED', 'ADMIN_REVIEW'] },
        },
      });
      if (!openDispute) {
        await tx.customOrderDispute.create({
          data: {
            customOrderId,
            openedById: userId,
            reasonType: dto.issueType,
            buyerStatement: dto.description.trim(),
            // Start the claim clock. A dispute nobody owns is a dispute nobody
            // answers for, so it enters the admin queue with a deadline rather
            // than waiting to be noticed.
            claimDueAt: resolveClaimDueAt(new Date()),
          },
        });
      }

      const next = await tx.customOrder.update({
        where: { id: customOrderId },
        data: {
          status: CustomOrderStatus.DELIVERY_ISSUE_REPORTED,
          issueReportedAt: now,
          // Flag the brand's queue so they see (and can respond to) the dispute.
          brandAdminNoticeAt: now,
          timelineEvents: {
            create: [
              {
                actorType: CustomOrderActorType.BUYER,
                actorId: userId,
                eventType: 'DELIVERY_ISSUE_REPORTED',
                payloadJson: {
                  issueType: dto.issueType,
                },
              },
              {
                actorType: CustomOrderActorType.SYSTEM,
                eventType: 'DISPUTE_CREATED',
                payloadJson: {
                  issueType: dto.issueType,
                  intakeQuestions: disputeIntakeQuestions,
                  intakeEvidenceProvided: {
                    hasText: true,
                    photoCount: (normalizedEvidence.photos as unknown[]).length,
                    optionalFileCount: (
                      (normalizedEvidence.files as unknown[]) ?? []
                    ).length,
                  },
                },
              },
            ],
          },
        },
        include: this.detailIncludes,
      });

      await tx.customOrderLedgerAllocation.updateMany({
        where: {
          customOrderId,
          allocationType:
            CustomOrderLedgerAllocationType.FINAL_COMPLETION_PORTION,
          status: {
            in: [
              CustomOrderLedgerAllocationStatus.HELD,
              CustomOrderLedgerAllocationStatus.PAYOUT_ELIGIBLE,
            ],
          },
        },
        data: {
          status: CustomOrderLedgerAllocationStatus.FORFEITED,
        },
      });

      return next;
    });

    await this.queueBrandNotification(
      order.brandId,
      'CUSTOM_ORDER_ISSUE_REPORTED' as NotificationType,
      customOrderId,
      { issueType: dto.issueType },
      userId,
    );
    await this.queueBuyerNotification(
      userId,
      'CUSTOM_ORDER_DISPUTE_CREATED' as NotificationType,
      customOrderId,
      { reasonType: dto.issueType },
    );

    // Sticky admin attention + admin fan-out so the dashboard flag lights up
    // immediately (not only after the next ops cron cycle).
    await this.flagOrderForAdminAttention(customOrderId, 'ISSUE_REPORTED', {
      issueType: dto.issueType,
    });

    return {
      statusCode: 200,
      message: 'Custom order issue reported',
      data: this.mapDetail(updated),
    };
  }

  /**
   * A dispute about an order that is simply late.
   *
   * Three things make it different from the delivery-issue path. The order KEEPS
   * its status, because production has not stopped and the shopper's remedy is
   * still the garment. No photograph is required, because there is nothing to
   * photograph. And an open extension request is voided on the way in: a brand
   * asking for more time while the shopper is formally objecting to the time
   * already taken is two processes asking opposite questions at once.
   *
   * The payout freeze needs no code here — `queueEligibleCustomOrderPayouts` and
   * `autoCompleteExpiredAcceptanceWindows` already exclude orders carrying an
   * open dispute, so raising one stops the money by itself.
   */
  private assertDelayDisputeEligibility(
    order: {
      status: CustomOrderStatus;
      promisedProductionAt?: Date | null;
      promisedDeliveryAt?: Date | null;
      currentProgressStage?: string | null;
      disputes?: Array<{ status: string; resolvedAt?: Date | null }>;
    },
    now: Date,
  ) {
    const existingDisputes = Array.isArray((order as any).disputes)
      ? ((order as any).disputes as Array<{
          status: string;
          resolvedAt?: Date | null;
        }>)
      : [];
    const hasOpenDispute = existingDisputes.some((entry) =>
      (OPEN_DISPUTE_STATUSES as readonly string[]).includes(entry.status),
    );

    const eligibility = resolveDelayEligibility({
      status: order.status,
      promisedProductionAt: (order as any).promisedProductionAt ?? null,
      promisedDeliveryAt: (order as any).promisedDeliveryAt ?? null,
      currentProgressStage: (order as any).currentProgressStage ?? null,
      hasOpenDispute,
      now,
    });
    if (!eligibility.eligible) {
      throw new BadRequestException(
        `CUSTOM_ORDER_DELAY_DISPUTE_${eligibility.reason}`,
      );
    }

    // Raising the same complaint the morning after a resolution is how one
    // disagreement becomes a standing queue item.
    const lastResolved = existingDisputes
      .map((entry) => entry.resolvedAt)
      .filter((value): value is Date => Boolean(value))
      .sort((left, right) => right.getTime() - left.getTime())[0];
    if (
      lastResolved &&
      now.getTime() - lastResolved.getTime() <
        DISPUTE_POLICY.reDisputeCooldownHours * 60 * 60 * 1000
    ) {
      throw new BadRequestException('CUSTOM_ORDER_DELAY_DISPUTE_COOLDOWN');
    }
    return eligibility;
  }

  private async openDelayDispute(
    userId: string,
    // Structural, not the Prisma payload type: this only reads a handful of
    // scalars plus the disputes relation, and naming the full include here ties
    // the method to whatever `detailIncludes` happens to select today.
    order: {
      id: string;
      brandId: string;
      buyerId: string;
      status: CustomOrderStatus;
      promisedProductionAt?: Date | null;
      promisedDeliveryAt?: Date | null;
      currentProgressStage?: string | null;
      retentionHoldType?: unknown;
      disputes?: Array<{ status: string; resolvedAt?: Date | null }>;
    },
    dto: ReportCustomOrderIssueDto,
    now: Date,
  ) {
    let eligibility = this.assertDelayDisputeEligibility(order, now);
    const customOrderId = order.id;

    const statement = dto.description.trim();
    const updated = await this.prisma.$transaction(async (tx) => {
      const order = await this.lockBuyerOrderForIssue(
        tx,
        userId,
        customOrderId,
      );
      const now = new Date();
      eligibility = this.assertDelayDisputeEligibility(order, now);

      await tx.customOrderIssue.create({
        data: {
          customOrderId: order.id,
          issueType: dto.issueType,
          description: statement,
          evidenceJson: {
            photos: [],
            files: [],
            basis: eligibility.basis,
          } as Prisma.InputJsonValue,
          openedById: userId,
        },
      });

      await tx.customOrderDispute.create({
        data: {
          customOrderId: order.id,
          openedById: userId,
          reasonType: dto.issueType,
          buyerStatement: statement,
          // The brand owes an answer, and the clock is visible to both sides.
          brandRespondByAt: new Date(now.getTime() + 24 * 60 * 60 * 1000),
          // ARU owes one too: the dispute enters the admin queue with its own
          // claim deadline rather than waiting to be noticed.
          claimDueAt: resolveClaimDueAt(now),
        },
      });

      // One of the two processes has to stop. The dispute is the louder one.
      await tx.customOrderExtensionRequest.updateMany({
        where: {
          customOrderId: order.id,
          buyerResponseStatus: { in: ['OPEN', 'COUNTERED'] },
        },
        data: {
          buyerResponseStatus: 'VOIDED',
          voidedAt: now,
          resolvedAt: now,
        },
      });

      return tx.customOrder.update({
        where: { id: order.id },
        data: {
          // Status is deliberately untouched: the maker keeps making.
          brandAdminNoticeAt: now,
          adminInterventionAt: now,
          adminInterventionReason:
            eligibility.basis === 'DELIVERY'
              ? 'DELIVERY_OVERDUE'
              : 'PRODUCTION_OVERDUE',
          adminInterventionResolvedAt: null,
          adminInterventionResolvedById: null,
          /*
            Hold the measurements for the duration.

            Anonymization runs daily off `measurementRetentionUntil`, and a
            dispute that outlives it destroys the record it would be argued
            from. A support hold is the mechanism that already exists for this;
            it is applied automatically here because remembering to set one by
            hand, on every dispute, is not a plan.
          */
          ...((order as any).retentionHoldType
            ? {}
            : {
                retentionHoldType: 'SUPPORT' as const,
                retentionHoldReason: 'Open delay dispute',
                retentionHoldSetAt: now,
              }),
          timelineEvents: {
            create: [
              {
                actorType: CustomOrderActorType.BUYER,
                actorId: userId,
                eventType: 'DISPUTE_CREATED',
                payloadJson: {
                  issueType: dto.issueType,
                  basis: eligibility.basis,
                  disputeClass: 'DELAY',
                },
              },
              {
                actorType: CustomOrderActorType.SYSTEM,
                eventType: 'ADMIN_INTERVENTION_OPENED',
                payloadJson: {
                  reason:
                    eligibility.basis === 'DELIVERY'
                      ? 'DELIVERY_OVERDUE'
                      : 'PRODUCTION_OVERDUE',
                },
              },
            ],
          },
        },
        include: this.detailIncludes,
      });
    });

    await this.queueBrandNotification(
      order.brandId,
      'CUSTOM_ORDER_ISSUE_REPORTED' as NotificationType,
      order.id,
      {
        issueType: dto.issueType,
        message:
          'The shopper has raised a delay dispute on this order. Answer it in your studio — and keep producing unless ARU tells you otherwise.',
      },
      userId,
    );
    await this.queueBuyerNotification(
      order.buyerId,
      'CUSTOM_ORDER_DISPUTE_CREATED' as NotificationType,
      order.id,
      {
        message:
          'We have logged your delay report. Your order is still live — ARU is now reviewing it with your maker.',
      },
      userId,
    );
    await this.flagOrderForAdminAttention(order.id, 'DISPUTE_OPENED', {
      reasonType: dto.issueType,
      source:
        eligibility.basis === 'DELIVERY'
          ? 'DELIVERY_OVERDUE'
          : 'PRODUCTION_OVERDUE',
    });

    return {
      statusCode: 201,
      message: 'Delay dispute opened',
      data: this.mapDetail(updated),
    };
  }

  /**
   * The shopper closes their own delay dispute.
   *
   * Usually because the garment finally turned up and they would rather have it
   * than argue — "accept it late". Letting them end it themselves is the
   * difference between a dispute that resolves and one that sits open because
   * nobody with the authority to close it has looked at it this week.
   *
   * Only the buyer's own DELAY disputes, and only ones an admin has not already
   * taken over: once it is in ADMIN_REVIEW there is money or a refund in play
   * and the shopper withdrawing does not settle that by itself.
   */
  async closeDelayDispute(
    userId: string,
    customOrderId: string,
    disputeId: string,
    note?: string,
  ) {
    const order = await this.requireBuyerOrder(userId, customOrderId);
    const dispute = await this.prisma.customOrderDispute.findFirst({
      where: { id: disputeId, customOrderId },
    });
    if (!dispute) {
      throw new NotFoundException('Dispute not found');
    }
    if (dispute.openedById !== userId) {
      throw new BadRequestException('CUSTOM_ORDER_DISPUTE_NOT_YOURS');
    }
    if (!isDelayClassIssue(dispute.reasonType)) {
      throw new BadRequestException('CUSTOM_ORDER_DISPUTE_NOT_CLOSEABLE');
    }
    if (dispute.status === 'RESOLVED' || dispute.status === 'CLOSED') {
      throw new BadRequestException('CUSTOM_ORDER_DISPUTE_ALREADY_SETTLED');
    }
    if (dispute.status === 'ADMIN_REVIEW') {
      throw new BadRequestException('CUSTOM_ORDER_DISPUTE_WITH_ADMIN');
    }

    const now = new Date();
    const updated = await this.prisma.$transaction(async (tx) => {
      await tx.customOrderDispute.update({
        where: { id: disputeId },
        data: {
          status: 'CLOSED',
          resolvedAt: now,
          resolution: 'NO_ACTION' as const,
          adminNotes: note?.trim()
            ? `Closed by buyer: ${note.trim()}`
            : 'Closed by buyer',
        },
      });

      return tx.customOrder.update({
        where: { id: customOrderId },
        data: {
          // The intervention closes with it: there is nothing left to steer.
          adminInterventionResolvedAt: now,
          // And the measurements go back on their normal retention clock.
          ...(order.retentionHoldReason === 'Open delay dispute'
            ? {
                retentionHoldType: null,
                retentionHoldReason: null,
                retentionHoldUntil: null,
              }
            : {}),
          timelineEvents: {
            create: {
              actorType: CustomOrderActorType.BUYER,
              actorId: userId,
              eventType: 'ADMIN_INTERVENTION_RESOLVED',
              payloadJson: {
                note: note?.trim() || 'Buyer accepted the order late',
                closedBy: 'BUYER',
              },
            },
          },
        },
        include: this.detailIncludes,
      });
    });

    await this.queueBrandNotification(
      order.brandId,
      'CUSTOM_ORDER_DISPUTE_CREATED' as NotificationType,
      customOrderId,
      {
        message: 'The shopper has withdrawn their delay dispute on this order.',
      },
      userId,
    );
    await clearAdminAttention(this.prisma, customOrderId, userId).catch(
      () => undefined,
    );

    return {
      statusCode: 200,
      message: 'Dispute closed',
      data: this.mapDetail(updated),
    };
  }

  async respondToExtension(
    userId: string,
    customOrderId: string,
    requestId: string,
    dto: RespondToCustomOrderExtensionDto,
  ) {
    const order = await this.requireBuyerOrder(userId, customOrderId);
    const extensionRequest = order.extensionRequests.find(
      (entry) => entry.id === requestId,
    );
    if (!extensionRequest) {
      throw new NotFoundException('Custom order extension request not found');
    }
    if (
      extensionRequest.buyerResponseStatus !==
      CustomOrderExtensionResponseStatus.OPEN
    ) {
      throw new BadRequestException('Extension request is no longer open');
    }

    const response = dto.response;
    const counterDays = dto.counterDays;
    const buyerNote = dto.note?.trim() ? dto.note.trim() : null;
    if (
      response === CustomOrderExtensionResponseStatus.COUNTERED &&
      !counterDays
    ) {
      throw new BadRequestException(
        'Counter response requires a counter day value',
      );
    }
    if (response === CustomOrderExtensionResponseStatus.COUNTERED) {
      const existingCounter = order.extensionRequests.some(
        (entry) =>
          entry.id !== requestId &&
          (entry.buyerCounterDays != null ||
            entry.buyerResponseStatus ===
              CustomOrderExtensionResponseStatus.COUNTERED),
      );
      if (existingCounter) {
        throw new BadRequestException(
          'Only one extension counter is allowed per order',
        );
      }
      // A counter is an offer of a DIFFERENT number of days, so it is checked
      // against the budget on its own terms — the figure validated when the
      // request was raised is not the figure being offered now.
      assertExtensionGrantAllowed({ order, days: counterDays as number });
    }

    // Re-checked at the moment of granting: the request may have sat open while
    // a second one was granted, and a rush fee may have been added since.
    const grantedDays = extensionRequest.requestedExtraDays;
    if (response === CustomOrderExtensionResponseStatus.ACCEPTED) {
      assertExtensionGrantAllowed({ order, days: grantedDays });
    }

    let resolvedAt = new Date();
    const updated = await this.prisma.$transaction(async (tx) => {
      const current = await this.lockBuyerOrderForIssue(
        tx,
        userId,
        customOrderId,
      );
      resolvedAt = new Date();
      const currentRequest = current.extensionRequests.find(
        (entry) => entry.id === requestId,
      );
      if (
        !currentRequest ||
        currentRequest.buyerResponseStatus !==
          CustomOrderExtensionResponseStatus.OPEN
      ) {
        throw new BadRequestException('Extension request is no longer open');
      }
      if (
        currentRequest.respondByAt &&
        currentRequest.respondByAt <= resolvedAt
      ) {
        throw new BadRequestException(
          'Extension request response window has expired',
        );
      }
      if (
        current.anonymizedAt ||
        !this.isExtensionRequestAllowed(
          current.status,
          currentRequest.targetType,
        )
      ) {
        throw new BadRequestException(
          'CUSTOM_ORDER_EXTENSION_NOT_ALLOWED_FOR_STATE',
        );
      }
      if (
        currentRequest.requestedExtraDays !==
          extensionRequest.requestedExtraDays ||
        currentRequest.targetType !== extensionRequest.targetType
      ) {
        throw new ConflictException(
          'Extension request changed. Refresh and retry.',
        );
      }
      if (response === CustomOrderExtensionResponseStatus.COUNTERED) {
        if (
          current.extensionRequests.some(
            (entry) =>
              entry.id !== requestId &&
              (entry.buyerCounterDays != null ||
                entry.buyerResponseStatus ===
                  CustomOrderExtensionResponseStatus.COUNTERED),
          )
        ) {
          throw new BadRequestException(
            'Only one extension counter is allowed per order',
          );
        }
        assertExtensionGrantAllowed({
          order: current,
          days: counterDays as number,
        });
      }
      if (response === CustomOrderExtensionResponseStatus.ACCEPTED) {
        assertExtensionGrantAllowed({ order: current, days: grantedDays });
      }
      await tx.customOrderExtensionRequest.update({
        where: {
          id: requestId,
          customOrderId,
          buyerResponseStatus: CustomOrderExtensionResponseStatus.OPEN,
        },
        data: {
          buyerResponseStatus: response,
          buyerCounterDays:
            response === CustomOrderExtensionResponseStatus.COUNTERED
              ? counterDays
              : null,
          buyerNote,
          appliedExtraDays:
            response === CustomOrderExtensionResponseStatus.ACCEPTED
              ? grantedDays
              : null,
          resolvedAt:
            response === CustomOrderExtensionResponseStatus.ACCEPTED ||
            response === CustomOrderExtensionResponseStatus.REJECTED
              ? resolvedAt
              : null,
        },
      });

      if (response === CustomOrderExtensionResponseStatus.ACCEPTED) {
        await this.applyExtensionDays(
          tx,
          order.id,
          grantedDays,
          extensionRequest.targetType,
        );
      }

      if (response === CustomOrderExtensionResponseStatus.REJECTED) {
        await tx.customOrderDispute.create({
          data: {
            customOrderId,
            openedById: userId,
            reasonType: CustomOrderIssueType.UNREASONABLE_DELAY,
            buyerStatement:
              buyerNote ?? 'Buyer rejected brand extension request',
            // This is the dispute Emmanuel's rejection raised and nobody ever
            // saw. It now carries a claim deadline into the admin queue.
            claimDueAt: resolveClaimDueAt(resolvedAt),
          },
        });

        await tx.customOrder.update({
          where: { id: customOrderId },
          data: {
            status: CustomOrderStatus.DISPUTED,
            // Flag the brand's queue for the newly opened dispute.
            brandAdminNoticeAt: new Date(),
            // A dispute is a fact about the order; an intervention is a job
            // somebody owns. Raising both means a declined extension cannot sit
            // in the gap between the two.
            adminInterventionAt: resolvedAt,
            adminInterventionReason: 'EXTENSION_REJECTED',
            adminInterventionResolvedAt: null,
            adminInterventionResolvedById: null,
          },
        });
      }

      const next = await tx.customOrder.update({
        where: { id: customOrderId },
        data: {
          timelineEvents: {
            create: {
              actorType: CustomOrderActorType.BUYER,
              actorId: userId,
              eventType: 'EXTENSION_RESOLVED',
              payloadJson: {
                requestId,
                response,
                counterDays: counterDays ?? null,
                grantedDays:
                  response === CustomOrderExtensionResponseStatus.ACCEPTED
                    ? grantedDays
                    : null,
                note: buyerNote,
              },
            },
          },
        },
        include: this.detailIncludes,
      });

      // Every party hears about it. Before this, a buyer's answer notified nobody:
      // the brand found out by noticing its own dates had moved, or did not.
      if (response === CustomOrderExtensionResponseStatus.ACCEPTED) {
        await this.queueBrandNotification(
          order.brandId,
          'CUSTOM_ORDER_EXTENSION_RESOLVED' as NotificationType,
          customOrderId,
          {
            requestId,
            response,
            grantedDays,
            newDeadlineAt: next.promisedDeliveryAt?.toISOString(),
          },
          userId,
          tx,
        );
      }

      if (response === CustomOrderExtensionResponseStatus.COUNTERED) {
        await this.queueBrandNotification(
          order.brandId,
          'CUSTOM_ORDER_BUYER_COUNTERED' as NotificationType,
          customOrderId,
          { requestId, counterDays, buyerNote: buyerNote ?? '' },
          userId,
          tx,
        );
      }

      if (response === CustomOrderExtensionResponseStatus.REJECTED) {
        await this.queueBrandNotification(
          order.brandId,
          'CUSTOM_ORDER_BUYER_REJECTED_EXTENSION' as NotificationType,
          customOrderId,
          { requestId, buyerNote: buyerNote ?? '' },
          userId,
          tx,
        );
        // The shopper gets written confirmation of what declining actually did —
        // the single most common misreading is that it cancels the order.
        await this.queueBuyerNotification(
          order.buyerId,
          'CUSTOM_ORDER_EXTENSION_RESOLVED' as NotificationType,
          customOrderId,
          {
            requestId,
            response,
            message:
              'You declined the extra time. Your order is not cancelled — ARU is now reviewing it with the maker and will be in touch.',
          },
          null,
          tx,
        );
        await this.runAdminAttentionFanOut(
          customOrderId,
          'DISPUTE_OPENED',
          {
            reasonType: CustomOrderIssueType.UNREASONABLE_DELAY,
            source: 'EXTENSION_REJECTED',
          },
          tx,
        );
      }

      return next;
    });

    if (response === CustomOrderExtensionResponseStatus.REJECTED)
      this.emitBuyerOrderUpdated(updated.buyerId, customOrderId);

    return {
      statusCode: 200,
      message: 'Custom order extension response recorded',
      data: this.mapDetail(updated),
    };
  }

  async respondToBuyerCounter(
    ownerUserId: string,
    brandId: string,
    customOrderId: string,
    requestId: string,
    dto: BrandRespondToCustomOrderExtensionCounterDto,
  ) {
    await this.customOrderAccessService.assertCustomOrderBrandUpdate(
      ownerUserId,
      customOrderId,
      brandId,
    );
    const resolvedBrandId =
      await this.customOrderAccessService.resolveBrandId(brandId);
    const order = await this.prisma.customOrder.findFirst({
      where: { id: customOrderId, brandId: resolvedBrandId },
      include: this.detailIncludes,
    });
    if (!order) {
      throw new NotFoundException('Custom order not found');
    }

    const extensionRequest = order.extensionRequests.find(
      (entry) => entry.id === requestId,
    );
    if (!extensionRequest) {
      throw new NotFoundException('Custom order extension request not found');
    }
    if (
      extensionRequest.buyerResponseStatus !==
      CustomOrderExtensionResponseStatus.COUNTERED
    ) {
      throw new BadRequestException(
        'Extension request is not awaiting brand response',
      );
    }
    if (!extensionRequest.buyerCounterDays) {
      throw new BadRequestException(
        'Countered extension request is missing buyer counter days',
      );
    }
    if (
      dto.response !== CustomOrderExtensionResponseStatus.ACCEPTED &&
      dto.response !== CustomOrderExtensionResponseStatus.REJECTED
    ) {
      throw new BadRequestException(
        'Brand response must accept or reject the buyer counter',
      );
    }

    // The counter is the figure being granted, so the budget is checked against
    // it — not against what the brand originally asked for.
    if (dto.response === CustomOrderExtensionResponseStatus.ACCEPTED) {
      assertExtensionGrantAllowed({
        order,
        days: extensionRequest.buyerCounterDays,
      });
    }

    const updated = await this.prisma.$transaction(async (tx) => {


      await assertBrandPermissionInTransaction(
        tx,
        ownerUserId,
        resolvedBrandId,
        BRAND_PERMISSIONS.ORDERS_UPDATE,
      );
      const current = await this.lockBrandOrderForExtension(
        tx,
        resolvedBrandId,
        customOrderId,
      );
      const currentRequest = current.extensionRequests.find(
        (entry) => entry.id === requestId,
      );
      if (
        !currentRequest ||
        currentRequest.buyerResponseStatus !==
          CustomOrderExtensionResponseStatus.COUNTERED
      ) {
        throw new BadRequestException(
          'Extension request is not awaiting brand response',
        );
      }
      if (
        current.anonymizedAt ||
        !this.isExtensionRequestAllowed(
          current.status,
          currentRequest.targetType,
        )
      ) {
        throw new BadRequestException(
          'CUSTOM_ORDER_EXTENSION_NOT_ALLOWED_FOR_STATE',
        );
      }
      if (
        !currentRequest.buyerCounterDays ||
        currentRequest.buyerCounterDays !== extensionRequest.buyerCounterDays ||
        currentRequest.targetType !== extensionRequest.targetType
      ) {
        throw new ConflictException(
          'Extension request changed. Refresh and retry.',
        );
      }
      if (dto.response === CustomOrderExtensionResponseStatus.ACCEPTED) {
        assertExtensionGrantAllowed({
          order: current,
          days: currentRequest.buyerCounterDays,
        });
      }
      await tx.customOrderExtensionRequest.update({
        where: {
          id: requestId,
          customOrderId,
          buyerResponseStatus: CustomOrderExtensionResponseStatus.COUNTERED,
        },
        data: {
          buyerResponseStatus: dto.response,
          brandNote: dto.note?.trim() ? dto.note.trim() : null,
          appliedExtraDays:
            dto.response === CustomOrderExtensionResponseStatus.ACCEPTED
              ? extensionRequest.buyerCounterDays
              : null,
          resolvedAt: new Date(),
        },
      });

      if (dto.response === CustomOrderExtensionResponseStatus.ACCEPTED) {
        await this.applyExtensionDays(
          tx,
          order.id,
          extensionRequest.buyerCounterDays,
          extensionRequest.targetType,
        );
      }

      const next = await tx.customOrder.update({
        where: { id: customOrderId },
        data: {
          timelineEvents: {
            create: {
              actorType: CustomOrderActorType.BRAND,
              actorId: ownerUserId,
              eventType: 'EXTENSION_RESOLVED',
              payloadJson: {
                requestId,
                response: dto.response,
                counterDays: extensionRequest.buyerCounterDays,
                note: dto.note ?? null,
              },
            },
          },
        },
        include: this.detailIncludes,
      });
      await this.queueBuyerNotification(
        order.buyerId,
        'CUSTOM_ORDER_EXTENSION_RESOLVED' as NotificationType,
        customOrderId,
        {
          requestId,
          response: dto.response,
          grantedDays:
            dto.response === CustomOrderExtensionResponseStatus.ACCEPTED
              ? extensionRequest.buyerCounterDays
              : undefined,
          newDeadlineAt: next.promisedDeliveryAt?.toISOString(),
        },
        ownerUserId,
        tx,
      );

      return next;
    });

    this.emitBuyerOrderUpdated(updated.buyerId, customOrderId);

    return {
      statusCode: 200,
      message: 'Buyer counter response recorded',
      data: this.mapDetail(updated),
    };
  }

  /**
   * The shopper's half of the one-way admin notice channel.
   *
   * The brand has had this since admin reminders shipped (`brandAdminNotice*`):
   * an admin writes, the other side reads and marks it seen, and nobody replies
   * in it. The shopper had no equivalent, so the only way an admin could reach
   * them was the shared buyer-brand thread — which is the opposite of a private
   * word with one party.
   */
  async ackBuyerAdminNotices(userId: string, customOrderId: string) {
    const order = await this.prisma.customOrder.findFirst({
      where: { id: customOrderId, buyerId: userId },
      select: { id: true, buyerAdminNoticeAt: true },
    });
    if (!order) {
      throw new NotFoundException('Custom order not found');
    }

    const updated = await this.prisma.customOrder.update({
      where: { id: customOrderId },
      data: { buyerAdminNoticeAckAt: new Date() },
      include: this.detailIncludes,
    });

    return {
      statusCode: 200,
      message: 'Admin notices acknowledged',
      data: this.mapDetail(updated),
    };
  }

  async getDisplayChartPreference(userId: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { notificationSettings: true },
    });
    const settings = user?.notificationSettings as Record<
      string,
      unknown
    > | null;
    const customOrders = settings?.customOrders as
      | Record<string, unknown>
      | undefined;
    const displayChartFamily = this.normalizeChartFamily(
      customOrders?.displayChartFamily,
    );
    const updatedAtMs = Number(customOrders?.displayChartUpdatedAtMs ?? 0);

    return {
      statusCode: 200,
      message: 'Display chart preference retrieved',
      data: {
        displayChartFamily,
        updatedAtMs: Number.isFinite(updatedAtMs) ? updatedAtMs : 0,
      },
    };
  }

  async updateDisplayChartPreference(
    userId: string,
    dto: UpdateDisplayChartPreferenceDto,
  ) {
    const displayChartFamily = this.normalizeChartFamily(
      dto.displayChartFamily,
    );
    const updatedAtMs = dto.updatedAtMs ?? Date.now();

    // This shares the preference row with notification settings. Merge only
    // this subtree in the locked UPDATE, never replace an earlier whole-row read.
    const changed = await this.prisma.$executeRaw(Prisma.sql`
      UPDATE "User" AS u
      SET "notificationSettings" = jsonb_set(
        CASE WHEN jsonb_typeof(u."notificationSettings") = 'object'
          THEN u."notificationSettings" ELSE '{}'::jsonb END,
        '{customOrders}',
        (CASE WHEN jsonb_typeof(u."notificationSettings" -> 'customOrders') = 'object'
          THEN u."notificationSettings" -> 'customOrders' ELSE '{}'::jsonb END) ||
          ${JSON.stringify({ displayChartFamily, displayChartUpdatedAtMs: updatedAtMs })}::jsonb
      ), "updatedAt" = CURRENT_TIMESTAMP
      WHERE u."_id" = ${userId}::uuid
    `);
    if (!changed) throw new NotFoundException('Account not found');

    return {
      statusCode: 200,
      message: 'Display chart preference updated',
      data: { displayChartFamily, updatedAtMs },
    };
  }

  async createExceptionReviewRequest(
    ownerUserId: string,
    brandId: string,
    customOrderId: string,
    dto: CreateExceptionReviewRequestDto,
  ) {
    await this.customOrderAccessService.assertCustomOrderBrandUpdate(
      ownerUserId,
      customOrderId,
      brandId,
    );
    const resolvedBrandId =
      await this.customOrderAccessService.resolveBrandId(brandId);
    const order = await this.prisma.customOrder.findFirst({
      where: { id: customOrderId, brandId: resolvedBrandId },
      include: this.detailIncludes,
    });
    if (!order) {
      throw new NotFoundException('Custom order not found');
    }
    const exceptionReviewEligibleStatuses = new Set<CustomOrderStatus>([
      CustomOrderStatus.ACCEPTED,
      CustomOrderStatus.IN_PRODUCTION,
      CustomOrderStatus.READY_FOR_DISPATCH,
      CustomOrderStatus.IN_TRANSIT,
      CustomOrderStatus.DELIVERED_PENDING_BUYER_CONFIRMATION,
    ]);
    if (!exceptionReviewEligibleStatuses.has(order.status)) {
      throw new BadRequestException('EXCEPTION_REVIEW_NOT_ALLOWED_FOR_STATE');
    }

    const monthStart = new Date();
    monthStart.setUTCDate(1);
    monthStart.setUTCHours(0, 0, 0, 0);

    const monthCount = await this.prisma.customOrderTimelineEvent.count({
      where: {
        eventType: 'ADMIN_ESCALATED',
        actorType: CustomOrderActorType.BRAND,
        actorId: ownerUserId,
        createdAt: { gte: monthStart },
      },
    });
    if (monthCount >= EXCEPTION_REVIEW_MONTHLY_QUOTA) {
      throw new BadRequestException('EXCEPTION_REVIEW_MONTHLY_QUOTA_EXCEEDED');
    }

    const dueAt = new Date(
      Date.now() + EXCEPTION_REVIEW_SLA_HOURS * 60 * 60 * 1000,
    );
    const updated = await this.prisma.customOrder.update({
      where: { id: customOrderId },
      data: {
        timelineEvents: {
          create: {
            actorType: CustomOrderActorType.BRAND,
            actorId: ownerUserId,
            eventType: 'ADMIN_ESCALATED',
            payloadJson: {
              kind: 'EXCEPTION_REVIEW_REQUEST',
              status: 'NEW',
              requestedQuoteTotal: dto.requestedQuoteTotal ?? null,
              reason: dto.reason.trim(),
              dueAt: dueAt.toISOString(),
              chartLock: this.normalizeChartLock(
                (order.internalPriceBreakdownJson as Record<string, unknown>)
                  ?.chartLock,
              ) as Prisma.InputJsonValue,
            },
          },
        },
      },
      include: this.detailIncludes,
    });

    return {
      statusCode: 201,
      message: 'Exception review request submitted',
      data: this.mapDetail(updated),
    };
  }

  async listBrandOrders(
    ownerUserId: string,
    brandId: string,
    query: QueryCustomOrdersDto,
  ) {
    const resolvedBrandId =
      await this.customOrderAccessService.assertBrandOrdersRead(
        ownerUserId,
        brandId,
      );
    // Include PENDING_PAYMENT orders so that legacy pre-refactor orders remain
    // visible to brands.  New orders skip PENDING_PAYMENT entirely (created
    // directly in ACCEPTED after payment confirmation).
    return this.listOrders({ brandId: resolvedBrandId }, query);
  }

  async getBrandOrder(
    ownerUserId: string,
    brandId: string,
    customOrderId: string,
  ) {
    await this.customOrderAccessService.assertCustomOrderBrandRead(
      ownerUserId,
      customOrderId,
      brandId,
    );
    const resolvedBrandId =
      await this.customOrderAccessService.resolveBrandId(brandId);
    const order = await this.prisma.customOrder.findFirst({
      where: { id: customOrderId, brandId: resolvedBrandId },
      include: this.detailIncludes,
    });
    if (!order) {
      throw new NotFoundException('Custom order not found');
    }
    const hydratedOrder = await this.hydrateSingleOrderSourceSnapshot(order);
    const sourceMediaUrls = await this.resolveSourceMediaUrlsSafe(
      order.sourceType,
      order.sourceId,
      hydratedOrder.sourcePrimaryMediaUrlSnapshot,
    );

    return {
      statusCode: 200,
      message: 'Custom order retrieved',
      data: {
        ...this.mapDetail(hydratedOrder, { sourceMediaUrls }),
        queue: this.queue
          ? (await this.queue.present([customOrderId]))[customOrderId]
          : undefined,
      },
    };
  }

  /**
   * Brand marks the admin-notice queue flag as seen for this order. This is a
   * read-only acknowledgement — brands never reply to admin here; it only
   * clears the 📣 "unread admin notice" badge on the studio queue/detail.
   */
  async acknowledgeBrandAdminNotices(
    ownerUserId: string,
    brandId: string,
    customOrderId: string,
  ) {
    await this.customOrderAccessService.assertCustomOrderBrandRead(
      ownerUserId,
      customOrderId,
      brandId,
    );
    const resolvedBrandId =
      await this.customOrderAccessService.resolveBrandId(brandId);
    const result = await this.prisma.customOrder.updateMany({
      where: { id: customOrderId, brandId: resolvedBrandId },
      data: { brandAdminNoticeAckAt: new Date() },
    });
    if (result.count === 0) {
      throw new NotFoundException('Custom order not found');
    }
    return {
      statusCode: 200,
      message: 'Admin notices marked as seen',
      data: { customOrderId, acknowledged: true },
    };
  }

  /**
   * Brand submits its single, structured response to an admin-adjudicated
   * dispute. One-time only: once `brandResponse` is set (or the dispute is
   * resolved/closed) the brand can no longer edit it. Notifies admins so they
   * can adjudicate with the brand's side on record. Brands never chat on
   * disputes — this is the sole write path they get.
   */
  async respondToBrandDispute(
    ownerUserId: string,
    brandId: string,
    customOrderId: string,
    disputeId: string,
    dto: RespondToCustomOrderDisputeDto,
  ) {
    await this.customOrderAccessService.assertCustomOrderBrandUpdate(
      ownerUserId,
      customOrderId,
      brandId,
    );
    const resolvedBrandId =
      await this.customOrderAccessService.resolveBrandId(brandId);
    const dispute = await this.prisma.customOrderDispute.findFirst({
      where: {
        id: disputeId,
        customOrderId,
        customOrder: { brandId: resolvedBrandId },
      },
    });
    if (!dispute) {
      throw new NotFoundException('Dispute not found');
    }
    if (dispute.brandResponse) {
      throw new BadRequestException(
        'You have already submitted your response to this dispute.',
      );
    }
    if (
      dispute.status === CustomOrderDisputeStatus.RESOLVED ||
      dispute.status === CustomOrderDisputeStatus.CLOSED
    ) {
      throw new BadRequestException(
        'This dispute has been closed and can no longer receive a response.',
      );
    }

    const response = dto.response.trim();
    const updated = await this.prisma.customOrderDispute.update({
      where: { id: disputeId },
      data: {
        brandResponse: response,
        status: CustomOrderDisputeStatus.BRAND_RESPONDED,
        customOrder: {
          update: {
            timelineEvents: {
              create: {
                actorType: CustomOrderActorType.BRAND,
                actorId: ownerUserId,
                eventType: 'DISPUTE_BRAND_RESPONDED',
                payloadJson: {
                  disputeId,
                  responsePreview: response.slice(0, 280),
                },
              },
            },
          },
        },
      },
    });

    // Admin fan-out (fire-and-forget) so the dashboard attention flag lights up
    // and admins can adjudicate with the brand's side now on record.
    this.flagOrderForAdminAttention(customOrderId, 'DISPUTE_BRAND_RESPONDED', {
      disputeId,
    });

    return {
      statusCode: 200,
      message: 'Response submitted',
      data: {
        disputeId,
        status: updated.status,
        brandResponse: updated.brandResponse,
      },
    };
  }

  async acceptBrandOrder(
    ownerUserId: string,
    brandId: string,
    customOrderId: string,
    dto: AcceptCustomOrderDto,
  ) {
    await this.customOrderAccessService.assertCustomOrderBrandUpdate(
      ownerUserId,
      customOrderId,
      brandId,
    );
    const resolvedBrandId =
      await this.customOrderAccessService.resolveBrandId(brandId);
    const order = await this.prisma.customOrder.findFirst({
      where: { id: customOrderId, brandId: resolvedBrandId },
      include: this.detailIncludes,
    });
    if (!order) {
      throw new NotFoundException('Custom order not found');
    }
    if (
      order.status === CustomOrderStatus.ACCEPTED ||
      order.status === CustomOrderStatus.IN_PRODUCTION
    ) {
      return {
        statusCode: 200,
        message: 'Custom order already accepted',
        data: this.mapDetail(order),
      };
    }
    if (
      order.status !== CustomOrderStatus.PENDING_BRAND_ACCEPTANCE ||
      order.paymentStatus !== 'PAID'
    ) {
      throw new BadRequestException('CUSTOM_ORDER_INVALID_STATE');
    }

    /*
      A brand carrying a debt has to say so before it takes the work on.

      The shopper has already paid, and the brand is about to commit weeks to
      this. If the earnings then vanish into a clawback nobody mentioned, that is
      a second dispute of our own making. The brand must acknowledge the amount
      it owes — and the amount is written onto the order with the timestamp, so
      the notice they agreed to can be reproduced after the balance has moved.
    */
    const debt = await this.brandBalance.getDebtSnapshot(resolvedBrandId);
    if (debt.inDebt && !dto.acknowledgeDebt) {
      throw new BadRequestException('CUSTOM_ORDER_BRAND_DEBT_ACK_REQUIRED');
    }

    const now = new Date();
    const promisedProductionAt = new Date(
      now.getTime() + order.productionLeadDaysSnapshot * 24 * 60 * 60 * 1000,
    );
    const promisedDispatchAt = promisedProductionAt;
    const promisedDeliveryAt = new Date(
      promisedDispatchAt.getTime() +
        order.deliveryMaxDaysSnapshot * 24 * 60 * 60 * 1000,
    );

    const updated = await this.prisma.$transaction(async (tx) => {

      await assertBrandPermissionInTransaction(
        tx,
        ownerUserId,
        resolvedBrandId,
        BRAND_PERMISSIONS.ORDERS_UPDATE,
      );



      const stillPending = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT "id" FROM "CustomOrder"
        WHERE "id" = ${customOrderId}::uuid AND "brandId" = ${resolvedBrandId}::uuid
          AND "status" = ${CustomOrderStatus.PENDING_BRAND_ACCEPTANCE}::"CustomOrderStatus"
        FOR UPDATE`;
      if (stillPending.length !== 1)
        throw new ConflictException({
          code: 'CUSTOM_ORDER_STATE_CHANGED',
          message:
            'This order changed while you were accepting it. Refresh to see its current state.',
        });
      const next = await tx.customOrder.update({
        where: { id: customOrderId },
        data: {
          status: CustomOrderStatus.ACCEPTED,
          acceptedAt: now,
          /*
            Stamped only when there was something to acknowledge, and stamped
            WITH the amount: the debt moves as later orders pay it down, so a
            bare timestamp could not reproduce the notice the brand agreed to.
          */
          ...(debt.inDebt
            ? {
                brandDebtAckAt: now,
                brandDebtAckAmount: new Prisma.Decimal(debt.outstanding),
              }
            : {}),
          promisedProductionAt,
          promisedDispatchAt,
          promisedDeliveryAt,
          currentProgressStage: CustomOrderProgressStage.ORDER_RECEIVED,
          currentProgressStageEnteredAt: now,
          lastBrandProgressUpdateAt: now,
          progressEvents: {
            create: {
              stage: CustomOrderProgressStage.ORDER_RECEIVED,
              note: dto.note?.trim() || null,
              changedById: ownerUserId,
              staleThresholdAt: new Date(now.getTime() + 24 * 60 * 60 * 1000),
            },
          },
          timelineEvents: {
            create: {
              actorType: CustomOrderActorType.BRAND,
              actorId: ownerUserId,
              eventType: 'BRAND_ACCEPTED',
              payloadJson: dto.note ? { note: dto.note } : Prisma.JsonNull,
            },
          },
        },
        include: this.detailIncludes,
      });

      const canReleaseAcceptance = !(await isPaymentReferencePaystackDisputed(
        tx,
        order.paymentReference,
      ));
      if (canReleaseAcceptance) {
        if (typeof tx.customOrderLedgerAllocation?.findMany === 'function') {
          const heldAcceptance =
            (await tx.customOrderLedgerAllocation.findMany({
              where: {
                customOrderId,
                allocationType:
                  CustomOrderLedgerAllocationType.BRAND_ACCEPTANCE_PORTION,
                status: CustomOrderLedgerAllocationStatus.HELD,
              },
            })) ?? [];
          if (heldAcceptance.length > 0) {
            const promotedAcceptance =
              await tx.customOrderLedgerAllocation.updateMany({
                where: {
                  id: { in: heldAcceptance.map((row) => row.id) },
                  status: CustomOrderLedgerAllocationStatus.HELD,
                },
                data: {
                  status: CustomOrderLedgerAllocationStatus.PAYOUT_ELIGIBLE,
                  eligibleAt: now,
                },
              });
            if (
              promotedAcceptance.count > 0 &&
              this.ledgerService?.postCustomOrderImmediateRelease
            ) {
              const firstAcceptance = heldAcceptance[0];
              const existingAcceptanceTx = await (
                tx as any
              ).ledgerTransaction?.findUnique?.({
                where: {
                  idempotencyKey: `ledger:custom-order:${customOrderId}:acceptance_release`,
                },
                select: { id: true },
              });
              if (!existingAcceptanceTx) {
                await this.ledgerService.postCustomOrderImmediateRelease(tx, {
                  customOrderId,
                  brandId: order.brandId,
                  currency: firstAcceptance.currency ?? order.currency,
                  amount: Number(firstAcceptance.amount ?? 0),
                  commissionAmount: Number(
                    firstAcceptance.commissionAmount ?? 0,
                  ),
                  netBrandAmount: Number(firstAcceptance.netBrandAmount ?? 0),
                });
              }
            }
          }
        } else {
          await tx.customOrderLedgerAllocation.updateMany({
            where: {
              customOrderId,
              allocationType:
                CustomOrderLedgerAllocationType.BRAND_ACCEPTANCE_PORTION,
              status: CustomOrderLedgerAllocationStatus.HELD,
            },
            data: {
              status: CustomOrderLedgerAllocationStatus.PAYOUT_ELIGIBLE,
              eligibleAt: now,
            },
          });
        }
      }

      return next;
    });

    await this.queueBuyerNotification(
      order.buyerId,
      'CUSTOM_ORDER_BRAND_ACCEPTED' as NotificationType,
      customOrderId,
      { brandName: order.sourceBrandNameSnapshot },
      ownerUserId,
    );

    // Brand acceptance self-resolves BRAND_ACCEPTANCE_TIMEOUT attention.
    await clearAdminAttention(this.prisma, customOrderId, ownerUserId);

    return {
      statusCode: 200,
      message: 'Custom order accepted',
      data: this.mapDetail(updated),
    };
  }

  async updateBrandProgressStage(
    ownerUserId: string,
    brandId: string,
    customOrderId: string,
    dto: UpdateCustomOrderProgressStageDto,
  ) {
    await this.customOrderAccessService.assertCustomOrderBrandUpdate(
      ownerUserId,
      customOrderId,
      brandId,
    );
    const resolvedBrandId =
      await this.customOrderAccessService.resolveBrandId(brandId);
    const order = await this.prisma.customOrder.findFirst({
      where: { id: customOrderId, brandId: resolvedBrandId },
      include: this.detailIncludes,
    });
    if (!order) {
      throw new NotFoundException('Custom order not found');
    }
    if (order.paymentStatus !== PaymentStatus.PAID) {
      throw new BadRequestException('CUSTOM_ORDER_PAYMENT_REQUIRED');
    }
    const productionStatuses = new Set<CustomOrderStatus>([
      CustomOrderStatus.ACCEPTED,
      CustomOrderStatus.IN_PRODUCTION,
      CustomOrderStatus.READY_FOR_DISPATCH,
    ]);
    const brandManagedStages = new Set<CustomOrderProgressStage>([
      CustomOrderProgressStage.FABRIC_AND_PIECE_PURCHASE_GATHERING,
      CustomOrderProgressStage.DESIGN_MODE,
      CustomOrderProgressStage.FINAL_TOUCHES_AND_PACKAGING,
      CustomOrderProgressStage.READY_FOR_DELIVERY,
    ]);

    if (
      order.status !== CustomOrderStatus.PENDING_BRAND_ACCEPTANCE &&
      !productionStatuses.has(order.status)
    ) {
      throw new BadRequestException('CUSTOM_ORDER_INVALID_STATE');
    }
    if (!brandManagedStages.has(dto.stage)) {
      throw new BadRequestException(
        'ORDER_PLACED and ORDER_RECEIVED are system-managed. Brand updates begin at fabric and piece gathering.',
      );
    }

    const now = new Date();
    const nextStatus =
      dto.stage === CustomOrderProgressStage.READY_FOR_DELIVERY
        ? CustomOrderStatus.READY_FOR_DISPATCH
        : CustomOrderStatus.IN_PRODUCTION;

    const updated = await this.prisma.$transaction(async (tx) => {
      if (typeof (tx as { $queryRaw?: unknown }).$queryRaw === 'function') {
        await tx.$queryRaw`SELECT "id" FROM "CustomOrder" WHERE "id" = ${customOrderId}::uuid FOR UPDATE`;
      }
      const current = await tx.customOrder.findUniqueOrThrow({
        where: { id: customOrderId },
      });
      if (current.paymentStatus !== PaymentStatus.PAID) {
        throw new BadRequestException('CUSTOM_ORDER_PAYMENT_REQUIRED');
      }
      if (
        current.status !== CustomOrderStatus.PENDING_BRAND_ACCEPTANCE &&
        !productionStatuses.has(current.status)
      ) {
        throw new BadRequestException('CUSTOM_ORDER_INVALID_STATE');
      }
      return tx.customOrder.update({
        where: { id: customOrderId },
        data: {
          status: nextStatus,
          currentProgressStage: dto.stage,
          currentProgressStageEnteredAt: now,
          lastBrandProgressUpdateAt: now,
          progressEvents: {
            create: {
              stage: dto.stage,
              note: dto.note?.trim() || null,
              changedById: ownerUserId,
              staleThresholdAt: this.resolveStageThreshold(dto.stage, now),
            },
          },
          timelineEvents: {
            create: {
              actorType: CustomOrderActorType.BRAND,
              actorId: ownerUserId,
              eventType: 'PROGRESS_STAGE_CHANGED',
              payloadJson: {
                stage: dto.stage,
                note: dto.note ?? null,
              },
            },
          },
        },
        include: this.detailIncludes,
      });
    });

    await this.queueBuyerNotification(
      order.buyerId,
      'CUSTOM_ORDER_PROGRESS_UPDATED' as NotificationType,
      customOrderId,
      { stage: dto.stage, note: dto.note ?? null },
      ownerUserId,
    );

    return {
      statusCode: 200,
      message: 'Custom order progress stage updated',
      data: this.mapDetail(updated),
    };
  }

  async createExtensionRequest(
    ownerUserId: string,
    brandId: string,
    customOrderId: string,
    dto: CreateCustomOrderExtensionRequestDto,
  ) {
    await this.customOrderAccessService.assertCustomOrderBrandUpdate(
      ownerUserId,
      customOrderId,
      brandId,
    );
    const resolvedBrandId =
      await this.customOrderAccessService.resolveBrandId(brandId);
    const order = await this.prisma.customOrder.findFirst({
      where: { id: customOrderId, brandId: resolvedBrandId },
      include: this.detailIncludes,
    });
    if (!order) {
      throw new NotFoundException('Custom order not found');
    }

    if (!this.isExtensionRequestAllowed(order.status, dto.targetType)) {
      throw new BadRequestException(
        'CUSTOM_ORDER_EXTENSION_NOT_ALLOWED_FOR_STATE',
      );
    }
    // Rush fee, outstanding request, extension count and day budget — one place,
    // shared with the acceptance path so the two cannot drift.
    let { sequence } = assertExtensionRequestAllowed({
      order,
      requests: order.extensionRequests,
      requestedExtraDays: dto.requestedExtraDays,
    });

    const now = new Date();
    let respondByAt = resolveRespondByAt({
      now,
      dueAt: resolveExtensionTargetDate(order, dto.targetType),
    });

    const updated = await this.prisma.$transaction(async (tx) => {


      await assertBrandPermissionInTransaction(
        tx,
        ownerUserId,
        resolvedBrandId,
        BRAND_PERMISSIONS.ORDERS_UPDATE,
      );
      const current = await this.lockBrandOrderForExtension(
        tx,
        resolvedBrandId,
        customOrderId,
      );
      if (
        current.anonymizedAt ||
        !this.isExtensionRequestAllowed(current.status, dto.targetType)
      ) {
        throw new BadRequestException(
          'CUSTOM_ORDER_EXTENSION_NOT_ALLOWED_FOR_STATE',
        );
      }
      sequence = assertExtensionRequestAllowed({
        order: current,
        requests: current.extensionRequests,
        requestedExtraDays: dto.requestedExtraDays,
      }).sequence;
      respondByAt = resolveRespondByAt({
        now: new Date(),
        dueAt: resolveExtensionTargetDate(current, dto.targetType),
      });
      const next = await tx.customOrder.update({
        where: { id: customOrderId },
        data: {
          extensionRequests: {
            create: {
              requestedByBrandId: resolvedBrandId,
              targetType: dto.targetType,
              requestedExtraDays: dto.requestedExtraDays,
              reason: dto.reason.trim(),
              respondByAt,
              sequence,
            },
          },
          timelineEvents: {
            create: {
              actorType: CustomOrderActorType.BRAND,
              actorId: ownerUserId,
              eventType: 'EXTENSION_REQUESTED',
              payloadJson: {
                targetType: dto.targetType,
                requestedExtraDays: dto.requestedExtraDays,
                reason: dto.reason,
                sequence,
                respondByAt: respondByAt.toISOString(),
              },
            },
          },
        },
        include: this.detailIncludes,
      });
      const createdRequest = next.extensionRequests.find(
        (entry) =>
          entry.buyerResponseStatus === CustomOrderExtensionResponseStatus.OPEN,
      );

      await this.queueBuyerNotification(
        order.buyerId,
        'CUSTOM_ORDER_EXTENSION_REQUESTED' as NotificationType,
        customOrderId,
        {
          requestId: createdRequest?.id,
          requestedExtraDays: dto.requestedExtraDays,
          targetType: dto.targetType,
          sequence,
          respondByAt: respondByAt.toISOString(),
          // The deep link carries the request, so a tap lands ON the decision
          // instead of on an order screen the shopper then has to search.
          ...(createdRequest
            ? {
                targetUrl: `/custom-orders/${customOrderId}/extensions/${createdRequest.id}`,
              }
            : {}),
        },
        ownerUserId,
        tx,
      );

      return next;
    });

    this.emitBuyerOrderUpdated(updated.buyerId, customOrderId);

    return {
      statusCode: 201,
      message: 'Custom order extension request created',
      data: this.mapDetail(updated),
    };
  }

  async updateLifecycleStatus(
    ownerUserId: string,
    brandId: string,
    customOrderId: string,
    dto: UpdateCustomOrderLifecycleStatusDto,
  ) {
    await this.customOrderAccessService.assertCustomOrderBrandUpdate(
      ownerUserId,
      customOrderId,
      brandId,
    );
    const resolvedBrandId =
      await this.customOrderAccessService.resolveBrandId(brandId);
    const order = await this.prisma.customOrder.findFirst({
      where: { id: customOrderId, brandId: resolvedBrandId },
      include: this.detailIncludes,
    });
    if (!order) {
      throw new NotFoundException('Custom order not found');
    }

    const allowedStatuses = new Set<CustomOrderStatus>([
      CustomOrderStatus.READY_FOR_DISPATCH,
      CustomOrderStatus.IN_TRANSIT,
      CustomOrderStatus.DELIVERED_PENDING_BUYER_CONFIRMATION,
      CustomOrderStatus.CLOSED,
    ]);
    if (!allowedStatuses.has(dto.status)) {
      throw new BadRequestException(
        'Unsupported custom-order lifecycle transition',
      );
    }
    if (order.paymentStatus !== PaymentStatus.PAID) {
      throw new BadRequestException('CUSTOM_ORDER_PAYMENT_REQUIRED');
    }
    if (!this.isLifecycleTransitionAllowed(order.status, dto.status)) {
      throw new BadRequestException('CUSTOM_ORDER_INVALID_STATE_TRANSITION');
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      await assertBrandPermissionInTransaction(
        tx,
        ownerUserId,
        resolvedBrandId,
        BRAND_PERMISSIONS.ORDERS_UPDATE,
      );
      const now = this.queue
        ? await this.queue.lockBrand(tx, resolvedBrandId)
        : new Date();
      if (typeof (tx as { $queryRaw?: unknown }).$queryRaw === 'function') {
        await tx.$queryRaw`SELECT "id" FROM "CustomOrder" WHERE "id" = ${customOrderId}::uuid FOR UPDATE`;
      }
      const current = await tx.customOrder.findUniqueOrThrow({
        where: { id: customOrderId },
      });
      if (current.paymentStatus !== PaymentStatus.PAID) {
        throw new BadRequestException('CUSTOM_ORDER_PAYMENT_REQUIRED');
      }
      if (!this.isLifecycleTransitionAllowed(current.status, dto.status))
        throw new BadRequestException('CUSTOM_ORDER_INVALID_STATE_TRANSITION');
      const dispatching =
        (dto.status === CustomOrderStatus.IN_TRANSIT ||
          dto.status ===
            CustomOrderStatus.DELIVERED_PENDING_BUYER_CONFIRMATION) &&
        current.lane !== 'IN_DELIVERY';
      if (this.queue && dispatching) {
        const cap = await this.queue.capacity(tx, resolvedBrandId, now);
        if (!cap.safetyAllowed)
          throw new BadRequestException('CUSTOM_ORDER_SAFETY_HOLD');
        const delivering = await tx.customOrder.count({
          where: { brandId: resolvedBrandId, lane: 'IN_DELIVERY' },
        });
        if (cap.inDelivery !== null && delivering >= cap.inDelivery)
          throw new BadRequestException('CUSTOM_ORDER_DELIVERY_CAP_REACHED');
      }
      const next = await tx.customOrder.update({
        where: { id: customOrderId },
        data: {
          status: dto.status,
          lane:
            dto.status === CustomOrderStatus.CLOSED
              ? 'TERMINAL'
              : dto.status === CustomOrderStatus.IN_TRANSIT ||
                  dto.status ===
                    CustomOrderStatus.DELIVERED_PENDING_BUYER_CONFIRMATION
                ? 'IN_DELIVERY'
                : current.lane,
          orderRevision: { increment: 1 },
          lastBrandProgressUpdateAt: now,
          deliveredAt:
            dto.status ===
            CustomOrderStatus.DELIVERED_PENDING_BUYER_CONFIRMATION
              ? now
              : order.deliveredAt,
          buyerAcceptanceWindowEndsAt:
            dto.status ===
            CustomOrderStatus.DELIVERED_PENDING_BUYER_CONFIRMATION
              ? new Date(
                  now.getTime() +
                    BUYER_ACCEPTANCE_WINDOW_HOURS * 60 * 60 * 1000,
                )
              : order.buyerAcceptanceWindowEndsAt,
          timelineEvents: {
            create: {
              actorType: CustomOrderActorType.BRAND,
              actorId: ownerUserId,
              eventType:
                dto.status ===
                CustomOrderStatus.DELIVERED_PENDING_BUYER_CONFIRMATION
                  ? 'DELIVERED'
                  : 'PROGRESS_STAGE_CHANGED',
              payloadJson: {
                status: dto.status,
                note: dto.note ?? null,
              },
            },
          },
        },
        include: this.detailIncludes,
      });
      if (this.queue) await this.queue.drain(tx, resolvedBrandId, now);
      return next;
    });

    if (dto.status === CustomOrderStatus.DELIVERED_PENDING_BUYER_CONFIRMATION) {
      await this.queueBuyerNotification(
        order.buyerId,
        'CUSTOM_ORDER_DELIVERED' as NotificationType,
        customOrderId,
        {},
        ownerUserId,
      );
    }

    return {
      statusCode: 200,
      message: 'Custom order lifecycle status updated',
      data: this.mapDetail(updated),
    };
  }

  async updateBuyerMeasurementsBeforeAcceptance(
    userId: string,
    customOrderId: string,
    dto: UpdateCustomOrderMeasurementsDto,
  ) {
    const submittedMeasurementValues = this.normalizeMeasurementValues(
      dto.measurementValues,
    );
    const order = await this.requireBuyerOrder(userId, customOrderId);
    const measurementUpdateWindowOpen =
      order.paymentStatus === PaymentStatus.PAID &&
      (order.status === CustomOrderStatus.PENDING_BRAND_ACCEPTANCE ||
        (order.status === CustomOrderStatus.ACCEPTED &&
          order.currentProgressStage ===
            CustomOrderProgressStage.ORDER_RECEIVED));

    if (!measurementUpdateWindowOpen) {
      throw new BadRequestException(
        'CUSTOM_ORDER_MEASUREMENT_UPDATE_WINDOW_CLOSED',
      );
    }

    const configuration = await this.getConfigurationVersion(
      order.configurationId,
      order.configurationVersionId,
    );
    const requiredMeasurementKeys = await this.resolveRequiredMeasurementKeys(
      configuration.snapshot.requiredMeasurementKeys ?? [],
      configuration.snapshot.requiredFreeformPointIds ?? [],
    );
    await this.validateMeasurementRanges(
      requiredMeasurementKeys,
      submittedMeasurementValues,
    );

    // Automatically update/sync measurements to profile (no IDOR - using authenticated userId)
    await this.syncMeasurementsToProfile(userId, submittedMeasurementValues);

    const yardProfile = this.parseConfigurationYardProfile(
      typeof configuration.snapshot.notes === 'string'
        ? configuration.snapshot.notes
        : null,
    );
    const chartLock = this.normalizeChartLock(
      (order.internalPriceBreakdownJson as Record<string, unknown>)?.chartLock,
    );

    const revalidatedPreview = this.pricingService.buildPricePreview({
      baseProductionCharge: configuration.snapshot.baseProductionCharge,
      fabricCostPerYard: configuration.snapshot.fabricCostPerYard,
      rushEnabled: configuration.snapshot.rushEnabled,
      rushFee: configuration.snapshot.rushFee,
      baseYardsOverride: yardProfile?.averageBaseYards,
      additionalYards: this.resolveAdditionalYardsFromProfile(
        yardProfile,
        chartLock.computedSize,
      ),
      rules: this.pricingService.validateConfigurationRules(
        (configuration.snapshot.rules ?? []).map(
          (rule: Record<string, unknown>) => ({
            priority: Number(rule.priority),
            outputYards: String(rule.outputYards),
            isFallback: Boolean(rule.isFallback),
            conditionsJson: this.conditionsFromSnapshot(rule.conditions),
          }),
        ),
      ),
      requiredMeasurementKeys,
      measurementValues: submittedMeasurementValues,
      rushSelected: order.rushSelected,
      shippingAddress:
        (order.shippingAddressJson as Record<string, unknown> | null) ??
        undefined,
      currency: order.currency,
    });

    const existingGrandTotal = Number(
      (order.buyerPriceSummaryJson as Record<string, unknown>)?.grandTotal ?? 0,
    );
    const revalidatedGrandTotal = Number(
      revalidatedPreview.buyerPriceSummary.grandTotal ?? 0,
    );
    if (existingGrandTotal !== revalidatedGrandTotal) {
      throw new BadRequestException(
        'Measurement update changes the locked payable total. Please create a new preview and contact support/admin for settlement revalidation.',
      );
    }

    const requiredMeasurementSnapshot = requiredMeasurementKeys.reduce<
      Record<string, number>
    >((accumulator, key) => {
      const value = Number(submittedMeasurementValues[key]);
      if (Number.isFinite(value)) {
        accumulator[key] = value;
      }
      return accumulator;
    }, {});

    const updated = await this.prisma.customOrder.update({
      where: { id: customOrderId },
      data: {
        measurementSnapshotJson:
          submittedMeasurementValues as Prisma.InputJsonValue,
        measurementConfirmedAt: new Date(),
        internalPriceBreakdownJson: {
          ...(order.internalPriceBreakdownJson as Record<string, unknown>),
          requiredMeasurementSnapshot,
          measurementAttachmentMeta: {
            attachedAt: new Date().toISOString(),
            requiredMeasurementKeys,
            requiredMeasurementCount: Object.keys(requiredMeasurementSnapshot)
              .length,
            updatedBeforeAcceptance: true,
            updateReason: dto.reason ?? null,
          },
        } as Prisma.InputJsonValue,
        timelineEvents: {
          create: {
            actorType: CustomOrderActorType.BUYER,
            actorId: userId,
            eventType: 'PRICE_PREVIEW_CREATED',
            payloadJson: {
              action: 'MEASUREMENTS_UPDATED_PRE_PRODUCTION',
              phase: 'PRE_PRODUCTION',
              reason: dto.reason ?? null,
              requiredMeasurementKeys,
              requiredMeasurementCount: Object.keys(requiredMeasurementSnapshot)
                .length,
            },
          },
        },
      },
      include: this.detailIncludes,
    });

    await this.queueBrandNotification(
      order.brandId,
      'CUSTOM_ORDER_REVIEW_REQUIRED' as NotificationType,
      customOrderId,
      {
        reason: 'MEASUREMENTS_UPDATED_PRE_PRODUCTION',
      },
      userId,
    );

    return {
      statusCode: 200,
      message: 'Custom order measurements updated and revalidated',
      data: this.mapDetail(updated),
    };
  }

  private async queueBuyerNotification(
    recipientId: string,
    notificationType: NotificationType,
    customOrderId: string,
    payload: Record<string, unknown> = {},
    actorId?: string | null,
    tx?: Prisma.TransactionClient,
  ) {
    const params = {
      customOrderId,
      recipientIds: [recipientId],
      notificationType,
      actorId: actorId ?? null,
      payload: {
        customOrderId,
        targetUrl: `/custom-orders/${customOrderId}`,
        ...payload,
      },
      dedupeMs: 5 * 60 * 1000,
    };
    if (tx) await this.sideEffects.enqueueNotification(params, tx);
    else await this.sideEffects.enqueueNotification(params);

    if (!tx) this.emitBuyerOrderUpdated(recipientId, customOrderId);
  }

  private emitBuyerOrderUpdated(recipientId: string, customOrderId: string) {
    // Immediate realtime sync, emitted directly from the API process (NOT via
    // the BullMQ notification worker), so the buyer's Orders tab re-fetches the
    // moment the custom order changes — even if the worker is lagging or down.
    void Promise.resolve(
      this.notifications?.emitOrderUpdated([recipientId], {
        kind: 'CUSTOM',
        orderId: customOrderId,
      }),
    ).catch((error) =>
      this.logger.warn(
        `Order update realtime failed customOrderId=${customOrderId}: ${error instanceof Error ? error.message : String(error)}`,
      ),
    );
  }

  private async queueBrandNotification(
    brandId: string,
    notificationType: NotificationType,
    customOrderId: string,
    payload: Record<string, unknown> = {},
    actorId?: string | null,
    tx?: Prisma.TransactionClient,
  ) {
    const brand = await (tx ?? this.prisma).brand.findUnique({
      where: { id: brandId },
      select: { ownerId: true },
    });
    if (!brand?.ownerId) {
      return;
    }

    const params = {
      customOrderId,
      recipientIds: [brand.ownerId],
      notificationType,
      actorId: actorId ?? null,
      payload: {
        customOrderId,
        targetUrl: `/studio/custom-orders/${customOrderId}`,
        ...payload,
      },
      dedupeMs: 5 * 60 * 1000,
    };
    if (tx) await this.sideEffects.enqueueNotification(params, tx);
    else await this.sideEffects.enqueueNotification(params);
  }

  /**
   * Raise the sticky admin-attention flag and notify active admins. Fire-and-forget
   * after the buyer mutation so issue/dispute latency is not blocked on fan-out.
   */
  private flagOrderForAdminAttention(
    customOrderId: string,
    reason: AdminAttentionReason,
    payload: Record<string, unknown> = {},
  ) {
    void this.runAdminAttentionFanOut(customOrderId, reason, payload);
  }

  private async runAdminAttentionFanOut(
    customOrderId: string,
    reason: AdminAttentionReason,
    payload: Record<string, unknown> = {},
    tx?: Prisma.TransactionClient,
  ) {
    try {
      await markAdminAttention(tx ?? this.prisma, customOrderId, reason, {
        throwOnError: Boolean(tx),
        onError: (message) => this.logger.warn(message),
      });

      const adminIds = tx
        ? await loadActiveAdminIds(tx)
        : await getCachedActiveAdminIds(this.prisma);
      if (adminIds.length === 0) {
        return;
      }

      const params = {
        customOrderId,
        recipientIds: adminIds,
        notificationType: NotificationType.CUSTOM_ORDER_ADMIN_REVIEW_TRIGGERED,
        target: {
          type: 'SYSTEM' as const,
          id: `admin-custom-order:${customOrderId}`,
          preview: `/admin/custom-orders/${customOrderId}`,
        },
        payload: {
          customOrderId,
          reason,
          targetUrl: `/admin/custom-orders/${customOrderId}`,
          ...payload,
        },
        dedupeMs: 5 * 60 * 1000,
      };
      if (tx) await this.sideEffects.enqueueNotification(params, tx);
      else await this.sideEffects.enqueueNotification(params);
    } catch (error) {
      if (tx) throw error;
      this.logger.warn(
        `Failed to notify admins for attention on ${customOrderId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  private async resolveUserDisplayName(
    userId: string,
    fallback?: string | null,
  ) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        username: true,
        userProfile: { select: canonicalUserProfileSelect },
      },
    });

    const fullName = [
      resolveRequiredProfileField(user ?? {}, 'firstName'),
      resolveRequiredProfileField(user ?? {}, 'lastName'),
    ]
      .filter(
        (value): value is string =>
          typeof value === 'string' && value.trim().length > 0,
      )
      .join(' ')
      .trim();

    return user?.username?.trim() || fullName || fallback?.trim() || 'there';
  }

  private async listOrders(
    where: Prisma.CustomOrderWhereInput,
    query: QueryCustomOrdersDto,
  ) {
    const page = query.page ?? 1;
    const take = query.limit ?? 20;
    const searchQuery = query.q?.trim();
    const finalWhere: Prisma.CustomOrderWhereInput = {
      ...where,
      ...(query.queueLane ? { lane: query.queueLane } : {}),
      ...(query.cancelled === true
        ? { cancelledAt: { not: null } }
        : query.cancelled === false
          ? { cancelledAt: null }
          : {}),
      ...(query.status ? { status: query.status } : {}),
      ...(query.stage ? { currentProgressStage: query.stage } : {}),
      ...(searchQuery
        ? {
            OR: [
              ...(isUuid(searchQuery) ? [{ id: { equals: searchQuery } }] : []),
              {
                sourceTitleSnapshot: {
                  contains: searchQuery,
                  mode: 'insensitive',
                },
              },
              {
                sourceBrandNameSnapshot: {
                  contains: searchQuery,
                  mode: 'insensitive',
                },
              },
            ],
          }
        : {}),
    };

    let orderedIds: string[] | null = null;
    if (query.sort === 'queue') {
      const scope =
        typeof where.buyerId === 'string'
          ? Prisma.sql`o."buyerId" = ${where.buyerId}::uuid`
          : typeof where.brandId === 'string'
            ? Prisma.sql`o."brandId" = ${where.brandId}::uuid`
            : null;
      if (!scope)
        throw new BadRequestException(
          'Custom-order list requires an account scope',
        );
      const filters = [scope];
      if (query.queueLane)
        filters.push(
          Prisma.sql`o."lane" = ${query.queueLane}::"CustomOrderLane"`,
        );
      if (query.status)
        filters.push(
          Prisma.sql`o."status" = ${query.status}::"CustomOrderStatus"`,
        );
      if (query.stage)
        filters.push(
          Prisma.sql`o."currentProgressStage" = ${query.stage}::"CustomOrderProgressStage"`,
        );
      if (query.cancelled !== undefined)
        filters.push(
          query.cancelled
            ? Prisma.sql`o."cancelledAt" IS NOT NULL`
            : Prisma.sql`o."cancelledAt" IS NULL`,
        );
      if (searchQuery)
        filters.push(
          Prisma.sql`(o."id"::text = ${searchQuery} OR position(lower(${searchQuery}) in lower(o."sourceTitleSnapshot")) > 0 OR position(lower(${searchQuery}) in lower(o."sourceBrandNameSnapshot")) > 0)`,
        );
      const rows = await this.prisma.$queryRaw<Array<{ id: string }>>(
        Prisma.sql`SELECT o."id" FROM "CustomOrder" o WHERE ${Prisma.join(filters, ' AND ')} ORDER BY CASE o."lane" WHEN 'UP_NEXT' THEN 0 WHEN 'PENDING' THEN 1 WHEN 'ACTIVE' THEN 2 WHEN 'IN_DELIVERY' THEN 3 WHEN 'TERMINAL' THEN 4 ELSE 5 END, o."queuePriority" DESC, o."queuePosition" ASC NULLS LAST, o."createdAt" ASC, o."id" ASC LIMIT ${take} OFFSET ${(page - 1) * take}`,
      );
      orderedIds = rows.map((row) => row.id);
    }
    const [items, total] = await this.prisma.$transaction([
      this.prisma.customOrder.findMany({
        where: orderedIds
          ? { AND: [finalWhere, { id: { in: orderedIds } }] }
          : finalWhere,
        orderBy: { createdAt: query.sort === 'oldest' ? 'asc' : 'desc' },
        ...(orderedIds ? {} : { skip: (page - 1) * take }),
        take,
      }),
      this.prisma.customOrder.count({ where: finalWhere }),
    ]);

    const orderedItems = orderedIds
      ? items.sort(
          (a, b) => orderedIds!.indexOf(a.id) - orderedIds!.indexOf(b.id),
        )
      : items;
    const hydratedItems = await this.hydrateListOrderSnapshots(orderedItems);
    const visibleItems = this.collapseVisibleDuplicateOrders(hydratedItems);
    const queuePresentations = this.queue
      ? await this.queue.present(visibleItems.map((item) => item.id))
      : {};

    return {
      statusCode: 200,
      message: 'Custom orders retrieved',
      data: {
        items: visibleItems.map((item) => ({
          ...this.mapListItem(item),
          queue: queuePresentations[item.id],
        })),
        page,
        limit: take,
        total,
      },
    };
  }

  /**
   * Public reuse hook: resolve the real content title/brand/media for orders
   * whose stored snapshot is the generic "Custom order configuration". Lets the
   * admin console show the same real titles ("Yello", "Eyi") the buyer/brand
   * surfaces already show, instead of the generic config name. Generic over the
   * row shape so a narrow admin `select` keeps its own type; the underlying
   * hydrator only reads/writes the source snapshot fields.
   */
  async hydrateAdminOrderSnapshots<
    T extends {
      sourceType: CustomOrderSourceType;
      sourceId: string;
      sourceTitleSnapshot: string | null;
      sourceBrandNameSnapshot: string | null;
      sourcePrimaryMediaUrlSnapshot: string | null;
    },
  >(items: T[]): Promise<T[]> {
    return this.hydrateListOrderSnapshots(
      items as unknown as Prisma.CustomOrderGetPayload<Prisma.CustomOrderDefaultArgs>[],
    ) as unknown as Promise<T[]>;
  }

  async hydrateAdminOrderSnapshot<
    T extends {
      sourceType: CustomOrderSourceType;
      sourceId: string;
      sourceTitleSnapshot: string | null;
      sourceBrandNameSnapshot: string | null;
      sourcePrimaryMediaUrlSnapshot: string | null;
    },
  >(order: T): Promise<T> {
    return this.hydrateSingleOrderSourceSnapshot(
      order as unknown as Prisma.CustomOrderGetPayload<Prisma.CustomOrderDefaultArgs>,
    ) as unknown as Promise<T>;
  }

  private async hydrateListOrderSnapshots(
    items: Prisma.CustomOrderGetPayload<Prisma.CustomOrderDefaultArgs>[],
  ): Promise<Prisma.CustomOrderGetPayload<Prisma.CustomOrderDefaultArgs>[]> {
    const productIdsNeedingMedia = Array.from(
      new Set(
        items
          .filter(
            (item) =>
              item.sourceType === CustomOrderSourceType.PRODUCT &&
              hasEphemeralMediaSignature(item.sourcePrimaryMediaUrlSnapshot),
          )
          .map((item) => item.sourceId),
      ),
    );
    const designIdsNeedingMedia = Array.from(
      new Set(
        items
          .filter(
            (item) =>
              item.sourceType === CustomOrderSourceType.DESIGN &&
              hasEphemeralMediaSignature(item.sourcePrimaryMediaUrlSnapshot),
          )
          .map((item) => item.sourceId),
      ),
    );

    const [products, designs] = await Promise.all([
      productIdsNeedingMedia.length
        ? this.prisma.product.findMany({
            where: { id: { in: productIdsNeedingMedia } },
            select: {
              id: true,
              name: true,
              thumbnail: true,
              images: true,
              brand: { select: { name: true } },
            },
          })
        : Promise.resolve([]),
      designIdsNeedingMedia.length
        ? this.prisma.collection.findMany({
            where: { id: { in: designIdsNeedingMedia } },
            select: {
              id: true,
              title: true,
              owner: { select: { brand: { select: { name: true } } } },
              coverMedia: {
                select: {
                  mediaType: true,
                  file: { select: { s3Url: true } },
                },
              },
              medias: {
                where: { mediaType: FileType.POST_IMAGE },
                take: 6,
                orderBy: { orderIndex: 'asc' },
                select: { file: { select: { s3Url: true } } },
              },
            },
          })
        : Promise.resolve([]),
    ]);

    const productById = new Map(
      products.map((product) => [
        product.id,
        {
          title: product.name,
          brandName: product.brand.name,
          mediaUrl: pickFirstRenderableMediaUrl([
            product.thumbnail,
            ...(Array.isArray(product.images) ? product.images : []),
          ]),
        },
      ]),
    );
    const designById = new Map(
      designs.map((design) => [
        design.id,
        {
          title: design.title ?? 'Untitled design',
          brandName: design.owner.brand?.name ?? null,
          mediaUrl: pickFirstRenderableMediaUrl([
            design.coverMedia?.mediaType === FileType.POST_IMAGE
              ? design.coverMedia?.file?.s3Url
              : null,
            ...design.medias.map((media) => media.file?.s3Url),
          ]),
        },
      ]),
    );

    const isGenericTitle = (title?: string | null) => {
      if (!title || !title.trim()) return true;
      const normalized = title.trim();
      return (
        normalized === 'Custom order configuration' ||
        normalized === 'costum order confirguration' ||
        normalized === 'Custom order item'
      );
    };

    return items.map((item) => {
      const needsFreshMedia = hasEphemeralMediaSignature(
        item.sourcePrimaryMediaUrlSnapshot,
      );
      const hasStableIdentitySnapshot =
        Boolean(item.sourceBrandNameSnapshot) &&
        !isGenericTitle(item.sourceTitleSnapshot) &&
        Boolean(item.sourcePrimaryMediaUrlSnapshot);
      if (!needsFreshMedia && hasStableIdentitySnapshot) {
        return item;
      }

      const source =
        item.sourceType === CustomOrderSourceType.PRODUCT
          ? productById.get(item.sourceId)
          : designById.get(item.sourceId);
      if (!source) {
        return item;
      }

      return {
        ...item,
        sourceTitleSnapshot: !isGenericTitle(item.sourceTitleSnapshot)
          ? item.sourceTitleSnapshot
          : source.title || 'Custom order',
        sourceBrandNameSnapshot:
          item.sourceBrandNameSnapshot || source.brandName,
        sourcePrimaryMediaUrlSnapshot: needsFreshMedia
          ? source.mediaUrl
          : item.sourcePrimaryMediaUrlSnapshot || source.mediaUrl,
      };
    });
  }

  private async hydrateSingleOrderSourceSnapshot(
    order: Prisma.CustomOrderGetPayload<Prisma.CustomOrderDefaultArgs>,
  ): Promise<Prisma.CustomOrderGetPayload<Prisma.CustomOrderDefaultArgs>> {
    const isGenericTitle = (title?: string | null) => {
      if (!title || !title.trim()) return true;
      const normalized = title.trim();
      return (
        normalized === 'Custom order configuration' ||
        normalized === 'costum order confirguration' ||
        normalized === 'Custom order item'
      );
    };
    const needsFreshMedia = hasEphemeralMediaSignature(
      order.sourcePrimaryMediaUrlSnapshot,
    );
    const hasStableIdentitySnapshot =
      Boolean(order.sourceBrandNameSnapshot) &&
      !isGenericTitle(order.sourceTitleSnapshot) &&
      Boolean(order.sourcePrimaryMediaUrlSnapshot);
    if (!needsFreshMedia && hasStableIdentitySnapshot) {
      return order;
    }

    const source = await this.resolveSourceSnapshot(
      order.sourceType,
      order.sourceId,
    );
    return {
      ...order,
      sourceTitleSnapshot: !isGenericTitle(order.sourceTitleSnapshot)
        ? order.sourceTitleSnapshot
        : source.title || 'Custom order',
      sourceBrandNameSnapshot:
        order.sourceBrandNameSnapshot || source.brandName,
      sourcePrimaryMediaUrlSnapshot: needsFreshMedia
        ? source.primaryMediaUrl
        : order.sourcePrimaryMediaUrlSnapshot || source.primaryMediaUrl,
    };
  }

  private collapseVisibleDuplicateOrders(
    items: Prisma.CustomOrderGetPayload<Prisma.CustomOrderDefaultArgs>[],
  ): Prisma.CustomOrderGetPayload<Prisma.CustomOrderDefaultArgs>[] {
    const preAcceptanceStatuses = new Set<CustomOrderStatus>([
      CustomOrderStatus.DRAFT,
      CustomOrderStatus.PENDING_PAYMENT,
      CustomOrderStatus.PENDING_BRAND_ACCEPTANCE,
    ]);
    const grouped = new Map<
      string,
      Prisma.CustomOrderGetPayload<Prisma.CustomOrderDefaultArgs>
    >();

    for (const item of items) {
      const shouldCollapse = preAcceptanceStatuses.has(item.status);
      const dedupeKey = shouldCollapse
        ? [
            item.buyerId,
            item.brandId,
            item.sourceType,
            item.sourceId,
            item.configurationId,
            item.rushSelected ? 'rush' : 'standard',
            stableStringify(item.measurementSnapshotJson),
            stableStringify(item.shippingAddressJson),
            stableStringify(item.contactInfoJson),
            stableStringify(item.buyerPriceSummaryJson),
          ].join('::')
        : item.id;

      const existing = grouped.get(dedupeKey);
      if (!existing) {
        grouped.set(dedupeKey, item);
        continue;
      }

      const existingScore =
        (existing.sourcePrimaryMediaUrlSnapshot ? 2 : 0) +
        (existing.updatedAt?.getTime() ?? existing.createdAt.getTime());
      const incomingScore =
        (item.sourcePrimaryMediaUrlSnapshot ? 2 : 0) +
        (item.updatedAt?.getTime() ?? item.createdAt.getTime());

      if (incomingScore > existingScore) {
        grouped.set(dedupeKey, item);
      }
    }

    return Array.from(grouped.values()).sort(
      (left, right) =>
        (right.updatedAt?.getTime() ?? right.createdAt.getTime()) -
        (left.updatedAt?.getTime() ?? left.createdAt.getTime()),
    );
  }

  private async requireBuyerOrder(userId: string, customOrderId: string) {
    const order = await this.prisma.customOrder.findFirst({
      where: { id: customOrderId, buyerId: userId },
      include: this.detailIncludes,
    });
    if (!order) {
      throw new NotFoundException('Custom order not found');
    }
    return order;
  }

  private async lockBuyerOrderForIssue(
    tx: Prisma.TransactionClient,
    userId: string,
    customOrderId: string,
  ) {
    await tx.$queryRaw`SELECT "id" FROM "CustomOrder" WHERE "id" = ${customOrderId}::uuid AND "buyerId" = ${userId}::uuid FOR UPDATE`;
    const current = await tx.customOrder.findFirst({
      where: { id: customOrderId, buyerId: userId },
      include: this.detailIncludes,
    });
    if (!current) throw new NotFoundException('Custom order not found');
    return current;
  }

  private async lockBrandOrderForExtension(
    tx: Prisma.TransactionClient,
    brandId: string,
    customOrderId: string,
  ) {
    await tx.$queryRaw`SELECT "id" FROM "CustomOrder" WHERE "id" = ${customOrderId}::uuid AND "brandId" = ${brandId}::uuid FOR UPDATE`;
    const current = await tx.customOrder.findFirst({
      where: { id: customOrderId, brandId },
      include: this.detailIncludes,
    });
    if (!current) throw new NotFoundException('Custom order not found');
    return current;
  }

  private async resolveBrand(ownerUserId: string) {
    const brand = await this.prisma.brand.findUnique({
      where: { ownerId: ownerUserId },
      select: { id: true },
    });
    if (!brand) {
      throw new NotFoundException('Brand profile not found');
    }
    return brand;
  }

  private async assertBrandOwnership(ownerUserId: string, brandId: string) {
    const brand = await this.resolveBrand(ownerUserId);
    if (brand.id !== brandId) {
      throw new ForbiddenException('Not authorized for this brand');
    }
  }

  private async getActiveConfiguration(
    configurationId: string,
    requestedVersionId?: string,
  ) {
    const configuration = await this.prisma.customOrderConfiguration.findUnique(
      {
        where: { id: configurationId },
        include: {
          brand: { select: { currency: true, verificationStatus: true } },
          rules: { orderBy: { priority: 'asc' } },
          versions: {
            where: requestedVersionId ? { id: requestedVersionId } : undefined,
            orderBy: { version: 'desc' },
            take: 1,
          },
        },
      },
    );

    if (!configuration || !configuration.isActive) {
      throw new NotFoundException('Custom order configuration not found');
    }
    const version = configuration.versions[0];
    if (!version) {
      throw new NotFoundException(
        'Custom order configuration version not found',
      );
    }

    const normalizedMeasurementContract =
      await this.normalizeLegacyMeasurementContract({
        brandId: configuration.brandId,
        sourceType: configuration.sourceType,
        sourceId: configuration.sourceId,
        requiredMeasurementKeys: configuration.requiredMeasurementKeys,
        requiredFreeformPointIds: configuration.requiredFreeformPointIds,
      });

    return {
      ...configuration,
      ...normalizedMeasurementContract,
      version,
    };
  }

  private async getConfigurationVersion(
    configurationId: string,
    versionId: string,
  ) {
    const configuration = await this.prisma.customOrderConfiguration.findUnique(
      {
        where: { id: configurationId },
        include: {
          brand: { select: { currency: true, verificationStatus: true } },
          rules: { orderBy: { priority: 'asc' } },
          versions: { where: { id: versionId }, take: 1 },
        },
      },
    );
    if (!configuration || configuration.versions.length === 0) {
      throw new NotFoundException(
        'Custom order configuration version not found',
      );
    }

    const version = configuration.versions[0];
    const snapshot = version.snapshotJson as Record<string, any>;
    const normalizedMeasurementContract =
      await this.normalizeLegacyMeasurementContract({
        brandId: configuration.brandId,
        sourceType: configuration.sourceType,
        sourceId: configuration.sourceId,
        requiredMeasurementKeys: Array.isArray(snapshot.requiredMeasurementKeys)
          ? snapshot.requiredMeasurementKeys
          : [],
        requiredFreeformPointIds: Array.isArray(
          snapshot.requiredFreeformPointIds,
        )
          ? snapshot.requiredFreeformPointIds
          : [],
      });
    const normalizedSnapshot: Record<string, any> = {
      ...snapshot,
      ...normalizedMeasurementContract,
    };

    return {
      configuration,
      version,
      snapshot: normalizedSnapshot,
    };
  }

  private conditionsFromSnapshot(conditions: unknown) {
    if (!Array.isArray(conditions)) {
      return {};
    }
    return conditions.reduce<Record<string, unknown>>((accumulator, entry) => {
      const condition = entry as Record<string, unknown>;
      accumulator[String(condition.key)] = {
        min: condition.min,
        max: condition.max,
      };
      return accumulator;
    }, {});
  }

  private buildCheckoutIntentRequestSnapshot(
    measurementValues: Record<string, number>,
    rushSelected: boolean | undefined,
    shippingAddress: Record<string, unknown> | null | undefined,
    matchedFabricRuleId: string | null,
    chartLock?: CustomOrderRequestSnapshot['chartLock'],
    queueJumpSelected = false,
  ): CustomOrderRequestSnapshot {
    return {
      queueJumpSelected,
      measurementValues,
      rushSelected: Boolean(rushSelected),
      shippingAddress: shippingAddress ?? null,
      matchedFabricRuleId,
      chartLock: chartLock ?? {
        pricingChartFamily: DEFAULT_PRICING_CHART_FAMILY,
        displayChartFamily: DEFAULT_DISPLAY_CHART_FAMILY,
        resolverPolicy: DEFAULT_RESOLVER_POLICY,
        chartVersionId: this.currentChartVersionId(),
        computedSize: null,
        noDirectMatch: false,
        conversionGuidance: null,
        quoteStatus: 'AUTO_PRICED',
      },
    };
  }

  private asSnapshotObject(value: Prisma.JsonValue | null | undefined) {
    return value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  }

  private async assertOrderPredecessor(
    buyerId: string,
    id: string,
    source: { brandId: string; sourceId: string; sourceType: string },
  ) {
    const previous = await this.prisma.customOrder.findFirst({
      where: {
        id,
        buyerId,
        brandId: source.brandId,
        sourceId: source.sourceId,
        sourceType: source.sourceType as CustomOrderSourceType,
        cancelledAt: { not: null },
      },
      select: { id: true },
    });
    if (!previous)
      throw new NotFoundException('Cancelled source order not found');
  }

  private extractCheckoutIntentSubmissionMeta(
    snapshot: Prisma.JsonValue,
  ): CustomOrderSubmissionMeta {
    const value = this.asSnapshotObject(snapshot);
    const contactInfo =
      value.contactInfo &&
      typeof value.contactInfo === 'object' &&
      !Array.isArray(value.contactInfo)
        ? (value.contactInfo as Record<string, unknown>)
        : null;

    return {
      previousOrderId:
        typeof value.previousOrderId === 'string'
          ? value.previousOrderId
          : null,
      contactInfo,
      customerName:
        typeof value.customerName === 'string' ? value.customerName : null,
      submissionIdempotencyKey:
        typeof value.submissionIdempotencyKey === 'string'
          ? value.submissionIdempotencyKey
          : null,
      submittedAt:
        typeof value.submittedAt === 'string' ? value.submittedAt : null,
      noDirectMatchAcknowledged: Boolean(value.noDirectMatchAcknowledged),
    };
  }

  private buildCheckoutIntentSubmissionSnapshot(
    baseSnapshot: CustomOrderRequestSnapshot,
    submission: {
      previousOrderId?: string | null;
      contactInfo: Record<string, unknown>;
      customerName: string;
      idempotencyKey: string;
      noDirectMatchAcknowledged?: boolean;
    },
  ) {
    return {
      ...baseSnapshot,
      previousOrderId: submission.previousOrderId ?? null,
      contactInfo: submission.contactInfo,
      customerName: submission.customerName,
      submissionIdempotencyKey: submission.idempotencyKey,
      submittedAt: new Date().toISOString(),
      noDirectMatchAcknowledged: Boolean(submission.noDirectMatchAcknowledged),
    };
  }

  private normalizeCheckoutIntentRequestSnapshot(
    snapshot: Prisma.JsonValue,
  ): CustomOrderRequestSnapshot {
    const value =
      snapshot && typeof snapshot === 'object' && !Array.isArray(snapshot)
        ? (snapshot as Record<string, unknown>)
        : {};

    return this.buildCheckoutIntentRequestSnapshot(
      (value.measurementValues as Record<string, number>) ?? {},
      Boolean(value.rushSelected),
      (value.shippingAddress as Record<string, unknown> | null | undefined) ??
        null,
      typeof value.matchedFabricRuleId === 'string'
        ? value.matchedFabricRuleId
        : null,
      this.normalizeChartLock(value.chartLock),
      Boolean(value.queueJumpSelected),
    );
  }

  private normalizeChartLock(
    raw: unknown,
  ): CustomOrderRequestSnapshot['chartLock'] {
    const lock =
      raw && typeof raw === 'object' && !Array.isArray(raw)
        ? (raw as Record<string, unknown>)
        : {};
    const pricingChartFamily = this.normalizeChartFamily(
      lock.pricingChartFamily,
    );
    const displayChartFamily = this.normalizeChartFamily(
      lock.displayChartFamily,
    );
    const resolverPolicy = this.normalizeResolverPolicy(lock.resolverPolicy);

    return {
      pricingChartFamily,
      displayChartFamily,
      resolverPolicy,
      chartVersionId:
        typeof lock.chartVersionId === 'string' &&
        lock.chartVersionId.trim().length > 0
          ? lock.chartVersionId
          : this.currentChartVersionId(),
      computedSize:
        typeof lock.computedSize === 'string' ? lock.computedSize : null,
      noDirectMatch: Boolean(lock.noDirectMatch),
      conversionGuidance:
        typeof lock.conversionGuidance === 'string'
          ? lock.conversionGuidance
          : null,
      quoteStatus:
        lock.quoteStatus === 'MANUAL_QUOTE_REQUIRED'
          ? 'MANUAL_QUOTE_REQUIRED'
          : 'AUTO_PRICED',
    };
  }

  private generateCheckoutResumeToken(): string {
    return randomUUID();
  }

  private buildCheckoutResumeUrl(token: string): string {
    const baseUrl = resolveWebAppBaseUrl();
    return `${baseUrl}/custom-orders/resume/${encodeURIComponent(token)}`;
  }

  private mapCheckoutSession(session: {
    id: string;
    status: string;
    checkoutIntentId: string;
    customOrderId: string | null;
    submittedAt: Date;
    paymentInitiatedAt: Date | null;
    paidConfirmedAt: Date | null;
    abandonedAt: Date | null;
    lastAttemptReference: string | null;
    lastAttemptStatus: string | null;
    attemptsCount: number;
    resumeToken: string;
    resumePath: string | null;
    uiStateJson: Prisma.JsonValue | null;
  }) {
    return {
      id: session.id,
      status: session.status,
      checkoutIntentId: session.checkoutIntentId,
      customOrderId: session.customOrderId,
      submittedAt: session.submittedAt.toISOString(),
      paymentInitiatedAt: session.paymentInitiatedAt?.toISOString() ?? null,
      paidConfirmedAt: session.paidConfirmedAt?.toISOString() ?? null,
      abandonedAt: session.abandonedAt?.toISOString() ?? null,
      lastAttemptReference: session.lastAttemptReference,
      lastAttemptStatus: session.lastAttemptStatus,
      attemptsCount: session.attemptsCount,
      resumeUrl: this.buildCheckoutResumeUrl(session.resumeToken),
      resumePath: session.resumePath,
      uiState: session.uiStateJson ?? null,
    };
  }

  private async loadCheckoutBagSourceSnapshots(
    configurations: Array<{
      sourceType: CustomOrderSourceType;
      sourceId: string;
    }>,
  ): Promise<
    Map<
      string,
      {
        title: string;
        primaryMediaUrl: string | null;
        brandName: string | null;
      }
    >
  > {
    const sources = [
      ...new Map(
        configurations.map((entry) => [
          `${entry.sourceType}:${entry.sourceId}`,
          entry,
        ]),
      ).values(),
    ];
    const snapshots = new Map<
      string,
      {
        title: string;
        primaryMediaUrl: string | null;
        brandName: string | null;
      }
    >();
    for (let offset = 0; offset < sources.length; offset += 500) {
      const batch = sources.slice(offset, offset + 500);
      const rows = await this.prisma.$queryRaw<
        Array<{
          sourceType: string;
          sourceId: string;
          title: string | null;
          mediaCandidates: Array<string | null>;
          brandName: string | null;
        }>
      >(Prisma.sql`
        SELECT source.type AS "sourceType", source.id AS "sourceId",
          CASE WHEN source.type = 'PRODUCT' THEN product.name ELSE COALESCE(design.title, 'Untitled design') END AS title,
          CASE WHEN source.type = 'PRODUCT' THEN ARRAY[product.thumbnail] || product.images
            ELSE ARRAY[CASE WHEN cover."mediaType" = 'POST_IMAGE' THEN cover_file."s3Url" END]
              || COALESCE(angles.urls, ARRAY[]::text[]) END AS "mediaCandidates",
          CASE WHEN source.type = 'PRODUCT' THEN product_brand.name ELSE design_brand.name END AS "brandName"
        FROM unnest(${batch.map((row) => row.sourceType)}::text[], ${batch.map((row) => row.sourceId)}::uuid[]) AS source(type, id)
        LEFT JOIN "Product" product ON source.type = 'PRODUCT' AND product."_id" = source.id
        LEFT JOIN "Brand" product_brand ON product_brand."_id" = product."brandId"
        LEFT JOIN "Collection" design ON source.type = 'DESIGN' AND design."_id" = source.id AND design.domain = 'DESIGN'
        LEFT JOIN "Brand" design_brand ON design_brand."ownerId" = design."ownerId"
        LEFT JOIN "CollectionMedia" cover ON cover."_id" = design."coverMediaId"
        LEFT JOIN "FileUpload" cover_file ON cover_file."_id" = cover."fileUploadId"
        LEFT JOIN LATERAL (
          SELECT array_agg(angle.url ORDER BY angle.position, angle.id) AS urls FROM (
            SELECT file."s3Url" AS url, media."orderIndex" AS position, media."_id" AS id
            FROM "CollectionMedia" media LEFT JOIN "FileUpload" file ON file."_id" = media."fileUploadId"
            WHERE media."collectionId" = design."_id" AND media."mediaType" = 'POST_IMAGE'
            ORDER BY media."orderIndex", media."_id" LIMIT 6
          ) angle
        ) angles ON TRUE
        WHERE product."_id" IS NOT NULL OR design."_id" IS NOT NULL
      `);
      for (const row of rows)
        snapshots.set(`${row.sourceType}:${row.sourceId}`, {
          title: row.title || '',
          primaryMediaUrl: pickFirstRenderableMediaUrl(row.mediaCandidates),
          brandName: row.brandName,
        });
    }
    return snapshots;
  }

  private async mapCheckoutBagLine(
    session: {
      id: string;
      status: string;
      checkoutIntentId: string;
      customOrderId: string | null;
      submittedAt: Date;
      updatedAt: Date;
      lastAttemptReference: string | null;
      lastAttemptStatus: string | null;
      attemptsCount: number;
      resumePath: string | null;
      checkoutIntent: {
        id: string;
        configurationId: string;
        configurationVersionId: string;
        currency: string;
        requestSnapshotJson: Prisma.JsonValue;
        buyerPriceSummaryJson: Prisma.JsonValue;
        expiresAt: Date;
        consumedAt: Date | null;
      };
    },
    configurationById: Map<
      string,
      {
        id: string;
        sourceType: CustomOrderSourceType;
        sourceId: string;
        title: string;
      }
    >,
    sourceSnapshots?: Map<
      string,
      {
        title: string;
        primaryMediaUrl: string | null;
        brandName: string | null;
      }
    >,
  ): Promise<CheckoutBagLine | null> {
    const configuration = configurationById.get(
      session.checkoutIntent.configurationId,
    );
    if (!configuration) {
      return null;
    }

    let sourceTitle = configuration.title || 'Custom order item';
    let sourcePrimaryMediaUrl: string | null = null;
    let sourceBrandName: string | null = null;
    try {
      const sourceSnapshot = sourceSnapshots
        ? sourceSnapshots.get(
            `${configuration.sourceType}:${configuration.sourceId}`,
          )
        : await this.resolveSourceSnapshot(
            configuration.sourceType,
            configuration.sourceId,
          );
      if (sourceSnapshot) {
        sourceTitle = sourceSnapshot.title || sourceTitle;
        sourcePrimaryMediaUrl = sourceSnapshot.primaryMediaUrl;
        sourceBrandName = sourceSnapshot.brandName;
      }
    } catch {
      // Preserve bag lines even when source records are no longer available.
    }

    const requestSnapshot = this.normalizeCheckoutIntentRequestSnapshot(
      session.checkoutIntent.requestSnapshotJson,
    );
    const rawSummary =
      session.checkoutIntent.buyerPriceSummaryJson &&
      typeof session.checkoutIntent.buyerPriceSummaryJson === 'object' &&
      !Array.isArray(session.checkoutIntent.buyerPriceSummaryJson)
        ? (session.checkoutIntent.buyerPriceSummaryJson as Record<
            string,
            unknown
          >)
        : {};
    const nowMs = Date.now();
    const expiresAtMs = session.checkoutIntent.expiresAt.getTime();
    const isPriceLockExpired = expiresAtMs <= nowMs;

    const subtotal = Number(rawSummary.subtotal ?? rawSummary.outfitTotal ?? 0);
    const shippingFee = Number(
      rawSummary.shippingFee ?? rawSummary.delivery ?? 0,
    );
    const rushFee = Number(rawSummary.rushFee ?? rawSummary.rush ?? 0);
    const grandTotal = Number(rawSummary.grandTotal ?? 0);
    const fabricCharge = Number(rawSummary.fabricCharge ?? 0);

    return {
      sessionId: session.id,
      status: session.status,
      checkoutIntentId: session.checkoutIntent.id,
      customOrderId: session.customOrderId,
      sourceType: configuration.sourceType,
      sourceId: configuration.sourceId,
      sourceTitle,
      sourcePrimaryMediaUrl,
      sourceBrandName,
      configurationId: session.checkoutIntent.configurationId,
      configurationVersionId: session.checkoutIntent.configurationVersionId,
      quoteStatus: requestSnapshot.chartLock.quoteStatus,
      pricingChartFamily: requestSnapshot.chartLock.pricingChartFamily,
      displayChartFamily: requestSnapshot.chartLock.displayChartFamily,
      rushSelected: requestSnapshot.rushSelected,
      measurementCount: Object.keys(requestSnapshot.measurementValues).length,
      buyerPriceSummary: {
        queueJumpFee: Number(rawSummary.queueJumpFee ?? 0),
        vatAmount: Number(rawSummary.vatAmount ?? rawSummary.vat ?? 0),
        fabricCharge: Number.isFinite(fabricCharge) ? fabricCharge : 0,
        subtotal: Number.isFinite(subtotal) ? subtotal : 0,
        shippingFee: Number.isFinite(shippingFee) ? shippingFee : 0,
        rushFee: Number.isFinite(rushFee) ? rushFee : 0,
        grandTotal: Number.isFinite(grandTotal) ? grandTotal : 0,
        currency: session.checkoutIntent.currency,
      },
      priceLockExpiresAt: session.checkoutIntent.expiresAt.toISOString(),
      isPriceLockExpired,
      canRelockPrice: isPriceLockExpired,
      canProceedToPayment:
        !isPriceLockExpired &&
        !session.checkoutIntent.consumedAt &&
        requestSnapshot.chartLock.quoteStatus !== 'MANUAL_QUOTE_REQUIRED',
      lastAttemptReference: session.lastAttemptReference,
      lastAttemptStatus: session.lastAttemptStatus,
      attemptsCount: session.attemptsCount,
      submittedAt: session.submittedAt.toISOString(),
      updatedAt: session.updatedAt.toISOString(),
      resumePath: session.resumePath,
    };
  }

  private normalizeChartFamily(value: unknown): CustomOrderChartFamily {
    const v = typeof value === 'string' ? value.toUpperCase() : '';
    if (
      v === 'UK' ||
      v === 'US' ||
      v === 'NIGERIA' ||
      v === 'ASIA' ||
      v === 'HYBRID_UK_NIGERIA' ||
      v === 'HYBRID_US_NIGERIA'
    ) {
      return v;
    }
    return DEFAULT_PRICING_CHART_FAMILY;
  }

  private normalizeResolverPolicy(value: unknown): CustomOrderResolverPolicy {
    const v = typeof value === 'string' ? value.toUpperCase() : '';
    if (
      v === 'PRIMARY_ONLY' ||
      v === 'MAX_OF_BOTH' ||
      v === 'WEIGHTED_AVERAGE_TO_NEAREST_BAND'
    ) {
      return v;
    }
    return DEFAULT_RESOLVER_POLICY;
  }

  private currentChartVersionId() {
    return `chart-pack-v2-${new Date().getUTCFullYear()}Q1`;
  }

  private validateAndNormalizeIssueEvidence(
    evidenceJson: Record<string, unknown> | undefined,
  ): Record<string, unknown> {
    const normalized =
      evidenceJson &&
      typeof evidenceJson === 'object' &&
      !Array.isArray(evidenceJson)
        ? { ...evidenceJson }
        : {};

    const photos = Array.isArray(normalized.photos)
      ? normalized.photos.filter(
          (entry) => typeof entry === 'string' && entry.trim().length > 0,
        )
      : [];
    if (photos.length === 0) {
      throw new BadRequestException(
        'Dispute evidence must include at least one photo',
      );
    }

    const files = Array.isArray(normalized.files)
      ? normalized.files.filter((entry) => entry && typeof entry === 'object')
      : [];

    return {
      ...normalized,
      photos,
      files,
    };
  }

  private buildDisputeIntakeQuestions(issueType: CustomOrderIssueType): Array<{
    key: string;
    question: string;
    required: boolean;
  }> {
    const base = [
      {
        key: 'summary',
        question: 'Briefly describe what went wrong with this custom order.',
        required: true,
      },
      {
        key: 'impact',
        question: 'How is this issue affecting delivery, fit, or usability?',
        required: true,
      },
      {
        key: 'preferred_resolution',
        question:
          'What outcome are you requesting (refund, remake, adjustment, or other)?',
        required: true,
      },
    ];

    const issueSpecific: Record<
      CustomOrderIssueType,
      Array<{ key: string; question: string; required: boolean }>
    > = {
      WRONG_ITEM: [
        {
          key: 'received_item_description',
          question: 'What item did you receive instead?',
          required: true,
        },
      ],
      MATERIAL_DEFECT: [
        {
          key: 'defect_location',
          question: 'Where is the material defect located?',
          required: true,
        },
      ],
      MEASUREMENT_NON_COMPLIANCE: [
        {
          key: 'fit_problem_area',
          question: 'Which fit areas are incorrect?',
          required: true,
        },
      ],
      UNFINISHED_WORK: [
        {
          key: 'unfinished_parts',
          question: 'Which parts of the outfit are unfinished?',
          required: true,
        },
      ],
      NON_DELIVERY: [
        {
          key: 'last_delivery_update',
          question: 'What was the last delivery update you received?',
          required: true,
        },
      ],
      UNREASONABLE_DELAY: [
        {
          key: 'delay_duration',
          question: 'How long has the delay lasted so far?',
          required: true,
        },
      ],
      OTHER: [
        {
          key: 'other_details',
          question: 'Provide details for this issue type.',
          required: true,
        },
      ],
    };

    return [...base, ...issueSpecific[issueType]];
  }

  private resolveAdditionalYardsFromProfile(
    profile: {
      averageBaseYards?: number;
      sizeExtraYards: Array<{ sizeLabel: string; extraYards: number }>;
    } | null,
    computedSize?: string | null,
  ) {
    if (!computedSize) {
      return 0;
    }

    if (
      !profile ||
      !Array.isArray(profile.sizeExtraYards) ||
      profile.sizeExtraYards.length === 0
    ) {
      return 0;
    }

    const normalize = (value: string) =>
      value.toUpperCase().replace(/[^A-Z0-9]/g, '');
    const target = normalize(computedSize);
    const compactTarget = normalize(
      computedSize.replace(/^(UK|US|NG|NIGERIA|ASIA)\s*/i, ''),
    );

    const matched = profile.sizeExtraYards.find((row) => {
      const normalizedLabel = normalize(String(row?.sizeLabel ?? ''));
      return normalizedLabel === target || normalizedLabel === compactTarget;
    });

    return matched ? Number(matched.extraYards) || 0 : 0;
  }

  private parseConfigurationYardProfile(notes: string | null | undefined): {
    averageBaseYards?: number;
    sizeExtraYards: Array<{ sizeLabel: string; extraYards: number }>;
  } | null {
    const raw = String(notes ?? '');
    const prefix = 'YARD_PROFILE:';
    if (!raw.startsWith(prefix)) {
      return null;
    }

    const jsonLine = raw.slice(prefix.length).split('\n')[0]?.trim();
    if (!jsonLine) {
      return null;
    }

    try {
      const parsed = JSON.parse(jsonLine) as {
        averageBaseYards?: unknown;
        sizeExtraYards?: Array<{ sizeLabel?: unknown; extraYards?: unknown }>;
      };
      return {
        averageBaseYards:
          typeof parsed.averageBaseYards === 'number' &&
          Number.isFinite(parsed.averageBaseYards)
            ? parsed.averageBaseYards
            : undefined,
        sizeExtraYards: Array.isArray(parsed.sizeExtraYards)
          ? parsed.sizeExtraYards
              .map((row) => ({
                sizeLabel: String(row?.sizeLabel ?? '').trim(),
                extraYards: Number(row?.extraYards),
              }))
              .filter(
                (row) =>
                  row.sizeLabel.length > 0 &&
                  Number.isFinite(row.extraYards) &&
                  row.extraYards >= 0,
              )
          : [],
      };
    } catch {
      return null;
    }
  }

  private resolveChartEvaluation(input: {
    measurementValues: Record<string, number>;
    pricingChartFamily: CustomOrderChartFamily;
    displayChartFamily: CustomOrderChartFamily;
    resolverPolicy: CustomOrderResolverPolicy;
  }) {
    const required = ['BUST', 'WAIST', 'HIPS'];
    const indexed = Object.entries(input.measurementValues).reduce<
      Record<string, number>
    >((acc, [k, v]) => {
      acc[k.toUpperCase()] = Number(v);
      return acc;
    }, {});

    for (const key of required) {
      const direct = indexed[key];
      const women = indexed[`WOMEN_${key}`];
      const men =
        key === 'BUST'
          ? indexed.MEN_CHEST
          : key === 'HIPS'
            ? indexed.MEN_HIP
            : indexed[`MEN_${key}`];
      const value = Number.isFinite(direct)
        ? direct
        : Number.isFinite(women)
          ? women
          : men;
      if (!Number.isFinite(value) || value <= 0) {
        return {
          manualQuoteRequired: false,
          quoteStatus: 'AUTO_PRICED' as const,
          pricingChartFamily: input.pricingChartFamily,
          displayChartFamily: input.displayChartFamily,
          resolverPolicy: input.resolverPolicy,
          chartVersionId: this.currentChartVersionId(),
          computedSize: null,
          noDirectMatch: false,
          conversionGuidance:
            'Add bust/chest, waist, and hip measurements to compute a live size recommendation.',
        };
      }
      indexed[key] = value;
    }

    const computeFromFamily = (
      family: Exclude<
        CustomOrderChartFamily,
        'HYBRID_UK_NIGERIA' | 'HYBRID_US_NIGERIA'
      >,
    ): ComputedChartCandidate => {
      const bands = CHART_BANDS[family];
      const exact = bands.findIndex((band, idx) => {
        const inBust =
          indexed.BUST >= band.bustMin &&
          (idx === bands.length - 1
            ? indexed.BUST <= band.bustMax
            : indexed.BUST < band.bustMax);
        const inWaist =
          indexed.WAIST >= band.waistMin &&
          (idx === bands.length - 1
            ? indexed.WAIST <= band.waistMax
            : indexed.WAIST < band.waistMax);
        const inHips =
          indexed.HIPS >= band.hipsMin &&
          (idx === bands.length - 1
            ? indexed.HIPS <= band.hipsMax
            : indexed.HIPS < band.hipsMax);
        return inBust && inWaist && inHips;
      });

      if (exact >= 0) {
        return {
          family,
          label: bands[exact].label,
          bandIndex: exact,
          noDirectMatch: false,
        };
      }

      const nearest = bands.reduce(
        (best, band, idx) => {
          const midpoint =
            (band.bustMin +
              band.bustMax +
              band.waistMin +
              band.waistMax +
              band.hipsMin +
              band.hipsMax) /
            6;
          const delta = Math.abs(
            midpoint - (indexed.BUST + indexed.WAIST + indexed.HIPS) / 3,
          );
          if (delta < best.delta) {
            return { delta, idx, label: band.label };
          }
          return best;
        },
        { delta: Number.MAX_SAFE_INTEGER, idx: 0, label: bands[0].label },
      );

      return {
        family,
        label: nearest.label,
        bandIndex: nearest.idx,
        noDirectMatch: true,
        nearestLabel: nearest.label,
      };
    };

    const uk = computeFromFamily('UK');
    const ng = computeFromFamily('NIGERIA');
    const byFamily: Record<
      Exclude<
        CustomOrderChartFamily,
        'HYBRID_UK_NIGERIA' | 'HYBRID_US_NIGERIA'
      >,
      ComputedChartCandidate
    > = {
      UK: uk,
      NIGERIA: ng,
      US: computeFromFamily('US'),
      ASIA: computeFromFamily('ASIA'),
    };

    let chosen: ComputedChartCandidate;
    if (input.pricingChartFamily === 'HYBRID_UK_NIGERIA') {
      if (input.resolverPolicy === 'PRIMARY_ONLY') {
        chosen = uk;
      } else if (input.resolverPolicy === 'WEIGHTED_AVERAGE_TO_NEAREST_BAND') {
        const weighted = Math.round(uk.bandIndex * 0.6 + ng.bandIndex * 0.4);
        chosen =
          uk.bandIndex >= ng.bandIndex
            ? { ...uk, bandIndex: Math.max(weighted, uk.bandIndex) }
            : { ...ng, bandIndex: Math.max(weighted, ng.bandIndex) };
      } else {
        chosen = uk.bandIndex >= ng.bandIndex ? uk : ng;
      }
    } else if (input.pricingChartFamily === 'HYBRID_US_NIGERIA') {
      const us = byFamily.US;
      if (input.resolverPolicy === 'PRIMARY_ONLY') {
        chosen = us;
      } else if (input.resolverPolicy === 'WEIGHTED_AVERAGE_TO_NEAREST_BAND') {
        const weighted = Math.round(us.bandIndex * 0.6 + ng.bandIndex * 0.4);
        chosen =
          us.bandIndex >= ng.bandIndex
            ? { ...us, bandIndex: Math.max(weighted, us.bandIndex) }
            : { ...ng, bandIndex: Math.max(weighted, ng.bandIndex) };
      } else {
        chosen = us.bandIndex >= ng.bandIndex ? us : ng;
      }
    } else {
      chosen =
        byFamily[
          input.pricingChartFamily as Exclude<
            CustomOrderChartFamily,
            'HYBRID_UK_NIGERIA' | 'HYBRID_US_NIGERIA'
          >
        ];
    }

    const displayCandidate =
      input.displayChartFamily === 'HYBRID_UK_NIGERIA' ||
      input.displayChartFamily === 'HYBRID_US_NIGERIA'
        ? chosen
        : byFamily[
            input.displayChartFamily as Exclude<
              CustomOrderChartFamily,
              'HYBRID_UK_NIGERIA' | 'HYBRID_US_NIGERIA'
            >
          ];

    return {
      manualQuoteRequired: false,
      quoteStatus: 'AUTO_PRICED' as const,
      pricingChartFamily: input.pricingChartFamily,
      displayChartFamily: input.displayChartFamily,
      resolverPolicy: input.resolverPolicy,
      chartVersionId: this.currentChartVersionId(),
      computedSize: chosen.label,
      noDirectMatch: chosen.noDirectMatch || displayCandidate.noDirectMatch,
      conversionGuidance:
        chosen.noDirectMatch || displayCandidate.noDirectMatch
          ? `Nearest mapped band: ${displayCandidate.nearestLabel ?? displayCandidate.label}`
          : null,
    };
  }

  private inferMeasurementGenderFromKeys(
    keys: string[],
  ): 'MEN' | 'WOMEN' | null {
    for (const key of keys) {
      if (typeof key !== 'string') continue;
      if (key.startsWith('MEN_')) return 'MEN';
      if (key.startsWith('WOMEN_')) return 'WOMEN';
    }
    return null;
  }

  private async resolveBaselineMeasurementKeys(gender: 'MEN' | 'WOMEN' | null) {
    const effectiveGender = gender ?? 'WOMEN';
    const orderedKeys = BASELINE_KEY_CANDIDATES[effectiveGender];

    const points = await this.prisma.measurementPoint.findMany({
      where: {
        key: { in: orderedKeys },
        source: 'SYSTEM',
        status: 'APPROVED_GLOBAL',
        isActive: true,
        OR: [
          { gender: effectiveGender as Gender },
          { gender: 'UNISEX' },
          { gender: null },
        ],
      },
      select: { key: true },
    });

    const byKey = new Set(points.map((point) => point.key));
    // Enforce baseline requirements even if seeded registry rows are not present in an environment.
    return orderedKeys.filter((key) => byKey.size === 0 || byKey.has(key));
  }

  private async resolveRequiredMeasurementKeys(
    requiredMeasurementKeys: string[],
    requiredFreeformPointIds: string[],
  ) {
    if (!requiredFreeformPointIds.length) {
      return Array.from(new Set(requiredMeasurementKeys));
    }

    const points = await this.prisma.measurementPoint.findMany({
      where: { id: { in: requiredFreeformPointIds } },
      select: { key: true },
    });

    return Array.from(
      new Set([
        ...requiredMeasurementKeys,
        ...points.map((point) => point.key),
      ]),
    );
  }

  private normalizeMeasurementKeyList(keys: string[] | null | undefined) {
    return normalizeMeasurementKeyArray(keys);
  }

  private normalizeIdList(ids: string[] | null | undefined) {
    return normalizeIdArray(ids);
  }

  private async normalizeLegacyMeasurementContract(input: {
    brandId: string;
    sourceType: CustomOrderSourceType;
    sourceId: string;
    requiredMeasurementKeys: string[];
    requiredFreeformPointIds: string[];
  }) {
    const normalizedKeys = this.normalizeMeasurementKeyList(
      input.requiredMeasurementKeys,
    );
    const normalizedFreeformPointIds = this.normalizeIdList(
      input.requiredFreeformPointIds,
    );

    if (normalizedKeys.length === 0) {
      return {
        requiredMeasurementKeys: normalizedKeys,
        requiredFreeformPointIds: normalizedFreeformPointIds,
      };
    }

    const sourceContract = await this.loadSourceMeasurementContract(
      input.sourceType,
      input.sourceId,
    );
    const sourceMeasurementKeys = this.normalizeMeasurementKeyList(
      sourceContract.customMeasurementKeys,
    );
    const sourceGenderHint = resolveSourceMeasurementGender({
      sourceType: input.sourceType,
      categoryTypeSlug: sourceContract.categoryTypeSlug,
      collectionType: sourceContract.collectionType,
      customGender: sourceContract.customGender ?? null,
    });

    const sourceProvidesASmallerSubset =
      sourceMeasurementKeys.length > 0 &&
      sourceMeasurementKeys.length < normalizedKeys.length &&
      sourceMeasurementKeys.every((key) => normalizedKeys.includes(key));

    if (sourceProvidesASmallerSubset) {
      return {
        requiredMeasurementKeys: sourceMeasurementKeys,
        requiredFreeformPointIds: normalizedFreeformPointIds,
      };
    }

    const registryKeys = await this.loadMeasurementPoolKeys(
      input.brandId,
      sourceGenderHint ?? sourceContract.customGender ?? null,
    );
    const LEGACY_REGISTRY_WIDTH_THRESHOLD = 8;
    const looksLikeRegistryWideLegacySelection =
      registryKeys.length >= LEGACY_REGISTRY_WIDTH_THRESHOLD &&
      registryKeys.every((key) => normalizedKeys.includes(key));
    const sourceLooksLikeRegistryWideLegacySelection =
      registryKeys.length >= LEGACY_REGISTRY_WIDTH_THRESHOLD &&
      registryKeys.every((key) => sourceMeasurementKeys.includes(key));
    const templateMeasurementKeys = resolveGarmentMeasurementTemplate(
      {
        sourceType: input.sourceType,
        categoryTypeSlug: sourceContract.categoryTypeSlug,
        collectionType: sourceContract.collectionType,
        customGender: sourceContract.customGender ?? null,
      },
      registryKeys,
    );
    const configurationContainsOppositeGenderKeys =
      sourceGenderHint != null &&
      measurementKeysContainOppositeGender(normalizedKeys, sourceGenderHint);
    const sourceContainsOppositeGenderKeys =
      sourceGenderHint != null &&
      measurementKeysContainOppositeGender(
        sourceMeasurementKeys,
        sourceGenderHint,
      );

    if (
      templateMeasurementKeys.length > 0 &&
      templateMeasurementKeys.length < normalizedKeys.length &&
      (looksLikeRegistryWideLegacySelection ||
        sourceLooksLikeRegistryWideLegacySelection ||
        configurationContainsOppositeGenderKeys ||
        sourceContainsOppositeGenderKeys)
    ) {
      return {
        requiredMeasurementKeys: templateMeasurementKeys,
        requiredFreeformPointIds: normalizedFreeformPointIds,
      };
    }

    return {
      requiredMeasurementKeys: normalizedKeys,
      requiredFreeformPointIds: normalizedFreeformPointIds,
    };
  }

  private async resolveCustomOrderDuplicateContext(
    buyerId: string,
    source: {
      sourceType: CustomOrderSourceType;
      sourceId: string;
    },
    currentCheckoutIntentId?: string | null,
    currentCheckoutSessionId?: string | null,
  ) {
    if (!source.sourceType || !source.sourceId) {
      return {
        existingBagLine: null,
        hasDuplicateEvidence: false,
        duplicateState: this.bagValidationService.classifyDuplicateState({
          completedPolicy: 'ALLOW_REPEAT',
        }),
      };
    }

    const sourceConfigIds = (
      await this.prisma.customOrderConfiguration.findMany({
        where: {
          sourceType: source.sourceType,
          sourceId: source.sourceId,
        },
        select: { id: true },
      })
    ).map((item) => item.id);

    if (sourceConfigIds.length === 0) {
      return {
        existingBagLine: null,
        hasDuplicateEvidence: false,
        duplicateState: this.bagValidationService.classifyDuplicateState({
          completedPolicy: 'ALLOW_REPEAT',
        }),
      };
    }

    const [checkoutSessions, customOrders] = await Promise.all([
      this.prisma.customOrderCheckoutSession.findMany({
        where: {
          buyerId,
          ...(currentCheckoutSessionId
            ? { id: { not: currentCheckoutSessionId } }
            : {}),
          ...(currentCheckoutIntentId
            ? { checkoutIntentId: { not: currentCheckoutIntentId } }
            : {}),
          checkoutIntent: {
            configurationId: { in: sourceConfigIds },
          },
        },
        select: {
          id: true,
          checkoutIntentId: true,
          customOrderId: true,
          status: true,
          lastAttemptStatus: true,
          resumeToken: true,
          checkoutIntent: {
            select: {
              expiresAt: true,
            },
          },
        },
        orderBy: { createdAt: 'desc' },
      }),
      this.prisma.customOrder.findMany({
        where: {
          buyerId,
          sourceType: source.sourceType,
          sourceId: source.sourceId,
        },
        select: {
          id: true,
          status: true,
          paymentStatus: true,
        },
      }),
    ]);

    const existingBagLine =
      checkoutSessions.find((session) => session.customOrderId === null) ??
      null;

    return {
      existingBagLine,
      hasDuplicateEvidence:
        checkoutSessions.length > 0 || customOrders.length > 0,
      duplicateState: this.bagValidationService.classifyDuplicateState({
        checkoutSessions,
        customOrders,
        completedPolicy: 'ALLOW_REPEAT',
      }),
    };
  }

  private assertCustomOrderDuplicateAllowsNewCustomFlow(input: {
    hasDuplicateEvidence?: boolean;
    duplicateState: {
      classifications: string[];
      reason: string | null;
    };
  }) {
    const classifications = input.duplicateState.classifications;
    if (classifications.includes('PAID_ACTIVE')) {
      throw new BadRequestException('CUSTOM_ORDER_PAID_ACTIVE_DUPLICATE');
    }
    if (classifications.includes('SUBMITTED_UNPAID')) {
      throw new BadRequestException('CUSTOM_ORDER_SUBMITTED_UNPAID_DUPLICATE');
    }
    if (classifications.includes('COMPLETED_BLOCKED')) {
      throw new BadRequestException(
        input.duplicateState.reason || 'CUSTOM_ORDER_COMPLETED_DUPLICATE',
      );
    }
    if (input.hasDuplicateEvidence && classifications.includes('UNKNOWN')) {
      throw new BadRequestException('CUSTOM_ORDER_DUPLICATE_STATE_UNKNOWN');
    }
  }

  private async loadSourceMeasurementContract(
    sourceType: CustomOrderSourceType,
    sourceId: string,
  ) {
    if (sourceType === CustomOrderSourceType.PRODUCT) {
      const product = await this.prisma.product.findUnique({
        where: { id: sourceId },
        select: {
          customMeasurementKeys: true,
          customFreeformPointIds: true,
          customGender: true,
          gender: true,
          categoryType: {
            select: { slug: true },
          },
        },
      });

      if (!product) {
        throw new NotFoundException('Product source not found');
      }

      return {
        customMeasurementKeys: product.customMeasurementKeys,
        customFreeformPointIds: product.customFreeformPointIds,
        customGender: product.customGender,
        categoryTypeSlug: product.categoryType?.slug ?? null,
        collectionType: product.gender,
      };
    }

    // Designs are DESIGN-domain collections; a design's id is its collection id.
    const design = await this.prisma.collection.findUnique({
      where: { id: sourceId },
      select: {
        customMeasurementKeys: true,
        customFreeformPointIds: true,
        customGender: true,
        type: true,
        categoryType: {
          select: { slug: true },
        },
      },
    });

    if (!design) {
      throw new NotFoundException('Design source not found');
    }

    return {
      customMeasurementKeys: design.customMeasurementKeys,
      customFreeformPointIds: design.customFreeformPointIds,
      customGender: design.customGender,
      categoryTypeSlug: design.categoryType?.slug ?? null,
      collectionType: design.type,
    };
  }

  private async loadMeasurementPoolKeys(
    brandId: string,
    gender: Gender | null,
  ) {
    const points = await this.prisma.measurementPoint.findMany({
      where: {
        isActive: true,
        OR: [
          {
            source: MeasurementPointSource.SYSTEM,
            status: 'APPROVED_GLOBAL',
          },
          {
            source: MeasurementPointSource.BRAND_FREEFORM,
            brandId,
          },
        ],
        ...(gender && gender !== 'UNISEX'
          ? {
              AND: [
                {
                  OR: [{ gender }, { gender: 'UNISEX' }, { gender: null }],
                },
              ],
            }
          : {}),
      },
      select: { key: true },
    });

    return this.normalizeMeasurementKeyList(points.map((point) => point.key));
  }

  private normalizeMeasurementValues(
    measurementValues: Record<string, number> = {},
  ): Record<string, number> {
    return Object.entries(measurementValues ?? {}).reduce<
      Record<string, number>
    >((accumulator, [key, value]) => {
      const normalized = Number(value);
      if (Number.isFinite(normalized) && normalized > 0) {
        accumulator[key] = normalized;
      }
      return accumulator;
    }, {});
  }

  private async getBuyerSavedMeasurementValues(userId: string) {
    const profile = await (this.prisma as any).userSizeFitProfile.findUnique({
      where: { userId },
      select: { measurements: true },
    });
    if (
      !profile?.measurements ||
      typeof profile.measurements !== 'object' ||
      Array.isArray(profile.measurements)
    ) {
      return {};
    }

    return Object.entries(
      profile.measurements as Record<string, unknown>,
    ).reduce<Record<string, number>>((accumulator, [key, value]) => {
      const normalized = Number(
        value && typeof value === 'object' && !Array.isArray(value)
          ? (value as Record<string, unknown>).value
          : value,
      );
      if (Number.isFinite(normalized) && normalized > 0) {
        accumulator[key] = normalized;
      }
      return accumulator;
    }, {});
  }

  private async validateMeasurementRanges(
    requiredMeasurementKeys: string[],
    measurementValues: Record<string, number>,
  ) {
    const normalizedRequiredKeys = Array.from(
      new Set(
        requiredMeasurementKeys
          .map((key) => (typeof key === 'string' ? key.trim() : ''))
          .filter(Boolean),
      ),
    );

    for (const key of normalizedRequiredKeys) {
      const value = Number(measurementValues[key]);
      if (!Number.isFinite(value)) {
        throw new BadRequestException(`Missing measurement value for ${key}`);
      }
    }

    const points = await this.prisma.measurementPoint.findMany({
      where: { key: { in: normalizedRequiredKeys } },
      select: { key: true, minValueCm: true, maxValueCm: true },
    });
    for (const point of points) {
      const value = Number(measurementValues[point.key]);
      if (point.minValueCm != null && value < Number(point.minValueCm)) {
        throw new BadRequestException(
          `Measurement value for ${point.key} is below the allowed minimum`,
        );
      }
      if (point.maxValueCm != null && value > Number(point.maxValueCm)) {
        throw new BadRequestException(
          `Measurement value for ${point.key} exceeds the allowed maximum`,
        );
      }
    }
  }

  private async resolveSourceSnapshot(
    sourceType: CustomOrderSourceType,
    sourceId: string,
  ) {
    if (sourceType === CustomOrderSourceType.PRODUCT) {
      const product = await this.prisma.product.findUnique({
        where: { id: sourceId },
        include: { brand: { select: { name: true } } },
      });
      if (!product) {
        throw new NotFoundException('Product source not found');
      }
      const productMediaCandidates = [
        product.thumbnail,
        ...(Array.isArray(product.images) ? product.images : []),
      ];
      return {
        title: product.name,
        slug: product.slug,
        primaryMediaUrl: pickFirstRenderableMediaUrl(productMediaCandidates),
        mediaUrls: pickRenderableMediaUrls(productMediaCandidates),
        brandName: product.brand.name,
      };
    }

    // Designs are DESIGN-domain collections; a design's id is its collection id.
    const design = await this.prisma.collection.findUnique({
      where: { id: sourceId },
      include: {
        owner: {
          include: {
            brand: { select: { name: true } },
          },
        },
        coverMedia: {
          select: {
            mediaType: true,
            file: { select: { s3Url: true } },
          },
        },
        medias: {
          where: { mediaType: FileType.POST_IMAGE },
          take: 6,
          orderBy: { orderIndex: 'asc' },
          select: {
            file: { select: { s3Url: true } },
          },
        },
      },
    });
    if (!design) {
      throw new NotFoundException('Design source not found');
    }

    const designMediaCandidates = [
      design.coverMedia?.mediaType === FileType.POST_IMAGE
        ? design.coverMedia?.file?.s3Url
        : null,
      ...design.medias.map((media) => media.file?.s3Url),
    ];
    return {
      title: design.title ?? 'Untitled design',
      slug: null,
      primaryMediaUrl: pickFirstRenderableMediaUrl(designMediaCandidates),
      mediaUrls: pickRenderableMediaUrls(designMediaCandidates),
      brandName: design.owner.brand?.name ?? null,
    };
  }

  // Resolve every renderable angle for a custom order's source design/product.
  // Best-effort: if the source was deleted/unresolvable we fall back to the
  // stored cover so the order view never breaks. Callers already enforce buyer/
  // brand ownership, so this adds no new access surface (no IDOR).
  private async resolveSourceMediaUrlsSafe(
    sourceType: CustomOrderSourceType,
    sourceId: string,
    fallbackPrimary?: string | null,
  ): Promise<string[]> {
    try {
      const source = await this.resolveSourceSnapshot(sourceType, sourceId);
      if (source.mediaUrls.length > 0) {
        return source.mediaUrls;
      }
    } catch {
      // Source may have been removed; fall through to the stored cover.
    }
    return fallbackPrimary ? [fallbackPrimary] : [];
  }

  private resolveStageThreshold(stage: CustomOrderProgressStage, from: Date) {
    const hours = 24;
    return new Date(from.getTime() + hours * 60 * 60 * 1000);
  }

  private isExtensionRequestAllowed(
    status: CustomOrderStatus,
    targetType: string,
  ) {
    return isExtensionTargetPending(status, targetType);
  }

  private isLifecycleTransitionAllowed(
    currentStatus: CustomOrderStatus,
    nextStatus: CustomOrderStatus,
  ) {
    const transitions: Partial<Record<CustomOrderStatus, CustomOrderStatus[]>> =
      {
        [CustomOrderStatus.ACCEPTED]: [CustomOrderStatus.READY_FOR_DISPATCH],
        [CustomOrderStatus.IN_PRODUCTION]: [
          CustomOrderStatus.READY_FOR_DISPATCH,
        ],
        [CustomOrderStatus.READY_FOR_DISPATCH]: [
          CustomOrderStatus.IN_TRANSIT,
          CustomOrderStatus.DELIVERED_PENDING_BUYER_CONFIRMATION,
        ],
        [CustomOrderStatus.IN_TRANSIT]: [
          CustomOrderStatus.DELIVERED_PENDING_BUYER_CONFIRMATION,
        ],
        [CustomOrderStatus.COMPLETED]: [CustomOrderStatus.CLOSED],
      };

    return transitions[currentStatus]?.includes(nextStatus) ?? false;
  }

  /**
   * Move the promises an accepted extension bought, and record what it cost.
   *
   * Three things were wrong with doing this as a bare date bump:
   *
   * 1. The original promise was overwritten, so after one extension nobody could
   *    say what the brand had committed to. `original*` is written once, on the
   *    first extension, and never touched again.
   * 2. The payout and auto-complete crons key off `buyerAcceptanceWindowEndsAt`
   *    and the delivery promise. Extending delivery without moving the window
   *    meant an order could auto-complete and release the brand's money while it
   *    was still in production. The window and the measurement retention clock
   *    move with the deadline they were derived from.
   * 3. Nothing counted. The budget (two extensions, six days) is only
   *    enforceable if every grant increments it in the same transaction that
   *    moves the dates.
   */
  private async applyExtensionDays(
    tx: Prisma.TransactionClient,
    customOrderId: string,
    grantedExtraDays: number,
    targetType: string,
  ) {
    const order = await tx.customOrder.findUnique({
      where: { id: customOrderId },
    });
    if (!order) {
      throw new NotFoundException('Custom order not found');
    }

    const dayMs = grantedExtraDays * 24 * 60 * 60 * 1000;
    const shift = (value: Date | null) =>
      value ? new Date(value.getTime() + dayMs) : null;
    const movesProduction =
      targetType === 'PRODUCTION' || targetType === 'BOTH';
    const isFirstExtension = order.originalPromisedDeliveryAt == null;

    await tx.customOrder.update({
      where: { id: customOrderId },
      data: {
        // Snapshot the commitment once, before the first shift lands.
        ...(isFirstExtension
          ? {
              originalPromisedProductionAt: order.promisedProductionAt,
              originalPromisedDispatchAt: order.promisedDispatchAt,
              originalPromisedDeliveryAt: order.promisedDeliveryAt,
            }
          : {}),
        promisedProductionAt: movesProduction
          ? shift(order.promisedProductionAt)
          : order.promisedProductionAt,
        promisedDispatchAt: movesProduction
          ? shift(order.promisedDispatchAt)
          : order.promisedDispatchAt,
        // Delivery always moves: time added anywhere upstream arrives late.
        promisedDeliveryAt: shift(order.promisedDeliveryAt),
        // Keep the downstream clocks in step with the promise they came from.
        buyerAcceptanceWindowEndsAt: shift(order.buyerAcceptanceWindowEndsAt),
        measurementRetentionUntil: shift(order.measurementRetentionUntil),
        totalExtensionDaysGranted: { increment: grantedExtraDays },
        approvedExtensionCount: { increment: 1 },
      },
    });
  }

  private mapListItem(
    order: Prisma.CustomOrderGetPayload<Prisma.CustomOrderDefaultArgs>,
  ) {
    const summary = order.buyerPriceSummaryJson as Record<string, unknown>;
    const measurementSnapshot =
      order.measurementSnapshotJson &&
      typeof order.measurementSnapshotJson === 'object' &&
      !Array.isArray(order.measurementSnapshotJson)
        ? (order.measurementSnapshotJson as Record<string, unknown>)
        : {};
    const contactInfo =
      order.contactInfoJson &&
      typeof order.contactInfoJson === 'object' &&
      !Array.isArray(order.contactInfoJson)
        ? (order.contactInfoJson as Record<string, unknown>)
        : {};
    const shippingAddress =
      order.shippingAddressJson &&
      typeof order.shippingAddressJson === 'object' &&
      !Array.isArray(order.shippingAddressJson)
        ? (order.shippingAddressJson as Record<string, unknown>)
        : {};

    return {
      id: order.id,
      status: order.status,
      paymentStatus: order.paymentStatus,
      sourceType: order.sourceType,
      sourceId: order.sourceId,
      sourceTitle: order.sourceTitleSnapshot || 'Untitled custom order',
      sourcePrimaryMediaUrl: order.sourcePrimaryMediaUrlSnapshot,
      brand: {
        name: order.sourceBrandNameSnapshot || 'Brand',
      },
      buyer: {
        name:
          typeof contactInfo.customerName === 'string'
            ? contactInfo.customerName
            : null,
        email: typeof contactInfo.email === 'string' ? contactInfo.email : null,
        phone: typeof contactInfo.phone === 'string' ? contactInfo.phone : null,
      },
      delivery: {
        city:
          typeof shippingAddress.city === 'string'
            ? shippingAddress.city
            : null,
        state:
          typeof shippingAddress.state === 'string'
            ? shippingAddress.state
            : null,
        country:
          typeof shippingAddress.country === 'string'
            ? shippingAddress.country
            : null,
      },
      buyerPriceSummary: {
        grandTotal: summary?.grandTotal,
        currency: order.currency,
      },
      measurementCount: Object.keys(measurementSnapshot).length,
      currentProgressStage: order.currentProgressStage,
      promisedDeliveryAt: order.promisedDeliveryAt,
      /**
       * The countdown, on the LIST payload.
       *
       * A shopper had to open an order to discover it was running late — the
       * row showed the date it was placed and nothing about the date it is due.
       * Resolved server-side so a row and the screen it opens can never
       * disagree, and so a client never has to know the lead-time rules.
       */
      schedule: serializeOrderSchedule(
        resolveOrderSchedule({
          status: order.status,
          promisedProductionAt: order.promisedProductionAt ?? null,
          promisedDeliveryAt: order.promisedDeliveryAt ?? null,
          acceptedAt: order.acceptedAt ?? null,
          measurementConfirmedAt: order.measurementConfirmedAt ?? null,
          createdAt: order.createdAt,
          productionLeadDaysSnapshot: order.productionLeadDaysSnapshot ?? null,
          deliveryMaxDaysSnapshot: order.deliveryMaxDaysSnapshot ?? null,
          totalExtensionDaysGranted: order.totalExtensionDaysGranted ?? 0,
          deliveredAt: order.deliveredAt ?? null,
        }),
      ),
      // Read-only admin-notice flag for the brand queue (📣 until acknowledged).
      hasUnreadAdminNotice: hasUnreadBrandAdminNotice(order),
      createdAt: order.createdAt,
      updatedAt: order.updatedAt,
    };
  }

  private mapDetail(order: any, options?: { sourceMediaUrls?: string[] }) {
    // Resolved once: the dispute gate and the countdown must not disagree about
    // when this order is due, which is what happened when each worked it out.
    const detailSchedule = resolveOrderSchedule({
      status: order.status,
      promisedProductionAt: order.promisedProductionAt ?? null,
      promisedDeliveryAt: order.promisedDeliveryAt ?? null,
      acceptedAt: order.acceptedAt ?? null,
      measurementConfirmedAt: order.measurementConfirmedAt ?? null,
      createdAt: order.createdAt,
      productionLeadDaysSnapshot: order.productionLeadDaysSnapshot ?? null,
      deliveryMaxDaysSnapshot: order.deliveryMaxDaysSnapshot ?? null,
      totalExtensionDaysGranted: order.totalExtensionDaysGranted ?? 0,
      deliveredAt: order.deliveredAt ?? null,
    });
    const breakdown = (order.internalPriceBreakdownJson ?? {}) as Record<
      string,
      unknown
    >;
    const chartLock = (breakdown.chartLock ?? null) as Record<
      string,
      unknown
    > | null;
    const sourceMediaUrls =
      options?.sourceMediaUrls && options.sourceMediaUrls.length > 0
        ? options.sourceMediaUrls
        : order.sourcePrimaryMediaUrlSnapshot
          ? [order.sourcePrimaryMediaUrlSnapshot]
          : [];
    return {
      id: order.id,
      status: order.status,
      paymentStatus: order.paymentStatus,
      paymentReference: order.paymentReference,
      source: {
        type: order.sourceType,
        id: order.sourceId,
        title: order.sourceTitleSnapshot,
        slug: order.sourceSlugSnapshot,
        primaryMediaUrl: order.sourcePrimaryMediaUrlSnapshot,
        // All angles the designer posted (falls back to the single cover). Lets
        // the order view render a gallery instead of just the cover photo.
        mediaUrls: sourceMediaUrls,
        brandName: order.sourceBrandNameSnapshot,
      },
      configurationVersionId: order.configurationVersionId,
      buyerPriceSummary: (() => {
        const raw = (order.buyerPriceSummaryJson ?? {}) as Record<
          string,
          unknown
        >;
        const fabricCharge = Number(raw.fabricCharge ?? 0);
        const rushFee = Number(raw.rushFee ?? raw.rush ?? 0);
        const subtotal = Number(raw.subtotal ?? raw.outfitTotal ?? 0);
        // Prefer explicit productionCharge when stored; otherwise derive labor
        // as outfitTotal - fabric - rush (outfitTotal already includes rush).
        const explicitProduction = Number(
          raw.productionCharge ?? raw.baseProductionCharge ?? 0,
        );
        const productionCharge =
          Number.isFinite(explicitProduction) && explicitProduction > 0
            ? explicitProduction
            : Math.max(0, subtotal - fabricCharge - rushFee);
        return {
          fabricCharge,
          subtotal,
          queueJumpFee: Number(raw.queueJumpFee ?? 0),
          vatAmount: Number(raw.vatAmount ?? raw.vat ?? 0),
          shippingFee: Number(raw.shippingFee ?? raw.delivery ?? 0),
          rushFee,
          productionCharge,
          grandTotal: Number(raw.grandTotal ?? 0),
          currency: order.currency ?? raw.currency ?? 'NGN',
        };
      })(),
      internalPriceBreakdown: order.internalPriceBreakdownJson,
      quoteStatus:
        (chartLock?.quoteStatus as string | undefined) ?? 'AUTO_PRICED',
      chartLock,
      exceptionDecision: (breakdown.exceptionDecision ?? null) as Record<
        string,
        unknown
      > | null,
      measurementSnapshot: order.measurementSnapshotJson,
      measurementConfirmedAt: order.measurementConfirmedAt,
      shippingAddress: order.shippingAddressJson,
      contactInfo: order.contactInfoJson,
      currentProgressStage: order.currentProgressStage,
      acceptedAt: order.acceptedAt,
      buyerAcceptedAt: order.buyerAcceptedAt,
      completedAt: order.completedAt,
      promisedProductionAt: order.promisedProductionAt,
      promisedDispatchAt: order.promisedDispatchAt,
      promisedDeliveryAt: order.promisedDeliveryAt,
      buyerAcceptanceWindowEndsAt: order.buyerAcceptanceWindowEndsAt,
      measurementRetentionUntil: order.measurementRetentionUntil,
      anonymizedAt: order.anonymizedAt,
      retentionHoldType: order.retentionHoldType,
      retentionHoldReason: order.retentionHoldReason,
      retentionHoldUntil: order.retentionHoldUntil,
      retentionHoldSetById: order.retentionHoldSetById,
      retentionHoldSetAt: order.retentionHoldSetAt,
      progressEvents: order.progressEvents,
      extensionRequests: order.extensionRequests,
      issues: order.issues,
      disputes: order.disputes,
      timelineEvents: order.timelineEvents,
      // Read-only admin-notice state so the brand detail can render the notices
      // panel + acknowledge control (brand never replies to admin).
      brandAdminNoticeAt: order.brandAdminNoticeAt ?? null,
      brandAdminNoticeAckAt: order.brandAdminNoticeAckAt ?? null,
      hasUnreadAdminNotice: hasUnreadBrandAdminNotice(order),
      // The shopper's half of the same channel.
      buyerAdminNoticeAt: order.buyerAdminNoticeAt ?? null,
      buyerAdminNoticeAckAt: order.buyerAdminNoticeAckAt ?? null,
      hasUnreadBuyerAdminNotice: hasUnreadBuyerAdminNotice(order),
      // What the brand committed to before any extension moved it, so both
      // sides can see the original promise beside the current one.
      originalPromisedProductionAt: order.originalPromisedProductionAt ?? null,
      originalPromisedDispatchAt: order.originalPromisedDispatchAt ?? null,
      originalPromisedDeliveryAt: order.originalPromisedDeliveryAt ?? null,
      /**
       * The extension budget, resolved server-side so no client re-derives the
       * policy. `rushBlocked` is why a brand may see no request control at all.
       */
      extensionPolicy: {
        ...readExtensionBudget(order),
        maxDaysPerRequest: EXTENSION_POLICY.maxDaysPerRequest,
        maxApprovedExtensions: EXTENSION_POLICY.maxApprovedExtensions,
        maxTotalDays: EXTENSION_POLICY.maxTotalDays,
        rushBlocked: isRushOrder(order),
      },
      adminInterventionAt: order.adminInterventionAt ?? null,
      adminInterventionReason: order.adminInterventionReason ?? null,
      adminInterventionResolvedAt: order.adminInterventionResolvedAt ?? null,
      /**
       * Whether this order can be escalated for lateness, decided server-side.
       *
       * Both clients would otherwise have to re-implement the grace period, the
       * which-promise-is-missed precedence and the one-open-dispute rule, and
       * the first time they disagreed with the API a shopper would be shown a
       * button that fails. The clients render the verdict and the copy; they do
       * not compute it.
       */
      delayDispute: resolveDelayEligibility({
        status: order.status,
        /*
          The EXPECTED dates, not the recorded ones.

          `promised*` is only written at payment confirmation, so an order
          accepted by any other path carries nulls and this resolver answered
          `NO_PROMISE_RECORDED` — no button, however late the order ran. The
          schedule falls back to the lead times the brand published at store
          setup, which are snapshotted on every order, so lateness is now
          measurable on all of them. See `custom-order-schedule.policy.ts`.
        */
        promisedProductionAt: detailSchedule.expectedProductionAt,
        promisedDeliveryAt: detailSchedule.expectedDeliveryAt,
        currentProgressStage: order.currentProgressStage ?? null,
        hasOpenDispute: Array.isArray(order.disputes)
          ? order.disputes.some((entry: { status: string }) =>
              (OPEN_DISPUTE_STATUSES as readonly string[]).includes(
                entry.status,
              ),
            )
          : false,
      }),
      /** The countdown both clients render, resolved once here. */
      schedule: serializeOrderSchedule(detailSchedule),
      createdAt: order.createdAt,
      updatedAt: order.updatedAt,
    };
  }

  private get detailIncludes() {
    return {
      progressEvents: { orderBy: { changedAt: 'asc' as const } },
      extensionRequests: { orderBy: { createdAt: 'desc' as const } },
      timelineEvents: { orderBy: { createdAt: 'asc' as const } },
      issues: { orderBy: { createdAt: 'desc' as const } },
      disputes: { orderBy: { openedAt: 'desc' as const } },
    };
  }

  private async syncMeasurementsToProfile(
    userId: string,
    measurementValues: Record<string, number>,
    tx?: any,
  ) {
    if (!measurementValues || Object.keys(measurementValues).length === 0) {
      return;
    }
    if (!tx) {
      // Failing to sync must never fail the order that carried the measurements.
      await this.prisma
        .$transaction((locked) =>
          this.syncMeasurementsToProfile(userId, measurementValues, locked),
        )
        .catch((err) =>
          this.logger.warn(
            `Failed to sync measurements to profile for user ${userId}: ${err.message}`,
          ),
        );
      return;
    }
    await lockForTransaction(tx, `size-fit-${userId}`);
    const db = tx;

    try {
      let profile = await db.userSizeFitProfile.findUnique({
        where: { userId },
      });
      if (!profile) {
        const now = new Date();
        await db.userSizeFitProfile.createMany({
          data: [
            {
              id: randomUUID(),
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
        profile = await db.userSizeFitProfile.findUniqueOrThrow({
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

        await db.userSizeFitProfile.update({
          where: { id: profile.id },
          data: {
            measurements: updatedMeasurements as any,
            version: profile.version + 1,
            lastUpdatedAt: now,
            nextReminderAt,
          },
        });

        const latestRevision = await db.userSizeFitRevision.findFirst({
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

        await db.userSizeFitRevision.create({
          data: {
            id: randomUUID(),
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
