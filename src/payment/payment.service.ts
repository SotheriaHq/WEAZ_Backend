import { enforceCheckoutPaystackAdmission } from './checkout-paystack-admission';
import { ACTIVE_DISPUTE_STATUSES } from 'src/custom-orders/custom-order-dispute-resolution.policy';
import { readShopperPilot, bindShopperPilot, boundShopperPilot, boundPilotCaptureCandidate, capturedPilotForQuote, priorBoundPilotDecisionAllowed, type CapturedPilotAdmission, standardSellerTermsEligible, readAcceptedPilotSellerTermsForPlacement, provedPilot24hCaptureFields, STANDARD_PILOT_24H_SCOPE, type Pilot24hQuotePolicy } from './standard-delivery-pilot';
import { adoptRecordedLateCaptureLiability, validateRecordedLateCaptureLiability } from './late-capture-liability-adoption';
import { classifyStandardRecovery, preserveAcceptedStandardRecovery, type StandardRecoveryTermsV2 } from './standard-capture-recovery-v2';
import { standardDeliverySettingsContract } from 'src/store/standard-delivery-settings';
import { configuredStandardDeliveryDestinations, resolveOwnedDeliveryDestination } from './owned-delivery-destination';
import { bindSellerRatedStandardRecovery } from './seller-rated-standard-recovery';
import { parseSellerDeliveryRules, rateSellerDelivery } from 'src/store/standard-delivery-terms';
import { acceptDurableStandardDeliveryQuote, saveStandardDeliveryQuote } from './standard-delivery-quote-ledger';
import type { StandardDeliverySelectionDto, StandardDeliveryAddressDto } from './payment.types';
import { normalizeCheckoutShippingState } from './payment.types';
import { deliveryRequote, readAcceptedStandardDeliveryAllocation, retireCompletedStandardDeliveryQuote } from './standard-delivery-quote-ledger';
import { readCancellationWindow } from 'src/order/order-cancellation-window';
import { storeCustomOrderCapabilityError } from 'src/store/store-custom-order-capabilities';
import { captureStandardCheckoutSelectionV1, firstReleasedCaptureMismatch, RELEASED_CAPTURE_FULFILLMENT_REASONS } from './released-capture-fulfillment-evidence';
import { identityEvent, recordIdentityEvent } from '../brand-verification/identity-inbox';
import { identityControls } from '../brand-verification/paystack-identity';
import { UnauthorizedException } from '@nestjs/common';
import {
  authenticatePaystackWebhook,
  describePaystackWebhookRejection,
} from '../common/utils/paystack-webhook';
import {
  resolveProductPrice,
  type ProductPriceInput,
} from 'src/common/pricing/product-price';
import { consumePaidCartLines } from '../bagging/cart-transaction.util';
import { paymentRequestSnapshot } from './payment-request-snapshot';
import { requireCartQuantity } from '../bagging/cart-quantity';
import { commerceAmount } from '../common/pricing/commerce-amount';
import { loadStandardPaymentOrders } from './standard-payment-order-query';
import { lockCheckoutSession } from './checkout-session-query';
import type { NotificationEvent } from '../notifications/notification-batch-query';
import { lockStandardPlacementThread, loadStandardPlacementContext } from './standard-order-message-query';
import { nextMessageTimestamp, withMessagingTransaction } from '../messaging/messaging-transaction.util';
import { savedPaymentMethodVersion } from './saved-payment-method-version';
import {
  BadRequestException,
  ConflictException,
  HttpException,
  HttpStatus,
  InternalServerErrorException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
  Optional,
  Inject,
  ServiceUnavailableException,
  forwardRef,
} from '@nestjs/common';
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  timingSafeEqual,
} from 'crypto';
import {
  AdminAuditAction,
  BrandBalanceAdjustmentType,
  CheckoutSessionLineStatus,
  CheckoutSessionLineType,
  CheckoutSessionStatus,
  CustomOrderCheckoutStatus,
  CustomOrderLedgerAllocationStatus,
  CustomOrderLedgerAllocationType,
  CustomOrderProgressStage,
  CustomOrderStatus,
  EscrowHoldStatus,
  InventoryReservationStatus,
  LateCaptureRecoveryStatus,
  LateCaptureResolutionType,
  MessageConversationType,
  MessageContextType,
  MessageKind,
  MessageParticipantRole,
  MessageThreadStatus,
  NotificationType,
  PaymentMethod,
  PaymentStatus,
  PaymentSubjectType,
  Prisma,
  Role,
  SizingMode,
  LegalAcceptanceSource,
  LegalDocumentKey,
} from '@prisma/client';
import { ADMIN_PERMISSIONS } from 'src/admin/constants/permissions';
import { PrismaService } from 'src/prisma/prisma.service';
import { buyerPaymentStatusNotice, shouldStageBuyerReviewNotice, BUYER_PAYMENT_REVIEW_MESSAGE, type BuyerPaymentNoticeState } from './payment-status-notice';
import { presentPaymentBreakdown } from './payment-breakdown';
import { getBuyerPaymentHistoryItem, listBuyerPaymentHistory } from './payment-history';
import { mergePaymentReviewSnapshot, mergeProviderReviewEvidence } from './payment-review-state';
import {
  BRAND_ORDER_VERIFICATION_MESSAGE,
  isBrandStoreVerified,
} from 'src/brand-verification/verification-truth.util';
import { v4 as uuidv4 } from 'uuid';
import { FxRateService } from './fx-rate.service';
import { MAX_CHECKOUT_TOTAL_NGN, SETTLEMENT_CURRENCY, assertChargeCurrency } from './currency-policy';
import { lockPaymentAttempt } from './payment-attempt-query';
import { StandardOrderFinanceSyncService } from 'src/finance/standard-order-finance-sync.service';
import { StandardOrderEscrowService } from 'src/finance/standard-order-escrow.service';
import { BrandBalanceService } from 'src/finance/brand-balance.service';
import { LedgerService } from 'src/finance/ledger.service';
import { CustomOrderFinanceSyncService } from 'src/finance/custom-order-finance-sync.service';
import {
  LateCaptureRecoveryService,
  resolveLateCaptureCustomerNotice,
  toSnapshotRecoveryState,
} from 'src/finance/late-capture-recovery.service';
import {
  minorUnitsEqual,
  providerMinorToMajorDecimal,
  toExactMinorUnits,
} from 'src/common/utils/money.util';
import { CustomOrderQueueService } from 'src/custom-orders/queue/custom-order-queue.service';
import { CUSTOM_QUEUE_DISCLOSURE_VERSION, assertQueueDisclosure, buildQueueDisclosureOffer, consumeQueueDisclosure, customQueueDisclosureRequired,
  issueQueueDisclosure, queueDisclosureRequote, requireQueueDisclosureOffer, resolveStoredQueueDisclosureVersion, unavailableQueueDisclosure,
  type CustomQueueDisclosureLine, type QueueDisclosureOffer } from './custom-queue-disclosure';
import { CustomOrderQueueRefundsService } from 'src/custom-orders/queue/custom-order-queue-refunds.service';
import { StandardOrderRefundsService } from 'src/finance/standard-order-refunds.service';
import { SubscriptionsService } from 'src/subscriptions/subscriptions.service';
import type { ForwardRefType } from 'src/common/types/forward-ref-type';
import { TelegramEventsService } from 'src/telegram-monitoring/telegram-events.service';
import {
  checkoutCompleted,
  paymentOutcome,
} from 'src/telegram-monitoring/business-events';
import { decryptSubscriptionAuthorization } from 'src/subscriptions/subscription-authorization.crypto';
import { NotificationsService } from 'src/notifications/notifications.service';
import {
  WebhookEventsQueueService,
  type PaymentWebhookProcessJob,
} from 'src/queue/webhook-events.queue.service';
import {
  CardValidationSessionSummary,
  InitializeUnifiedCheckoutDto,
  PaymentClientCheckoutPolicy,
  PaymentAttemptStatus,
  PaymentChannel,
  PaymentInitResult,
  PaymentAttemptSummary,
  PaymentNextAction,
  ReconcileStalePaymentsDto,
  ReconcileStalePaymentsResult,
  SavedPaymentCardSummary,
  PaymentVerifyResult,
  SimulatePaymentAttemptDto,
  UnifiedCheckoutQuote,
  ValidatePaymentCardDto,
  VerifyPaymentDto,
} from './payment.types';
import {
  describePaystackSecretEnvKeys, hasLivePaystackSecret,
  resolvePaystackSecret as resolvePaystackSecretFromEnv,
  assertActivePaystackOrigin, assertSandboxActor, sandboxActorAllowed, sandboxActorGateApplies, originatingPaystackSecret, paystackMerchant, requirePaystackExecution, isPaystackSandbox,
} from 'src/common/utils/paystack-secret';
import { resolveWebAppBaseUrl } from 'src/common/utils/web-app-url';
import {
  PAYMENT_UNIFIED_INIT_LOCK_TTL_MS,
  paymentUnifiedInitLockKey,
} from 'src/common/runtime/payment-runtime.keys';
import { MonitoringService } from 'src/monitoring/monitoring.service';
import { AlertCategory, AlertSeverity } from 'src/monitoring/monitoring.types';
import { redactSensitiveLogValue } from 'src/common/utils/sensitive-log';
import { resolveDiscoveryAttribution } from 'src/common/discovery-attribution';
import {
  isEmptyPhone,
  normalizePhoneToE164,
  PHONE_INVALID_MESSAGE,
  PHONE_REQUIRED_MESSAGE,
} from 'src/common/utils/phone-number';
import { LegalService } from 'src/legal/legal.service';
import { isSellableAfterLock, lockCheckoutProducts, lockCheckoutVariants, LockedCheckoutProduct, releaseCheckoutReservations } from './checkout-inventory-query';
import { CHECKOUT_OFFER_SELECT, isOfferedForCheckout } from './checkout-offer-rule';
import { findStrandedCheckoutReservations, planStrandedReservationRecovery } from './checkout-reservation-recovery';
import {
  CaptureDisposition,
  captureEvidenceIdentity,
  classifyAdditionalCapture,
  paystackFeesMinor,
  providerFeeToPost,
  registerCaptureEvidence,
} from './payment-capture-evidence';
import {
  AWAITING_PROVIDER_STATUSES,
  MAX_OPEN_RESERVED_CHECKOUTS_PER_BUYER,
  checkoutHoldDeadline,
  claimDueProviderProbes,
  effectiveHoldDeadline,
  isHoldDeadlineReached,
  nextUncertainProbeAt,
} from './payment-hold-deadline';
import { exactLateTestWindow, confirmExactLateTestWindow, lateTestWindowAudit, expectedLateTestHostedCard, type LateTestWindow, type LateTestBoundScope } from './standard-delivery-late-test-window';
import { OWNER_STANDING_SELECT, ownerRestrictsDelegates } from 'src/brands/permissions/owner-standing';
import {
  classifyPaystackTransaction,
  evidenceAttemptStatus,
  evidenceNeedsReview,
  type PaystackEvidenceVerdict,
} from './paystack-evidence';
import { minimalPaystackReceipt, paystackEventFamily } from './paystack-event-policy';
import { estimatePaystackLocalCustomerFee, provePaystackCustomerFee, PAYSTACK_LOCAL_CUSTOMER_FEE_POLICY, type ProviderCustomerFeeProof } from './paystack-customer-fee';
import {
  PAYSTACK_SUBMIT_TIMEOUT_MS,
  PAYSTACK_VERIFY_TIMEOUT_MS,
  PaystackTransactionNotFoundError,
  ProviderSubmissionUncertainError,
  UNCERTAIN_SUBMISSION_NOT_FOUND_GRACE_MS,
  approvedPaystackHostedUrl,
  isDefinitiveProviderRejection,
  isPaystackTransactionNotFound,
} from './paystack-transport';
import {
  WEBHOOK_RECEIPT_LEASE_MS,
  WEBHOOK_RECEIPT_MAX_ATTEMPTS,
  safeProcessingError,
  webhookReceiptRetryPlan,
} from './webhook-receipt-retry';
import { buyerStandardOrderPlacedText } from 'src/messaging/order-placed-wording';

type PaymentAttemptRecord = Awaited<
  ReturnType<PrismaService['paymentAttempt']['findUnique']>
>;

type WebhookContext = {
  headers: Record<string, string | string[] | undefined>;
  rawBody?: string;
  remoteAddress?: string | null;
  correlationId?: string | null;
};

type AttemptStatusUpdatePayload = {
  eventPayload?: Record<string, any>;
  responseSnapshotPatch?: Record<string, any>;
  providerReference?: string | null;
  providerTransactionId?: string | null;
  providerAccessCode?: string | null;
  providerChannel?: string | null;
  correlationId?: string | null;
  providerAuthorization?: PaystackAuthorizationSnapshot | null;
};

type WebhookProcessSource =
  | 'QUEUE'
  | 'INLINE_FALLBACK'
  | 'INLINE_DIRECT'
  | 'CRON_REPROCESS';

type WebhookProcessContext = {
  source: WebhookProcessSource;
  correlationId?: string | null;
  queueAttempt?: number | null;
  queueJobId?: string | null;
};

type ResolvedAttemptVerification = {
  nextStatus: PaymentAttemptStatus;
  awaitingProviderConfirmation: boolean;
  eventPayload?: Record<string, any>;
  responseSnapshotPatch?: Record<string, any>;
  providerReference?: string | null;
  providerTransactionId?: string | null;
  providerAccessCode?: string | null;
  providerChannel?: string | null;
  providerAuthorization?: PaystackAuthorizationSnapshot | null;
};

type PaystackAuthorizationSnapshot = {
  brand: string | null;
  bank: string | null;
  last4: string;
  expMonth: string | null;
  expYear: string | null;
  reusable: boolean;
  signature: string | null;
  channel: string | null;
  authorizationCode: string | null;
};

type PaymentGatewayContext = {
  buyerId?: string | null;
};

type LegalRequestMetadata = {
  ipAddress?: string | null;
  userAgent?: string | null;
  locale?: string | null;
  appVersion?: string | null;
};

type PaystackCardholderNameMatchMode = 'strict' | 'soft' | 'off';

interface GatewayInitializationResult {
  gateway: string;
  status: PaymentAttemptStatus;
  channel?: PaymentChannel;
  callbackUrl?: string;
  authorizationUrl?: string;
  providerReference?: string;
  providerTransactionId?: string;
  providerAccessCode?: string;
  providerChannel?: string;
  bankAccount?: PaymentInitResult['bankAccount'];
  nextAction?: PaymentNextAction;
  expiresAt?: string;
  responseSnapshot?: Record<string, any>;
}

type StoredCardValidationSession = CardValidationSessionSummary & {
  paymentMethod: PaymentMethod;
  paymentDataFingerprint: string;
  storage: 'canonical' | 'idempotency';
};

type CardValidationSessionBinding = {
  sessionId: string;
  savedPaymentMethodId: string | null;
  canonicalSessionId: string | null;
  storage: 'canonical' | 'idempotency';
};

type UnifiedCheckoutStandardLineDraft = {
  cartItemId: string;
  brandId: string;
  productId: string;
  productName: string;
  thumbnail: string | null;
  quantity: number;
  selectedSize: string | null;
  selectedColor: string | null;
  currency: string;
  unitPrice: number;
  lineTotal: number;
  sizingMode: string;
  requiredMeasurementKeys: string[];
  sizeFitData: Record<string, any> | null;
  sizeRecommendationSnapshot: Record<string, any> | null;
  sourceSection: string | null;
  variantId: string | null;
  reserveInventory: boolean;
  sourceProduct: {
    id: string;
    trackInventory: boolean;
    allowBackorders: boolean;
    totalStock: number;
    sizeStock: Record<string, number> | null;
    sizes: string[];
    colors: string[];
  };
};

type UnifiedCheckoutCustomLineDraft = {
  sessionId: string;
  checkoutIntentId: string;
  brandId: string;
  disclosure?: CustomQueueDisclosureLine;
  queueDisclosureVersion?: string | null;
  sourceTitle: string;
  sourceType: string;
  sourceId: string;
  sourcePrimaryMediaUrl: string | null;
  sourceBrandName: string | null;
  currency: string;
  lineTotal: number;
  unitPrice: number;
};

type UnifiedCheckoutBlockedCustomLine = {
  type: 'CUSTOM_ORDER';
  sessionId: string;
  checkoutIntentId: string;
  sourceTitle: string;
  reason: string;
};

type UnifiedCheckoutFinalizeResult = {
  checkoutSessionId: string;
  orderIds: string[];
  customOrderIds: string[];
  summary: {
    currency: string;
    items: Array<{ name: string; quantity: number; price: number }>;
    subtotal: number;
    shippingCost: number;
    discount: number;
    grandTotal: number;
    shippingName: string;
    shippingCity: string;
    shippingState: string;
  };
};

type UnifiedFinalizationCompensationStatus =
  | 'PENDING_RETRY'
  | 'ESCALATED'
  | 'REFUND_REVIEW'
  | 'RESOLVED';

const CARD_VALIDATION_SESSION_METHOD = 'POST';
const CARD_VALIDATION_SESSION_PATH = '/payment/cards/validate';
const CARD_VALIDATION_SESSION_KEY_PREFIX = 'payment:card-validation:';
const DEFAULT_CARD_VALIDATION_TTL_MINUTES = 20;
const UNIFIED_QUOTE_TTL_MS = 15 * 60 * 1000;
const PAYMENT_VALIDATION_GATE_FLAG = 'PAYMENT_VALIDATION_GATE_ENABLED';
const PAYMENT_SAVED_METHODS_SECRET = 'PAYMENT_SAVED_METHODS_SECRET';

const TERMINAL_ATTEMPT_STATUSES = new Set<PaymentAttemptStatus>([
  'PAID',
  'FAILED',
  'CANCELLED',
  'EXPIRED',
]);

const PAYSTACK_WEBHOOK_IPS = [
  '52.31.139.75',
  '52.49.173.169',
  '52.214.14.220',
] as const;

const ACTIVE_UNIFIED_ATTEMPT_STATUSES: PaymentAttemptStatus[] = [
  'PENDING',
  'REQUIRES_ACTION',
  'PROCESSING',
];

const FINALIZATION_ESCALATION_FAILURE_THRESHOLD = 3;
const FINALIZATION_REFUND_REVIEW_FAILURE_THRESHOLD = 6;
const DEFAULT_PAYMENT_EVENT_RETENTION_DAYS = 180;
const DEFAULT_PAYMENT_RETRY_HISTORY_RETENTION_DAYS = 180;
const DEFAULT_PAYMENT_WEBHOOK_AUDIT_RETENTION_DAYS = 120;

const CHECKOUT_SHIPPING_RATES: Record<string, number> = {
  LAGOS: 2500,
  ABUJA: 3500,
  FCT: 3500,
  'PORT HARCOURT': 3500,
  RIVERS: 3500,
};

const CHECKOUT_DEFAULT_SHIPPING_RATE = 4000;

export { normalizeCheckoutShippingState };

@Injectable()
export class PaymentService implements OnModuleInit {
  private readonly logger = new Logger(PaymentService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly fxRateService: FxRateService,
    private readonly standardOrderFinanceSyncService: StandardOrderFinanceSyncService,
    private readonly customOrderFinanceSyncService: CustomOrderFinanceSyncService,
    private readonly notificationsService: NotificationsService,
    private readonly webhookEventsQueue: WebhookEventsQueueService,
    @Optional()
    private readonly monitoring?: MonitoringService,
    @Optional()
    private readonly legalService?: LegalService,
    @Optional()
    private readonly customOrderQueue?: CustomOrderQueueService,
    @Optional()
    @Inject(forwardRef(() => SubscriptionsService))
    private readonly subscriptions?: ForwardRefType<SubscriptionsService>,
    @Optional()
    private readonly queueRefunds?: CustomOrderQueueRefundsService,
    @Optional()
    private readonly telegramEvents?: TelegramEventsService,
    @Optional()
    @Inject('PAYMENT_PAYSTACK_BASE_URL')
    private readonly paystackVerificationBaseUrl = 'https://api.paystack.co',
    @Optional()
    private readonly standardRefunds?: StandardOrderRefundsService,
    @Optional()
    private readonly standardEscrow?: StandardOrderEscrowService,
    @Optional()
    private readonly brandBalance?: BrandBalanceService,
    @Optional()
    private readonly ledgerService?: LedgerService,
    @Optional()
    private readonly lateCaptureRecovery?: LateCaptureRecoveryService,
  ) {}

  onModuleInit(): void {
    const runtimeEnv = String(process.env.NODE_ENV ?? '')
      .trim()
      .toLowerCase();
    const isProduction = runtimeEnv === 'production';
    const isHostedNonDev = this.isHostedNonDevEnvironment();
    const hasLivePaystack = this.hasLivePaystackCredentialConfigured();

    if (hasLivePaystack && (process.env.PAYMENTS_MODE?.trim().toLowerCase() === 'mock' || this.allowPaymentSimulationFlagSet())) {
      throw new Error(
        'Mock payments and payment simulation cannot be enabled when a live Paystack secret key (sk_live_*) is configured.',
      );
    }

    if (!isProduction && !isHostedNonDev) {
      return;
    }

    if (this.isMockMode()) {
      throw new Error(
        isProduction
          ? 'PAYMENTS_MODE must be set to "live" in production.'
          : 'PAYMENTS_MODE must be set to "live" outside local development and automated test environments.',
      );
    }

    if (this.allowPaymentSimulationFlagSet()) {
      throw new Error(
        'ALLOW_PAYMENT_SIMULATION cannot be enabled outside local development and automated test environments.',
      );
    }

    if (!isProduction) {
      return;
    }

    if (!this.resolvePaystackSecret()) {
      throw new Error(
        `A Paystack secret is required in production. Configure one of: ${describePaystackSecretEnvKeys()}`,
      );
    }

    if (!this.hasRedisRuntimeConfiguration()) {
      throw new Error(
        'Redis configuration is required in production for payment queues and reconciliation (set REDIS_URL or REDIS_HOST/REDIS_PORT).',
      );
    }

    this.assertProductionCheckoutCallbackConfiguration();
  }

  async initializeUnifiedCheckout(
    dto: InitializeUnifiedCheckoutDto,
    userId: string,
    requestCorrelationId?: string | null,
    requestMetadata?: LegalRequestMetadata,
  ): Promise<PaymentInitResult> {
    const deliveryAcceptance = dto.standardDeliveryAcceptance;
    const checkoutPilot = this.standardDeliveryFlag() ? null : await readShopperPilot(this.prisma, userId);
    if (checkoutPilot && !deliveryAcceptance) throw deliveryRequote();
    if (deliveryAcceptance && (!(this.standardDeliveryFlag() || checkoutPilot) || deliveryAcceptance.accepted !== true ||
        dto.paymentMethod !== PaymentMethod.PAYSTACK || dto.acceptPaystackProviderFee !== true || dto.promoCode)) {
      throw deliveryRequote();
    }
    const customerName = String(dto.customerName ?? '').trim();
    if (!customerName) {
      throw new BadRequestException('Customer name is required');
    }

    const shippingAddress = this.asObject(dto.shippingAddress);
    const contactInfo = this.asObject(dto.contactInfo);
    const shippingState = String(shippingAddress.state ?? '').trim();
    if (!shippingState) {
      throw new BadRequestException('Shipping state is required');
    }

    const paymentRequestData = {
      ...(dto.paymentData ?? {}),
      email: dto.email,
    };
    const gatewayPaymentData = this.preparePaymentGatewayRequest(
      dto.paymentMethod,
      paymentRequestData,
    );
    const paymentData = this.preparePaymentRequest(
      dto.paymentMethod,
      paymentRequestData,
    );

    const callbackBaseUrl = this.resolveCallbackBaseUrl(dto.callbackUrl);
    const idempotencyKey = String(dto.idempotencyKey ?? '').trim();
    if (!idempotencyKey) {
      throw new BadRequestException(
        'Idempotency key is required for unified checkout initialization',
      );
    }
    const correlationId = this.resolveCorrelationId(
      requestCorrelationId ?? dto.correlationId ?? idempotencyKey,
      'unified-checkout',
    );

    await this.legalService?.recordAcceptedDocuments({
      userId,
      acceptances: this.extractLegalAcceptances(paymentData),
      requiredKeys: [LegalDocumentKey.PAYMENT_POLICY],
      source: LegalAcceptanceSource.CHECKOUT,
      surface: 'checkout',
      evidence: requestMetadata,
      metadata: {
        paymentMethod: dto.paymentMethod,
        channel: String(paymentData.channel ?? ''),
        idempotencyKey,
        correlationId,
      },
    });
    const providerMode = this.getProviderMode();
    const configuredFeePolicy = String(process.env.PAYSTACK_CUSTOMER_FEE_POLICY ?? '').trim();
    const customerFeePolicy = dto.paymentMethod === PaymentMethod.PAYSTACK && providerMode !== 'mock' && configuredFeePolicy
      ? configuredFeePolicy
      : null;


    return this.withUnifiedCheckoutInitializationLock(
      userId,
      correlationId,
      async () => {
        const now = new Date();

        const existingSession = await this.prisma.checkoutSession.findFirst({
          where: {
            buyerId: userId,
            idempotencyKey,
          },
          include: {
            paymentAttempt: true,
            lines: { orderBy: { lineOrder: 'asc' } },
            inventoryReservations: {
              where: { status: InventoryReservationStatus.RESERVED },
              select: {
                productId: true,
                productVariantId: true,
                reservedSize: true,
                quantity: true,
              },
            },
          },
          orderBy: { createdAt: 'desc' },
        });

        if (existingSession?.paymentAttempt) {
          const quoteFromExisting = this.asObject(existingSession.summaryJson).standardDeliveryQuoteId;
          if ((quoteFromExisting ?? null) !== (deliveryAcceptance?.quoteId ?? null)) throw deliveryRequote();
          this.assertExistingQueueDisclosure(existingSession.summaryJson, dto);
          const existingAttempt = existingSession.paymentAttempt;
          // Same-key recovery is always status-only, including expired active
          // attempts. The dedicated status/reconciliation route owns provider
          // verification and transitions; initialize must not invoke either.
          if (
            ACTIVE_UNIFIED_ATTEMPT_STATUSES.includes(
              existingAttempt.status as PaymentAttemptStatus,
            ) &&
            (!existingAttempt.expiresAt || existingAttempt.expiresAt > now)
          ) {
            this.assertExistingSessionMatchesRequest(
              existingSession,
              existingAttempt,
              {
                userId,
                shippingAddress,
                shippingState,
                paymentMethod: dto.paymentMethod,
                paymentData,
                gatewayPaymentData,
                validationSessionId: dto.validationSessionId,
              },
            );
            if (
              typeof this.prisma.cartItem?.findMany === 'function' &&
              typeof this.prisma.customOrderCheckoutSession?.findMany ===
                'function'
            ) {
              const reservedAdjustments =
                this.buildActiveReservedAdjustments(existingSession);
              const [standardDrafts, customResult] = await Promise.all([
                this.loadUnifiedStandardLineDrafts(
                  userId,
                  reservedAdjustments,
                ),
                this.loadUnifiedCustomLineDrafts(userId),
              ]);
              const currentSnapshot = this.computeUnifiedCheckoutSnapshot({
                userId,
                standardLineDrafts: standardDrafts,
                customLineDrafts: customResult.lines,
                ...(quoteFromExisting ? { lockedStandardShippingMinor: Number(toExactMinorUnits(existingSession.shippingCost,
                    existingSession.currency, { allowZero: true })) } : {}),
                shippingAddress,
                shippingState,
                paymentMethod: dto.paymentMethod,
                channel: String(gatewayPaymentData.channel ?? '')
                  .trim()
                  .toUpperCase(),
                savedCardId: this.resolveSavedCardIdForSnapshot(paymentData),
              });
              this.assertAcceptedCheckoutTotal(dto, currentSnapshot);
              if (
                !this.doesSessionMatchUnifiedSnapshot(
                  existingSession,
                  existingAttempt,
                  currentSnapshot,
                )
              ) {
                throw new ConflictException(
                  'Checkout contents, pricing, or shipping details changed since this request was initiated. Please start a fresh checkout.',
                );
              }
            }
          }

          this.logger.log(
            `Unified checkout replayed existing idempotent session ${existingSession.id} for ${existingAttempt.reference} (corr=${correlationId})`,
          );

          return {
            ...this.buildRecoveryOnlyInitResult(existingAttempt,true),
            checkoutSessionId: existingSession.id,
            summary: this.asObject(
              existingSession.summaryJson,
            ) as PaymentInitResult['summary'],
            blockedLines:
              (this.asObject(existingSession.blockedLinesJson)
                .items as PaymentInitResult['blockedLines']) ?? [],
          };
        }

        let activeSession = await this.prisma.checkoutSession.findFirst({
          where: {
            buyerId: userId,
            status: {
              in: [
                CheckoutSessionStatus.PENDING_PAYMENT,
                CheckoutSessionStatus.PAYMENT_PROCESSING,
              ],
            },
          },
          include: {
            paymentAttempt: true,
            lines: { orderBy: { lineOrder: 'asc' } },
            inventoryReservations: {
              where: { status: InventoryReservationStatus.RESERVED },
              select: {
                productId: true,
                productVariantId: true,
                reservedSize: true,
                quantity: true,
              },
            },
          },
          orderBy: { createdAt: 'desc' },
        });

        if (activeSession?.paymentAttempt) {
          const activeQuote = this.asObject(activeSession.summaryJson).standardDeliveryQuoteId;
          if ((activeQuote ?? null) !== (deliveryAcceptance?.quoteId ?? null) && (activeQuote || deliveryAcceptance)) {
            throw new ConflictException({ code: 'STANDARD_DELIVERY_ACTIVE_CHECKOUT',
              message: 'Finish or cancel the existing checkout before accepting a different delivery quote.' });
          }
          const activeAttempt = activeSession.paymentAttempt;
          const isActiveStatus = ACTIVE_UNIFIED_ATTEMPT_STATUSES.includes(
            activeAttempt.status as PaymentAttemptStatus,
          );
          if (
            isActiveStatus &&
            activeAttempt.expiresAt &&
            activeAttempt.expiresAt <= now
          ) {
            const disposition = await this.settleAttemptBeforeReplacement(
              activeAttempt,
              userId,
              correlationId,
            );
            if (disposition !== 'CLEAR') {
              throw this.replacementBlockedError(disposition, activeAttempt.reference);
            }
            await this.applyAttemptStatus(
              activeAttempt.reference,
              userId,
              'EXPIRED',
              'verify',
              {
                eventPayload: {
                  reason: 'UNIFIED_ATTEMPT_REUSED_AFTER_EXPIRY',
                },
                responseSnapshotPatch: {
                  expiredAt: new Date().toISOString(),
                },
              },
            );
            activeSession = null;
          } else if (!isActiveStatus) {
            activeSession = null;
          }
        }

        const activeReservedAdjustments =
          this.buildActiveReservedAdjustments(activeSession);
        const [standardLineDrafts, customLineResult] = await Promise.all([
          this.loadUnifiedStandardLineDrafts(userId, activeReservedAdjustments),
          this.loadUnifiedCustomLineDrafts(userId),
        ]);
        this.assertUnifiedStandardLineMeasurementSnapshots(standardLineDrafts);

        const customLineDrafts = customLineResult.lines;
        const blockedCustomLines = customLineResult.blocked;
        if (customLineDrafts.length) {
          if (!this.customOrderQueue)
            throw new BadRequestException('Custom-order queue is unavailable');
          const intents = await this.prisma.customOrderCheckoutIntent.findMany({
            where: {
              id: { in: customLineDrafts.map((line) => line.checkoutIntentId) },
              buyerId: userId,
            },
            select: { configurationId: true },
          });
          const configurations =
            await this.prisma.customOrderConfiguration.findMany({
              where: {
                id: { in: intents.map((intent) => intent.configurationId) },
              },
              select: { brandId: true },
            });
          await this.customOrderQueue.assertIntakeForBrands(userId,
            configurations.map((configuration) => configuration.brandId));
        }

        if (standardLineDrafts.length === 0 && customLineDrafts.length === 0) {
          throw new BadRequestException(
            blockedCustomLines.length > 0
              ? 'No payable lines are ready. Re-lock expired custom lines before retrying checkout.'
              : 'Your bag is empty. Add at least one item before checkout.',
          );
        }

        const deliverySelection = deliveryAcceptance
          ? await this.loadPendingSellerDeliverySelection(userId, deliveryAcceptance.quoteId, now)
          : null;
        if (deliveryAcceptance && (!deliverySelection || customLineDrafts.length || blockedCustomLines.length ||
            !customerFeePolicy || gatewayPaymentData.useSavedCard || this.hasRawPaystackCardDetails(gatewayPaymentData))) {
          throw deliveryRequote();
        }
        const acceptedDelivery = deliverySelection && deliveryAcceptance
          ? await this.buildSellerDeliveryOffer(this.prisma, userId, deliverySelection,
              standardLineDrafts, deliveryAcceptance.quoteId, now)
          : null;
        if (deliveryAcceptance && (!acceptedDelivery || !this.checkoutDestinationMatches(acceptedDelivery.address, shippingAddress)))
          throw deliveryRequote();
        const currentSnapshot = this.computeUnifiedCheckoutSnapshot({
          userId,
          standardLineDrafts,
          customLineDrafts,
          ...(acceptedDelivery ? { lockedStandardShippingMinor: acceptedDelivery.offer.terms.shippingMinor } : {}),
          shippingAddress,
          shippingState,
          paymentMethod: dto.paymentMethod,
          channel: String(gatewayPaymentData.channel ?? '')
            .trim()
            .toUpperCase(),
          savedCardId: this.resolveSavedCardIdForSnapshot(paymentData),
        });
        const {
          currency,
          standardSubtotal,
          customSubtotal,
          shippingCost,
          discountAmount,
          subtotal,
          grandTotal,
          snapshotDigest,
        } = currentSnapshot;
        void standardSubtotal;
        void customSubtotal;
        if (customerFeePolicy && (dto.expectedTotalMinor == null || dto.expectedCurrency !== currentSnapshot.currency || currentSnapshot.currency !== 'NGN')) {
          throw new ConflictException('Review the current NGN order total and payment processing fee before checkout.');
        }
        this.assertAcceptedCheckoutTotal(dto, currentSnapshot);
        if (grandTotal > MAX_CHECKOUT_TOTAL_NGN) {
          throw new BadRequestException({ code: 'CHECKOUT_TOTAL_LIMIT_EXCEEDED', message: 'The maximum checkout total, including shipping, is NGN 5,000,000.' });
        }

        const queueContextDigest = customLineDrafts.length ? this.customQueueContextDigest(standardLineDrafts,shippingAddress,shippingState,
          currency,shippingCost,discountAmount,grandTotal,deliveryAcceptance?.quoteId ?? null) : null;

        if (activeSession?.paymentAttempt) {
          const activeAttempt = activeSession.paymentAttempt;
          const validationSessionChanged = Boolean(
            dto.validationSessionId &&
              activeAttempt.cardValidationSessionId &&
              String(dto.validationSessionId).trim() !==
                String(activeAttempt.cardValidationSessionId).trim(),
          );
          if (
            !validationSessionChanged &&
            this.doesSessionMatchUnifiedSnapshot(
              activeSession,
              activeAttempt,
              currentSnapshot,
            )
          ) {
            if (this.queueDisclosureRequiredForLines(customLineDrafts) && !dto.customQueueDisclosureAcceptance) throw queueDisclosureRequote();
            this.assertExistingQueueDisclosure(activeSession.summaryJson, dto);
            this.logger.log(
              `Unified checkout reused matching active session ${activeSession.id} for ${activeAttempt.reference} (corr=${correlationId})`,
            );

            return {
              ...this.buildRecoveryOnlyInitResult(activeAttempt,true),
              checkoutSessionId: activeSession.id,
              summary: this.asObject(
                activeSession.summaryJson,
              ) as PaymentInitResult['summary'],
              blockedLines:
                (this.asObject(activeSession.blockedLinesJson)
                  .items as PaymentInitResult['blockedLines']) ?? [],
            };
          }

          await this.preflightCustomQueueDisclosure(dto,userId,customLineDrafts,currency,grandTotal,queueContextDigest);
          const disposition = await this.settleAttemptBeforeReplacement(
            activeAttempt,
            userId,
            correlationId,
          );
          if (disposition !== 'CLEAR') {
            throw this.replacementBlockedError(disposition, activeAttempt.reference);
          }

          await this.applyAttemptStatus(
            activeAttempt.reference,
            userId,
            'CANCELLED',
            'initialize',
            {
              correlationId,
              eventPayload: {
                reason: 'CHECKOUT_SESSION_SUPERSEDED',
                supersededByIdempotencyKey: idempotencyKey,
                supersededByCorrelationId: correlationId,
                previousDigest:
                  this.asObject(activeSession.summaryJson).snapshotDigest ??
                  null,
                nextDigest: snapshotDigest,
              },
              responseSnapshotPatch: {
                supersededAt: new Date().toISOString(),
                supersededByCorrelationId: correlationId,
                supersededReason: 'CHECKOUT_STATE_CHANGED',
              },
            },
          );
        }

        await this.preflightCustomQueueDisclosure(dto,userId,customLineDrafts,currency,grandTotal,queueContextDigest);
        await this.assertBuyerReservationAllowance(userId);

        const validatedCardSession =
          await this.resolveCardValidationSessionForInitialize({
            paymentMethod: dto.paymentMethod,
            validationSessionId: dto.validationSessionId,
            userId,
            gatewayPaymentData,
            sanitizedPaymentData: paymentData,
          });

        const settlementQuote = await this.fxRateService.quoteAndPersist({
          from: currency,
          amount: grandTotal,
          actorId: userId,
        });
        const reference = `TH-UC-${Date.now()}-${uuidv4().slice(0, 8)}`;
        const admittedAt = new Date();
        const initialAttemptExpiresAt = new Date(
          admittedAt.getTime() + 30 * 60 * 1000,
        );
        const requestedGateway = String(dto.paymentMethod);
        if (requestedGateway === 'PAYSTACK') {
          enforceCheckoutPaystackAdmission(userId, Boolean(gatewayPaymentData.useSavedCard), reason => {
            this.logger.warn(`Checkout admission denied: reason=${reason}`);
          });
        }

        const created = await this.prisma.$transaction(async (tx) => {
          await this.consumeCardValidationSessionForInitialize(
            tx,
            userId,
            validatedCardSession,
          );

          const reservedLines = standardLineDrafts.filter(line => line.reserveInventory);
          const lockCurrentInventory = async () => {
            const inventory = await lockCheckoutProducts(tx, standardLineDrafts.map(line => line.productId));
            const unavailable = standardLineDrafts.find(line => !isSellableAfterLock(inventory.get(line.productId.toLowerCase()) ?? inventory.get(line.productId)));
            if (unavailable) {
              throw new BadRequestException(`Product is no longer available: ${unavailable.productName}`);
            }
            await lockCheckoutVariants(tx, reservedLines.flatMap(line => line.variantId ? [line.variantId] : []));
            return inventory;
          };
          // Mixed checkout must acquire product/variant locks before the new
          // brand and intent locks; standard-only keeps its original order.
          const mixedInventory = customLineDrafts.length ? await lockCurrentInventory() : null;
          const acceptedQueueOffer = await this.lockAndValidateCustomQueueDisclosure(tx,dto,userId,customLineDrafts,currency,grandTotal,
            queueContextDigest,{standardLineDrafts,shippingAddress,shippingState,discountAmount,shippingCost,deliveryQuoteId:deliveryAcceptance?.quoteId ?? null});
          const queueAcceptedAt = acceptedQueueOffer ? new Date() : null;

          const checkoutSession = await tx.checkoutSession.create({
            data: {
              buyerId: userId,
              status: CheckoutSessionStatus.PAYMENT_PROCESSING,
              idempotencyKey,
              paymentMethod: dto.paymentMethod,
              shippingAddressJson: shippingAddress as Prisma.InputJsonValue,
              contactInfoJson: contactInfo as Prisma.InputJsonValue,
              customerName,
              currency,
              subtotal: new Prisma.Decimal(subtotal.toFixed(2)),
              shippingCost: new Prisma.Decimal(shippingCost.toFixed(2)),
              discountAmount: new Prisma.Decimal(discountAmount.toFixed(2)),
              grandTotal: new Prisma.Decimal(grandTotal.toFixed(2)),
              summaryJson: {
                items: [
                  ...standardLineDrafts.map((line) => ({
                    name: line.productName,
                    quantity: line.quantity,
                    price: line.unitPrice,
                  })),
                  ...customLineDrafts.map((line) => ({
                    name: `${line.sourceTitle} (Custom)`,
                    quantity: 1,
                    price: line.unitPrice,
                  })),
                ],
                subtotal,
                shippingCost,
                discount: discountAmount,
                grandTotal,
                shippingName: customerName,
                shippingCity: String(shippingAddress.city ?? ''),
                shippingState,
                snapshotDigest,
                ...(deliveryAcceptance ? { standardDeliveryQuoteId: deliveryAcceptance.quoteId } : {}),
                ...(acceptedQueueOffer ? { customQueueDisclosureQuoteId: dto.customQueueDisclosureAcceptance!.quoteId,
                  customQueueDisclosureDigest: acceptedQueueOffer.digest,
                  customQueueDisclosureVersion: acceptedQueueOffer.version,
                  customQueueDisclosurePaymentPolicyVersion: acceptedQueueOffer.paymentPolicyVersion,
                  customQueueDisclosureAcceptedAt: queueAcceptedAt!.toISOString() } : {}),
              } as Prisma.InputJsonValue,
              blockedLinesJson: {
                items: blockedCustomLines,
              } as Prisma.InputJsonValue,
              expiresAt: initialAttemptExpiresAt,
            },
          });

          const acceptedQueueEvidence = acceptedQueueOffer ? await consumeQueueDisclosure(tx,acceptedQueueOffer,
            dto.customQueueDisclosureAcceptance!,checkoutSession.id,queueAcceptedAt!) : null;

          const lockedInventory = mixedInventory ?? await lockCurrentInventory();

          let pilotPermitId: string | null = null;
          let lateTestWindow: LateTestWindow | null = null;
          let lateTestBound: LateTestBoundScope | null = null;
          if (deliverySelection && deliveryAcceptance) {
            const sellerIds = [...new Set(standardLineDrafts.map(line => line.brandId))].sort();
            await tx.$queryRaw`SELECT "_id" FROM "UserProfile" WHERE "userId" = ${userId}::uuid FOR SHARE`;
            await tx.$queryRaw`SELECT "_id" FROM "StorePolicy" WHERE "brandId" IN (${Prisma.join(sellerIds.map(id => Prisma.sql`${id}::uuid`))}) ORDER BY "brandId" FOR SHARE`;
            const freshLines = await this.loadUnifiedStandardLineDrafts(userId, null, tx);
            const fresh = await this.buildSellerDeliveryOffer(tx, userId, deliverySelection, freshLines,
              deliveryAcceptance.quoteId, new Date());
            if (!fresh || !acceptedDelivery || !this.checkoutDestinationMatches(fresh.address, shippingAddress) ||
                this.stableJsonSerialize(fresh.offer.terms) !== this.stableJsonSerialize(acceptedDelivery.offer.terms)) {
              throw deliveryRequote();
            }
            await acceptDurableStandardDeliveryQuote(tx, { buyerId: userId, addressId: deliverySelection.addressId,
              sessionId: checkoutSession.id, quoteId: deliveryAcceptance.quoteId, now: new Date() }, fresh);
            if (!this.standardDeliveryFlag()) {
              if (freshLines.length !== 1 || !freshLines[0].variantId) throw deliveryRequote();
              pilotPermitId = await bindShopperPilot(tx, { shopperId: userId, sellerId: freshLines[0].brandId,
                variantId: freshLines[0].variantId, destinationId: deliverySelection.destinationId,
                quoteId: deliveryAcceptance.quoteId, checkoutSessionId: checkoutSession.id, reference });
              if (process.env.STANDARD_DELIVERY_LATE_CAPTURE_TEST_ENABLED === 'true') {
                lateTestBound = {permitId:pilotPermitId, shopperId:userId,
                sellerId:freshLines[0].brandId,variantId:freshLines[0].variantId,
                quoteId:deliveryAcceptance.quoteId,merchant:String(process.env.PAYSTACK_MERCHANT_ID ?? '').trim(),checkoutSessionId:checkoutSession.id,
                reference,destinationId:deliverySelection.destinationId,provider:requestedGateway,providerMode,currency,
                channel:String(gatewayPaymentData.channel ?? 'CARD'),admittedAt,
                hostedCardOnly:!gatewayPaymentData.useSavedCard && !gatewayPaymentData.savedCardId &&
                  !gatewayPaymentData.saveNewCard && !gatewayPaymentData.saveNewCardConsent &&
                  !paymentData.saveNewCard && !paymentData.saveNewCardConsent &&
                  !this.hasRawPaystackCardDetails(gatewayPaymentData) && !validatedCardSession &&
                  customerFeePolicy===PAYSTACK_LOCAL_CUSTOMER_FEE_POLICY && dto.acceptPaystackProviderFee===true,
                reservedSingleStandardLine:standardLineDrafts.length===1 && customLineDrafts.length===0 &&
                  standardLineDrafts[0].quantity===1 && standardLineDrafts[0].reserveInventory &&
                  standardLineDrafts[0].variantId===freshLines[0].variantId};
                lateTestWindow = await exactLateTestWindow(tx, lateTestBound);
              }
            }
          }
          for (let index = 0; index < standardLineDrafts.length; index += 1) {
            const line = standardLineDrafts[index];
            const createdLine = await tx.checkoutSessionLine.create({
              data: {
                checkoutSessionId: checkoutSession.id,
                lineType: CheckoutSessionLineType.STANDARD_ITEM,
                status: line.reserveInventory
                  ? CheckoutSessionLineStatus.RESERVED
                  : CheckoutSessionLineStatus.PENDING,
                lineOrder: index,
                brandId: line.brandId,
                productId: line.productId,
                cartItemId: line.cartItemId,
                quantity: line.quantity,
                unitPrice: new Prisma.Decimal(line.unitPrice.toFixed(2)),
                lineTotal: new Prisma.Decimal(line.lineTotal.toFixed(2)),
                currency: line.currency,
                selectedSize: line.selectedSize,
                selectedColor: line.selectedColor,
                itemSnapshotJson: {
                  name: line.productName,
                  thumbnail: line.thumbnail,
                  sizingMode: line.sizingMode,
                  requiredMeasurementKeys: line.requiredMeasurementKeys,
                  sizeFitData: line.sizeFitData,
                  sizeRecommendationSnapshot: line.sizeRecommendationSnapshot,
                  sourceSection: line.sourceSection,
                  recoverySelection: captureStandardCheckoutSelectionV1(line),
                } as Prisma.InputJsonValue,
                sizeRecommendationSnapshot:
                  line.sizeRecommendationSnapshot &&
                  Object.keys(line.sizeRecommendationSnapshot).length > 0
                    ? (line.sizeRecommendationSnapshot as Prisma.InputJsonValue)
                    : undefined,
              },
            });

            await this.reserveUnifiedStandardLineInventory(
              tx,
              checkoutSession.id,
              createdLine.id,
              line,
              initialAttemptExpiresAt,
              lockedInventory,
            );
          }

          const createdCustomCheckoutLines: Array<{
            checkoutIntentId: string;
            checkoutSessionLineId: string;
            sessionId: string;
          }> = [];

          for (let index = 0; index < customLineDrafts.length; index += 1) {
            const line = customLineDrafts[index];
            const createdCustomLine = await tx.checkoutSessionLine.create({
              data: {
                checkoutSessionId: checkoutSession.id,
                lineType: CheckoutSessionLineType.CUSTOM_ORDER,
                status: CheckoutSessionLineStatus.PENDING,
                lineOrder: standardLineDrafts.length + index,
                checkoutIntentId: line.checkoutIntentId,
                quantity: 1,
                unitPrice: new Prisma.Decimal(line.unitPrice.toFixed(2)),
                lineTotal: new Prisma.Decimal(line.lineTotal.toFixed(2)),
                currency: line.currency,
                itemSnapshotJson: {
                  sourceType: line.sourceType,
                  sourceId: line.sourceId,
                  sourceTitle: line.sourceTitle,
                  sourcePrimaryMediaUrl: line.sourcePrimaryMediaUrl,
                  sourceBrandName: line.sourceBrandName,
                } as Prisma.InputJsonValue,
                metadataJson: {
                  sessionId: line.sessionId,
                } as Prisma.InputJsonValue,
              },
            });

            createdCustomCheckoutLines.push({
              checkoutIntentId: line.checkoutIntentId,
              checkoutSessionLineId: createdCustomLine.id,
              sessionId: line.sessionId,
            });
          }

          if (customerFeePolicy && (
            customerFeePolicy !== PAYSTACK_LOCAL_CUSTOMER_FEE_POLICY ||
            String(process.env.PAYSTACK_CUSTOMER_FEE_MERCHANT_ID ?? '').trim() !== paystackMerchant()
          )) {
            throw new ServiceUnavailableException('Payment processing fee configuration is unavailable for this checkout. Please try again later.');
          }
          if (customerFeePolicy && (dto.acceptPaystackProviderFee !== true ||
            gatewayPaymentData.useSavedCard || this.hasRawPaystackCardDetails(gatewayPaymentData))) {
            throw new BadRequestException('Confirm the payment processing fee and use secure hosted checkout to review the final charge.');
          }
          const createdAttempt = await tx.paymentAttempt.create({
            data: {
              buyerId: userId,
              subjectType: PaymentSubjectType.UNIFIED_CHECKOUT,
              correlationId,
              checkoutSessionId: checkoutSession.id,
              checkoutIntentId:
                customLineDrafts.length === 1
                  ? customLineDrafts[0].checkoutIntentId
                  : null,
              savedPaymentMethodId:
                validatedCardSession?.savedPaymentMethodId ?? null,
              cardValidationSessionId:
                validatedCardSession?.canonicalSessionId ?? null,
              provider: requestedGateway,
              ...(requestedGateway === 'PAYSTACK' && providerMode !== 'mock'
                ? { paystackMerchantId: paystackMerchant(), paystackEnvironment: 'test' } : {}),
              providerMode: requestedGateway === 'PAYSTACK' && providerMode !== 'mock' ? 'test' : providerMode,
              providerReference: null,
              providerTransactionId: null,
              providerAccessCode: null,
              providerChannel:
                typeof gatewayPaymentData.channel === 'string'
                  ? gatewayPaymentData.channel
                  : null,
              paymentMethod: dto.paymentMethod,
              channel:
                typeof gatewayPaymentData.channel === 'string'
                  ? gatewayPaymentData.channel
                  : null,
              status: 'PROCESSING',
              reference,
              idempotencyKey,
              callbackUrl: callbackBaseUrl,
              authorizationUrl: null,
              amount: grandTotal,
              currency,
              settlementCurrency: this.fxRateService.getBaseCurrency(),
              settlementAmount: settlementQuote.convertedAmount,
              exchangeRateSnapshotId: settlementQuote.snapshot.id,
              orderIds: [],
              unifiedCheckoutManifestJson: {
                standardLineCount: standardLineDrafts.length,
                ...(standardLineDrafts.length ? { standardSettlementAdmission: 'BUYER_CONFIRMATION_IMMEDIATE_V1' } : {}),
                customLineCount: customLineDrafts.length,
                blockedLines: blockedCustomLines,
              } as Prisma.InputJsonValue,
              requestSnapshot: { ...paymentData, customerFeePolicy, ...(customerFeePolicy ? {
                customerFeeAcceptedAt: new Date().toISOString(),
                customerFeeEstimate: estimatePaystackLocalCustomerFee(Number(toExactMinorUnits(grandTotal, currency))),
              } : {}) } as Prisma.InputJsonValue,
              responseSnapshot: {
                gatewayInitializationStatus: 'PENDING',
                gatewayInitializationQueuedAt: new Date().toISOString(),
              } as Prisma.InputJsonValue,
              nextAction: null,
              bankAccount: null,
              expiresAt: initialAttemptExpiresAt,
              holdDeadlineAt: checkoutHoldDeadline(
                admittedAt,
                initialAttemptExpiresAt,
              ),
            },
          });
          if (acceptedQueueEvidence) await tx.paymentEvent.create({data:{
            paymentAttemptId: createdAttempt.id,type:'CUSTOM_QUEUE_DISCLOSURE_ACCEPTED',
            source:'initialize',correlationId,processedAt:new Date(),
            payload:acceptedQueueEvidence as unknown as Prisma.InputJsonValue,
          }});
          if (pilotPermitId) await tx.paymentEvent.create({ data: {
            paymentAttemptId: createdAttempt.id, type: 'STANDARD_DELIVERY_PILOT_BOUND', source: 'standard-delivery-pilot',
            correlationId, processedAt: new Date(), payload: { pilotPermitId, reference, quoteId: deliveryAcceptance!.quoteId },
          } });

          const uniqueCustomIntentLinks = Array.from(
            new Map(
              createdCustomCheckoutLines.map((line) => [
                line.checkoutIntentId,
                line,
              ]),
            ).values(),
          );

          if (uniqueCustomIntentLinks.length > 0) {
            await tx.paymentAttemptCheckoutIntentLink.createMany({
              data: uniqueCustomIntentLinks.map((line) => ({
                id: uuidv4(),
                paymentAttemptId: createdAttempt.id,
                checkoutIntentId: line.checkoutIntentId,
                checkoutSessionId: checkoutSession.id,
                checkoutSessionLineId: line.checkoutSessionLineId,
                status: 'PENDING',
                metadataJson: {
                  customCheckoutSessionId: line.sessionId,
                } as Prisma.InputJsonValue,
              })),
              skipDuplicates: true,
            });
          }

          if (customLineDrafts.length > 0) {
            await tx.customOrderCheckoutSession.updateMany({
              where: {
                buyerId: userId,
                customOrderId: null,
                checkoutIntentId: {
                  in: customLineDrafts.map((line) => line.checkoutIntentId),
                },
              },
              data: {
                status: CustomOrderCheckoutStatus.PAYMENT_INITIATED,
                paymentInitiatedAt: new Date(),
                lastAttemptId: createdAttempt.id,
                lastAttemptReference: createdAttempt.reference,
                lastAttemptStatus: createdAttempt.status,
                attemptsCount: { increment: 1 },
                resumePath: this.buildPaymentReturnPath(
                  createdAttempt.reference,
                  requestedGateway,
                ),
                abandonedAt: null,
              },
            });
          }

          await tx.paymentEvent.create({
            data: {
              paymentAttemptId: createdAttempt.id,
              type: 'INITIALIZATION_PENDING',
              source: 'initialize',
              correlationId,
              payload: {
                paymentMethod: dto.paymentMethod,
                gateway: requestedGateway,
                channel:
                  typeof gatewayPaymentData.channel === 'string'
                    ? gatewayPaymentData.channel
                    : null,
                status: 'PROCESSING',
                subjectType: PaymentSubjectType.UNIFIED_CHECKOUT,
                checkoutSessionId: checkoutSession.id,
                correlationId,
                providerMode: createdAttempt.providerMode,
              },
            },
          });

          return {
            attempt: createdAttempt,
            checkoutSession,
            lateTestWindow,
            lateTestBound,
          };
        }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });

        let gatewayResult: GatewayInitializationResult;
        try {
          gatewayResult = await this.initializeGateway(
            dto.paymentMethod,
            reference,
            gatewayPaymentData,
            grandTotal,
            currency,
            callbackBaseUrl,
            { buyerId: userId },
          );
        } catch (error) {
          if (error instanceof ProviderSubmissionUncertainError) {
            const uncertainAttempt = await this.markAttemptSubmissionUncertain(
              created.attempt.id,
              reference,
              correlationId,
            );
            return {
              ...this.buildRecoveryOnlyInitResult(uncertainAttempt,false),
              checkoutSessionId: created.checkoutSession.id,
              summary: this.asObject(
                created.checkoutSession.summaryJson,
              ) as PaymentInitResult['summary'],
              blockedLines: blockedCustomLines,
            };
          }
          this.emitReliabilityAlert('PAYMENT_PROVIDER_INITIALIZATION_FAILED', {
            gateway: requestedGateway,
            reference,
            paymentAttemptId: created.attempt.id,
            checkoutSessionId: created.checkoutSession.id,
            correlationId,
            error: this.extractErrorMessage(error),
          });
          await this.applyAttemptStatus(
            reference,
            userId,
            'FAILED',
            'initialize',
            {
              correlationId,
              eventPayload: {
                reason: 'PROVIDER_INITIALIZATION_FAILED',
                gateway: requestedGateway,
              },
              responseSnapshotPatch: {
                gatewayInitializationStatus: 'FAILED',
                gatewayInitializationFailedAt: new Date().toISOString(),
                gatewayInitializationError: this.extractErrorMessage(error),
              },
            },
          );
          throw new BadRequestException(
            'Unable to initialize payment. Please retry checkout.',
          );
        }

        const ordinaryGatewayExpiresAt = gatewayResult.expiresAt
          ? new Date(gatewayResult.expiresAt) : initialAttemptExpiresAt;
        const ordinaryHoldDeadline = checkoutHoldDeadline(admittedAt,initialAttemptExpiresAt,gatewayResult.expiresAt ?? null);
        const expectedHostedCard = expectedLateTestHostedCard(gatewayResult,reference);

        const initializedAttempt = await this.prisma.$transaction(
          async (tx) => {
            const current = await lockPaymentAttempt(tx, reference);
            if (!current || current.status !== 'PROCESSING') {
              if (current && created.lateTestWindow) await tx.paymentEvent.create({data:{
                paymentAttemptId:current.id,type:'STANDARD_DELIVERY_LATE_TEST_WINDOW_ABORTED',source:'standard-delivery-pilot',
                correlationId,processedAt:new Date(),payload:{reference,reason:'ATTEMPT_NO_LONGER_PROCESSING'}}});
              return current ?? created.attempt;
            }
            // Initial admission always used ordinary timings. Only the exact hosted
            // result, under the original attempt lock and intact one-line reservation,
            // can change all three deadlines within this transaction.
            const shortWindow = created.lateTestWindow && created.lateTestBound && expectedHostedCard &&
              current.id===created.attempt.id
              ? await confirmExactLateTestWindow(tx,created.lateTestBound,current,initialAttemptExpiresAt,ordinaryHoldDeadline)
              : null;
            const gatewayAttemptExpiresAt = shortWindow?.deadline ?? ordinaryGatewayExpiresAt;
            const updatedAttempt = await tx.paymentAttempt.update({
              where: { id: created.attempt.id },
              data: {
                provider: gatewayResult.gateway,
                providerReference: gatewayResult.providerReference,
                providerTransactionId: gatewayResult.providerTransactionId,
                providerAccessCode: gatewayResult.providerAccessCode,
                providerChannel:
                  gatewayResult.providerChannel ?? gatewayResult.channel,
                channel: gatewayResult.channel,
                status: gatewayResult.status,
                callbackUrl: gatewayResult.callbackUrl ?? callbackBaseUrl,
                authorizationUrl: gatewayResult.authorizationUrl,
                responseSnapshot: (gatewayResult.responseSnapshot ??
                  null) as unknown as Prisma.InputJsonValue,
                nextAction: (gatewayResult.nextAction ??
                  null) as unknown as Prisma.InputJsonValue,
                bankAccount: (gatewayResult.bankAccount ??
                  null) as unknown as Prisma.InputJsonValue,
                expiresAt: gatewayAttemptExpiresAt,
                holdDeadlineAt: shortWindow?.deadline ?? ordinaryHoldDeadline,
              },
            });

            await tx.checkoutSession.update({
              where: { id: created.checkoutSession.id },
              data: { expiresAt: gatewayAttemptExpiresAt },
            });

            if (shortWindow) await tx.paymentEvent.create({data:{
              paymentAttemptId:updatedAttempt.id,type:'STANDARD_DELIVERY_LATE_TEST_WINDOW_BOUND',
              source:'standard-delivery-pilot',correlationId,processedAt:new Date(),
              payload:lateTestWindowAudit(shortWindow,ordinaryHoldDeadline),
            }});
            else if (created.lateTestWindow) await tx.paymentEvent.create({data:{
              paymentAttemptId:updatedAttempt.id,type:'STANDARD_DELIVERY_LATE_TEST_WINDOW_ABORTED',source:'standard-delivery-pilot',
              correlationId,processedAt:new Date(),payload:{reference,reason:'HOSTED_RESPONSE_OR_BINDING_CHANGED'},
            }});

            if (customLineDrafts.length > 0) {
              await tx.customOrderCheckoutSession.updateMany({
                where: {
                  buyerId: userId,
                  customOrderId: null,
                  checkoutIntentId: {
                    in: customLineDrafts.map((line) => line.checkoutIntentId),
                  },
                },
                data: {
                  lastAttemptStatus: updatedAttempt.status,
                  resumePath: this.buildPaymentReturnPath(
                    updatedAttempt.reference,
                    gatewayResult.gateway,
                  ),
                },
              });
            }

            await tx.paymentEvent.create({
              data: {
                paymentAttemptId: updatedAttempt.id,
                type: 'INITIALIZED',
                source:
                  providerMode === 'mock' ? 'mock-initialize' : 'initialize',
                correlationId,
                payload: {
                  paymentMethod: dto.paymentMethod,
                  gateway: gatewayResult.gateway,
                  channel: gatewayResult.channel,
                  status: gatewayResult.status,
                  subjectType: PaymentSubjectType.UNIFIED_CHECKOUT,
                  checkoutSessionId: created.checkoutSession.id,
                  correlationId,
                },
              },
            });

            return updatedAttempt;
          },
        );

        return {
          ...this.buildInitResultFromAttempt(initializedAttempt),
          checkoutSessionId: created.checkoutSession.id,
          summary: this.asObject(
            created.checkoutSession.summaryJson,
          ) as PaymentInitResult['summary'],
          blockedLines: blockedCustomLines,
        };
      },
    );
  }

  private async settleAttemptBeforeReplacement(
    attempt: NonNullable<PaymentAttemptRecord>,
    userId: string,
    correlationId: string,
  ): Promise<'CLEAR' | 'PAID' | 'PENDING'> {
    const gateway = String(attempt.provider || '').trim().toUpperCase();
    if (gateway !== 'PAYSTACK' || this.getProviderModeForAttempt(attempt) !== 'live') {
      return 'CLEAR';
    }
    const snapshot = this.asObject(attempt.responseSnapshot);
    const submitted =
      Boolean(attempt.providerReference || attempt.providerAccessCode) ||
      snapshot.gatewayInitializationStatus === 'UNCERTAIN' ||
      attempt.status === 'REQUIRES_ACTION' ||
      attempt.status === 'PENDING';
    if (!submitted) {
      return 'CLEAR';
    }

    const pendingUnlessDeadline = async (): Promise<'CLEAR' | 'PENDING'> => {
      const now = new Date();
      if (!isHoldDeadlineReached(now, attempt)) {
        return 'PENDING';
      }
      await this.releaseHoldAtDeadline(attempt, now, 'replacement-check');
      return 'CLEAR';
    };

    let verification: Awaited<ReturnType<PaymentService['verifyPaystackAttempt']>>;
    try {
      verification = await this.verifyPaystackAttempt(attempt);
    } catch (error) {
      const createdAt = attempt.createdAt ? new Date(attempt.createdAt).getTime() : Date.now();
      const settledLongEnough =
        snapshot.gatewayInitializationStatus !== 'UNCERTAIN' ||
        Date.now() - createdAt > UNCERTAIN_SUBMISSION_NOT_FOUND_GRACE_MS;
      return error instanceof PaystackTransactionNotFoundError && settledLongEnough
        ? 'CLEAR'
        : pendingUnlessDeadline();
    }
    if (evidenceNeedsReview(verification.evidence?.outcome)) {
      await this.recordProviderEvidenceDiscrepancy(
        attempt,
        verification.evidence,
        'replacement-check',
        null,
        correlationId,
      );
      return pendingUnlessDeadline();
    }
    if (verification.status === 'PAID') {
      await this.applyAttemptStatus(attempt.reference, userId, 'PAID', 'verify', {
        correlationId,
        eventPayload: { reason: 'VERIFIED_BEFORE_REPLACEMENT' },
        responseSnapshotPatch: {
          ...snapshot,
          providerVerificationStatus: 'PAID',
          providerVerificationTransactionId: verification.transactionId,
          providerVerificationVerifiedAt: new Date().toISOString(),
        },
        providerAuthorization: verification.authorization,
        providerReference: verification.reference,
        providerTransactionId: verification.transactionId,
        providerChannel: verification.channel,
      });
      return 'PAID';
    }
    return verification.status === 'PROCESSING' ? pendingUnlessDeadline() : 'CLEAR';
  }

  private replacementBlockedError(disposition: 'PAID' | 'PENDING', reference: string) {
    return new ConflictException(
      disposition === 'PAID'
        ? {
            code: 'PREVIOUS_CHECKOUT_PAID',
            reference,
            message: 'Your previous payment went through. Check your orders before paying again.',
          }
        : {
            code: 'PREVIOUS_PAYMENT_PENDING',
            reference,
            message:
              'Your previous payment is still being confirmed. Finish it or wait for it to expire before starting a new one.',
          },
    );
  }

  private async markAttemptSubmissionUncertain(
    attemptId: string,
    reference: string,
    correlationId: string,
  ): Promise<NonNullable<PaymentAttemptRecord>> {
    const now = new Date();
    await this.prisma.$transaction(async (tx) => {
      const current = await lockPaymentAttempt(tx, reference);
      if (!current || current.id !== attemptId || current.status !== 'PROCESSING') return;
      await tx.paymentAttempt.updateMany({
        where: { id: attemptId, status: 'PROCESSING' },
        data: {
          nextAction: {
            type: 'PENDING_CONFIRMATION',
            title: 'Confirming payment',
            description:
              'We could not get an answer from the payment provider. Do not pay again while we confirm this payment.',
            instructions: [
              'Keep this page open or come back to your orders shortly.',
            ],
          } as Prisma.InputJsonValue,
          responseSnapshot: {
            ...this.asObject(current.responseSnapshot),
            gatewayInitializationStatus: 'UNCERTAIN',
            gatewayInitializationUncertainAt: now.toISOString(),
            awaitingProviderConfirmation: true,
            recoveryAction: 'WAIT_FOR_PROVIDER_CONFIRMATION',
            recoveryMessage:
              'We could not confirm this payment yet. Do not pay again; we will update this order once the provider confirms.',
          } as Prisma.InputJsonValue,
        },
      });
      await tx.paymentEvent.create({
        data: {
          paymentAttemptId: attemptId,
          type: 'SUBMISSION_UNCERTAIN',
          source: 'initialize',
          correlationId,
          processedAt: now,
          payload: { recordedAt: now.toISOString() } as Prisma.InputJsonValue,
        },
      });
    });
    this.emitReliabilityAlert('PAYMENT_PROVIDER_SUBMISSION_UNCERTAIN', {
      paymentAttemptId: attemptId,
      correlationId,
    });
    return this.prisma.paymentAttempt.findUniqueOrThrow({ where: { id: attemptId } });
  }

  async previewLegacyBuyerFeeReconciliation(reference: string) {
    const attempt = await this.prisma.paymentAttempt.findUnique({ where: { reference } });
    const reviewSnapshot = this.asObject(this.asObject(attempt?.responseSnapshot).providerEvidenceReview);
    if (!attempt || attempt.provider !== 'PAYSTACK' || attempt.subjectType !== PaymentSubjectType.UNIFIED_CHECKOUT ||
      !['PROCESSING','EXPIRED','FAILED','CANCELLED'].includes(attempt.status) || !attempt.checkoutSessionId ||
      !sandboxActorAllowed(attempt.buyerId) ||
      (attempt.status !== 'PROCESSING' && (reviewSnapshot.outcome !== 'DISCREPANCY' || !Array.isArray(reviewSnapshot.reasons) || !reviewSnapshot.reasons.includes('OVERPAID'))) ||
      this.asObject(attempt.requestSnapshot).customerFeePolicy ||
      attempt.paystackEnvironment !== 'test' ||
      process.env.PAYSTACK_CUSTOMER_FEE_POLICY !== PAYSTACK_LOCAL_CUSTOMER_FEE_POLICY ||
      process.env.PAYSTACK_CUSTOMER_FEE_MERCHANT_ID !== attempt.paystackMerchantId) {
      throw new ConflictException('This attempt is not eligible for the legacy buyer-fee review.');
    }
    // Authenticated read-only provider evidence. Do not apply a status, record a
    // capture, reserve inventory, finalize the order, or issue a refund here.
    const verification = await this.verifyPaystackAttempt(attempt);
    const session = await this.prisma.checkoutSession.findUnique({
      where: { id: attempt.checkoutSessionId },
      select: { status: true, expiresAt: true, lines: { select: { orderId: true, customOrderId: true } } },
    });
    const proofAvailable = verification.legacyCustomerFeeCandidate?.outcome === 'PROVEN' && Boolean(verification.transactionId);
    const originalFulfillable = Boolean(attempt.status === 'PROCESSING' && session?.lines.length && !session.lines.some((line) => line.orderId || line.customOrderId) && session.expiresAt > new Date() && await this.canAttemptStillFulfillSafely(attempt, new Date(), {requireUnexpiredTarget:true}));
    const recommendedAction = !proofAvailable ? 'REVIEW_PROVIDER_EVIDENCE' : originalFulfillable ? 'RECONCILE_ORIGINAL_ORDER' : 'REVIEW_REFUND';
    return {
      reference: attempt.reference,
      providerStatus: verification.rawStatus,
      providerTransactionId: verification.transactionId,
      recommendedAction,
      recoveryHint: recommendedAction === 'REVIEW_REFUND' ? 'The original order can no longer be fulfilled safely. Finance must review the captured amount and applicable refund terms; do not pay again.' : recommendedAction === 'REVIEW_PROVIDER_EVIDENCE' ? 'The required authenticated provider amount or fee evidence is incomplete. Keep this payment under finance review; do not pay again.' : 'An authorized finance operator can reconcile this exact capture to the original order without another payment.',
      feeProof: verification.legacyCustomerFeeCandidate ?? null,
      existingStatus: attempt.status,
      sessionStatus: session?.status ?? null,
      sessionExpiresAt: session?.expiresAt?.toISOString() ?? null,
      alreadyFinalized: Boolean(session?.lines.some((line) => line.orderId || line.customOrderId)),
      requiresOperatorResolution: true,
      actionPerformed: false,
    };
  }

  async reconcileLegacyBuyerFee(
    reference: string,
    actorId: string,
    approval: { expectedReference: string; expectedTransactionId: string; expectedGrossMinor: number; expectedFeeMinor: number; reason: string; ipAddress?: string | null; userAgent?: string | null },
  ) {
    if (!actorId || approval.expectedReference !== reference || !approval.reason.trim() || !this.ledgerService?.postBuyerFundedPaymentProviderFee) {
      throw new ConflictException('An authorized, reference-bound fee reconciliation is required.');
    }
    const candidate = await this.prisma.paymentAttempt.findUnique({ where: { reference } });
    if (!candidate || candidate.status !== 'PROCESSING' || candidate.provider !== 'PAYSTACK' ||
      candidate.subjectType !== PaymentSubjectType.UNIFIED_CHECKOUT || candidate.paystackEnvironment !== 'test' ||
      !sandboxActorAllowed(candidate.buyerId) || !candidate.checkoutSessionId || this.asObject(candidate.requestSnapshot).customerFeePolicy ||
      process.env.PAYSTACK_CUSTOMER_FEE_POLICY !== PAYSTACK_LOCAL_CUSTOMER_FEE_POLICY ||
      process.env.PAYSTACK_CUSTOMER_FEE_MERCHANT_ID !== candidate.paystackMerchantId) {
      throw new ConflictException('This attempt is not eligible for the legacy buyer-fee review.');
    }
    const verification = await this.verifyPaystackAttempt(candidate);
    const proof = verification.legacyCustomerFeeCandidate;
    if (verification.rawStatus !== 'success' || proof?.outcome !== 'PROVEN' ||
      !verification.transactionId || verification.transactionId !== approval.expectedTransactionId ||
      proof.grossMinor !== approval.expectedGrossMinor || proof.feeMinor !== approval.expectedFeeMinor) {
      throw new ConflictException('Authenticated provider proof has changed or is incomplete. Review again; do not pay again.');
    }
    const now = new Date();
    const result = await this.prisma.$transaction(async (tx) => {
      const attempt = await lockPaymentAttempt(tx, reference);
      if (!attempt || attempt.id !== candidate.id || attempt.status !== 'PROCESSING' || !attempt.buyerId ||
        !attempt.checkoutSessionId || attempt.checkoutSessionId !== candidate.checkoutSessionId ||
        attempt.paystackMerchantId !== candidate.paystackMerchantId || attempt.paystackEnvironment !== candidate.paystackEnvironment ||
        attempt.currency !== 'NGN' || Number(toExactMinorUnits(attempt.amount, attempt.currency)) !== proof.orderNetMinor ||
        this.asObject(attempt.requestSnapshot).customerFeePolicy) {
        throw new ConflictException('The payment changed while under review; read it again.');
      }
      const previousSnapshot = this.asObject(attempt.responseSnapshot);
      const review = this.asObject(previousSnapshot.providerEvidenceReview);
      const recordedReviewTransactionId = String(review.transactionId ?? previousSnapshot.providerVerificationTransactionId ?? '').trim();
      if (review.outcome !== 'DISCREPANCY' || !Array.isArray(review.reasons) ||
        review.reasons.length !== 1 || review.reasons[0] !== 'OVERPAID' ||
        review.requiresManualResolution === true ||
        (recordedReviewTransactionId && recordedReviewTransactionId !== verification.transactionId)) {
        throw new ConflictException('This is not an isolated buyer-fee discrepancy.');
      }
      const session = await lockCheckoutSession(tx, attempt.checkoutSessionId);
      if (!session || session.buyerId !== attempt.buyerId ||
        ![CheckoutSessionStatus.PENDING_PAYMENT, CheckoutSessionStatus.PAYMENT_PROCESSING].some((status) => status === session.status) ||
        session.expiresAt <= now || Number(toExactMinorUnits(session.grandTotal, session.currency)) !== proof.orderNetMinor ||
        session.lines.length === 0 || session.lines.some((line) => line.orderId || line.customOrderId || line.status !== CheckoutSessionLineStatus.PENDING)) {
        throw new ConflictException('The original checkout no longer has an active untouched commitment. Keep the payment under review for a refund or another authorized resolution.');
      }
      const [stdRefunds, customRefunds] = await Promise.all([
        tx.standardOrderRefund.count({where:{paymentAttemptId:attempt.id}}),
        tx.customOrderQueueRefund.count({where:{paymentAttemptId:attempt.id}}),
      ]);
      if (stdRefunds || customRefunds || !(await this.canAttemptStillFulfillSafely(attempt, now, {tx, requireUnexpiredTarget:true}))) {
        throw new ConflictException('The original checkout is not safely fulfillable or has refund obligations. Keep the payment in review.');
      }
      const reservations = await tx.$queryRaw<Array<{checkoutSessionLineId:string|null;status:InventoryReservationStatus;expiresAt:Date;quantity:number}>>`SELECT "checkoutSessionLineId", status, "expiresAt", quantity FROM "InventoryReservation" WHERE "checkoutSessionId" = ${session.id}::uuid FOR UPDATE`;
      for (const line of session.lines.filter((item) => item.lineType === CheckoutSessionLineType.STANDARD_ITEM)) {
        const quantity = reservations.filter((reservation) => reservation.checkoutSessionLineId === line.id &&
          reservation.status === InventoryReservationStatus.RESERVED && reservation.expiresAt > now)
          .reduce((sum, reservation) => sum + reservation.quantity, 0);
        if (quantity !== line.quantity) throw new ConflictException('The original stock reservation no longer covers this order. Keep the payment under review.');
      }
      const recorded = await registerCaptureEvidence(tx, {
        attempt, providerTransactionId: verification.transactionId,
        amount: proof.grossMinor / 100, currency: attempt.currency, disposition: 'APPLIED', source: 'admin-buyer-fee-reconcile',
      });
      if (!recorded) throw new ConflictException('Provider transaction is already recorded or cannot be uniquely linked.');
      await this.ledgerService!.postBuyerFundedPaymentProviderFee(tx, {
        paymentAttemptId: attempt.id, paymentReference: attempt.reference, currency: attempt.currency,
        feeAmount: providerMinorToMajorDecimal(String(proof.feeMinor), attempt.currency),
      });
      const updated = await tx.paymentAttempt.update({
        where: {id: attempt.id}, data: {
          status: 'PAID', confirmedAt: now, finalizedAt: now, lastVerifiedAt: now,
          providerTransactionId: verification.transactionId, providerReference: verification.reference,
          failureCode: null, failureMessage: null,
          requestSnapshot: { ...this.asObject(attempt.requestSnapshot), customerFeePolicy: PAYSTACK_LOCAL_CUSTOMER_FEE_POLICY, customerFeeLegacyReconciled: true } as Prisma.InputJsonValue,
          responseSnapshot: {
            ...previousSnapshot, providerCustomerFeeBreakdown: proof, providerVerificationStatus:'PAID',
            providerVerificationAmount: proof.grossMinor / 100, providerVerificationFeesMinor: proof.feeMinor,
            providerVerificationRequestedMinor: proof.orderNetMinor, providerVerificationTransactionId: verification.transactionId,
            providerEvidenceReview: null, recoveryAction: null, recoveryMessage: null, awaitingProviderConfirmation:false, buyerPaymentReviewNoticeActive:false,
          } as Prisma.InputJsonValue,
        },
      });
      const finalized = await this.finalizeUnifiedCheckoutInTx(tx, reference, attempt.buyerId);
      if (!finalized || finalized.orderIds.length + finalized.customOrderIds.length === 0) {
        throw new ConflictException('Order finalization could not be proved; no reconciliation applied.');
      }
      const [standardObligations, customObligations] = await Promise.all([
        tx.order.findMany({where:{id:{in:finalized.orderIds},paymentReference:reference},select:{totalAmount:true,currency:true}}),
        tx.customOrder.findMany({where:{id:{in:finalized.customOrderIds},paymentReference:reference},select:{buyerPriceSummaryJson:true,currency:true}}),
      ]);
      if (standardObligations.length !== finalized.orderIds.length || customObligations.length !== finalized.customOrderIds.length ||
        [...standardObligations,...customObligations].some((order)=>order.currency!==attempt.currency)) throw new ConflictException('Final order obligations do not match the original capture.');
      const totalObligationMinor = standardObligations.reduce((sum,order)=>sum+toExactMinorUnits(order.totalAmount,attempt.currency,{allowZero:true}),0n)
        + customObligations.reduce((sum,order)=>sum+toExactMinorUnits(String(this.asObject(order.buyerPriceSummaryJson).grandTotal),attempt.currency,{allowZero:true}),0n);
      if (totalObligationMinor !== BigInt(proof.orderNetMinor)) throw new ConflictException('Final order totals do not equal the verified net capture; no reconciliation applied.');
      await tx.paymentEvent.create({data:{
        paymentAttemptId: attempt.id, type:'ADMIN_BUYER_FEE_RECONCILED', source:'admin-buyer-fee-reconcile',
        correlationId: attempt.correlationId, processedAt: now,
        payload: {actorId, reason: approval.reason.trim(), providerTransactionId: verification.transactionId, proof} as Prisma.InputJsonValue,
      }});
      await this.stageBuyerPaymentStatusNotice(tx, updated, 'PAID');
      await tx.adminAuditLog.create({data:{
        id: uuidv4(), actorUserId: actorId, action: AdminAuditAction.ADMIN_FINANCE_RECONCILIATION_RESOLVE,
        targetType:'PaymentAttemptBuyerFeeReview', targetId:attempt.id,
        previousState:{status:attempt.status, review:review.outcome} as Prisma.InputJsonValue,
        newState:{status:'PAID', proof, reason:approval.reason.trim()} as Prisma.InputJsonValue,
        ipAddress: approval.ipAddress ?? null, userAgent: approval.userAgent ?? null,
      }});
      return {updated, finalized};
    }, {isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted});
    await this.postUnifiedCheckoutFinalizationSideEffects(reference, result.updated.buyerId ?? '', result.finalized).catch((error) => this.logger.error(`Post-reconciliation side effects pending for ${reference}: ${this.extractErrorMessage(error)}`));
    return {reference, status:'PAID', providerFeeBreakdown: proof, orderIds:result.finalized.orderIds,customOrderIds:result.finalized.customOrderIds};
  }

  private async loadReleasedCaptureForBuyer(reference: string, buyerId: string) {
    const attempt = await this.prisma.paymentAttempt.findUnique({ where: { reference } });
    if (!buyerId || !attempt || attempt.buyerId !== buyerId ||
        !/^TH-UC-[A-Za-z0-9-]{1,110}$/.test(reference) ||
        process.env.PAYSTACK_DEPLOYMENT?.trim().toLowerCase() !== 'sit' ||
        attempt.provider !== 'PAYSTACK' || attempt.paystackEnvironment !== 'test' ||
        !sandboxActorAllowed(buyerId) || attempt.subjectType !== PaymentSubjectType.UNIFIED_CHECKOUT ||
        !attempt.checkoutSessionId || attempt.currency !== 'NGN' ||
        process.env.PAYSTACK_CUSTOMER_FEE_POLICY !== PAYSTACK_LOCAL_CUSTOMER_FEE_POLICY ||
        process.env.PAYSTACK_CUSTOMER_FEE_MERCHANT_ID !== attempt.paystackMerchantId) {
      throw new NotFoundException('Payment recovery unavailable');
    }
    return attempt;
  }

  private async releasedCaptureQuoteInTx(
    tx: Prisma.TransactionClient, reference: string, buyerId: string,
    verified: Awaited<ReturnType<PaymentService['verifyPaystackAttempt']>>, now: Date,
  ) {
    const attempt = await lockPaymentAttempt(tx, reference);
    const proof = verified.legacyCustomerFeeCandidate;
    if (!attempt || attempt.buyerId !== buyerId || !attempt.checkoutSessionId ||
        attempt.provider !== 'PAYSTACK' || attempt.paystackEnvironment !== 'test' ||
        attempt.paystackMerchantId !== process.env.PAYSTACK_CUSTOMER_FEE_MERCHANT_ID ||
        attempt.subjectType !== PaymentSubjectType.UNIFIED_CHECKOUT || attempt.currency !== 'NGN' ||
        !sandboxActorAllowed(buyerId) || !['EXPIRED', 'PROCESSING'].includes(attempt.status) ||
        this.asObject(attempt.requestSnapshot).customerFeePolicy || !attempt.holdReleasedAt ||
        attempt.orderIds.length || attempt.customOrderId ||
        verified.rawStatus !== 'success' || !verified.transactionId || proof?.outcome !== 'PROVEN' ||
        toExactMinorUnits(attempt.amount, attempt.currency) !== BigInt(proof.orderNetMinor)) {
      throw new ConflictException('Verified released payment is no longer eligible; do not pay again.');
    }
    const snapshot = this.asObject(attempt.responseSnapshot);
    const review = this.asObject(snapshot.providerEvidenceReview);
    const recorded = String(review.transactionId ?? snapshot.providerVerificationTransactionId ?? '').trim();
    if (review.outcome !== 'DISCREPANCY' || !Array.isArray(review.reasons) ||
        review.reasons.length !== 1 || review.reasons[0] !== 'OVERPAID' ||
        review.requiresManualResolution === true || !snapshot.holdDeadlineReachedAt || snapshot.supersededAt ||
        snapshot.hasActivePaystackDispute || snapshot.hasLostPaystackChargeback ||
        (recorded && recorded !== verified.transactionId) ||
        (attempt.providerTransactionId && attempt.providerTransactionId !== verified.transactionId)) {
      throw new ConflictException('Payment needs Finance review; do not pay again.');
    }
    const session = await lockCheckoutSession(tx, attempt.checkoutSessionId);
    if (!session || session.status !== CheckoutSessionStatus.EXPIRED || session.failureReason !== 'ATTEMPT_EXPIRED' || session.expiresAt > now ||
        session.buyerId !== buyerId || session.currency !== attempt.currency ||
        toExactMinorUnits(session.grandTotal, session.currency) !== BigInt(proof.orderNetMinor) ||
        session.lines.length !== 1 || session.lines.some(line => line.lineType !== CheckoutSessionLineType.STANDARD_ITEM ||
          !line.productId || !line.brandId || line.orderId || line.customOrderId ||
          line.status !== CheckoutSessionLineStatus.CANCELLED)) {
      throw new ConflictException('Original order terms require Finance review; do not pay again.');
    }
    const [line] = session.lines;
    const [orders, linkedCustomOrders, refunds, customRefunds, captureRefunds, lateRecovery, unsettled, competingAttempts, competingEvidence] = await Promise.all([
      tx.order.count({ where: { OR: [{ paymentReference: reference }, { unifiedCheckoutSessionId: session.id }] } }),
      tx.customOrder.count({ where: { paymentReference: reference } }),
      tx.standardOrderRefund.count({ where: { paymentAttemptId: attempt.id } }),
      tx.customOrderQueueRefund.count({ where: { paymentAttemptId: attempt.id } }),
      tx.paymentCaptureRefund.count({ where: { paymentAttemptId: attempt.id } }),
      tx.lateCaptureRecovery.findUnique({ where: { paymentAttemptId: attempt.id }, select: { id: true } }),
      tx.inventoryReservation.count({ where: { checkoutSessionId: session.id, status: { in: ['RESERVED', 'COMMITTED'] } } }),
      tx.paymentAttempt.count({ where: { checkoutSessionId: session.id, id: { not: attempt.id }, status: { in: ['PENDING', 'PROCESSING', 'REQUIRES_ACTION', 'PAID'] } } }),
      tx.paymentCaptureEvidence.count({ where: { OR: [{ paymentAttemptId: attempt.id }, { provider: attempt.provider, environment: 'test', providerTransactionId: verified.transactionId }] } }),
    ]);
    if (orders || linkedCustomOrders || refunds || customRefunds || captureRefunds || lateRecovery || unsettled || competingAttempts || competingEvidence) {
      throw new ConflictException('The original payment already has a separate resolution or reservation.');
    }
    const reservation = await tx.inventoryReservation.findMany({
      where: { checkoutSessionLineId: line.id, productId: line.productId!, status: 'RELEASED', releaseReason: 'ATTEMPT_EXPIRED' },
      select: { productVariantId: true, quantity: true, reservedSize: true, reservedColor: true },
      take: 2,
    });
    const original = this.asObject(line.itemSnapshotJson);
    const refunder = String(snapshot.releasedBuyerDecision ?? '') === 'REFUND_REVIEW_REQUESTED';
    const shippingMinor = Number(toExactMinorUnits(session.shippingCost, session.currency, { allowZero: true }));
    const address = this.asObject(session.shippingAddressJson);
    const inventory = await lockCheckoutProducts(tx, [line.productId!]);
    await lockCheckoutVariants(tx, reservation.flatMap(row => row.productVariantId ? [row.productVariantId] : []));
    const brand = await tx.brand.findUnique({ where: { id: line.brandId! }, select: { isStoreOpen: true, verificationStatus: true, owner: { select: OWNER_STANDING_SELECT } } });
    const shopper = await tx.user.findUnique({ where: { id: buyerId }, select: { status: true } });
    const cart = line.cartItemId
      ? await this.loadUnifiedStandardLineDrafts(buyerId, null, tx, line.cartItemId).catch(error => {
          if (error instanceof BadRequestException) return [];
          throw error;
        })
      : [];
    const fresh = cart.length === 1 ? cart[0] : null;
    const acceptedDeliveryQuoteId = this.asObject(session.summaryJson).standardDeliveryQuoteId;
    const sameShipping = !acceptedDeliveryQuoteId && Number(toExactMinorUnits(
      this.resolveShippingCostForState(String(address.state ?? '')), session.currency, { allowZero: true },
    )) === shippingMinor;
    const unitMinor = Number(toExactMinorUnits(line.unitPrice, session.currency));
    const fulfillmentUnavailableCode = firstReleasedCaptureMismatch([
      ['REVIEW_ALREADY_REQUESTED', () => !refunder],
      ['ITEM_NOT_ORDERABLE', () => isSellableAfterLock(inventory.get(line.productId!))],
      ['SELLER_UNAVAILABLE', () => brand?.isStoreOpen === true && brand.verificationStatus === 'APPROVED' && !ownerRestrictsDelegates(brand.owner)],
      ['SHOPPER_UNAVAILABLE', () => shopper?.status === 'ACTIVE'],
      ['ORIGINAL_SELECTION_UNCONFIRMED', () => reservation.length === 1],
      ['DELIVERY_UNCONFIRMED', () => !!String(address.state ?? '').trim() && sameShipping],
      ['ORIGINAL_BAG_ITEM_UNCONFIRMED', () => fresh !== null],
      ['PRODUCT_DETAILS_CHANGED', () => !!fresh && fresh.productId === line.productId && fresh.brandId === line.brandId && fresh.currency === session.currency &&
        fresh.productName === original.name && fresh.sizingMode === this.normalizeSizingModeValue(original.sizingMode)],
      ['SELECTION_CHANGED', () => !!fresh && fresh.quantity === line.quantity && fresh.selectedSize === line.selectedSize && fresh.selectedColor === line.selectedColor &&
        fresh.selectedSize === reservation[0].reservedSize && fresh.selectedColor === reservation[0].reservedColor &&
        fresh.variantId === reservation[0].productVariantId && fresh.quantity === reservation[0].quantity],
      ['FITTING_TERMS_UNCONFIRMED', () => !!fresh && fresh.reserveInventory && fresh.requiredMeasurementKeys.length === 0 &&
        !Object.keys(this.asObject(original.sizeFitData)).length],
      ['PRICE_CHANGED', () => !!fresh && Number(toExactMinorUnits(fresh.unitPrice, session.currency)) === unitMinor],
      ['TOTAL_UNCONFIRMED', () => unitMinor * line.quantity + shippingMinor === proof.orderNetMinor &&
        toExactMinorUnits(session.discountAmount, session.currency, { allowZero: true }) === 0n],
    ]);
    const canFulfill = fulfillmentUnavailableCode === null;
    const quote = {
      available: true as const, canFulfill, currency: session.currency, reference,
      grossMinor: proof.grossMinor, netMinor: proof.orderNetMinor, feeMinor: proof.feeMinor, shippingMinor,
      items: [{ name: String(original.name ?? fresh?.productName ?? 'Item'), quantity: line.quantity, size: line.selectedSize, color: line.selectedColor, unitMinor }],
      deliveryTerms: canFulfill ? 'If you confirm, processing starts from the new order date. Any original delivery estimate does not carry over.' : null,
      fulfillmentUnavailableCode,
      fulfillmentUnavailableReason: fulfillmentUnavailableCode === null ? null
        : RELEASED_CAPTURE_FULFILLMENT_REASONS[fulfillmentUnavailableCode],
      recoveryState: refunder ? 'REFUND_REVIEW_REQUESTED' as const : 'DECISION_REQUIRED' as const,
    };
    const validUntil = new Date(Math.floor(now.getTime() / 300000) * 300000 + 300000);
    const quoteId = createHash('sha256').update(JSON.stringify({ buyerId, transactionId: verified.transactionId, sessionId: session.id, productId: line.productId, variantId: fresh?.variantId, quote, validUntil })).digest('hex');
    return { view: { ...quote, quoteId, expiresAt: validUntil.toISOString() }, attempt, session, line,
      fresh, inventory, proof, providerTransactionId: verified.transactionId, snapshot };
  }

  async quoteReleasedBuyerCapture(reference: string, buyerId: string) {
    const candidate = await this.loadReleasedCaptureForBuyer(reference, buyerId);
    const verified = await this.verifyPaystackAttempt(candidate);
    return this.prisma.$transaction(async tx =>
      (await this.releasedCaptureQuoteInTx(tx, reference, buyerId, verified, new Date())).view,
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  }

  async decideReleasedBuyerCapture(reference: string, buyerId: string, quoteId: string, decision: 'FULFILL' | 'REFUND_REVIEW') {
    const candidate = await this.loadReleasedCaptureForBuyer(reference, buyerId);
    const existing = this.asObject(candidate.responseSnapshot);
    if (candidate.status === 'PAID' && existing.releasedBuyerDecision === 'FULFILLED' && decision === 'FULFILL')
      return { reference, status: 'PAID', orderIds: candidate.orderIds };
    if (existing.releasedBuyerDecision === 'REFUND_REVIEW_REQUESTED' && decision === 'REFUND_REVIEW')
      return { reference, status: 'REFUND_REVIEW_REQUESTED' };
    const verified = await this.verifyPaystackAttempt(candidate);
    const out = await this.prisma.$transaction(async tx => {
      const now = new Date();
      const locked = await lockPaymentAttempt(tx, reference);
      const prior = this.asObject(locked?.responseSnapshot);
      if (locked?.buyerId === buyerId && locked.status === 'PAID' && prior.releasedBuyerDecision === 'FULFILLED' && decision === 'FULFILL')
        return { response: { reference, status: 'PAID', orderIds: locked.orderIds }, finalized: null };
      if (locked?.buyerId === buyerId && prior.releasedBuyerDecision === 'REFUND_REVIEW_REQUESTED' && decision === 'REFUND_REVIEW')
        return { response: { reference, status: 'REFUND_REVIEW_REQUESTED' }, finalized: null };
      const q = await this.releasedCaptureQuoteInTx(tx, reference, buyerId, verified, now);
      if (q.view.quoteId !== quoteId) throw new ConflictException('The recovery quote expired or changed. Review the latest terms before confirming.');
      if (decision === 'REFUND_REVIEW') {
        await tx.paymentAttempt.update({ where: { id: q.attempt.id }, data: {
          responseSnapshot: { ...q.snapshot, releasedBuyerDecision: 'REFUND_REVIEW_REQUESTED', recoveryAction: 'REFUND_REVIEW',
            recoveryMessage: 'You requested a refund review of your original payment. No refund has been sent.', buyerPaymentReviewNoticeActive: true } as Prisma.InputJsonValue,
        } });
        await tx.paymentEvent.create({ data: { paymentAttemptId: q.attempt.id, type: 'BUYER_RELEASED_CAPTURE_REFUND_REVIEW_REQUESTED',
          source: 'buyer-recovery', correlationId: q.attempt.correlationId, payload: { buyerId, quoteId, providerTransactionId: q.providerTransactionId, grossMinor: q.proof.grossMinor } } });
        await tx.operationalAlert.upsert({ where: { dedupeKey: `buyer-released-capture-refund-review:${q.attempt.id}` },
          create: { dedupeKey: `buyer-released-capture-refund-review:${q.attempt.id}`, category: 'PAYMENT', severity: 'WARNING',
            event: 'BUYER_RELEASED_CAPTURE_REFUND_REVIEW_REQUESTED', entityType: 'PaymentAttempt', entityId: q.attempt.id,
            message: `Shopper requested refund review for reference ${reference}. No provider refund has been sent.`,
            metadata: { reference, currency: q.attempt.currency, grossMinor: q.proof.grossMinor, feeMinor: q.proof.feeMinor } },
          update: { lastSeenAt: now },
        });
        return { response: { reference, status: 'REFUND_REVIEW_REQUESTED' }, finalized: null };
      }
      if (!q.view.canFulfill || !q.fresh || !this.ledgerService?.postBuyerFundedPaymentProviderFee)
        throw new ConflictException('That item or its original price is no longer available. You may request a refund review.');
      await this.reserveUnifiedStandardLineInventory(tx, q.session.id, q.line.id, q.fresh, new Date(now.getTime() + 60000), q.inventory);
      const restored = await tx.checkoutSessionLine.updateMany({
        where: { id: q.line.id, checkoutSessionId: q.session.id, status: CheckoutSessionLineStatus.CANCELLED },
        data: { status: CheckoutSessionLineStatus.RESERVED },
      });
      if (restored.count !== 1) throw new ConflictException('The original expired line changed before confirmation.');
      const recorded = await registerCaptureEvidence(tx, {
        attempt: q.attempt, providerTransactionId: q.providerTransactionId,
        amount: q.proof.grossMinor / 100, currency: q.attempt.currency, disposition: 'APPLIED', source: 'buyer-recovery',
      });
      if (!recorded) throw new ConflictException('The original capture cannot be uniquely assigned.');
      await this.ledgerService.postBuyerFundedPaymentProviderFee(tx, {
        paymentAttemptId: q.attempt.id, paymentReference: reference, currency: q.attempt.currency,
        feeAmount: providerMinorToMajorDecimal(String(q.proof.feeMinor), q.attempt.currency),
      });
      const updated = await tx.paymentAttempt.update({ where: { id: q.attempt.id }, data: {
        status: 'PAID', confirmedAt: now, finalizedAt: now, lastVerifiedAt: now,
        failureCode: null, failureMessage: null, providerTransactionId: q.providerTransactionId, providerReference: verified.reference,
        requestSnapshot: { ...this.asObject(q.attempt.requestSnapshot), customerFeePolicy: PAYSTACK_LOCAL_CUSTOMER_FEE_POLICY, customerFeeLegacyReconciled: true } as Prisma.InputJsonValue,
        responseSnapshot: { ...q.snapshot, releasedBuyerDecision: 'FULFILLED', providerCustomerFeeBreakdown: q.proof,
          providerVerificationStatus: 'PAID', providerVerificationAmount: q.proof.grossMinor / 100,
          providerVerificationFeesMinor: q.proof.feeMinor, providerVerificationRequestedMinor: q.proof.orderNetMinor,
          providerVerificationTransactionId: q.providerTransactionId, providerEvidenceReview: null, recoveryAction: null,
          recoveryMessage: null, buyerPaymentReviewNoticeActive: false, awaitingProviderConfirmation: false,
          requiresRefundOrManualReconciliation: false } as Prisma.InputJsonValue,
      } });
      const finalized = await this.finalizeUnifiedCheckoutInTx(tx, reference, buyerId);
      if (!finalized || finalized.orderIds.length !== 1 || finalized.customOrderIds.length)
        throw new ConflictException('Expected one paid standard order from the original capture.');
      const order = await tx.order.findUnique({ where: { id: finalized.orderIds[0] } });
      const reservations = await tx.inventoryReservation.count({ where: {
        checkoutSessionLineId: q.line.id, status: 'COMMITTED', quantity: q.line.quantity,
      } });
      if (!order || order.buyerId !== buyerId || order.currency !== q.attempt.currency ||
          order.paymentReference !== reference || reservations !== 1 ||
          toExactMinorUnits(order.totalAmount, order.currency) !== BigInt(q.proof.orderNetMinor))
        throw new ConflictException('Original capture, stock, and final order totals do not match.');
      await tx.paymentEvent.create({ data: { paymentAttemptId: q.attempt.id, type: 'BUYER_RELEASED_CAPTURE_FULFILLED',
        source: 'buyer-recovery', correlationId: q.attempt.correlationId,
        payload: { buyerId, quoteId, expiresAt: q.view.expiresAt, deliveryTerms: q.view.deliveryTerms,
          providerTransactionId: q.providerTransactionId, grossMinor: q.proof.grossMinor, orderIds: finalized.orderIds } } });
      await this.stageBuyerPaymentStatusNotice(tx, updated, 'PAID');
      return { response: { reference, status: 'PAID', orderIds: finalized.orderIds }, finalized };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    if (out.finalized) await this.postUnifiedCheckoutFinalizationSideEffects(reference, buyerId, out.finalized)
      .catch(error => this.logger.error(`Released checkout post-finalization side effects pending: ${this.extractErrorMessage(error)}`));
    return out.response;
  }

  async listBuyerPaymentHistory(userId: string, cursor?: string, limit?: string) {
    return listBuyerPaymentHistory(this.prisma, userId, cursor, limit);
  }

  async getBuyerPaymentHistoryItem(userId: string, reference: string) {
    const row = await getBuyerPaymentHistoryItem(this.prisma, userId, reference);
    let standardDeliveryRecoveryDecisionAvailable = false;
    let standardDeliveryRecoveryDecisionState: 'REFUND_REVIEW_REQUESTED' | 'UPDATED_TERMS_ACCEPTED' | null = null;
    if (row.standardDeliveryRecoveryCanonical) {
      const attempt = await this.prisma.paymentAttempt.findUnique({ where: { reference } });
      if (attempt?.buyerId === userId) {
        const decision = await this.prisma.standardDeliveryRecoveryDecision.findUnique({ where: { paymentAttemptId: attempt.id },
          select: { buyerId: true, choice: true } });
        if (decision?.buyerId === userId) standardDeliveryRecoveryDecisionState = decision.choice === 'REFUND_REVIEW'
          ? 'REFUND_REVIEW_REQUESTED' : decision.choice === 'ACCEPT_UPDATED_TERMS' ? 'UPDATED_TERMS_ACCEPTED' : null;
        if (!standardDeliveryRecoveryDecisionState && row.state === 'REVIEW' && row.status === 'EXPIRED' &&
            process.env.PAYSTACK_DEPLOYMENT?.trim().toLowerCase() === 'sit' && sandboxActorAllowed(userId) &&
            attempt.paystackEnvironment === 'test' && this.asObject(attempt.responseSnapshot).lateProviderCaptureDetectedAt &&
            attempt.checkoutSessionId && await this.standardRecoveryAllowed(attempt)) {
          const [held, accepted] = await Promise.all([
            this.prisma.lateCaptureRecovery.findUnique({ where: { paymentAttemptId: attempt.id }, select: { status: true } }),
            this.prisma.standardDeliveryCheckoutQuote.findFirst({ where: { checkoutSessionId: attempt.checkoutSessionId,
              buyerId: userId, acceptedAt: { not: null } }, select: { id: true } }),
          ]);
          standardDeliveryRecoveryDecisionAvailable = held?.status === LateCaptureRecoveryStatus.DETECTED && Boolean(accepted);
        }
      }
    }
    return { ...row, standardDeliveryRecoveryDecisionAvailable, standardDeliveryRecoveryDecisionState };
  }

  async getPaymentAttemptByReference(
    reference: string,
    userId: string,
  ): Promise<PaymentAttemptSummary> {
    const attempt = await this.prisma.paymentAttempt.findUnique({
      where: { reference },
    });

    if (!attempt || attempt.buyerId !== userId) {
      throw new NotFoundException('Payment attempt not found');
    }

    return this.buildAttemptSummary(attempt, userId);
  }

  async getPaymentAttemptByOrderId(
    orderId: string,
    userId: string,
  ): Promise<PaymentAttemptSummary> {
    const order = await this.prisma.order.findFirst({
      where: { id: orderId, buyerId: userId },
      select: { paymentReference: true },
    });

    if (!order?.paymentReference) {
      throw new NotFoundException('No payment attempt found for this order');
    }

    return this.getPaymentAttemptByReference(order.paymentReference, userId);
  }

  async listSavedPaymentCards(
    userId: string,
  ): Promise<SavedPaymentCardSummary[]> {
    return this.listCanonicalSavedPaymentCards(userId);
  }

  async getSubscriptionSavedCard(userId: string, savedCardId: string) {
    const id = this.normalizeSavedCardIdentifier(savedCardId);
    const card = id ? await this.prisma.savedPaymentMethod.findFirst({
      where: { id, buyerId: userId, status: 'ACTIVE', provider: 'PAYSTACK', paymentMethod: PaymentMethod.PAYSTACK },
    }) : null;
    if (!card) throw new BadRequestException('The selected saved card is no longer available.');
    assertActivePaystackOrigin(card);
    const metadata = this.asObject(card.providerAuthorizationMeta);
    const authorizationCode = this.decryptSavedPaymentMethodAuthorizationCode(card.providerAuthorizationCodeEncrypted);
    const authorizationEmail = this.normalizeCardText(metadata.authorizationEmail);
    if (!authorizationCode || metadata.reusable === false)
      throw new BadRequestException('Reauthorize this card through secure checkout before using it for subscriptions.');
    if (
      card?.expYear &&
      card.expMonth &&
      new Date(Date.UTC(Number(card.expYear), Number(card.expMonth), 1)) <=
        new Date()
    ) {
      throw new BadRequestException(
        'This card has expired. Choose another card.',
      );
    }
    if (!authorizationEmail)
      throw new BadRequestException(
        'Reauthorize this card through secure checkout before using it for subscriptions.',
      );
    return { authorizationCode, authorizationEmail, savedPaymentMethodId: card.id,
      credentialVersion: savedPaymentMethodVersion(card) };
  }

  async saveVerifiedSubscriptionCard(
    tx: Prisma.TransactionClient,
    userId: string,
    authorization: Record<string, any>,
    email: string,
    merchant?: string | null,
  ) {
    const card = this.extractPaystackAuthorizationSnapshot(authorization);
    return card
      ? this.upsertVerifiedPaystackCard(tx, userId, card, {
          merchant, authorizationEmail: email,
        })
      : null;
  }

  async rememberVerifiedCheckoutCard(
    attempt: {
      id: string;
      buyerId: string | null;
      provider: string;
      channel?: string | null;
      providerChannel?: string | null;
      paystackMerchantId?: string | null;
      paystackEnvironment?: string | null;
      requestSnapshot?: Prisma.JsonValue | null;
    },
    authorization: PaystackAuthorizationSnapshot | null | undefined,
  ) {
    if (
      !authorization ||
      !attempt.buyerId ||
      String(attempt.provider).toUpperCase() !== 'PAYSTACK'
    ) {
      return null;
    }
    const requestSnapshot = this.asObject(attempt.requestSnapshot);
    if (requestSnapshot?.saveNewCard !== true || requestSnapshot?.saveNewCardConsent !== true || requestSnapshot?.useSavedCard === true) {
      return null;
    }
    const channel = String(
      authorization.channel ?? attempt.providerChannel ?? attempt.channel ?? '',
    )
      .trim()
      .toUpperCase();
    if (channel !== 'CARD') {
      return null;
    }

    const buyerId = attempt.buyerId;
    try {
      return await this.prisma.$transaction((tx) =>
        this.upsertVerifiedPaystackCard(tx, buyerId, authorization, {
          authorizationEmail: this.normalizeCardText(requestSnapshot?.email),
          merchant: attempt.paystackEnvironment === 'test' ? attempt.paystackMerchantId : null,
          sourcePaymentAttemptId: attempt.id,
        }),
      );
    } catch (error) {
      this.logger.warn(
        `Card from payment attempt ${attempt.id} was not saved: ${this.extractErrorMessage(error)}`,
      );
      return null;
    }
  }

  private async upsertVerifiedPaystackCard(
    tx: Prisma.TransactionClient,
    userId: string,
    card: PaystackAuthorizationSnapshot,
    source: {
      authorizationEmail: string | null;
      merchant?: string | null;
      sourcePaymentAttemptId?: string;
    },
  ) {
    const code = card.authorizationCode;
    if (!source.merchant || !card.reusable || !code) return null;
    const encrypted = this.encryptSavedPaymentMethodAuthorizationCode(code);
    if (!encrypted)
      throw new InternalServerErrorException(
        'Secure payment-method storage is unavailable.',
      );
    const fingerprint = card.signature
      ? `sig:${card.signature}`
      : `auth-sha256:${createHash('sha256').update(code).digest('hex')}`;
    const signature = `test:${source.merchant}:${fingerprint}`;
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'wiez-payment-methods-' + userId}))`;
    const existingDefault = await tx.savedPaymentMethod.findFirst({
      where: { buyerId: userId, status: 'ACTIVE', isDefault: true },
      select: { id: true },
    });
    const fields = {
      paystackMerchantId: source.merchant, paystackEnvironment: 'test',
      status: 'ACTIVE',
      last4: card.last4,
      brand: card.brand?.slice(0, 32) || null,
      bank: card.bank?.slice(0, 64) || null,
      expMonth: card.expMonth?.slice(0, 2) || null,
      expYear: card.expYear?.slice(0, 4) || null,
      providerAuthorizationCodeEncrypted: encrypted,
      providerAuthorizationMeta: source.authorizationEmail
        ? { reusable: true, authorizationEmail: source.authorizationEmail }
        : { reusable: true },
      ...(source.sourcePaymentAttemptId
        ? { sourcePaymentAttemptId: source.sourcePaymentAttemptId }
        : {}),
      lastUsedAt: new Date(),
    };
    return tx.savedPaymentMethod.upsert({
      where: {
        buyerId_providerAuthorizationSignature: {
          buyerId: userId,
          providerAuthorizationSignature: signature,
        },
      },
      create: {
        ...fields,
        buyerId: userId,
        provider: 'PAYSTACK',
        paymentMethod: PaymentMethod.PAYSTACK,
        providerAuthorizationSignature: signature,
        isDefault: !existingDefault,
      },
      update: fields,
    });
  }

  async renameSavedPaymentCard(
    userId: string,
    savedCardId: string,
    nickname: string,
  ) {
    if (
      typeof nickname !== 'string' ||
      nickname.length > 60 ||
      /(?:\d[\s-]*){12}/.test(nickname)
    )
      throw new BadRequestException(
        'Use a short card nickname without a card number.',
      );
    const result = await this.prisma.savedPaymentMethod.updateMany({
      where: { id: savedCardId, buyerId: userId, status: 'ACTIVE' },
      data: { nickname: nickname.trim() || null },
    });
    if (!result.count) throw new NotFoundException('Saved card not found');
    return { success: true };
  }

  async listSubscriptionPaymentCards(userId: string) {
    return this.listCanonicalSavedPaymentCards(userId);
  }

  async validatePaymentCardSelection(
    dto: ValidatePaymentCardDto,
    userId: string,
  ): Promise<CardValidationSessionSummary> {
    if (dto.paymentMethod !== PaymentMethod.PAYSTACK) {
      throw new BadRequestException(
        'Card validation sessions are currently supported for Paystack only',
      );
    }

    const gatewayPaymentData = this.preparePaymentGatewayRequest(
      dto.paymentMethod,
      dto.paymentData,
    );
    const channel = String(gatewayPaymentData.channel ?? '')
      .trim()
      .toUpperCase();
    if (channel !== 'CARD') {
      throw new BadRequestException(
        'Only card checkouts require validation sessions',
      );
    }

    const useSavedCard = Boolean(gatewayPaymentData.useSavedCard);
    let savedCardId: string | null = null;
    let savedPaymentMethodId: string | null = null;
    let cardSummary: CardValidationSessionSummary['cardSummary'];

    if (useSavedCard) {
      savedCardId = String(gatewayPaymentData.savedCardId ?? '').trim();
      if (!savedCardId) {
        throw new BadRequestException('Select a saved card before validating');
      }

      await this.resolveSavedPaystackAuthorization(userId, savedCardId);
      const savedCards = await this.listSavedPaymentCards(userId);
      const selectedCard = savedCards.find((card) => card.id === savedCardId);
      if (!selectedCard) {
        throw new BadRequestException(
          'The selected saved card is no longer available',
        );
      }
      savedPaymentMethodId = await this.resolveCanonicalSavedPaymentMethodId(
        userId,
        savedCardId,
      );

      cardSummary = {
        source: 'saved',
        brand: selectedCard.brand,
        bank: selectedCard.bank,
        last4: selectedCard.last4,
        expMonth: selectedCard.expMonth,
        expYear: selectedCard.expYear,
        holderName: null,
      };
    } else {
      if (!this.hasRawPaystackCardDetails(gatewayPaymentData)) {
        throw new BadRequestException(
          'Enter your new card details before continuing',
        );
      }

      this.validatePaystackCardDraft(gatewayPaymentData);
      const draft = this.getNormalizedPaystackCardDraft(gatewayPaymentData);
      cardSummary = {
        source: 'new',
        brand: null,
        bank: null,
        last4: draft.last4,
        expMonth: draft.expiryMonth || null,
        expYear: draft.expiryYear || null,
        holderName: draft.cardHolderName || null,
      };
    }

    const sanitizedPaymentData = this.sanitizePaymentDataForStorage(
      dto.paymentMethod,
      gatewayPaymentData,
    );

    return this.createCardValidationSession({
      userId,
      paymentMethod: dto.paymentMethod,
      sanitizedPaymentData,
      useSavedCard,
      savedPaymentMethodId,
      savedCardId,
      email: String(gatewayPaymentData.email ?? '').trim(),
      cardSummary,
    });
  }

  async getPaymentCardValidationSession(
    sessionId: string,
    userId: string,
  ): Promise<CardValidationSessionSummary> {
    const storedSession = await this.getStoredCardValidationSession(
      sessionId,
      userId,
    );
    if (!storedSession) {
      throw new NotFoundException('Card validation session not found');
    }

    if (new Date(storedSession.expiresAt).getTime() <= Date.now()) {
      return {
        ...storedSession,
        status: 'EXPIRED',
      };
    }

    return storedSession;
  }

  getClientCheckoutPolicy(userId: string): PaymentClientCheckoutPolicy {
    return {
      paystack: {
        customCardEntryEnabled: this.isPaystackCustomCardEntryEnabled(),
        cardholderNameMatchMode: this.resolvePaystackCardholderNameMatchMode(),
        validationSessionRequired: this.isValidationGateEnabledForUser(userId),
      },
      savedMethods: {
        canonicalEnabled: true,
      },
    };
  }

  async recordSavedPaymentCard(
    userId: string,
    input: {
      last4: string;
      expMonth: string;
      expYear: string;
      brand?: string;
      bank?: string;
      holderName?: string;
    },
  ): Promise<SavedPaymentCardSummary[]> {
    if (!userId) {
      throw new BadRequestException('Sign in before saving a card');
    }

    const savedPaymentMethodModel = this.getSavedPaymentMethodModel();
    if (!savedPaymentMethodModel) {
      throw new InternalServerErrorException(
        'Saved payment method storage is unavailable on this deployment.',
      );
    }

    const last4 = String(input.last4 ?? '').trim();
    const expMonth = String(input.expMonth ?? '').trim();
    const expYear = String(input.expYear ?? '').trim();
    if (!/^[0-9]{4}$/.test(last4)) {
      throw new BadRequestException('Only the last four digits may be sent');
    }
    if (!/^(0[1-9]|1[0-2])$/.test(expMonth) || !/^[0-9]{4}$/.test(expYear)) {
      throw new BadRequestException('Card expiry is not valid');
    }

    const now = new Date();
    const expiresEndOf = new Date(
      Number(expYear),
      Number(expMonth),
      0,
      23,
      59,
      59,
    );
    if (expiresEndOf.getTime() < now.getTime()) {
      throw new BadRequestException('That card has already expired');
    }

    const brand = input.brand?.trim() || null;
    const bank = input.bank?.trim() || null;
    const holderName = input.holderName?.trim() || null;
    const signature = `manual:${brand ?? 'card'}:${last4}:${expMonth}${expYear}`;

    await savedPaymentMethodModel.upsert({
      where: {
        buyerId_providerAuthorizationSignature: {
          buyerId: userId,
          providerAuthorizationSignature: signature,
        },
      },
      create: {
        buyerId: userId,
        provider: 'PAYSTACK',
        paymentMethod: PaymentMethod.PAYSTACK,
        status: 'ACTIVE',
        brand,
        bank,
        last4,
        expMonth,
        expYear,
        holderName,
        providerAuthorizationSignature: signature,
        providerAuthorizationCodeEncrypted: null,
        providerAuthorizationMeta: { source: 'BUYER_SAVED', reusable: false },
      },
      update: {
        status: 'ACTIVE',
        brand,
        bank,
        holderName,
        expMonth,
        expYear,
      },
    });

    return this.listSavedPaymentCards(userId);
  }

  async removeSavedPaymentCard(savedCardId: string, userId: string) {
    const savedPaymentMethodModel = this.getSavedPaymentMethodModel();
    if (!savedPaymentMethodModel) {
      throw new InternalServerErrorException(
        'Saved payment method storage is unavailable on this deployment.',
      );
    }

    const normalizedId = this.normalizeSavedCardIdentifier(savedCardId);
    const existing = await savedPaymentMethodModel.findFirst({
      where: {
        id: normalizedId,
        buyerId: userId,
        status: 'ACTIVE',
      },
    });

    if (!existing) {
      throw new NotFoundException('Saved card not found');
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'wiez-payment-methods-' + userId}))`;
      const activeAgreements = await tx.brandSubscription.findMany({
        where: {
          brand: { ownerId: userId },
          status: { in: ['ACTIVE', 'PAST_DUE'] },
          cancelAtPeriodEnd: false,
        },
        select: {
          savedPaymentMethodId: true,
          providerAuthorizationCode: true,
          brandId: true,
        },
      });
      const pendingCharge = await tx.brandSubscriptionInvoice.findFirst({
        where: {
          subscription: {
            savedPaymentMethodId: normalizedId,
            brand: { ownerId: userId },
          },
          OR: [
            { lockedAt: { gt: new Date(Date.now() - 10 * 60_000) } },
            { status: 'PROCESSING' },
          ],
        },
        select: { id: true },
      });
      if (pendingCharge)
        throw new ConflictException(
          'A payment using this card is still processing. Verify its result before deleting the card.',
        );
      const deletedAuthorization =
        this.decryptSavedPaymentMethodAuthorizationCode(
          existing.providerAuthorizationCodeEncrypted,
        );
      if (
        activeAgreements.some(
          (agreement) =>
            agreement.savedPaymentMethodId === normalizedId ||
            (deletedAuthorization &&
              decryptSubscriptionAuthorization(
                agreement.providerAuthorizationCode,
                agreement.brandId,
              ) === deletedAuthorization),
        )
      ) {
        throw new ConflictException(
          'This card is used for subscription renewal. Choose a replacement renewal card or stop renewal before deleting it.',
        );
      }
      const model = (tx as any)['savedPaymentMethod'];
      await model.update({
        where: { id: normalizedId },
        data: {
          status: 'DISABLED',
          isDefault: false,
          providerAuthorizationCodeEncrypted: null,
          providerAuthorizationMeta: Prisma.JsonNull,
        },
      });

      if (existing.isDefault) {
        const replacement = await model.findFirst({
          where: {
            buyerId: userId,
            status: 'ACTIVE',
            id: { not: normalizedId },
          },
          orderBy: [{ lastUsedAt: 'desc' }, { updatedAt: 'desc' }],
        });

        if (replacement) {
          await model.update({
            where: { id: replacement.id },
            data: { isDefault: true },
          });
        }
      }
    });

    return {
      success: true,
      method: this.mapSavedPaymentMethodToSummary(existing),
    };
  }

  async setDefaultSavedPaymentCard(savedCardId: string, userId: string) {
    const savedPaymentMethodModel = this.getSavedPaymentMethodModel();
    if (!savedPaymentMethodModel) {
      throw new InternalServerErrorException(
        'Saved payment method storage is unavailable on this deployment.',
      );
    }

    const normalizedId = this.normalizeSavedCardIdentifier(savedCardId);
    const updated = await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'wiez-payment-methods-' + userId}))`;
      const model = (tx as any)['savedPaymentMethod'];
      const existing = await model.findFirst({
        where: {
          id: normalizedId,
          buyerId: userId,
          status: 'ACTIVE',
        },
      });

      if (!existing) {
        throw new NotFoundException('Saved card not found');
      }

      await model.updateMany({
        where: {
          buyerId: userId,
          status: 'ACTIVE',
          isDefault: true,
          id: { not: normalizedId },
        },
        data: {
          isDefault: false,
        },
      });

      return model.update({
        where: { id: normalizedId },
        data: {
          isDefault: true,
          lastUsedAt: new Date(),
        },
      });
    });

    return {
      success: true,
      method: this.mapSavedPaymentMethodToSummary(updated),
    };
  }

  async reconcileStalePaymentAttempts(
    dto: ReconcileStalePaymentsDto,
    _actorUserId: string,
  ): Promise<ReconcileStalePaymentsResult> {
    void _actorUserId;
    const olderThanMinutes = dto.olderThanMinutes ?? 30;
    const limit = dto.limit ?? 60;
    const now = new Date();
    const cutoff = new Date(now.getTime() - olderThanMinutes * 60 * 1000);

    const claimedIds = await claimDueProviderProbes(
      this.prisma,
      now,
      cutoff,
      limit,
    );
    const claimedOrder = new Map(
      claimedIds.map((id, index) => [id, index] as const),
    );
    const staleAttempts = claimedIds.length
      ? (
          await this.prisma.paymentAttempt.findMany({
            where: { id: { in: claimedIds } },
          })
        ).sort(
          (left, right) =>
            (claimedOrder.get(left.id) ?? 0) - (claimedOrder.get(right.id) ?? 0),
        )
      : [];

    const result: ReconcileStalePaymentsResult = {
      scanned: staleAttempts.length,
      updated: 0,
      skipped: [],
      reconciled: [],
      failed: [],
    };

    for (const attempt of staleAttempts) {
      const gateway = String(attempt.provider || '')
        .trim()
        .toUpperCase();
      if (gateway !== 'PAYSTACK') {
        result.skipped.push(`${attempt.reference}:unsupported-gateway`);
        await this.scheduleProviderProbe(attempt, now);
        continue;
      }

      const deadlineReached = isHoldDeadlineReached(now, attempt);
      try {
        if (deadlineReached || (attempt.expiresAt && attempt.expiresAt <= now)) {
          let paidAtProvider: Awaited<
            ReturnType<PaymentService['resolveAttemptVerification']>
          > | null = null;
          try {
            paidAtProvider = await this.resolveAttemptVerification(attempt, {
              reference: attempt.reference,
              gateway,
            });
          } catch (error) {
            if (!deadlineReached) throw error;
          }
          if (!paidAtProvider || paidAtProvider.awaitingProviderConfirmation) {
            if (!deadlineReached) {
              await this.scheduleProviderProbe(attempt, now);
              result.skipped.push(`${attempt.reference}:awaiting-provider-confirmation`);
              continue;
            }
            const released = await this.releaseHoldAtDeadline(
              attempt,
              now,
              'cron-reconcile',
            );
            result.updated += 1;
            result.reconciled.push(
              `${attempt.reference}:${attempt.status}->${released.status}`,
            );
            continue;
          }

          if (paidAtProvider?.nextStatus === 'PAID') {
            const canStillFulfill =
              await this.canExpiredAttemptStillFulfillSafely(attempt, now);
            if (canStillFulfill) {
              const reconciled = await this.applyAttemptStatus(
                attempt.reference,
                '',
                'PAID',
                'reconcile',
                {
                  ...paidAtProvider,
                  eventPayload: {
                    ...(paidAtProvider.eventPayload ?? {}),
                    reason: 'STALE_EXPIRED_WINDOW_RECOVERED_AS_PAID',
                  },
                  responseSnapshotPatch: {
                    ...(paidAtProvider.responseSnapshotPatch ?? {}),
                    staleReconciledAt: new Date().toISOString(),
                    staleReconcileReason: 'PROVIDER_CONFIRMED_PAID',
                  },
                },
              );
              if (
                reconciled.status === 'PAID' &&
                reconciled.subjectType === PaymentSubjectType.UNIFIED_CHECKOUT
              ) {
                await this.finalizeUnifiedCheckoutAttempt(
                  reconciled.reference,
                  String(reconciled.buyerId ?? ''),
                );
              }
              result.updated += 1;
              result.reconciled.push(
                `${reconciled.reference}:${attempt.status}->${reconciled.status}`,
              );
              continue;
            }
          }

          const expired = await this.applyAttemptStatus(
            attempt.reference,
            '',
            'EXPIRED',
            'reconcile',
            {
              eventPayload: {
                reason: 'STALE_ATTEMPT_EXPIRED_RECONCILIATION',
              },
              responseSnapshotPatch: {
                ...(this.asObject(attempt.responseSnapshot) ?? {}),
                staleReconciledAt: new Date().toISOString(),
                staleReconcileReason: 'EXPIRED_BEFORE_PROVIDER_CONFIRMATION',
                lateCaptureCheckedAt: new Date().toISOString(),
              },
            },
          );
          await this.prisma.paymentAttempt
            .update({
              where: { id: expired.id },
              data: {
                lateCaptureNextCheckAt: new Date(
                  now.getTime() + 15 * 60 * 1000,
                ),
              },
            })
            .catch(() => undefined);

          if (paidAtProvider?.nextStatus === 'PAID') {
            await this.recordLatePaymentOnTerminalAttempt(
              expired,
              gateway,
              this.asObject(paidAtProvider.eventPayload),
              paidAtProvider.responseSnapshotPatch?.providerVerificationAmount ??
                Number(expired.amount ?? 0),
              paidAtProvider.responseSnapshotPatch?.providerVerificationCurrency ??
                expired.currency,
              paidAtProvider.providerTransactionId ?? null,
              `reconcile:${expired.reference}:${paidAtProvider.providerTransactionId ?? 'paid'}`,
              expired.correlationId ?? `reconcile-${expired.reference}`,
              'cron-reconcile',
            );
          }

          result.updated += 1;
          result.reconciled.push(
            `${expired.reference}:${attempt.status}->${expired.status}`,
          );
          continue;
        }

        const verification = await this.resolveAttemptVerification(attempt, {
          reference: attempt.reference,
          gateway: gateway,
        });

        if (
          verification.nextStatus ===
            (attempt.status as PaymentAttemptStatus) &&
          verification.awaitingProviderConfirmation
        ) {
          await this.scheduleProviderProbe(attempt, now);
          result.skipped.push(
            `${attempt.reference}:awaiting-provider-confirmation`,
          );
          continue;
        }

        const reconciled = await this.applyAttemptStatus(
          attempt.reference,
          '',
          verification.nextStatus,
          'reconcile',
          {
            ...verification,
            eventPayload: {
              ...(verification.eventPayload ?? {}),
              reason: 'STALE_ATTEMPT_RECONCILIATION',
            },
            responseSnapshotPatch: {
              ...(verification.responseSnapshotPatch ?? {}),
              staleReconciledAt: new Date().toISOString(),
              staleReconcileReason: 'PROVIDER_REVERIFICATION',
            },
          },
        );

        if (
          (AWAITING_PROVIDER_STATUSES as readonly string[]).includes(
            reconciled.status,
          )
        ) {
          await this.scheduleProviderProbe(attempt, now);
        }
        result.updated += 1;
        result.reconciled.push(
          `${reconciled.reference}:${attempt.status}->${reconciled.status}`,
        );
      } catch (error: any) {
        result.failed.push({
          reference: attempt.reference,
          reason: this.extractErrorMessage(error),
        });
        await this.scheduleProviderProbe(attempt, now).catch(() => undefined);
      }
    }

    const terminalSweep = await this.reconcileTerminalLateCaptures(limit, now);
    result.scanned += terminalSweep.scanned;
    result.updated += terminalSweep.updated;
    result.reconciled.push(...terminalSweep.reconciled);

    return result;
  }

  private async assertBuyerReservationAllowance(userId: string): Promise<void> {
    const openStatuses = [
      CheckoutSessionStatus.PENDING_PAYMENT,
      CheckoutSessionStatus.PAYMENT_PROCESSING,
    ];
    const holding = await this.prisma.checkoutSession.findMany({
      where: {
        buyerId: userId,
        status: { in: openStatuses },
        inventoryReservations: {
          some: { status: InventoryReservationStatus.RESERVED },
        },
      },
      select: {
        id: true,
        paymentAttempt: { select: { reference: true, status: true } },
      },
      orderBy: { createdAt: 'asc' },
      take: MAX_OPEN_RESERVED_CHECKOUTS_PER_BUYER + 5,
    });
    let stillHolding = 0;
    for (const session of holding) {
      const attempt = session.paymentAttempt;
      if (attempt && ['FAILED', 'CANCELLED', 'EXPIRED'].includes(attempt.status)) {
        await this.releaseUnifiedCheckoutAttempt(attempt.reference, userId, {
          reason: `ATTEMPT_${attempt.status}`,
        });
        continue;
      }
      if (!attempt || attempt.status !== 'PAID') {
        stillHolding += 1;
      }
    }
    if (stillHolding >= MAX_OPEN_RESERVED_CHECKOUTS_PER_BUYER) {
      throw new HttpException(
        {
          code: 'TOO_MANY_OPEN_CHECKOUTS',
          message:
            'Another checkout is still holding items while its payment is confirmed. Finish it or wait for it to expire before starting a new one.',
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
  }

  private async scheduleProviderProbe(
    attempt: NonNullable<PaymentAttemptRecord>,
    now: Date,
  ): Promise<void> {
    const deadline = effectiveHoldDeadline(attempt);
    await this.prisma.paymentAttempt.updateMany({
      where: {
        id: attempt.id,
        status: { in: [...AWAITING_PROVIDER_STATUSES] },
      },
      data: {
        nextProbeAt: nextUncertainProbeAt(
          now,
          Number(attempt.probeCount ?? 0),
          deadline,
        ),
        probeCount: { increment: 1 },
        probeLeaseExpiresAt: null,
        holdDeadlineAt: attempt.holdDeadlineAt ?? deadline,
      },
    });
  }

  private async releaseHoldAtDeadline(
    attempt: NonNullable<PaymentAttemptRecord>,
    now: Date,
    source: string,
  ): Promise<NonNullable<PaymentAttemptRecord>> {
    const deadline = effectiveHoldDeadline(attempt);
    const expired = await this.applyAttemptStatus(
      attempt.reference,
      '',
      'EXPIRED',
      'reconcile',
      {
        correlationId: attempt.correlationId ?? undefined,
        eventPayload: { reason: 'HOLD_DEADLINE_REACHED', source },
        responseSnapshotPatch: {
          holdDeadlineAt: deadline.toISOString(),
          holdDeadlineReachedAt: now.toISOString(),
          staleReconciledAt: now.toISOString(),
          staleReconcileReason: 'HOLD_DEADLINE_REACHED',
          awaitingProviderConfirmation: false,
          recoveryAction: 'HOLD_RELEASED',
          recoveryMessage:
            'We released the items held for this checkout because the payment provider has not confirmed this payment. If you were charged, we will refund you or contact you.',
        },
      },
    );
    if (expired.status !== 'EXPIRED') {
      return expired;
    }
    const marked = await this.prisma.paymentAttempt.updateMany({
      where: { id: expired.id, holdReleasedAt: null },
      data: {
        holdReleasedAt: now,
        holdDeadlineAt: attempt.holdDeadlineAt ?? deadline,
        nextProbeAt: null,
        probeLeaseExpiresAt: null,
        lateCaptureNextCheckAt: new Date(now.getTime() + 15 * 60 * 1000),
      },
    });
    if (marked.count > 0) {
      const dedupeKey = `payment-hold-released:${expired.id}`;
      await (this.prisma as any).operationalAlert
        ?.upsert?.({
          where: { dedupeKey },
          create: {
            category: 'PAYMENT',
            severity: 'WARNING',
            event: 'PAYMENT_HOLD_DEADLINE_RELEASED',
            title: 'Checkout hold released before provider confirmation',
            message: `Payment ${expired.reference} reached its hold deadline without provider confirmation. Stock was released; late-capture checks continue until finance resolves it.`,
            entityType: 'PaymentAttempt',
            entityId: expired.id,
            correlationId: expired.correlationId ?? null,
            dedupeKey,
            metadata: {
              reference: expired.reference,
              holdDeadlineAt: deadline.toISOString(),
              source,
            },
          },
          update: {
            lastSeenAt: now,
            occurrenceCount: { increment: 1 },
          },
        })
        .catch((error: unknown) =>
          this.logger.warn(
            `Hold release alert failed for ${expired.reference}: ${this.extractErrorMessage(error)}`,
          ),
        );
    }
    return expired;
  }

  private async canExpiredAttemptStillFulfillSafely(
    attempt: NonNullable<PaymentAttemptRecord>,
    now: Date,
  ): Promise<boolean> {
    return this.canAttemptStillFulfillSafely(attempt, now, {
      requireUnexpiredTarget: false,
    });
  }

  private async canAttemptStillFulfillSafely(
    attempt: NonNullable<PaymentAttemptRecord>,
    now: Date,
    options?: {
      tx?: Prisma.TransactionClient;
      requireUnexpiredTarget?: boolean;
    },
  ): Promise<boolean> {
    const db = (options?.tx ?? this.prisma) as any;
    const snap = this.asObject(attempt.responseSnapshot);
    if (
      attempt.holdReleasedAt ||
      snap.holdDeadlineReachedAt ||
      snap.supersededAt ||
      snap.hasActivePaystackDispute === true ||
      snap.hasLostPaystackChargeback === true
    ) {
      return false;
    }

    if (attempt.subjectType === PaymentSubjectType.CUSTOM_ORDER) {
      if (attempt.checkoutIntentId && !attempt.customOrderId) {
        if (!db.customOrderCheckoutIntent?.findUnique) {
          return true;
        }
        const intent = await db.customOrderCheckoutIntent.findUnique({
          where: { id: attempt.checkoutIntentId },
          select: {
            id: true,
            buyerId: true,
            expiresAt: true,
            consumedAt: true,
          },
        });
        if (!intent) return false;
        if (attempt.buyerId && intent.buyerId !== attempt.buyerId) return false;
        if (intent.consumedAt) return false;
        if (intent.expiresAt && new Date(intent.expiresAt) <= now) return false;
        const existing = await db.customOrder?.findFirst?.({
          where: { checkoutIntentId: intent.id },
          select: { id: true },
        });
        return !existing;
      }
      if (attempt.customOrderId && db.customOrder?.findUnique) {
        const order = await db.customOrder.findUnique({
          where: { id: attempt.customOrderId },
          select: {
            id: true,
            buyerId: true,
            status: true,
            paymentStatus: true,
            cancelledAt: true,
            currency: true,
            buyerPriceSummaryJson: true,
          },
        });
        if (!order) return false;
        if (attempt.buyerId && order.buyerId !== attempt.buyerId) return false;
        if (
          order.paymentStatus === PaymentStatus.PAID ||
          order.paymentStatus === PaymentStatus.REFUNDED ||
          order.cancelledAt ||
          String(order.status || '').toUpperCase() !== 'PENDING_PAYMENT'
        ) {
          return false;
        }
        const orderCurrency = String(order.currency || '').trim().toUpperCase();
        const orderTotal = Number(
          this.asObject(order.buyerPriceSummaryJson)?.grandTotal ?? 0,
        );
        return (
          Number.isFinite(orderTotal) &&
          orderTotal > 0 &&
          orderCurrency === String(attempt.currency || '').trim().toUpperCase() &&
          minorUnitsEqual(attempt.amount, orderTotal, orderCurrency)
        );
      }
      return !options?.requireUnexpiredTarget;
    }

    if (attempt.subjectType === PaymentSubjectType.STANDARD_ORDER) {
      const orderIds = Array.isArray(attempt.orderIds) ? attempt.orderIds : [];
      if (!orderIds.length || !db.order?.findMany) {
        return !options?.requireUnexpiredTarget;
      }
      const orders = await db.order.findMany({
        where: { id: { in: orderIds } },
        select: {
          id: true,
          buyerId: true,
          status: true,
          paymentStatus: true,
        },
      });
      if (orders.length !== new Set(orderIds).size) return false;
      for (const order of orders) {
        if (attempt.buyerId && order.buyerId && order.buyerId !== attempt.buyerId) {
          return false;
        }
        if (
          order.paymentStatus === PaymentStatus.PAID ||
          order.paymentStatus === PaymentStatus.REFUNDED ||
          order.status === 'CANCELLED'
        ) {
          return false;
        }
      }
      return true;
    }

    if (
      attempt.subjectType !== PaymentSubjectType.UNIFIED_CHECKOUT ||
      !attempt.checkoutSessionId
    ) {
      return !options?.requireUnexpiredTarget;
    }

    if (!db.checkoutSession?.findUnique) {
      return true;
    }

    const session = await db.checkoutSession.findUnique({
      where: { id: attempt.checkoutSessionId },
      include: {
        inventoryReservations: {
          select: { status: true, expiresAt: true, quantity: true },
        },
        lines: {
          select: {
            id: true,
            lineType: true,
            status: true,
            quantity: true,
            orderId: true,
            customOrderId: true,
            checkoutIntentId: true,
          },
        },
      },
    });
    if (!session) return false;

    const activeSessionStatuses: CheckoutSessionStatus[] = [
      CheckoutSessionStatus.PENDING_PAYMENT,
      CheckoutSessionStatus.PAYMENT_PROCESSING,
    ];
    if (!activeSessionStatuses.includes(session.status)) {
      return false;
    }
    if (
      options?.requireUnexpiredTarget &&
      session.expiresAt &&
      new Date(session.expiresAt) <= now
    ) {
      return false;
    }

    const lines = Array.isArray(session.lines) ? session.lines : [];
    const activeStandardLines = lines.filter(
      (line: any) =>
        line.lineType === CheckoutSessionLineType.STANDARD_ITEM &&
        !line.orderId &&
        line.status !== CheckoutSessionLineStatus.CANCELLED,
    );
    const activeCustomLines = lines.filter(
      (line: any) =>
        line.lineType === CheckoutSessionLineType.CUSTOM_ORDER &&
        !line.customOrderId &&
        line.status !== CheckoutSessionLineStatus.CANCELLED,
    );

    const reservations = Array.isArray(session.inventoryReservations)
      ? session.inventoryReservations
      : [];
    const invalidReservation = reservations.some(
      (res: any) =>
        res.status !== InventoryReservationStatus.RESERVED ||
        (res.expiresAt && new Date(res.expiresAt) <= now),
    );
    if (invalidReservation) {
      return false;
    }
    if (activeStandardLines.length > 0) {
      if (reservations.length === 0) {
        return false;
      }
      const requiredQty = activeStandardLines.reduce(
        (sum: number, line: any) => sum + Math.max(1, Number(line.quantity ?? 1)),
        0,
      );
      const reservedQty = reservations.reduce(
        (sum: number, res: any) => sum + Math.max(0, Number(res.quantity ?? 1)),
        0,
      );
      if (reservedQty < requiredQty) {
        return false;
      }
    }

    for (const line of activeCustomLines) {
      if (!String(line.checkoutIntentId ?? '').trim()) {
        return false;
      }
    }

    const linkedIntentRows: any[] =
      (await db.paymentAttemptCheckoutIntentLink?.findMany?.({
        where: { paymentAttemptId: attempt.id },
        select: { checkoutIntentId: true },
      })) ?? [];

    const intentIds = Array.from(
      new Set(
        [
          ...activeCustomLines.map((line: any) =>
            String(line.checkoutIntentId ?? '').trim(),
          ),
          ...linkedIntentRows.map((row: any) =>
            String(row.checkoutIntentId ?? '').trim(),
          ),
        ].filter(Boolean),
      ),
    );

    if (intentIds.length > 0 && db.customOrderCheckoutIntent?.findMany) {
      const intents: any[] = await db.customOrderCheckoutIntent.findMany({
        where: { id: { in: intentIds } },
        select: {
          id: true,
          buyerId: true,
          configurationId: true,
          expiresAt: true,
          consumedAt: true,
        },
      });
      if (intents.length !== intentIds.length) {
        return false;
      }
      for (const intent of intents) {
        if (attempt.buyerId && intent.buyerId !== attempt.buyerId) {
          return false;
        }
        if (intent.consumedAt) {
          return false;
        }
        if (intent.expiresAt && new Date(intent.expiresAt) <= now) {
          return false;
        }
      }

      if (db.customOrderConfiguration?.findMany) {
        const configIds = Array.from(
          new Set(intents.map((intent) => intent.configurationId).filter(Boolean)),
        );
        const configs: any[] = configIds.length
          ? await db.customOrderConfiguration.findMany({
              where: { id: { in: configIds } },
              select: { id: true, isActive: true },
            })
          : [];
        if (configs.length !== configIds.length) {
          return false;
        }
        if (configs.some((cfg) => cfg.isActive === false)) {
          return false;
        }
      }

      if (db.customOrder?.findMany) {
        const committedOrders: any[] = await db.customOrder.findMany({
          where: { checkoutIntentId: { in: intentIds } },
          select: { id: true },
        });
        if (committedOrders.length > 0) {
          return false;
        }
      }

      if (db.customOrderCheckoutSession?.findMany) {
        const customSessions: any[] = await db.customOrderCheckoutSession.findMany({
          where: { checkoutIntentId: { in: intentIds } },
          select: {
            checkoutIntentId: true,
            customOrderId: true,
            status: true,
          },
        });
        if (
          customSessions.some(
            (cs) =>
              cs.customOrderId ||
              cs.status === CustomOrderCheckoutStatus.PAID_CONFIRMED ||
              cs.status === CustomOrderCheckoutStatus.ABANDONED,
          )
        ) {
          return false;
        }
      }
    }

    return true;
  }

  private async reconcileTerminalLateCaptures(
    limit: number,
    now: Date,
  ): Promise<{ scanned: number; updated: number; reconciled: string[] }> {
    const maxChecks = 6;
    const pageSize = Math.max(20, Math.min(100, Math.trunc(limit) || 60));
    const candidates = await this.prisma.paymentAttempt.findMany({
      where: {
        provider: 'PAYSTACK',
        providerMode: { in: ['test', 'live'] },
        status: { in: ['CANCELLED', 'EXPIRED', 'FAILED'] },
        lateCaptureCheckCount: { lt: maxChecks },
        OR: [
          { lateCaptureNextCheckAt: null },
          { lateCaptureNextCheckAt: { lte: now } },
        ],
      },
      orderBy: [{ lateCaptureNextCheckAt: 'asc' }, { updatedAt: 'asc' }],
      take: pageSize,
    });

    let scanned = 0;
    let updated = 0;
    const reconciled: string[] = [];

    for (const attempt of candidates) {
      const snap = this.asObject(attempt.responseSnapshot);
      const checkCount = Number((attempt as any).lateCaptureCheckCount ?? 0);
      const nextCheckAt = (attempt as any).lateCaptureNextCheckAt
        ? new Date((attempt as any).lateCaptureNextCheckAt)
        : null;
      if (
        snap.lateProviderCaptureDetectedAt ||
        checkCount >= maxChecks ||
        (nextCheckAt && nextCheckAt > now)
      ) {
        continue;
      }
      scanned += 1;
      const checked = await this.inspectTerminalAttemptWithProvider(
        attempt,
        'cron-reconcile',
        true,
      );
      if (
        this.asObject(checked.responseSnapshot).lateProviderCaptureDetectedAt
      ) {
        updated += 1;
        reconciled.push(`${attempt.reference}:LATE_CAPTURE_FLAGGED`);
      }
    }

    return { scanned, updated, reconciled };
  }

  private async retryHeldSellerDeliveryCapture(
    attempt: NonNullable<PaymentAttemptRecord>,
    snapshot: Record<string, any>,
  ): Promise<NonNullable<PaymentAttemptRecord>> {
    const buyerId = attempt.buyerId;
    if (!(await this.standardRecoveryAllowed(attempt)) ||
        process.env.PAYSTACK_DEPLOYMENT?.trim().toLowerCase() !== 'sit' ||
        !buyerId || !sandboxActorAllowed(buyerId) || !attempt.checkoutSessionId ||
        attempt.subjectType !== PaymentSubjectType.UNIFIED_CHECKOUT ||
        attempt.status !== 'EXPIRED' || attempt.provider !== 'PAYSTACK' ||
        attempt.paystackEnvironment !== 'test' || !attempt.paystackMerchantId ||
        attempt.paystackMerchantId !== process.env.PAYSTACK_CUSTOMER_FEE_MERCHANT_ID ||
        !/^TH-UC-[A-Za-z0-9-]{1,110}$/.test(attempt.reference) ||
        !attempt.providerTransactionId || attempt.orderIds.length || attempt.customOrderId ||
        !attempt.holdReleasedAt ||
        this.asObject(attempt.requestSnapshot).customerFeePolicy !== PAYSTACK_LOCAL_CUSTOMER_FEE_POLICY ||
        snapshot.supersededAt || snapshot.hasActivePaystackDispute || snapshot.hasLostPaystackChargeback ||
        snapshot.releasedBuyerDecision === 'REFUND_REVIEW_REQUESTED') return attempt;
    try {
      const [session, liability] = await Promise.all([
        this.prisma.checkoutSession.findUnique({ where: { id: attempt.checkoutSessionId },
          select: { buyerId: true, status: true, failureReason: true, summaryJson: true } }),
        this.prisma.lateCaptureRecovery.findUnique({ where: { paymentAttemptId: attempt.id },
          select: { status: true, buyerId: true, paymentReference: true, providerTransactionId: true,
            unappliedLedgerTxId: true, settlementLedgerTxId: true, providerRefundId: true,
            refundLeaseToken: true, refundAttempts: true } }),
      ]);
      const quoteId = this.asObject(session?.summaryJson).standardDeliveryQuoteId;
      if (!session || session.buyerId !== buyerId || session.status !== 'EXPIRED' ||
          session.failureReason !== 'ATTEMPT_EXPIRED' || typeof quoteId !== 'string' ||
          !liability || liability.status !== LateCaptureRecoveryStatus.DETECTED ||
          liability.buyerId !== buyerId || liability.paymentReference !== attempt.reference ||
          liability.providerTransactionId !== attempt.providerTransactionId || !liability.unappliedLedgerTxId ||
          liability.settlementLedgerTxId || liability.providerRefundId || liability.refundLeaseToken ||
          liability.refundAttempts !== 0) return attempt;
      const accepted = await this.prisma.standardDeliveryCheckoutQuote.findFirst({ where: {
        id: quoteId, checkoutSessionId: attempt.checkoutSessionId, buyerId, acceptedAt: { not: null },
      }, select: { id: true } });
      if (!accepted) return attempt;
      const verified = await this.verifyPaystackAttempt(attempt);
      const fee = verified.evidence.customerFeeProof;
      if (verified.status !== 'PAID' || verified.evidence.outcome !== 'CONFIRMED' ||
          verified.reference !== attempt.reference || verified.transactionId !== attempt.providerTransactionId ||
          verified.currency !== 'NGN' || verified.amount === null || fee?.outcome !== 'PROVEN' ||
          toExactMinorUnits(verified.amount, 'NGN') !== BigInt(fee.grossMinor)) return attempt;
      // Adoption rechecks all original evidence, quote terms, inventory, and refund fences under locks.
      await this.tryRecoverRecordedSellerDelivery(attempt, verified, 'buyer-explicit-recovery');
    } catch {
      this.logger.warn('Held seller delivery capture remains in review after explicit verification');
    }
    return (await this.prisma.paymentAttempt.findUnique({ where: { reference: attempt.reference } })) ?? attempt;
  }

  private async inspectTerminalAttemptWithProvider(
    attempt: NonNullable<PaymentAttemptRecord>,
    source: string,
    markCheckedWhenNotPaid = false,
  ): Promise<NonNullable<PaymentAttemptRecord>> {
    const gateway = String(attempt.provider || '')
      .trim()
      .toUpperCase();
    if (
      gateway !== 'PAYSTACK' ||
      this.getProviderModeForAttempt(attempt) !== 'live'
    ) {
      return attempt;
    }
    const existingSnap = this.asObject(attempt.responseSnapshot);
    if (existingSnap.lateProviderCaptureDetectedAt) {
      if (source === 'verify-explicit') return this.retryHeldSellerDeliveryCapture(attempt, existingSnap);
      return attempt;
    }

    let verification: Awaited<
      ReturnType<PaymentService['verifyPaystackAttempt']>
    > | null = null;
    try {
      verification = await this.verifyPaystackAttempt(attempt);
    } catch {
      if (markCheckedWhenNotPaid) {
        await this.prisma.paymentAttempt
          .updateMany({
            where: { id: attempt.id },
            data: { lateCaptureNextCheckAt: new Date(Date.now() + 15 * 60 * 1000) },
          })
          .catch(() => undefined);
      }
      return attempt;
    }

    if (evidenceNeedsReview(verification.evidence?.outcome)) {
      await this.recordProviderEvidenceDiscrepancy(
        attempt,
        verification.evidence,
        source,
        null,
        attempt.correlationId ?? `${source}-${attempt.reference}`,
      );
      return attempt;
    }

    if (verification.status === 'PAID') {
      await this.recordLatePaymentOnTerminalAttempt(
        attempt,
        gateway,
        {
          status: verification.rawStatus,
          reference: verification.reference,
          transactionId: verification.transactionId,
          amount: verification.amount,
          currency: verification.currency,
          channel: verification.channel,
          paidAt: verification.paidAt,
        },
        verification.amount,
        verification.currency,
        verification.transactionId,
        `${source}:${attempt.reference}:${verification.transactionId ?? 'paid'}`,
        attempt.correlationId ?? `${source}-${attempt.reference}`,
        source,
      );
      const refreshed = await this.prisma.paymentAttempt.findUnique({
        where: { reference: attempt.reference },
      });
      return refreshed ?? attempt;
    }

    if (markCheckedWhenNotPaid) {
      const backoffMinutes = [15, 60, 240, 720, 1440, 2880];
      const maxChecks = backoffMinutes.length;
      const nextCount =
        Number((attempt as any).lateCaptureCheckCount ?? 0) + 1;
      const delayMinutes =
        backoffMinutes[Math.min(nextCount - 1, backoffMinutes.length - 1)];
      const nextCheckAt =
        nextCount < maxChecks
          ? new Date(Date.now() + delayMinutes * 60 * 1000)
          : null;
      await this.prisma.paymentAttempt
        .update({
          where: { id: attempt.id },
          data: {
            lateCaptureCheckCount: nextCount,
            lateCaptureNextCheckAt: nextCheckAt,
            responseSnapshot: {
              ...existingSnap,
              lateCaptureCheckedAt: new Date().toISOString(),
              lateCaptureCheckCount: nextCount,
              lateCaptureNextCheckAt: nextCheckAt
                ? nextCheckAt.toISOString()
                : null,
            } as Prisma.InputJsonValue,
          },
        })
        .catch(() => undefined);
      if (!nextCheckAt && (attempt.holdReleasedAt || existingSnap.holdDeadlineReachedAt)) {
        const dedupeKey = `payment-hold-unresolved:${attempt.id}`;
        await (this.prisma as any).operationalAlert
          ?.upsert?.({
            where: { dedupeKey },
            create: {
              category: 'PAYMENT',
              severity: 'ERROR',
              event: 'PAYMENT_HOLD_RELEASE_UNRESOLVED',
              title: 'Released checkout still unconfirmed after all provider checks',
              message: `Payment ${attempt.reference} was released at its hold deadline and the provider never confirmed an outcome. Finance must confirm with Paystack and close it.`,
              entityType: 'PaymentAttempt',
              entityId: attempt.id,
              correlationId: attempt.correlationId ?? null,
              dedupeKey,
              metadata: { reference: attempt.reference, checks: nextCount },
            },
            update: { lastSeenAt: new Date(), occurrenceCount: { increment: 1 } },
          })
          .catch((error: unknown) =>
            this.logger.warn(
              `Unresolved hold alert failed for ${attempt.reference}: ${this.extractErrorMessage(error)}`,
            ),
          );
      }
    }

    return attempt;
  }

  async reconcilePaidUnifiedCheckoutFinalization(limit = 80): Promise<{
    scanned: number;
    finalized: number;
    failed: Array<{ reference: string; reason: string }>;
  }> {
    const safeLimit = Number.isFinite(limit)
      ? Math.max(1, Math.min(200, Math.trunc(limit)))
      : 80;

    const attempts = await this.prisma.paymentAttempt.findMany({
      where: {
        subjectType: PaymentSubjectType.UNIFIED_CHECKOUT,
        providerMode: { in: ['test', 'live'] },
        status: 'PAID',
        checkoutSessionId: { not: null },
        checkoutSession: {
          is: {
            status: {
              not: CheckoutSessionStatus.COMPLETED,
            },
          },
        },
      },
      orderBy: { updatedAt: 'asc' },
      take: safeLimit,
      select: {
        reference: true,
        buyerId: true,
      },
    });

    const failed: Array<{ reference: string; reason: string }> = [];
    let finalized = 0;

    for (const attempt of attempts) {
      try {
        const result = await this.finalizeUnifiedCheckoutAttempt(
          attempt.reference,
          String(attempt.buyerId ?? ''),
        );
        if (result) {
          finalized += 1;
        }
      } catch (error) {
        failed.push({
          reference: attempt.reference,
          reason: this.extractErrorMessage(error),
        });
      }
    }

    return {
      scanned: attempts.length,
      finalized,
      failed,
    };
  }

  async recoverStrandedCheckoutReservations(
    limit?: number,
    now = new Date(),
  ): Promise<{
    scanned: number;
    released: number;
    expired: number;
    failed: Array<{ reference: string; reason: string }>;
  }> {
    const rows = await findStrandedCheckoutReservations(this.prisma, now, limit);
    const failed: Array<{ reference: string; reason: string }> = [];
    let released = 0;
    let expired = 0;
    for (const row of rows) {
      const action = planStrandedReservationRecovery(row, now);
      if (action.kind === 'skip') continue;
      try {
        if (action.kind === 'release') {
          await this.releaseUnifiedCheckoutAttempt(row.reference, '', {
            reason: action.reason,
          });
          released += 1;
        } else {
          await this.applyAttemptStatus(row.reference, '', 'EXPIRED', 'reconcile', {
            eventPayload: { reason: 'STRANDED_RESERVATION_RECOVERY' },
            responseSnapshotPatch: {
              staleReconciledAt: now.toISOString(),
              staleReconcileReason: 'EXPIRED_WITHOUT_PROVIDER_VERIFICATION',
            },
          });
          expired += 1;
        }
      } catch (error) {
        failed.push({
          reference: row.reference,
          reason: this.extractErrorMessage(error),
        });
      }
    }
    return { scanned: rows.length, released, expired, failed };
  }

  async purgeOldPaymentTelemetry(): Promise<{
    paymentEventsDeleted: number;
    retryHistoryDeleted: number;
    webhookIngressAuditsDeleted: number;
    retainedDays: {
      paymentEvents: number;
      retryHistory: number;
      webhookIngressAudit: number;
    };
  }> {
    const paymentEventRetentionDays = this.resolveRetentionDays(
      'PAYMENT_EVENT_RETENTION_DAYS',
      DEFAULT_PAYMENT_EVENT_RETENTION_DAYS,
    );
    const retryHistoryRetentionDays = this.resolveRetentionDays(
      'PAYMENT_RETRY_HISTORY_RETENTION_DAYS',
      DEFAULT_PAYMENT_RETRY_HISTORY_RETENTION_DAYS,
    );
    const webhookAuditRetentionDays = this.resolveRetentionDays(
      'PAYMENT_WEBHOOK_AUDIT_RETENTION_DAYS',
      DEFAULT_PAYMENT_WEBHOOK_AUDIT_RETENTION_DAYS,
    );

    const paymentEventCutoff = new Date(
      Date.now() - paymentEventRetentionDays * 24 * 60 * 60 * 1000,
    );
    const retryHistoryCutoff = new Date(
      Date.now() - retryHistoryRetentionDays * 24 * 60 * 60 * 1000,
    );
    const webhookAuditCutoff = new Date(
      Date.now() - webhookAuditRetentionDays * 24 * 60 * 60 * 1000,
    );

    const [
      paymentEventsDeleted,
      retryHistoryDeleted,
      webhookIngressAuditsDeleted,
    ] = await this.prisma.$transaction(async (tx) => {
      const terminalAttemptRetentionCutoff = new Date(
        Math.min(
          paymentEventCutoff.getTime(),
          retryHistoryCutoff.getTime(),
          webhookAuditCutoff.getTime(),
        ),
      );
      const closedAttempts = await tx.paymentAttempt.findMany({
        where: {
          updatedAt: { lt: terminalAttemptRetentionCutoff },
          OR: [
            {
              status: {
                in: ['FAILED', 'CANCELLED', 'EXPIRED'],
              },
            },
            {
              status: 'PAID',
              finalizedAt: { not: null },
              OR: [
                { finalizationCompensationStatus: null },
                { finalizationCompensationStatus: 'RESOLVED' },
              ],
            },
          ],
        },
        select: {
          id: true,
        },
      });
      const closedAttemptIds = closedAttempts.map((attempt) => attempt.id);

      const deletedPaymentEvents =
        closedAttemptIds.length > 0
          ? await tx.paymentEvent.deleteMany({
              where: {
                createdAt: { lt: paymentEventCutoff },
                processedAt: { not: null },
                paymentAttemptId: { in: closedAttemptIds },
              },
            })
          : { count: 0 };

      const deletedRetryHistory =
        closedAttemptIds.length > 0
          ? await tx.paymentAttemptRetryHistory.deleteMany({
              where: {
                occurredAt: { lt: retryHistoryCutoff },
                paymentAttemptId: { in: closedAttemptIds },
              },
            })
          : { count: 0 };

      const deletedWebhookIngressAudits =
        await tx.webhookIngressAudit.deleteMany({
          where: {
            receivedAt: { lt: webhookAuditCutoff },
            OR: [
              {
                paymentAttemptId: null,
              },
              ...(closedAttemptIds.length > 0
                ? [
                    {
                      paymentAttemptId: { in: closedAttemptIds },
                    },
                  ]
                : []),
            ],
          },
        });

      return [
        deletedPaymentEvents.count,
        deletedRetryHistory.count,
        deletedWebhookIngressAudits.count,
      ] as const;
    });

    return {
      paymentEventsDeleted,
      retryHistoryDeleted,
      webhookIngressAuditsDeleted,
      retainedDays: {
        paymentEvents: paymentEventRetentionDays,
        retryHistory: retryHistoryRetentionDays,
        webhookIngressAudit: webhookAuditRetentionDays,
      },
    };
  }

  async verifyPayment(
    dto: VerifyPaymentDto,
    userId: string,
  ): Promise<PaymentVerifyResult> {
    const attempt = await this.prisma.paymentAttempt.findUnique({
      where: { reference: dto.reference },
    });

    if (!attempt || attempt.buyerId !== userId) {
      throw new BadRequestException(
        'No payment attempt found for this reference',
      );
    }

    if (attempt.subjectType === PaymentSubjectType.CUSTOM_ORDER) {
      throw new BadRequestException({
        code: 'PAYMENT_SUBJECT_CUSTOM_ORDER',
        subjectType: PaymentSubjectType.CUSTOM_ORDER,
        customOrderId: attempt.customOrderId ?? null,
        message:
          'This payment reference belongs to a custom order. Verify it through /custom-orders/payment/verify (or /custom-orders/:id/payment/verify if the order already exists).',
      });
    }

    if (attempt.subjectType === PaymentSubjectType.UNIFIED_CHECKOUT) {
      if (attempt.status === 'PAID') {
        const finalized = await this.finalizeUnifiedCheckoutAttempt(
          attempt.reference,
          userId,
        );
        return this.buildUnifiedVerifyResult(
          attempt,
          true,
          finalized ?? undefined,
        );
      }

      if (this.isTerminalStatus(attempt.status as PaymentAttemptStatus)) {
        const checkedAttempt = await this.inspectTerminalAttemptWithProvider(
          attempt,
          'verify-explicit',
        );
        const finalized = checkedAttempt.status === 'PAID'
          ? await this.finalizeUnifiedCheckoutAttempt(checkedAttempt.reference, userId)
          : undefined;
        return this.buildUnifiedVerifyResult(checkedAttempt, checkedAttempt.status === 'PAID', finalized ?? undefined);
      }

      const resolvedVerification = await this.resolveAttemptVerification(
        attempt,
        dto,
      );
      const updatedAttempt = await this.applyAttemptStatus(
        attempt.reference,
        userId,
        resolvedVerification.nextStatus,
        'verify',
        resolvedVerification,
      );

      const finalized =
        updatedAttempt.status === 'PAID'
          ? await this.finalizeUnifiedCheckoutAttempt(
              updatedAttempt.reference,
              userId,
            )
          : undefined;
      return this.buildUnifiedVerifyResult(
        updatedAttempt,
        updatedAttempt.status === 'PAID',
        finalized,
      );
    }

    const orders = await this.getOwnedOrdersForAttempt(attempt, userId);
    if (!orders.length) {
      throw new BadRequestException('No orders found for this reference');
    }

    if (attempt.status === 'PAID') {
      return this.buildVerifyResult(attempt, orders, true);
    }

    if (this.isTerminalStatus(attempt.status as PaymentAttemptStatus)) {
      const checkedAttempt = await this.inspectTerminalAttemptWithProvider(
        attempt,
        'verify-explicit',
      );
      return this.buildVerifyResult(checkedAttempt, orders, false);
    }

    const resolvedVerification = await this.resolveAttemptVerification(
      attempt,
      dto,
    );
    const updatedAttempt = await this.applyAttemptStatus(
      attempt.reference,
      userId,
      resolvedVerification.nextStatus,
      'verify',
      resolvedVerification,
    );

    const refreshedOrders = await this.getOwnedOrdersForAttempt(
      updatedAttempt,
      userId,
    );
    return this.buildVerifyResult(
      updatedAttempt,
      refreshedOrders,
      updatedAttempt.status === 'PAID',
    );
  }

  async simulatePaymentAttempt(
    reference: string,
    dto: SimulatePaymentAttemptDto,
    userId: string,
  ): Promise<PaymentAttemptSummary> {
    if (!this.isMockMode() || !this.allowPaymentSimulation()) {
      throw new BadRequestException('Payment simulation is not enabled');
    }

    const updatedAttempt = await this.applyAttemptStatus(
      reference,
      userId,
      dto.outcome,
      'simulation',
      {
        eventPayload: { outcome: dto.outcome },
        responseSnapshotPatch: {
          simulatedOutcome: dto.outcome,
          simulatedAt: new Date().toISOString(),
        },
      },
    );

    return this.buildAttemptSummary(updatedAttempt, userId);
  }

  preparePaymentRequest(
    paymentMethod: PaymentMethod,
    paymentData?: Record<string, any>,
  ) {
    return this.sanitizePaymentDataForStorage(
      paymentMethod,
      this.validatePaymentRequest(paymentMethod, paymentData),
    );
  }

  preparePaymentGatewayRequest(
    paymentMethod: PaymentMethod,
    paymentData?: Record<string, any>,
  ) {
    return this.validatePaymentRequest(paymentMethod, paymentData);
  }

  private extractLegalAcceptances(paymentData: Record<string, any>) {
    const raw = paymentData?.legalAcceptances;
    if (!Array.isArray(raw)) return [];
    return raw
      .map((entry) => ({
        documentKey: entry?.documentKey as LegalDocumentKey,
        version: String(entry?.version ?? '').trim(),
      }))
      .filter(
        (entry) => Boolean(entry.documentKey) && entry.version.length > 0,
      );
  }

  resolvePaymentCallbackUrl(callbackUrl?: string) {
    return this.resolveCallbackBaseUrl(callbackUrl);
  }

  async initializeGatewayForAttempt(
    paymentMethod: PaymentMethod,
    reference: string,
    paymentData: Record<string, any>,
    amount: number,
    currency: string,
    callbackBaseUrl: string,
    context?: PaymentGatewayContext,
  ) {
    return this.initializeGateway(
      paymentMethod,
      reference,
      paymentData,
      amount,
      currency,
      callbackBaseUrl,
      context,
    );
  }

  async resolveAttemptVerification(
    attempt: NonNullable<PaymentAttemptRecord>,
    dto: Pick<VerifyPaymentDto, 'reference' | 'gateway' | 'otp' | 'statusHint'>,
  ): Promise<ResolvedAttemptVerification> {
    const requestedGateway = String(dto.gateway || '')
      .trim()
      .toUpperCase();
    const attemptGateway = String(attempt.provider || '')
      .trim()
      .toUpperCase();
    if (requestedGateway && requestedGateway !== attemptGateway) {
      throw new BadRequestException(
        'Payment verification gateway does not match the initialized payment attempt',
      );
    }

    if (
      attemptGateway === 'PAYSTACK' &&
      this.getProviderModeForAttempt(attempt) === 'live'
    ) {
      const verification = await this.verifyPaystackAttempt(attempt);
      const nextStatus = verification.status;
      const awaitingProviderConfirmation =
        this.isPendingVerificationStatus(nextStatus);
      const underReview = evidenceNeedsReview(verification.evidence?.outcome);
      if (underReview) {
        await this.recordProviderEvidenceDiscrepancy(
          attempt,
          verification.evidence,
          'verify',
          null,
          attempt.correlationId ?? `verify-${attempt.reference}`,
        );
      }

      return {
        nextStatus,
        awaitingProviderConfirmation,
        eventPayload: {
          gateway: 'PAYSTACK',
          providerStatus: verification.rawStatus,
          providerMessage: verification.message,
          paidAt: verification.paidAt,
          channel: verification.channel,
        },
        responseSnapshotPatch: {
          ...(this.asObject(attempt.responseSnapshot) ?? {}),
          providerVerificationGateway: 'PAYSTACK',
          providerVerificationStatus: nextStatus,
          providerVerificationReference: verification.reference,
          providerVerificationTransactionId: verification.transactionId,
          providerVerificationAmount: verification.amount,
          providerVerificationCurrency: verification.currency,
          providerVerificationChannel: verification.channel,
          providerVerificationPaidAt: verification.paidAt,
          providerVerificationMessage: verification.message,
          providerVerificationFeesMinor: verification.feesMinor,
          providerVerificationRequestedMinor: verification.evidence?.requestedMinor ?? null,
          providerVerificationObservedFeeMinor: verification.evidence?.providerFeeMinor ?? null,
          providerCustomerFeeBreakdown: verification.evidence?.customerFeeProof ?? null,
          providerVerificationVerifiedAt: new Date().toISOString(),
          awaitingProviderConfirmation,
          providerEvidenceReview: underReview
            ? {
                outcome: verification.evidence.outcome,
                reasons: verification.evidence.reasons,
                transactionId: verification.evidence.transactionId,
              }
            : null,
          recoveryAction: underReview
            ? 'PAYMENT_UNDER_REVIEW'
            : awaitingProviderConfirmation
              ? 'WAIT_FOR_PROVIDER_CONFIRMATION'
              : null,
          recoveryMessage: underReview
            ? BUYER_PAYMENT_REVIEW_MESSAGE
            : awaitingProviderConfirmation
              ? 'Payment is still awaiting provider callback or settlement confirmation.'
              : null,
          providerVerificationCard: this.toStoredCardSummary(
            verification.authorization,
          ),
        },
        providerReference: verification.reference,
        providerTransactionId: verification.transactionId,
        providerChannel: verification.channel,
        providerAuthorization: verification.authorization,
      };
    }

    const nextStatus = this.resolveVerificationStatus(
      attempt,
      dto as VerifyPaymentDto,
    );
    const now = new Date();
    const awaitingProviderConfirmation =
      this.getProviderModeForAttempt(attempt) === 'live' &&
      this.isPendingVerificationStatus(nextStatus);

    return {
      nextStatus,
      awaitingProviderConfirmation,
      ...this.buildVerificationUpdatePayload(
        attempt,
        dto as VerifyPaymentDto,
        nextStatus,
        now,
        awaitingProviderConfirmation,
      ),
    };
  }

  getAttemptProviderMode() {
    return this.getProviderMode();
  }

  isAttemptTerminalStatus(status: PaymentAttemptStatus) {
    return this.isTerminalStatus(status);
  }

  isAttemptPendingVerificationStatus(status: string | null | undefined) {
    return this.isPendingVerificationStatus(status);
  }

  async enqueueWebhook(
    gateway: string,
    payload: Record<string, any>,
    context: WebhookContext,
  ): Promise<void> {
    const receipt = await this.recordWebhookReceipt(gateway, payload, context);
    if (!receipt || receipt.processedAt) {
      return;
    }

    try {
      await this.webhookEventsQueue.enqueuePaymentWebhook({
        version: 2,
        receiptId: receipt.receiptId ?? undefined,
        gateway: receipt.gateway,
        providerEventKey: receipt.providerEventKey,
        reference: receipt.reference,
        correlationId: receipt.correlationId,
      });
    } catch (queueError) {
      this.logger.error(
        `Webhook enqueue failed for ${receipt.gateway} (${receipt.reference}) [corr=${receipt.correlationId ?? 'n/a'}]; processing inline fallback`,
        (queueError as Error | undefined)?.stack,
      );
      try {
        await this.processWebhookReceipt(receipt.providerEventKey, {
          source: 'INLINE_FALLBACK',
          correlationId: receipt.correlationId,
        });
      } catch (fallbackError) {
        this.logger.error(
          `Inline webhook fallback failed for ${receipt.gateway} (${receipt.reference}) [corr=${receipt.correlationId ?? 'n/a'}]; durable receipt awaits scheduled retry`,
          (fallbackError as Error | undefined)?.stack,
        );
        this.emitReliabilityAlert('PAYMENT_WEBHOOK_PIPELINE_FAILURE', {
          gateway: receipt.gateway,
          reference: receipt.reference,
          providerEventKey: receipt.providerEventKey,
          correlationId: receipt.correlationId ?? null,
          queueError: safeProcessingError(queueError),
          fallbackError: safeProcessingError(fallbackError),
        });
      }
    }
  }

  async handleWebhook(
    gateway: string,
    payload: Record<string, any>,
    context: WebhookContext,
  ): Promise<void> {
    const receipt = await this.recordWebhookReceipt(gateway, payload, context);
    if (!receipt || receipt.processedAt) {
      return;
    }

    await this.processWebhookReceipt(receipt.providerEventKey, {
      source: 'INLINE_DIRECT',
      correlationId: receipt.correlationId,
    });
  }

  async processQueuedWebhook(
    job: PaymentWebhookProcessJob,
    context?: { queueAttempt?: number; queueJobId?: string | null },
  ): Promise<void> {
    const providerEventKey = String(job?.providerEventKey ?? '').trim();
    if (!providerEventKey) {
      this.logger.warn('Ignoring queued payment webhook without a receipt key');
      return;
    }
    await this.processWebhookReceipt(providerEventKey, {
      source: 'QUEUE',
      correlationId: job.correlationId,
      queueAttempt: context?.queueAttempt ?? null,
      queueJobId: context?.queueJobId ?? null,
    });
  }

  async reprocessPendingWebhookReceipts(limit = 50): Promise<{
    scanned: number;
    processed: number;
    skipped: number;
    failed: number;
  }> {
    const safeLimit = Number.isFinite(limit)
      ? Math.max(1, Math.min(200, Math.trunc(limit)))
      : 50;
    const now = new Date();
    const pendingEvents = await this.prisma.paymentEvent.findMany({
      where: {
        type: 'WEBHOOK_RECEIVED',
        processedAt: null,
        reviewRequiredAt: null,
        providerEventKey: { not: null },
        AND: [
          { OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: now } }] },
          { OR: [{ leaseExpiresAt: null }, { leaseExpiresAt: { lt: now } }] },
        ],
      },
      orderBy: [
        { nextAttemptAt: { sort: 'asc', nulls: 'first' } },
        { providerEventReceivedAt: 'asc' },
        { id: 'asc' },
      ],
      take: safeLimit,
      select: {
        providerEventKey: true,
        correlationId: true,
      },
    });

    let processed = 0;
    let skipped = 0;
    let failed = 0;

    for (const event of pendingEvents) {
      const providerEventKey = String(event.providerEventKey ?? '').trim();
      if (!providerEventKey) {
        skipped += 1;
        continue;
      }

      try {
        const outcome = await this.processWebhookReceipt(providerEventKey, {
          source: 'CRON_REPROCESS',
          correlationId: String(event.correlationId ?? '').trim() || null,
        });
        if (outcome === 'PROCESSED') processed += 1;
        else skipped += 1;
      } catch (error) {
        failed += 1;
        this.logger.warn(
          `Webhook reprocess failed for ${providerEventKey}: ${safeProcessingError(error)}`,
        );
      }
    }

    return {
      scanned: pendingEvents.length,
      processed,
      skipped,
      failed,
    };
  }

  async recordCaptureWithoutObligation(
    attempt: NonNullable<PaymentAttemptRecord>,
    verification: {
      eventPayload?: Record<string, unknown> | null;
      responseSnapshotPatch?: Record<string, any> | null;
      providerTransactionId?: string | null;
    },
    discoverySource: string,
  ): Promise<void> {
    const transactionId = verification.providerTransactionId ?? null;
    await this.recordLatePaymentOnTerminalAttempt(
      attempt,
      String(attempt.provider || '').trim().toUpperCase(),
      this.asObject(verification.eventPayload),
      verification.responseSnapshotPatch?.providerVerificationAmount ?? null,
      verification.responseSnapshotPatch?.providerVerificationCurrency ?? null,
      transactionId,
      `${discoverySource}:${attempt.reference}:${transactionId ?? 'paid'}`,
      attempt.correlationId ?? `${discoverySource}-${attempt.reference}`,
      discoverySource,
    );
  }

  async getWebhookReceiptHealth(): Promise<{
    due: number;
    leased: number;
    reviewRequired: number;
    oldestPendingAgeSeconds: number | null;
  }> {
    const now = new Date();
    const base = { type: 'WEBHOOK_RECEIVED', processedAt: null };
    const [due, leased, reviewRequired, oldest] = await Promise.all([
      this.prisma.paymentEvent.count({
        where: {
          ...base,
          reviewRequiredAt: null,
          OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: now } }],
        },
      }),
      this.prisma.paymentEvent.count({
        where: { ...base, leaseExpiresAt: { gt: now } },
      }),
      this.prisma.paymentEvent.count({
        where: { ...base, reviewRequiredAt: { not: null } },
      }),
      this.prisma.paymentEvent.findFirst({
        where: { ...base, reviewRequiredAt: null },
        orderBy: [{ providerEventReceivedAt: 'asc' }, { id: 'asc' }],
        select: { providerEventReceivedAt: true, createdAt: true },
      }),
    ]);
    const receivedAt = oldest?.providerEventReceivedAt ?? oldest?.createdAt ?? null;
    return {
      due,
      leased,
      reviewRequired,
      oldestPendingAgeSeconds: receivedAt
        ? Math.max(0, Math.round((now.getTime() - receivedAt.getTime()) / 1000))
        : null,
    };
  }

  async redriveWebhookReceipt(
    receiptId: string,
    actorId: string,
  ): Promise<{ redriven: boolean }> {
    const result = await this.prisma.paymentEvent.updateMany({
      where: {
        id: receiptId,
        type: 'WEBHOOK_RECEIVED',
        processedAt: null,
        reviewRequiredAt: { not: null },
      },
      data: {
        reviewRequiredAt: null,
        nextAttemptAt: new Date(),
        leaseExpiresAt: null,
        processingAttempts: 0,
      },
    });
    if (result.count > 0) {
      this.logger.log(`Webhook receipt ${receiptId} redriven by ${actorId}`);
    }
    return { redriven: result.count > 0 };
  }

  private async processWebhookReceipt(
    providerEventKey: string,
    context: WebhookProcessContext,
  ): Promise<'PROCESSED' | 'NOT_CLAIMED' | 'UNRESOLVABLE'> {
    const now = new Date();
    const claim = await this.prisma.paymentEvent.updateMany({
      where: {
        providerEventKey,
        type: 'WEBHOOK_RECEIVED',
        processedAt: null,
        reviewRequiredAt: null,
        OR: [{ leaseExpiresAt: null }, { leaseExpiresAt: { lt: now } }],
      },
      data: {
        leaseExpiresAt: new Date(now.getTime() + WEBHOOK_RECEIPT_LEASE_MS),
        processingAttempts: { increment: 1 },
      },
    });
    if (claim.count === 0) {
      return 'NOT_CLAIMED';
    }

    const receipt = await this.prisma.paymentEvent.findFirst({
      where: { providerEventKey, type: 'WEBHOOK_RECEIVED' },
      select: {
        id: true,
        paymentAttemptId: true,
        payload: true,
        processingAttempts: true,
        correlationId: true,
      },
    });
    const attempt = receipt
      ? await this.prisma.paymentAttempt.findUnique({
          where: { id: receipt.paymentAttemptId },
          select: { provider: true, reference: true, correlationId: true },
        })
      : null;
    const gateway = String(attempt?.provider ?? '').trim().toUpperCase();
    const reference = String(attempt?.reference ?? '').trim();
    const payload = this.asObject(receipt?.payload);
    if (!receipt || !gateway || !reference || Object.keys(payload).length === 0) {
      await this.scheduleWebhookReceiptRetry(
        providerEventKey,
        receipt?.processingAttempts ?? WEBHOOK_RECEIPT_MAX_ATTEMPTS,
        new Error('Stored webhook receipt cannot be resolved'),
        true,
      );
      return 'UNRESOLVABLE';
    }

    try {
      await this.processWebhookPayload(gateway, payload, reference, providerEventKey, {
        ...context,
        correlationId:
          context.correlationId ??
          (String(receipt.correlationId ?? '').trim() ||
            String(attempt?.correlationId ?? '').trim() ||
            null),
      });
      return 'PROCESSED';
    } catch (error) {
      await this.scheduleWebhookReceiptRetry(
        providerEventKey,
        receipt.processingAttempts,
        error,
        error instanceof UnauthorizedException,
      );
      throw error;
    }
  }

  private async scheduleWebhookReceiptRetry(
    providerEventKey: string,
    attempts: number,
    error: unknown,
    permanent: boolean,
  ): Promise<void> {
    const now = new Date();
    const plan = permanent
      ? { nextAttemptAt: null, reviewRequiredAt: now }
      : webhookReceiptRetryPlan(attempts, now);
    try {
      await this.prisma.paymentEvent.updateMany({
        where: { providerEventKey, type: 'WEBHOOK_RECEIVED', processedAt: null },
        data: {
          leaseExpiresAt: null,
          nextAttemptAt: plan.nextAttemptAt,
          reviewRequiredAt: plan.reviewRequiredAt,
          lastProcessingError: safeProcessingError(error),
        },
      });
    } catch (scheduleError) {
      this.logger.error(
        `Unable to schedule webhook receipt retry for ${providerEventKey}: ${safeProcessingError(scheduleError)}`,
      );
    }
    if (plan.reviewRequiredAt) {
      this.emitReliabilityAlert('PAYMENT_WEBHOOK_RECEIPT_REVIEW_REQUIRED', {
        providerEventKey,
        attempts,
        error: safeProcessingError(error),
      });
    }
  }

  private async recordWebhookReceipt(
    gateway: string,
    payload: Record<string, any>,
    context: WebhookContext,
  ) {
    const normalizedGateway = String(gateway || '')
      .trim()
      .toUpperCase();
    const correlationId = this.resolveCorrelationId(
      context.correlationId ??
        this.getHeader(context.headers, 'x-correlation-id') ??
        this.getHeader(context.headers, 'x-request-id'),
      `webhook-${normalizedGateway.toLowerCase()}`,
    );

    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      await this.recordWebhookIngressRejection({
        provider: normalizedGateway,
        rejectionReason: 'MALFORMED_PAYLOAD',
        payloadSnapshot: payload,
        context,
        correlationId,
      });
      this.logger.warn(
        `Rejected ${normalizedGateway} webhook due to malformed payload`,
      );
      return null;
    }

    const paystackAuthentication = normalizedGateway === 'PAYSTACK' && this.isAllowedPaystackWebhookIp(context)
      ? authenticatePaystackWebhook(context.headers, context.rawBody) : null;
    const merchant = paystackAuthentication?.merchant ?? null;
    if (normalizedGateway === 'PAYSTACK' && identityEvent(payload.event)) {
      if (!merchant) throw new UnauthorizedException('Invalid provider webhook.');
      if (identityControls().execution) {
        await this.prisma.$transaction(tx => recordIdentityEvent(tx, merchant, payload));
      }
      return null;
    }
    if (normalizedGateway === 'PAYSTACK' ? !merchant : !this.verifyWebhookSignature(normalizedGateway, payload, context)) {
      await this.recordWebhookIngressRejection({
        provider: normalizedGateway,
        rejectionReason: 'INVALID_SIGNATURE',
        payloadSnapshot: payload,
        context,
        correlationId,
        providerEventType: this.extractWebhookEvent(normalizedGateway, payload),
      });
      this.logger.warn(
        `Rejected ${normalizedGateway} webhook due to signature verification failure${
          normalizedGateway === 'PAYSTACK'
            ? ` (${paystackAuthentication ? describePaystackWebhookRejection(paystackAuthentication) : 'reason=SOURCE_IP_NOT_ALLOWED'})`
            : ''
        }`,
      );
      throw new UnauthorizedException('Invalid provider webhook.');
    }

    const eventType = this.extractWebhookEvent(normalizedGateway, payload);
    const eventFamily =
      normalizedGateway === 'PAYSTACK' ? paystackEventFamily(payload.event) : null;
    if (
      eventFamily === 'UNSUPPORTED' ||
      eventFamily === 'TRANSFER' ||
      eventFamily === 'IDENTITY'
    ) {
      await this.recordWebhookIngressRejection({
        provider: normalizedGateway,
        rejectionReason: 'UNSUPPORTED_EVENT',
        payloadSnapshot: minimalPaystackReceipt(payload),
        context,
        correlationId,
        providerEventType: eventType,
      });
      return null;
    }
    if (
      (normalizedGateway === 'PAYSTACK' && eventFamily === 'REFUND') ||
      normalizedGateway === 'FLUTTERWAVE'
    ) {
      const [custom, standard] = await Promise.all([
        this.queueRefunds?.handleWebhook(normalizedGateway, payload, merchant) ?? false,
        this.standardRefunds?.handleWebhook(normalizedGateway, payload, merchant) ?? false,
      ]);
      if (custom || standard) return null;
    }
    const isPaystackDispute =
      normalizedGateway === 'PAYSTACK' &&
      String(eventType || '')
        .trim()
        .toLowerCase()
        .startsWith('charge.dispute.');
    let reference = this.extractWebhookReference(normalizedGateway, payload);
    if (
      normalizedGateway === 'PAYSTACK' &&
      reference?.startsWith('wzsub-') &&
      eventType === 'charge.success' &&
      this.subscriptions
    ) {
      await this.subscriptions.handleProviderCharge(reference, merchant);
      return null;
    }

    const disputeTransactionId = isPaystackDispute
      ? this.extractDisputeTransactionId(payload)
      : null;

    if (!reference && !disputeTransactionId) {
      await this.recordWebhookIngressRejection({
        provider: normalizedGateway,
        rejectionReason: 'MALFORMED_PAYLOAD',
        payloadSnapshot: payload,
        context,
        correlationId,
        providerEventType: eventType,
      });
      if (isPaystackDispute) {
        await this.recordUnknownDisputeOperationalAlert(
          payload,
          null,
          correlationId,
        );
      }
      this.logger.warn(`Webhook from ${normalizedGateway}: missing reference`);
      return null;
    }

    let attempt = reference
      ? await this.prisma.paymentAttempt.findUnique({
          where: { reference },
        })
      : null;

    if (!attempt && disputeTransactionId) {
      attempt = await this.prisma.paymentAttempt.findFirst({
        where: {
          provider: normalizedGateway,
          providerTransactionId: disputeTransactionId,
        },
      });
      if (attempt) {
        reference = attempt.reference;
      }
    }

    if (merchant && attempt && (attempt.paystackMerchantId !== merchant || attempt.paystackEnvironment !== 'test')) {
      throw new UnauthorizedException('Payment origin does not match the signed event.');
    }
    if (attempt && String(eventType).toLowerCase().includes('refund')) {
      const queuedCapture = await this.prisma.customOrder.findFirst({
        where: {
          paymentReference: attempt.reference,
          queuePolicyVersion: { not: null },
        },
        select: { id: true },
      });
      if (queuedCapture) {
        this.logger.warn(
          `Refund webhook for queued capture ${attempt.id} requires per-order reconciliation`,
        );
        return null;
      }
    }

    if (!attempt || !reference) {
      await this.recordWebhookIngressRejection({
        provider: normalizedGateway,
        rejectionReason: 'UNKNOWN_REFERENCE',
        payloadSnapshot: payload,
        context,
        correlationId,
        reference: reference ?? disputeTransactionId,
        providerEventType: eventType,
      });
      if (isPaystackDispute) {
        await this.recordUnknownDisputeOperationalAlert(
          payload,
          reference ?? disputeTransactionId,
          correlationId,
        );
      }
      this.logger.warn(
        `Webhook from ${normalizedGateway}: unknown reference ${reference ?? disputeTransactionId}`,
      );
      return null;
    }

    if (
      String(attempt.provider || '')
        .trim()
        .toUpperCase() !== normalizedGateway
    ) {
      await this.recordWebhookIngressRejection({
        provider: normalizedGateway,
        rejectionReason: 'MALFORMED_PAYLOAD',
        payloadSnapshot: payload,
        context,
        correlationId,
        reference,
        paymentAttemptId: attempt.id,
        providerEventType: this.extractWebhookEvent(normalizedGateway, payload),
      });
      this.logger.warn(
        `Webhook gateway mismatch for ${reference}: expected ${attempt.provider}, received ${normalizedGateway}`,
      );
      return null;
    }

    const unscopedKey = this.computeWebhookEventKey(
      normalizedGateway,
      payload,
      reference,
    );
    const providerEventKey = merchant && unscopedKey ? `test:${merchant}:${unscopedKey}` : unscopedKey;
    if (!providerEventKey) {
      await this.recordWebhookIngressRejection({
        provider: normalizedGateway,
        rejectionReason: 'MALFORMED_PAYLOAD',
        payloadSnapshot: payload,
        context,
        correlationId,
        reference,
        paymentAttemptId: attempt.id,
        providerEventType: this.extractWebhookEvent(normalizedGateway, payload),
      });
      this.logger.warn(
        `Webhook from ${normalizedGateway}: unable to compute durable event key for ${reference}`,
      );
      return null;
    }

    const providerEventType = this.extractWebhookEvent(
      normalizedGateway,
      payload,
    );

    if (!attempt.correlationId) {
      await this.prisma.paymentAttempt.updateMany({
        where: {
          id: attempt.id,
          correlationId: null,
        },
        data: {
          correlationId,
        },
      });
    }

    let receiptId: string | null = null;
    try {
      const created = await this.prisma.paymentEvent.create({
        data: {
          paymentAttemptId: attempt.id,
          type: 'WEBHOOK_RECEIVED',
          source: 'webhook-receipt',
          correlationId,
          providerEventKey,
          providerEventType,
          providerEventReceivedAt: new Date(),
          payload: (normalizedGateway === 'PAYSTACK'
            ? minimalPaystackReceipt(payload)
            : this.sanitizeWebhookPayloadSnapshot(payload)) as Prisma.InputJsonValue,
        },
        select: { id: true },
      });
      receiptId = created?.id ?? null;
    } catch (error: any) {
      const message = String(error?.message || '');
      if (
        message.includes('providerEventKey') ||
        message.includes('Unique constraint')
      ) {
        const existing = await this.prisma.paymentEvent.findFirst({
          where: { providerEventKey },
          select: { id: true, processedAt: true, correlationId: true },
        });
        return {
          receiptId: existing?.id ?? null,
          gateway: normalizedGateway,
          reference,
          providerEventKey,
          attemptId: attempt.id,
          correlationId:
            existing?.correlationId ?? attempt.correlationId ?? correlationId,
          processedAt: existing?.processedAt ?? null,
        };
      }
      throw error;
    }

    this.logger.log(
      `Webhook received from ${normalizedGateway}: ${reference} [corr=${attempt.correlationId ?? correlationId}]`,
    );

    return {
      receiptId,
      gateway: normalizedGateway,
      reference,
      providerEventKey,
      attemptId: attempt.id,
      correlationId: attempt.correlationId ?? correlationId,
      processedAt: null,
    };
  }

  private async processWebhookPayload(
    normalizedGateway: string,
    payload: Record<string, any>,
    reference: string,
    providerEventKey: string,
    context: WebhookProcessContext,
  ) {
    const storedPayload =
      this.asObject(this.sanitizeWebhookPayloadSnapshot(payload)) ?? {};
    const attempt = await this.prisma.paymentAttempt.findUnique({
      where: { reference },
    });

    if (!attempt) {
      this.logger.warn(
        `Webhook processing skipped for ${normalizedGateway}: unknown reference ${reference}`,
      );
      await this.markProviderEventProcessed(providerEventKey);
      return;
    }

    if (normalizedGateway === 'PAYSTACK' && (!attempt.paystackMerchantId || attempt.paystackEnvironment !== 'test' ||
      !providerEventKey.startsWith(`test:${attempt.paystackMerchantId}:`))) {
      throw new UnauthorizedException('Queued event requires merchant reconciliation.');
    }

    const correlationId = this.resolveCorrelationId(
      context.correlationId ?? attempt.correlationId ?? providerEventKey,
      'webhook-process',
    );

    if (!attempt.correlationId) {
      await this.prisma.paymentAttempt.updateMany({
        where: {
          id: attempt.id,
          correlationId: null,
        },
        data: {
          correlationId,
        },
      });
    }

    try {
      const eventType = this.extractWebhookEvent(normalizedGateway, payload);
      const isPaystackDispute =
        normalizedGateway === 'PAYSTACK' &&
        String(eventType || '')
          .trim()
          .toLowerCase()
          .startsWith('charge.dispute.');

      if (isPaystackDispute) {
        await this.processPaystackDisputeWebhook(
          attempt,
          payload,
          String(eventType),
          providerEventKey,
          correlationId,
        );
        await this.markProviderEventProcessed(providerEventKey);
        return;
      }

      if (normalizedGateway === 'PAYSTACK') {
        if (paystackEventFamily(eventType) === 'CHARGE_SUCCESS') {
          await this.processPaystackChargeSuccess(
            attempt,
            storedPayload,
            providerEventKey,
            correlationId,
            context,
          );
        } else {
          this.logger.warn(
            `Webhook ${String(eventType ?? 'unknown')} for ${reference} carries no supported payment transition`,
          );
        }
        await this.markProviderEventProcessed(providerEventKey);
        return;
      }

      if (this.isTerminalStatus(attempt.status as PaymentAttemptStatus)) {
        if (
          attempt.status === 'PAID' &&
          attempt.subjectType === PaymentSubjectType.UNIFIED_CHECKOUT
        ) {
          await this.finalizeUnifiedCheckoutAttempt(
            attempt.reference,
            String(attempt.buyerId ?? ''),
          );
        } else if (attempt.status !== 'PAID') {
          const lateStatus = this.resolveWebhookStatus(
            normalizedGateway,
            payload,
          );
          if (lateStatus === 'PAID') {
            const lateAmount = this.extractWebhookAmount(
              normalizedGateway,
              payload,
            );
            const lateCurrency = this.extractWebhookCurrency(payload);
            if (
              this.webhookAmountsMatch(
                Number(attempt.amount ?? 0),
                attempt.currency,
                lateAmount,
                lateCurrency,
              )
            ) {
              await this.recordLatePaymentOnTerminalAttempt(
                attempt,
                normalizedGateway,
                storedPayload,
                lateAmount,
                lateCurrency,
                this.extractWebhookTransactionId(normalizedGateway, payload),
                providerEventKey,
                correlationId,
              );
            }
          }
        }

        await this.markProviderEventProcessed(providerEventKey);
        return;
      }

      const nextStatus = this.resolveWebhookStatus(normalizedGateway, payload);
      if (!nextStatus) {
        this.logger.warn(
          `Webhook from ${normalizedGateway}: unsupported status payload for ${reference}`,
        );
        await this.markProviderEventProcessed(providerEventKey);
        return;
      }

      const payloadAmount = this.extractWebhookAmount(
        normalizedGateway,
        payload,
      );
      const payloadCurrency = this.extractWebhookCurrency(payload);

      if (
        nextStatus === 'PAID' &&
        !this.webhookAmountsMatch(
          Number(attempt.amount ?? 0),
          attempt.currency,
          payloadAmount,
          payloadCurrency,
        )
      ) {
        this.logger.warn(
          `Webhook from ${normalizedGateway}: amount or currency mismatch for ${reference}`,
        );
        await this.recordWebhookIngressRejection({
          provider: normalizedGateway,
          rejectionReason: 'AMOUNT_CURRENCY_MISMATCH',
          payloadSnapshot: storedPayload,
          context: { headers: {}, correlationId },
          correlationId,
          reference,
          paymentAttemptId: attempt.id,
          providerEventType: this.extractWebhookEvent(
            normalizedGateway,
            payload,
          ),
          providerEventKey,
        });
        this.emitReliabilityAlert('PAYMENT_WEBHOOK_AMOUNT_CURRENCY_MISMATCH', {
          gateway: normalizedGateway,
          reference,
          paymentAttemptId: attempt.id,
          expectedAmount: Number(attempt.amount ?? 0),
          expectedCurrency: attempt.currency,
          receivedAmount: payloadAmount,
          receivedCurrency: payloadCurrency,
          providerEventKey,
          correlationId,
        });
        await this.markProviderEventProcessed(providerEventKey);
        return;
      }

      const webhookAuthorization = this.extractPaystackAuthorizationSnapshot(
        this.asObject(payload?.data)?.authorization ?? payload?.authorization,
      );

      await this.applyAttemptStatus(
        reference,
        attempt.buyerId ?? '',
        nextStatus,
        'webhook',
        {
          eventPayload: storedPayload,
          correlationId,
          responseSnapshotPatch: {
            ...(this.asObject(attempt.responseSnapshot) ?? {}),
            providerWebhookGateway: normalizedGateway,
            providerWebhookStatus: nextStatus,
            providerWebhookSource: context.source,
            providerWebhookQueueAttempt: context.queueAttempt ?? null,
            providerWebhookQueueJobId: context.queueJobId ?? null,
            providerWebhookReceivedAt: new Date().toISOString(),
            providerWebhookAmount: payloadAmount,
            providerWebhookCurrency: payloadCurrency,
            providerWebhookFeesMinor:
              normalizedGateway === 'PAYSTACK' && nextStatus === 'PAID'
                ? paystackFeesMinor(this.asObject(payload?.data))
                : null,
            providerWebhookEvent: this.extractWebhookEvent(
              normalizedGateway,
              payload,
            ),
            providerWebhookVerified: true,
            providerWebhookCorrelationId: correlationId,
            ...(webhookAuthorization
              ? {
                  providerWebhookCard:
                    this.toStoredCardSummary(webhookAuthorization),
                }
              : {}),
          },
          providerAuthorization: webhookAuthorization,
          providerReference: this.extractWebhookReference(
            normalizedGateway,
            payload,
          ),
          providerTransactionId: this.extractWebhookTransactionId(
            normalizedGateway,
            payload,
          ),
          providerChannel: this.extractWebhookChannel(payload),
        },
      );

      await this.markProviderEventProcessed(providerEventKey);
    } catch (error) {
      try {
        await this.recordWebhookRetryAttempt({
          paymentAttemptId: attempt.id,
          reference,
          providerEventKey,
          correlationId,
          source: context.source,
          queueAttempt: context.queueAttempt ?? null,
          queueJobId: context.queueJobId ?? null,
          error,
        });
        await this.recordWebhookProcessingFailure({
          paymentAttemptId: attempt.id,
          gateway: normalizedGateway,
          reference,
          providerEventKey,
          providerEventType: this.extractWebhookEvent(
            normalizedGateway,
            payload,
          ),
          payload,
          correlationId,
          source: context.source,
          queueAttempt: context.queueAttempt ?? null,
          queueJobId: context.queueJobId ?? null,
          error,
        });
      } catch (persistenceError) {
        throw new InternalServerErrorException(
          `Webhook failure persistence failed for ${reference}: ${this.extractErrorMessage(
            persistenceError,
          )}`,
        );
      }
      throw error;
    }
  }

  private async processPaystackChargeSuccess(
    attempt: NonNullable<PaymentAttemptRecord>,
    storedPayload: Record<string, any>,
    providerEventKey: string,
    correlationId: string,
    context: WebhookProcessContext,
  ): Promise<void> {
    const signed = classifyPaystackTransaction(
      this.asObject(storedPayload.data),
      await this.paystackEvidenceExpectation(attempt),
    );
    const signedFeeCandidate = this.asObject(attempt.requestSnapshot).customerFeePolicy === PAYSTACK_LOCAL_CUSTOMER_FEE_POLICY
      && signed.outcome === 'DISCREPANCY'
      && signed.rawStatus === 'success'
      && signed.reasons.every((reason) => reason === 'OVERPAID' || reason === 'CUSTOMER_FEE_UNVERIFIED');
    if (signed.outcome === 'DISCREPANCY' && !signedFeeCandidate) {
      await this.recordProviderEvidenceDiscrepancy(
        attempt,
        signed,
        'webhook',
        providerEventKey,
        correlationId,
      );
      return;
    }

    if (attempt.status === 'PAID') {
      if (attempt.subjectType === PaymentSubjectType.UNIFIED_CHECKOUT) {
        await this.finalizeUnifiedCheckoutAttempt(
          attempt.reference,
          String(attempt.buyerId ?? ''),
        );
      }
      const recordedTransactionId = String(attempt.providerTransactionId ?? '').trim();
      if (
        signed.transactionId &&
        recordedTransactionId &&
        signed.transactionId !== recordedTransactionId
      ) {
        await this.recordProviderEvidenceDiscrepancy(
          attempt,
          signed,
          'webhook',
          providerEventKey,
          correlationId,
          'ADDITIONAL_CAPTURE',
        );
      } else {
        await this.repairMissingProviderFee(attempt, correlationId);
      }
      return;
    }

    const verification = await this.verifyPaystackAttempt(attempt);
    const verdict: PaystackEvidenceVerdict = verification.evidence ?? {
      outcome: verification.status === 'PAID' ? 'CONFIRMED' : 'INCOMPLETE',
      reasons: [],
      rawStatus: String(verification.rawStatus ?? ''),
      reference: attempt.reference,
      transactionId: verification.transactionId ?? null,
      currency: verification.currency ?? null,
      amountMinor: null,
      expectedMinor: null,
    };
    if (evidenceNeedsReview(verification.evidence?.outcome)) {
      await this.recordProviderEvidenceDiscrepancy(
        attempt,
        verdict,
        'webhook',
        providerEventKey,
        correlationId,
      );
      return;
    }

    if (this.isTerminalStatus(attempt.status as PaymentAttemptStatus)) {
      if (verification.status === 'PAID') {
        await this.recordLatePaymentOnTerminalAttempt(
          attempt,
          'PAYSTACK',
          storedPayload,
          verification.amount,
          verification.currency,
          verification.transactionId,
          providerEventKey,
          correlationId,
        );
      }
      return;
    }

    if (this.isPendingVerificationStatus(verification.status)) {
      throw new ServiceUnavailableException(
        'Provider verification has not confirmed the signed capture yet',
      );
    }
    if (verification.status !== 'PAID') {
      await this.recordProviderEvidenceDiscrepancy(
        attempt,
        verdict,
        'webhook',
        providerEventKey,
        correlationId,
        'SIGNED_SUCCESS_CONTRADICTED',
      );
      return;
    }

    await this.applyAttemptStatus(
      attempt.reference,
      attempt.buyerId ?? '',
      'PAID',
      'webhook',
      {
        eventPayload: storedPayload,
        correlationId,
        responseSnapshotPatch: {
          providerWebhookGateway: 'PAYSTACK',
          providerWebhookStatus: 'PAID',
          providerWebhookSource: context.source,
          providerWebhookQueueAttempt: context.queueAttempt ?? null,
          providerWebhookQueueJobId: context.queueJobId ?? null,
          providerWebhookReceivedAt: new Date().toISOString(),
          providerWebhookAmount: verification.amount,
          providerWebhookCurrency: verification.currency,
          providerWebhookEvent: 'charge.success',
          providerWebhookVerified: true,
          providerWebhookCorrelationId: correlationId,
          providerVerificationTransactionId: verification.transactionId,
          providerVerificationAmount: verification.amount,
          providerVerificationCurrency: verification.currency,
          providerVerificationFeesMinor: verification.feesMinor,
          providerVerificationRequestedMinor: verification.evidence?.requestedMinor ?? null,
          providerVerificationObservedFeeMinor: verification.evidence?.providerFeeMinor ?? null,
          providerCustomerFeeBreakdown: verification.evidence?.customerFeeProof ?? null,
          providerVerificationVerifiedAt: new Date().toISOString(),
          ...(verification.authorization
            ? {
                providerWebhookCard: this.toStoredCardSummary(
                  verification.authorization,
                ),
              }
            : {}),
        },
        providerAuthorization: verification.authorization,
        providerReference: verification.reference,
        providerTransactionId: verification.transactionId,
        providerChannel: verification.channel,
      },
    );
  }

  private async repairMissingProviderFee(
    attempt: NonNullable<PaymentAttemptRecord>,
    correlationId: string,
  ): Promise<void> {
    if (!this.ledgerService?.postPaymentProviderFee) return;
    if (String(attempt.provider ?? '').toUpperCase() !== 'PAYSTACK') return;
    const feeKey = `ledger:payment-fee:${attempt.id}`;
    const existing = await this.prisma.ledgerTransaction.findUnique({
      where: { idempotencyKey: feeKey },
      select: { id: true },
    });
    if (existing) return;
    const recordedTransactionId = String(attempt.providerTransactionId ?? '').trim();
    if (!recordedTransactionId) return;
    const snapshot = this.asObject(attempt.responseSnapshot) ?? {};
    if (this.asObject(attempt.requestSnapshot).customerFeePolicy === PAYSTACK_LOCAL_CUSTOMER_FEE_POLICY) {
      // The atomic PAID transition posts the buyer-funded clearing records; never repair them as merchant expense.
      return;
    }
    let feesMinor: unknown =
      snapshot.providerVerificationFeesMinor ?? snapshot.providerWebhookFeesMinor;
    let captureAmount: unknown = snapshot.providerVerificationAmount ?? attempt.amount;
    let captureCurrency: unknown =
      snapshot.providerVerificationCurrency ?? attempt.currency;
    if (feesMinor === null || feesMinor === undefined) {
      let verification: Awaited<ReturnType<PaymentService['verifyPaystackAttempt']>>;
      try {
        verification = await this.verifyPaystackAttempt(attempt);
      } catch (error) {
        this.logger.warn(
          `Provider fee repair skipped for ${attempt.reference}: ${this.extractErrorMessage(error)}`,
        );
        return;
      }
      if (
        verification.status !== 'PAID' ||
        String(verification.transactionId ?? '').trim() !== recordedTransactionId
      ) {
        return;
      }
      feesMinor = verification.feesMinor;
      captureAmount = verification.amount ?? attempt.amount;
      captureCurrency = verification.currency ?? attempt.currency;
    }
    const fee = providerFeeToPost({
      provider: attempt.provider,
      feesMinor,
      captureAmount: captureAmount as Prisma.Decimal | number | string | null,
      captureCurrency: captureCurrency as string | null,
    });
    if (!fee) return;
    await this.prisma.$transaction(async (tx) => {
      const locked = await lockPaymentAttempt(tx, attempt.reference);
      if (
        !locked ||
        locked.status !== 'PAID' ||
        String(locked.providerTransactionId ?? '').trim() !== recordedTransactionId
      ) {
        return;
      }
      const lockedSnapshot = this.asObject(locked.responseSnapshot) ?? {};
      if (
        lockedSnapshot.providerVerificationFeesMinor === null ||
        lockedSnapshot.providerVerificationFeesMinor === undefined
      ) {
        await tx.paymentAttempt.update({
          where: { id: locked.id },
          data: {
            responseSnapshot: {
              ...lockedSnapshot,
              providerVerificationFeesMinor: Number(fee.feeMinor),
            } as Prisma.InputJsonValue,
          },
        });
      }
      const posted = await this.ledgerService!.postPaymentProviderFee(tx, {
        paymentAttemptId: locked.id,
        paymentReference: locked.reference,
        feeAmount: providerMinorToMajorDecimal(fee.feeMinor.toString(), fee.currency),
        currency: fee.currency,
      });
      await tx.paymentEvent.create({
        data: {
          paymentAttemptId: locked.id,
          type: 'PROVIDER_FEE_REPAIRED',
          source: 'webhook',
          correlationId,
          payload: {
            ledgerTransactionId: (posted as { id?: string } | null)?.id ?? null,
            feeMinor: fee.feeMinor.toString(),
            currency: fee.currency,
          } as Prisma.InputJsonValue,
        },
      });
    });
  }

  private async stageBuyerPaymentStatusNotice(
    tx: Prisma.TransactionClient,
    attempt: { id: string; buyerId: string | null; reference: string; provider?: string | null },
    state: BuyerPaymentNoticeState,
  ) {
    const event = buyerPaymentStatusNotice(attempt, state);
    if (event) await this.notificationsService?.stagePaymentStatusEvents?.(tx, [event]);
  }

  private async recordProviderEvidenceDiscrepancy(
    attempt: { id: string; reference: string; buyerId: string | null },
    verdict: PaystackEvidenceVerdict,
    source: string,
    sourceEventKey: string | null,
    correlationId: string,
    extraReason?: string,
  ): Promise<void> {
    const reasons: string[] = [...verdict.reasons];
    if (extraReason) reasons.push(extraReason);
    const reasonKey = reasons.length > 0 ? reasons.join('+') : verdict.outcome;
    const dedupeKey = `evidence:${attempt.id}:${verdict.transactionId ?? 'none'}:${reasonKey}`;
    const details = {
      outcome: verdict.outcome,
      reasons,
      rawStatus: verdict.rawStatus,
      transactionId: verdict.transactionId,
      currency: verdict.currency,
      amountMinor: verdict.amountMinor,
      expectedMinor: verdict.expectedMinor,
      requestedMinor: verdict.requestedMinor ?? null,
      providerFeeMinor: verdict.providerFeeMinor ?? null,
      source,
      sourceEventKey,
    };
    let duplicateEvidence = false;
    try {
      await this.prisma.paymentEvent.create({
        data: {
          paymentAttemptId: attempt.id,
          type: 'PROVIDER_EVIDENCE_DISCREPANCY',
          source,
          correlationId,
          providerEventKey: dedupeKey,
          providerEventType: 'provider-evidence',
          providerEventReceivedAt: new Date(),
          processedAt: new Date(),
          payload: details as Prisma.InputJsonValue,
        },
      });
    } catch (error: any) {
      if (
        error?.code === 'P2002' ||
        String(error?.message ?? '').includes('Unique constraint')
      ) {
        duplicateEvidence = true;
      } else {
        throw error;
      }
    }

    let reviewRecorded = false;
    await this.prisma.$transaction(async (tx) => {
      const locked = await lockPaymentAttempt(tx, attempt.reference);
      if (!locked) return;
      const snapshot = this.asObject(locked.responseSnapshot);
      if (duplicateEvidence && snapshot.buyerPaymentReviewNoticeStaged === true) return;
      if (shouldStageBuyerReviewNotice(snapshot)) {
        await this.stageBuyerPaymentStatusNotice(tx, locked, 'REVIEW');
      }
      await tx.paymentAttempt.update({
        where: { id: locked.id },
        data: {
          responseSnapshot: {
            ...snapshot,
            buyerPaymentReviewNoticeStaged: true,
            buyerPaymentReviewNoticeActive: true,
            providerEvidenceReview: mergeProviderReviewEvidence(snapshot, {
              outcome: verdict.outcome,
              reasons, transactionId: verdict.transactionId,
              requestedMinor: verdict.requestedMinor ?? null,
              observedFeeMinor: verdict.providerFeeMinor ?? null,
              recordedAt: new Date().toISOString(),
            }),
            ...(this.isTerminalStatus(locked.status as PaymentAttemptStatus)
              ? {}
              : {
                  recoveryAction: 'PAYMENT_UNDER_REVIEW',
                  recoveryMessage:
                    BUYER_PAYMENT_REVIEW_MESSAGE,
                }),
          } as Prisma.InputJsonValue,
        },
      });
      reviewRecorded = true;
      await tx.operationalAlert?.upsert?.({
        where: { dedupeKey: `payment-evidence:${locked.id}` },
        create: {
          category: 'PAYMENT',
          severity: 'CRITICAL',
          event: 'PAYMENT_PROVIDER_EVIDENCE_DISCREPANCY',
          title: 'Payment provider evidence needs review',
          message: `Provider evidence for ${locked.reference} needs finance review (${reasonKey}). Do not fulfil or refund automatically.`,
          userId: locked.buyerId,
          entityType: 'PaymentAttempt',
          entityId: locked.id,
          correlationId,
          dedupeKey: `payment-evidence:${locked.id}`,
          metadata: details as Prisma.InputJsonValue,
        },
        update: {
          lastSeenAt: new Date(),
          occurrenceCount: { increment: 1 },
          correlationId,
        },
      });
    });

    if (!reviewRecorded) return;
    this.emitReliabilityAlert('PAYMENT_PROVIDER_EVIDENCE_DISCREPANCY', {
      reference: attempt.reference,
      paymentAttemptId: attempt.id,
      outcome: verdict.outcome,
      reasons,
      source,
      correlationId,
    });
  }

  private async initializeGateway(
    paymentMethod: PaymentMethod,
    reference: string,
    paymentData: Record<string, any>,
    amount: number,
    currency: string,
    callbackBaseUrl: string,
    context?: PaymentGatewayContext,
  ): Promise<GatewayInitializationResult> {
    switch (paymentMethod) {
      case PaymentMethod.PAYSTACK:
        return this.initPaystack(
          reference,
          paymentData,
          amount,
          currency,
          callbackBaseUrl,
          context,
        );
      case PaymentMethod.FLUTTERWAVE:
        return this.initFlutterwave(
          reference,
          paymentData,
          amount,
          currency,
          callbackBaseUrl,
        );
      case PaymentMethod.BANK_TRANSFER:
        if (!this.isMockMode()) {
          throw new BadRequestException(
            'Bank transfer checkout is only available in mock test mode. Use Paystack for live checkout.',
          );
        }
        return this.initBankTransfer(
          reference,
          paymentData,
          amount,
          currency,
          callbackBaseUrl,
        );
      case PaymentMethod.PAY_ON_DELIVERY:
        throw new BadRequestException(
          'Pay on delivery is temporarily unavailable',
        );
      default:
        throw new BadRequestException(
          `Unsupported payment method: ${paymentMethod}`,
        );
    }
  }

  private async initPaystack(
    reference: string,
    paymentData: Record<string, any>,
    amount: number,
    currency: string,
    callbackBaseUrl: string,
    context?: PaymentGatewayContext,
  ): Promise<GatewayInitializationResult> {
    const channel =
      (paymentData.channel as PaymentChannel | undefined) ?? 'CARD';
    if (this.isMockMode()) {
      throw new BadRequestException(
        'Internal Paystack mock behavior is disabled. Use Paystack test keys so checkout behaves the same way across environments.',
      );
    }

    if (currency !== 'NGN') {
      throw new BadRequestException(
        'Paystack is only enabled for NGN payments in this phase',
      );
    }

    if (sandboxActorGateApplies()) {
      const sandboxActor =
        context?.buyerId ??
        (
          await this.prisma.paymentAttempt.findUnique({
            where: { reference },
            select: { buyerId: true },
          })
        )?.buyerId ??
        null;
      assertSandboxActor(sandboxActor);
    }

    if (
      channel === 'CARD' &&
      paymentData.useSavedCard &&
      paymentData.savedCardId
    ) {
      return this.chargePaystackSavedAuthorization(
        reference,
        paymentData,
        amount,
        currency,
        callbackBaseUrl,
        context,
      );
    }

    if (this.hasRawPaystackCardDetails(paymentData)) {
      if (channel !== 'CARD' || !this.isPaystackCustomCardEntryEnabled()) {
        throw new BadRequestException(
          'Enter card details only on the secure hosted checkout screen.',
        );
      }
      return this.chargePaystackNewCard(
        reference,
        paymentData,
        amount,
        currency,
        callbackBaseUrl,
      );
    }

    requirePaystackExecution('INITIALIZE');
    const secret = this.getRequiredPaystackSecret('live payment processing');
    const response = await fetch(
      'https://api.paystack.co/transaction/initialize',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${secret}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          email: paymentData.email,
          amount: Math.round(this.roundMoney(amount) * 100),
          currency,
          reference,
          callback_url: callbackBaseUrl,
          channels: [channel === 'BANK_TRANSFER' ? 'bank_transfer' : 'card'],
          metadata: {
            wiezReference: reference,
            wiezChannel: channel,
            payerPhone: paymentData.phone,
            source: 'wiez-checkout',
          },
        }),
        signal: AbortSignal.timeout(PAYSTACK_SUBMIT_TIMEOUT_MS),
      },
    );

    const payload = await this.parseJsonResponse(response);
    if (
      !response.ok ||
      !payload ||
      payload.status === false ||
      String(payload.data?.reference ?? '').trim() !== reference
    ) {
      throw new BadRequestException('Unable to initialize Paystack payment');
    }

    const providerAccessCode =
      String(payload.data.access_code || '').trim() || undefined;
    if (!providerAccessCode) {
      throw new BadRequestException(
        'Paystack did not return an inline access code. ARU only supports in-app secure checkout and will not route buyers out of the product.',
      );
    }
    const hostedUrl = payload.data.authorization_url
      ? approvedPaystackHostedUrl(payload.data.authorization_url)
      : null;
    if (payload.data.authorization_url && !hostedUrl) {
      throw new BadRequestException('Unable to initialize Paystack payment');
    }

    return {
      gateway: 'PAYSTACK',
      status: 'REQUIRES_ACTION',
      channel,
      callbackUrl: callbackBaseUrl,
      authorizationUrl: hostedUrl ?? undefined,
      providerReference: reference,
      providerAccessCode,
      providerChannel: channel,
      nextAction: {
        type: 'INLINE_POPUP',
        title:
          channel === 'BANK_TRANSFER'
            ? 'Open secure transfer instructions'
            : 'Open secure card checkout',
        description:
          channel === 'BANK_TRANSFER'
            ? "Paystack will show the transfer account details inside ARU's secure checkout window."
            : "Card details and any issuer verification steps stay inside ARU's secure checkout window.",
        ctaLabel:
          channel === 'BANK_TRANSFER'
            ? 'Open transfer instructions'
            : 'Open secure checkout',
        instructions: [
          `Use ${paymentData.email} as the payer email if prompted by Paystack.`,
          'Complete the authorization inside the secure payment window that opens over ARU.',
          'ARU verifies the transaction by reference before the order is treated as paid.',
          'The order is not treated as paid until provider verification confirms success.',
        ],
      },
      responseSnapshot: {
        initializedAt: new Date().toISOString(),
        providerStatus: 'INITIALIZED',
        providerMessage: payload?.message ?? null,
        providerChannel: channel,
      },
    };
  }

  private async chargePaystackNewCard(
    reference: string,
    paymentData: Record<string, any>,
    amount: number,
    currency: string,
    callbackBaseUrl: string,
  ): Promise<GatewayInitializationResult> {
    const draft = this.getNormalizedPaystackCardDraft(paymentData);

    return this.executePaystackCharge(
      reference,
      paymentData,
      amount,
      currency,
      callbackBaseUrl,
      {
        card: {
          cvv: draft.cvv,
          expiry_month: draft.expiryMonth,
          expiry_year: draft.expiryYear,
          number: draft.cardNumber,
        },
        use_hosted_url: true,
      },
    );
  }

  private async chargePaystackSavedAuthorization(
    reference: string,
    paymentData: Record<string, any>,
    amount: number,
    currency: string,
    callbackBaseUrl: string,
    context?: PaymentGatewayContext,
  ): Promise<GatewayInitializationResult> {
    const buyerId = String(context?.buyerId ?? '').trim();
    if (!buyerId) {
      throw new BadRequestException(
        'A buyer context is required before ARU can charge a saved Paystack card.',
      );
    }

    const savedCardId = String(paymentData.savedCardId ?? '').trim();
    const { authorizationCode, authorizationEmail } =
      await this.resolveSavedPaystackAuthorization(buyerId, savedCardId);

    return this.executePaystackAuthorizationCharge(
      reference,
      paymentData,
      amount,
      currency,
      callbackBaseUrl,
      authorizationCode,
      authorizationEmail,
    );
  }

  private async executePaystackAuthorizationCharge(
    reference: string,
    paymentData: Record<string, any>,
    amount: number,
    currency: string,
    callbackBaseUrl: string,
    authorizationCode: string,
    authorizationEmail: string | null,
  ): Promise<GatewayInitializationResult> {
    requirePaystackExecution('INITIALIZE');
    requirePaystackExecution('SAVED_CHARGE');
    const secret = this.getRequiredPaystackSecret('live payment processing');
    const email =
      authorizationEmail ?? String(paymentData.email ?? '').trim() ?? '';

    let response: Response;
    try {
      response = await fetch(
        'https://api.paystack.co/transaction/charge_authorization',
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${secret}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            authorization_code: authorizationCode,
            email,
            amount: Math.round(this.roundMoney(amount) * 100),
            currency,
            reference,
            metadata: {
              wiezReference: reference,
              wiezChannel: 'CARD',
              payerPhone: paymentData.phone,
              source: 'wiez-checkout',
              savedCard: true,
            },
          }),
          signal: AbortSignal.timeout(PAYSTACK_SUBMIT_TIMEOUT_MS),
        },
      );
    } catch {
      throw new ProviderSubmissionUncertainError(reference);
    }

    const payload = await this.parseJsonResponse(response);
    const data = this.asObject(payload?.data);

    if (isDefinitiveProviderRejection(response.status, payload)) {
      throw new BadRequestException(
        'Unable to charge the saved card. Try another card.',
      );
    }
    if (!response.ok || !payload || payload.status === false || Object.keys(data).length === 0) {
      throw new ProviderSubmissionUncertainError(reference);
    }

    const returnedReference = String(data.reference ?? '').trim();
    if (returnedReference && returnedReference !== reference) {
      throw new ProviderSubmissionUncertainError(reference);
    }
    const providerReference = reference;
    const rawStatus = String(data.status ?? '')
      .trim()
      .toLowerCase();
    const providerMessage =
      String(data.gateway_response ?? payload?.message ?? '').trim() || null;

    if (data.paused === true || rawStatus === 'open_url' || rawStatus === 'send_otp') {
      const challengeUrl = approvedPaystackHostedUrl(
        data.authorization_url ?? data.url,
      );
      if (!challengeUrl) {
        throw new ProviderSubmissionUncertainError(reference);
      }
      return {
        gateway: 'PAYSTACK',
        status: 'REQUIRES_ACTION',
        channel: 'CARD',
        callbackUrl: callbackBaseUrl,
        authorizationUrl: challengeUrl,
        providerReference,
        providerChannel: 'CARD',
        nextAction: {
          type: 'REDIRECT',
          title: 'Confirm this payment with your bank',
          description:
            'Your bank needs to confirm this saved-card payment. Complete the secure check and ARU will confirm the order.',
          ctaLabel: 'Continue to secure check',
          instructions: [
            'Complete the bank check on the secure Paystack page.',
            'Return to ARU afterwards. The order is confirmed only after ARU verifies the payment.',
            'Do not pay again while this check is open.',
          ],
        },
        responseSnapshot: {
          initializedAt: new Date().toISOString(),
          providerStatus: rawStatus || 'paused',
          providerMessage,
          providerChannel: 'CARD',
          savedCardChallenge: true,
        },
      };
    }

    if (rawStatus === 'failed' || rawStatus === 'abandoned') {
      return {
        gateway: 'PAYSTACK',
        status: 'FAILED',
        channel: 'CARD',
        callbackUrl: callbackBaseUrl,
        providerReference,
        providerChannel: 'CARD',
        responseSnapshot: {
          initializedAt: new Date().toISOString(),
          providerStatus: rawStatus,
          providerMessage,
          providerChannel: 'CARD',
        },
      };
    }

    return {
      gateway: 'PAYSTACK',
      status: 'PROCESSING',
      channel: 'CARD',
      callbackUrl: callbackBaseUrl,
      providerReference,
      providerChannel: 'CARD',
      nextAction: {
        type: 'PENDING_CONFIRMATION',
        title: 'Confirming payment',
        description:
          'ARU charged your saved card and is waiting for Paystack to confirm it.',
        instructions: [
          'Keep this window open while ARU verifies the payment reference.',
        ],
      },
      responseSnapshot: {
        initializedAt: new Date().toISOString(),
        providerStatus: rawStatus || 'PROCESSING',
        providerMessage,
        providerChannel: 'CARD',
      },
    };
  }

  private async executePaystackCharge(
    reference: string,
    paymentData: Record<string, any>,
    amount: number,
    currency: string,
    callbackBaseUrl: string,
    extraPayload: Record<string, any>,
  ): Promise<GatewayInitializationResult> {
    requirePaystackExecution('INITIALIZE');
    const secret = this.getRequiredPaystackSecret('live payment processing');
    const response = await fetch('https://api.paystack.co/charge', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${secret}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        email: paymentData.email,
        amount: Math.round(this.roundMoney(amount) * 100),
        currency,
        reference,
        callback_url: callbackBaseUrl,
        metadata: {
          wiezReference: reference,
          wiezChannel: 'CARD',
          payerPhone: paymentData.phone,
          source: 'wiez-checkout',
          saveNewCard: paymentData.saveNewCard === true && paymentData.saveNewCardConsent === true && paymentData.useSavedCard !== true,
        },
        ...extraPayload,
      }),
    });

    const payload = await this.parseJsonResponse(response);
    const data = this.asObject(payload?.data);

    if (!response.ok || payload?.status === false || !data) {
      throw new BadRequestException(
        String(payload?.message || 'Unable to initialize Paystack card charge'),
      );
    }

    const providerReference =
      String(data.reference ?? reference).trim() || reference;
    const rawStatus = String(data.status ?? '')
      .trim()
      .toLowerCase();
    const rawAuthorizationUrl = data.url ?? data.authorization_url;
    const authorizationUrl = rawAuthorizationUrl
      ? (approvedPaystackHostedUrl(rawAuthorizationUrl) ?? undefined)
      : undefined;
    if (rawAuthorizationUrl && !authorizationUrl) {
      throw new BadRequestException('Unable to initialize Paystack card charge');
    }
    const providerMessage =
      String(
        data.display_text ?? data.gateway_response ?? payload?.message ?? '',
      ).trim() || null;

    if (authorizationUrl) {
      return {
        gateway: 'PAYSTACK',
        status: 'REQUIRES_ACTION',
        channel: 'CARD',
        callbackUrl: callbackBaseUrl,
        authorizationUrl,
        providerReference,
        providerChannel: 'CARD',
        nextAction: {
          type: 'INLINE_POPUP',
          title: 'Complete secure card verification',
          description:
            'ARU validated the card details. Complete the remaining issuer verification in the secure payment window.',
          ctaLabel: 'Open secure verification',
          instructions: [
            `Use ${paymentData.email} as the payer email if prompted by Paystack.`,
            'Complete the card challenge in the secure payment window and ARU will resume automatically.',
            'The order is not treated as paid until provider verification confirms success.',
          ],
        },
        responseSnapshot: {
          initializedAt: new Date().toISOString(),
          providerStatus: rawStatus || 'OPEN_URL',
          providerMessage,
          providerChannel: 'CARD',
        },
      };
    }

    const mappedStatus =
      rawStatus === 'success'
        ? 'PROCESSING'
        : rawStatus === 'failed' || rawStatus === 'error'
          ? 'FAILED'
          : 'PROCESSING';

    return {
      gateway: 'PAYSTACK',
      status: mappedStatus,
      channel: 'CARD',
      callbackUrl: callbackBaseUrl,
      providerReference,
      providerChannel: 'CARD',
      nextAction:
        mappedStatus === 'FAILED'
          ? undefined
          : {
              type: 'PENDING_CONFIRMATION',
              title: 'Confirming payment',
              description:
                'ARU is waiting for Paystack to confirm the card charge.',
              instructions: [
                'Keep this window open while ARU verifies the payment reference.',
              ],
            },
      responseSnapshot: {
        initializedAt: new Date().toISOString(),
        providerStatus: rawStatus || 'PROCESSING',
        providerMessage,
        providerChannel: 'CARD',
      },
    };
  }

  private async initFlutterwave(
    reference: string,
    paymentData: Record<string, any>,
    amount: number,
    currency: string,
    callbackBaseUrl: string,
  ): Promise<GatewayInitializationResult> {
    if (!this.isMockMode()) {
      throw new BadRequestException(
        'Flutterwave live checkout is not enabled on this deployment. Use Paystack for live checkout.',
      );
    }

    const channel = paymentData.channel as PaymentChannel;
    const mockReturnStatus = this.resolveMockReturnStatus(paymentData);

    if (channel === 'CARD') {
      return {
        gateway: 'FLUTTERWAVE',
        status: 'REQUIRES_ACTION',
        channel,
        callbackUrl: callbackBaseUrl,
        authorizationUrl: this.buildMockReturnUrl(
          callbackBaseUrl,
          reference,
          'FLUTTERWAVE',
          mockReturnStatus,
        ),
        nextAction: {
          type: 'REDIRECT',
          title: 'Continue to Flutterwave checkout',
          description:
            'The hosted checkout will simulate card authorization and then return to ARU.',
          ctaLabel: 'Continue to Flutterwave',
          instructions: [
            `Proceed with ${paymentData.email} as the payer email.`,
            'Mock mode still routes through the same callback flow that live mode will use later.',
            'Verification will mark the payment according to the simulated return status.',
          ],
        },
        responseSnapshot: {
          mockReturnStatus,
        },
      };
    }

    if (channel === 'BANK_TRANSFER') {
      return this.buildVirtualAccountResult(
        reference,
        'FLUTTERWAVE',
        amount,
        currency,
        45,
        paymentData.email,
        callbackBaseUrl,
      );
    }

    if (channel === 'BANK_ACCOUNT') {
      return {
        gateway: 'FLUTTERWAVE',
        status: 'REQUIRES_ACTION',
        channel,
        callbackUrl: callbackBaseUrl,
        authorizationUrl: this.buildMockReturnUrl(
          callbackBaseUrl,
          reference,
          'FLUTTERWAVE',
          mockReturnStatus,
        ),
        nextAction: {
          type: 'BANK_ACCOUNT_AUTH',
          title: 'Authorize the bank account payment',
          description:
            'This flow simulates issuer-side bank-account authorization before completion.',
          ctaLabel: 'Authorize bank account',
          instructions: [
            `Bank: ${paymentData.bankAccount.bankName}`,
            `Account number: ${paymentData.bankAccount.accountNumber}`,
            'Use the continue action to move through the mock callback flow.',
          ],
          metadata: {
            bankName: String(paymentData.bankAccount.bankName),
            accountNumber: String(paymentData.bankAccount.accountNumber),
          },
        },
        responseSnapshot: {
          mockReturnStatus,
        },
      };
    }

    if (channel === 'USSD') {
      const shortReference = String(reference).slice(-4);
      const ussdCode = `*${paymentData.ussd.bankCode}*000*${shortReference}#`;
      return {
        gateway: 'FLUTTERWAVE',
        status: 'PENDING',
        channel,
        callbackUrl: callbackBaseUrl,
        nextAction: {
          type: 'USSD_INSTRUCTIONS',
          title: 'Complete payment with USSD',
          description:
            'Dial the generated code and then use the mock simulator if you want to mark the payment outcome.',
          instructions: [
            `Selected bank: ${paymentData.ussd.bankName}`,
            `Dial ${ussdCode} on your phone.`,
            'In mock mode, the order stays pending until you simulate or verify an outcome.',
          ],
          ussdCode,
        },
        responseSnapshot: {
          mockReturnStatus,
        },
      };
    }

    if (channel === 'MOBILE_MONEY') {
      return {
        gateway: 'FLUTTERWAVE',
        status: 'PENDING',
        channel,
        callbackUrl: callbackBaseUrl,
        nextAction: {
          type: 'MOBILE_MONEY_APPROVAL',
          title: 'Approve the mobile money request',
          description:
            'A wallet approval is expected. In mock mode, this remains pending until you simulate or verify an outcome.',
          instructions: [
            `Network: ${paymentData.mobileMoney.networkName}`,
            `Phone: ${paymentData.mobileMoney.phone}`,
            'Use the simulator controls to approve, fail, or expire the request during testing.',
          ],
        },
        responseSnapshot: {
          mockReturnStatus,
        },
      };
    }

    throw new BadRequestException(
      `Unsupported Flutterwave channel: ${channel}`,
    );
  }

  private async initBankTransfer(
    reference: string,
    paymentData: Record<string, any>,
    amount: number,
    currency: string,
    callbackBaseUrl: string,
  ): Promise<GatewayInitializationResult> {
    if (!this.isMockMode()) {
      throw new BadRequestException(
        'Bank transfer checkout is only available in mock test mode. Use Paystack for live checkout.',
      );
    }
    return this.buildVirtualAccountResult(
      reference,
      'BANK_TRANSFER',
      amount,
      currency,
      60,
      paymentData.senderName,
      callbackBaseUrl,
    );
  }

  private buildVirtualAccountResult(
    reference: string,
    gateway: 'FLUTTERWAVE' | 'BANK_TRANSFER',
    amount: number,
    currency: string,
    expiryMinutes: number,
    accountNameSeed: string,
    callbackBaseUrl: string,
  ): GatewayInitializationResult {
    const expiresAt = new Date(Date.now() + expiryMinutes * 60 * 1000);
    const bankAccount = {
      bankName: gateway === 'FLUTTERWAVE' ? 'Wema Bank' : 'Providus Bank',
      accountNumber: gateway === 'FLUTTERWAVE' ? '7845123098' : '4012568897',
      accountName: `${accountNameSeed || 'ARU'} - ARU Checkout`,
      expiresAt: expiresAt.toISOString(),
      amount,
      narration: reference,
    };

    return {
      gateway,
      status: 'PENDING',
      channel: 'BANK_TRANSFER',
      callbackUrl: callbackBaseUrl,
      bankAccount,
      expiresAt: expiresAt.toISOString(),
      nextAction: {
        type: 'BANK_TRANSFER_INSTRUCTIONS',
        title: 'Transfer to the generated virtual account',
        description:
          'Use the exact amount and narration below. In mock mode, the payment remains pending until you simulate completion or failure.',
        expiresAt: expiresAt.toISOString(),
        instructions: [
          `Send ${amount.toFixed(2)} ${currency} to the generated account.`,
          `Use ${reference} as the transfer narration/reference.`,
          'Verification and simulation routes use the same durable attempt record as live mode will later use.',
        ],
        metadata: {
          bankName: bankAccount.bankName,
          accountNumber: bankAccount.accountNumber,
          accountName: bankAccount.accountName,
          amount: amount.toFixed(2),
          narration: reference,
        },
      },
      responseSnapshot: {
        mockReturnStatus: this.resolveMockReturnStatus({
          email: accountNameSeed,
        }),
      },
    };
  }

  private async buildAttemptSummary(
    attempt: NonNullable<PaymentAttemptRecord>,
    userId: string,
  ): Promise<PaymentAttemptSummary> {
    if (attempt.subjectType === PaymentSubjectType.UNIFIED_CHECKOUT) {
      if (!attempt.checkoutSessionId) {
        throw new NotFoundException(
          'Unified checkout session is missing for this payment attempt',
        );
      }

      const checkoutSession = await this.prisma.checkoutSession.findFirst({
        where: {
          id: attempt.checkoutSessionId,
          buyerId: userId,
        },
        include: {
          lines: {
            select: {
              orderId: true,
              customOrderId: true,
              quantity: true,
              unitPrice: true,
              itemSnapshotJson: true,
            },
            orderBy: { lineOrder: 'asc' },
          },
        },
      });

      if (!checkoutSession) {
        throw new NotFoundException(
          'Unified checkout session not found for this payment attempt',
        );
      }

      const summarySnapshot = this.asObject(checkoutSession.summaryJson);
      const shippingSnapshot = this.asObject(
        checkoutSession.shippingAddressJson,
      );
      const summaryItemsFromSnapshot = Array.isArray(summarySnapshot.items)
        ? summarySnapshot.items
            .map((item) => {
              const candidate = this.asObject(item);
              const name = String(candidate.name ?? '').trim();
              const quantity = Number(candidate.quantity ?? 0);
              const price = Number(candidate.price ?? 0);
              if (
                !name ||
                !Number.isFinite(quantity) ||
                quantity <= 0 ||
                !Number.isFinite(price)
              ) {
                return null;
              }
              return {
                name,
                quantity,
                price,
              };
            })
            .filter(
              (
                item,
              ): item is { name: string; quantity: number; price: number } =>
                Boolean(item),
            )
        : [];

      const summaryItems =
        summaryItemsFromSnapshot.length > 0
          ? summaryItemsFromSnapshot
          : checkoutSession.lines.map((line) => {
              const itemSnapshot = this.asObject(line.itemSnapshotJson);
              return {
                name: String(
                  itemSnapshot.name ?? itemSnapshot.sourceTitle ?? 'Item',
                ),
                quantity: Number(line.quantity ?? 1),
                price: Number(line.unitPrice ?? 0),
              };
            });

      const subtotal = this.roundMoney(
        Number(
          summarySnapshot.subtotal ??
            summaryItems.reduce(
              (sum, item) =>
                sum + Number(item.price ?? 0) * Number(item.quantity ?? 1),
              0,
            ),
        ),
      );
      const shippingCost = this.roundMoney(
        Number(summarySnapshot.shippingCost ?? 0),
      );
      const discount = this.roundMoney(Number(summarySnapshot.discount ?? 0));
      const grandTotal = this.roundMoney(
        Number(
          summarySnapshot.grandTotal ?? subtotal + shippingCost - discount,
        ),
      );

      const orderIds = Array.from(
        new Set(
          checkoutSession.lines
            .map((line) => String(line.orderId ?? '').trim())
            .filter(Boolean),
        ),
      );
      const customOrderIds = Array.from(
        new Set(
          checkoutSession.lines
            .map((line) => String(line.customOrderId ?? '').trim())
            .filter(Boolean),
        ),
      );

      return {
        paymentAttemptId: attempt.id,
        paymentBreakdown: presentPaymentBreakdown(attempt),
        reference: attempt.reference,
        correlationId: attempt.correlationId ?? undefined,
        subjectType: 'UNIFIED_CHECKOUT',
        customOrderIds,
        checkoutSessionId: checkoutSession.id,
        gateway: attempt.provider,
        providerMode: attempt.providerMode === 'test' ? 'test' : this.getProviderModeForAttempt(attempt),
        paymentMethod: attempt.paymentMethod,
        status: attempt.status as PaymentAttemptStatus,
        currency: attempt.currency,
        providerFeeBreakdown: this.readVerifiedCustomerFee(attempt),
        settlementCurrency: attempt.settlementCurrency,
        settlementAmount: Number(
          attempt.settlementAmount ?? attempt.amount ?? grandTotal,
        ),
        exchangeRateSnapshotId: attempt.exchangeRateSnapshotId ?? undefined,
        channel: (attempt.channel as PaymentChannel | null) ?? undefined,
        providerAccessCode: attempt.providerAccessCode ?? undefined,
        authorizationUrl: attempt.authorizationUrl ?? undefined,
        callbackUrl: attempt.callbackUrl ?? undefined,
        bankAccount: this.asObject(
          attempt.bankAccount,
        ) as PaymentInitResult['bankAccount'],
        paymentData: this.asObject(attempt.requestSnapshot),
        nextAction: this.asObject(attempt.nextAction) as
          | PaymentNextAction
          | undefined,
        canRetry: ['FAILED', 'CANCELLED', 'EXPIRED'].includes(attempt.status),
        canSimulate:
          this.isMockMode() &&
          this.allowPaymentSimulation() &&
          attempt.status !== 'PAID',
        webhookRetryCount: Number(attempt.webhookRetryCount ?? 0),
        webhookFirstRetriedAt: attempt.webhookFirstRetriedAt?.toISOString(),
        webhookLastRetriedAt: attempt.webhookLastRetriedAt?.toISOString(),
        webhookLastRetryReason: attempt.webhookLastRetryReason ?? undefined,
        finalizationFailureCount: Number(attempt.finalizationFailureCount ?? 0),
        finalizationFirstFailedAt:
          attempt.finalizationFirstFailedAt?.toISOString(),
        finalizationLastFailedAt:
          attempt.finalizationLastFailedAt?.toISOString(),
        finalizationLastFailureReason:
          attempt.finalizationLastFailureReason ?? undefined,
        finalizationCompensationStatus:
          attempt.finalizationCompensationStatus ?? undefined,
        orderIds,
        summary: {
          items: summaryItems,
          subtotal,
          shippingCost,
          discount,
          grandTotal,
          shippingName: String(
            summarySnapshot.shippingName ?? checkoutSession.customerName ?? '',
          ),
          shippingCity: String(
            summarySnapshot.shippingCity ?? shippingSnapshot.city ?? '',
          ),
          shippingState: String(
            summarySnapshot.shippingState ?? shippingSnapshot.state ?? '',
          ),
        },
      };
    }

    if (attempt.subjectType === PaymentSubjectType.CUSTOM_ORDER) {
      if (attempt.customOrderId) {
        const customOrder = await this.prisma.customOrder.findFirst({
          where: {
            id: attempt.customOrderId,
            buyerId: userId,
          },
          select: {
            id: true,
            sourceTitleSnapshot: true,
            sourceBrandNameSnapshot: true,
            buyerPriceSummaryJson: true,
            shippingAddressJson: true,
            currency: true,
            checkoutIntentId: true,
          },
        });

        if (!customOrder) {
          throw new NotFoundException(
            'No custom order found for this payment attempt',
          );
        }

        const priceSummary = this.asObject(customOrder.buyerPriceSummaryJson);
        const shippingAddress = this.asObject(customOrder.shippingAddressJson);
        const grandTotal = this.roundMoney(
          Number(priceSummary?.grandTotal ?? attempt.amount ?? 0),
        );
        const shippingCost = this.roundMoney(
          Number(priceSummary?.shippingFee ?? 0),
        );
        const discount = this.roundMoney(Number(priceSummary?.discount ?? 0));
        const subtotal = this.roundMoney(
          Number(
            priceSummary?.subtotal ?? grandTotal - shippingCost + discount,
          ),
        );

        return {
          paymentAttemptId: attempt.id,
          paymentBreakdown: presentPaymentBreakdown(attempt),
          reference: attempt.reference,
          correlationId: attempt.correlationId ?? undefined,
          subjectType: 'CUSTOM_ORDER',
          customOrderId: customOrder.id,
          checkoutIntentId:
            customOrder.checkoutIntentId ??
            attempt.checkoutIntentId ??
            undefined,
          gateway: attempt.provider,
          providerMode: attempt.providerMode === 'test' ? 'test' : this.getProviderModeForAttempt(attempt),
          paymentMethod: attempt.paymentMethod,
          status: attempt.status as PaymentAttemptStatus,
          currency: attempt.currency,
          settlementCurrency: attempt.settlementCurrency,
          settlementAmount: Number(
            attempt.settlementAmount ?? attempt.amount ?? grandTotal,
          ),
          exchangeRateSnapshotId: attempt.exchangeRateSnapshotId ?? undefined,
          channel: (attempt.channel as PaymentChannel | null) ?? undefined,
          providerAccessCode: attempt.providerAccessCode ?? undefined,
          authorizationUrl: attempt.authorizationUrl ?? undefined,
          callbackUrl: attempt.callbackUrl ?? undefined,
          bankAccount: this.asObject(
            attempt.bankAccount,
          ) as PaymentInitResult['bankAccount'],
          paymentData: this.asObject(attempt.requestSnapshot),
          nextAction: this.asObject(attempt.nextAction) as
            | PaymentNextAction
            | undefined,
          canRetry: ['FAILED', 'CANCELLED', 'EXPIRED'].includes(attempt.status),
          canSimulate:
            this.isMockMode() &&
            this.allowPaymentSimulation() &&
            attempt.status !== 'PAID',
          webhookRetryCount: Number(attempt.webhookRetryCount ?? 0),
          webhookFirstRetriedAt: attempt.webhookFirstRetriedAt?.toISOString(),
          webhookLastRetriedAt: attempt.webhookLastRetriedAt?.toISOString(),
          webhookLastRetryReason: attempt.webhookLastRetryReason ?? undefined,
          finalizationFailureCount: Number(
            attempt.finalizationFailureCount ?? 0,
          ),
          finalizationFirstFailedAt:
            attempt.finalizationFirstFailedAt?.toISOString(),
          finalizationLastFailedAt:
            attempt.finalizationLastFailedAt?.toISOString(),
          finalizationLastFailureReason:
            attempt.finalizationLastFailureReason ?? undefined,
          finalizationCompensationStatus:
            attempt.finalizationCompensationStatus ?? undefined,
          orderIds: [],
          summary: {
            items: [
              {
                name:
                  String(customOrder.sourceTitleSnapshot || '').trim() ||
                  `Custom order ${customOrder.id.slice(0, 8).toUpperCase()}`,
                quantity: 1,
                price: subtotal,
              },
            ],
            subtotal,
            shippingCost,
            discount,
            grandTotal,
            shippingName: String(
              customOrder.sourceBrandNameSnapshot ?? 'Custom order',
            ),
            shippingCity: String(shippingAddress.city ?? ''),
            shippingState: String(shippingAddress.state ?? ''),
          },
        };
      }

      if (!attempt.checkoutIntentId) {
        throw new NotFoundException(
          'Custom-order payment attempt is missing its checkout intent reference',
        );
      }

      const checkoutIntent =
        await this.prisma.customOrderCheckoutIntent.findFirst({
          where: { id: attempt.checkoutIntentId, buyerId: userId },
          select: {
            id: true,
            buyerPriceSummaryJson: true,
            requestSnapshotJson: true,
            currency: true,
          },
        });

      if (!checkoutIntent) {
        throw new NotFoundException(
          'Custom order checkout intent not found for this payment attempt',
        );
      }

      const priceSummary = this.asObject(checkoutIntent.buyerPriceSummaryJson);
      const requestSnapshot = this.asObject(checkoutIntent.requestSnapshotJson);
      const shippingAddress = this.asObject(requestSnapshot?.shippingAddress);
      const contactInfo = this.asObject(requestSnapshot?.contactInfo);
      const shippingName = String(
        contactInfo?.customerName ?? requestSnapshot?.customerName ?? '',
      );
      const grandTotal = this.roundMoney(
        Number(priceSummary?.grandTotal ?? attempt.amount ?? 0),
      );
      const shippingCost = this.roundMoney(
        Number(priceSummary?.shippingFee ?? 0),
      );
      const discount = this.roundMoney(Number(priceSummary?.discount ?? 0));
      const subtotal = this.roundMoney(
        Number(priceSummary?.subtotal ?? grandTotal - shippingCost + discount),
      );

      return {
        paymentAttemptId: attempt.id,
        paymentBreakdown: presentPaymentBreakdown(attempt),
        reference: attempt.reference,
        correlationId: attempt.correlationId ?? undefined,
        subjectType: 'CUSTOM_ORDER',
        customOrderId: undefined,
        checkoutIntentId: checkoutIntent.id,
        gateway: attempt.provider,
        providerMode: attempt.providerMode === 'test' ? 'test' : this.getProviderModeForAttempt(attempt),
        paymentMethod: attempt.paymentMethod,
        status: attempt.status as PaymentAttemptStatus,
        currency: checkoutIntent.currency,
        settlementCurrency: attempt.settlementCurrency,
        settlementAmount: Number(
          attempt.settlementAmount ?? attempt.amount ?? grandTotal,
        ),
        exchangeRateSnapshotId: attempt.exchangeRateSnapshotId ?? undefined,
        channel: (attempt.channel as PaymentChannel | null) ?? undefined,
        providerAccessCode: attempt.providerAccessCode ?? undefined,
        authorizationUrl: attempt.authorizationUrl ?? undefined,
        callbackUrl: attempt.callbackUrl ?? undefined,
        bankAccount: this.asObject(
          attempt.bankAccount,
        ) as PaymentInitResult['bankAccount'],
        paymentData: this.asObject(attempt.requestSnapshot),
        nextAction: this.asObject(attempt.nextAction) as
          | PaymentNextAction
          | undefined,
        canRetry: ['FAILED', 'CANCELLED', 'EXPIRED'].includes(attempt.status),
        canSimulate:
          this.isMockMode() &&
          this.allowPaymentSimulation() &&
          attempt.status !== 'PAID',
        webhookRetryCount: Number(attempt.webhookRetryCount ?? 0),
        webhookFirstRetriedAt: attempt.webhookFirstRetriedAt?.toISOString(),
        webhookLastRetriedAt: attempt.webhookLastRetriedAt?.toISOString(),
        webhookLastRetryReason: attempt.webhookLastRetryReason ?? undefined,
        finalizationFailureCount: Number(attempt.finalizationFailureCount ?? 0),
        finalizationFirstFailedAt:
          attempt.finalizationFirstFailedAt?.toISOString(),
        finalizationLastFailedAt:
          attempt.finalizationLastFailedAt?.toISOString(),
        finalizationLastFailureReason:
          attempt.finalizationLastFailureReason ?? undefined,
        finalizationCompensationStatus:
          attempt.finalizationCompensationStatus ?? undefined,
        orderIds: [],
        summary: {
          items: [
            {
              name: 'Custom order checkout',
              quantity: 1,
              price: subtotal,
            },
          ],
          subtotal,
          shippingCost,
          discount,
          grandTotal,
          shippingName,
          shippingCity: String(shippingAddress.city ?? ''),
          shippingState: String(shippingAddress.state ?? ''),
        },
      };
    }

    const orders = await this.getOwnedOrdersForAttempt(attempt, userId);
    if (!orders.length) {
      throw new NotFoundException('No orders found for this payment attempt');
    }

    const firstOrder = orders[0];
    const shippingAddress = this.asObject(firstOrder.shippingAddress);
    const items = orders.flatMap((order) => this.asOrderItems(order.items));
    const subtotal = items.reduce(
      (sum, item) =>
        sum +
        Number(item.price ?? item.unitPrice ?? 0) * Number(item.quantity ?? 1),
      0,
    );
    const shippingCost = orders.reduce(
      (sum, order) => sum + Number(order.shippingCost ?? 0),
      0,
    );
    const discount = orders.reduce(
      (sum, order) => sum + Number(order.discountAmount ?? 0),
      0,
    );
    const grandTotal = orders.reduce(
      (sum, order) => sum + Number(order.totalAmount ?? 0),
      0,
    );

    return {
      paymentAttemptId: attempt.id,
      paymentBreakdown: presentPaymentBreakdown(attempt),
      reference: attempt.reference,
      correlationId: attempt.correlationId ?? undefined,
      subjectType: 'STANDARD_ORDER',
      gateway: attempt.provider,
      providerMode: attempt.providerMode === 'test' ? 'test' : this.getProviderModeForAttempt(attempt),
      paymentMethod: attempt.paymentMethod,
      status: attempt.status as PaymentAttemptStatus,
      currency: attempt.currency,
      settlementCurrency: attempt.settlementCurrency,
      settlementAmount: Number(
        attempt.settlementAmount ?? attempt.amount ?? grandTotal,
      ),
      exchangeRateSnapshotId: attempt.exchangeRateSnapshotId ?? undefined,
      channel: (attempt.channel as PaymentChannel | null) ?? undefined,
      providerAccessCode: attempt.providerAccessCode ?? undefined,
      authorizationUrl: attempt.authorizationUrl ?? undefined,
      callbackUrl: attempt.callbackUrl ?? undefined,
      bankAccount: this.asObject(
        attempt.bankAccount,
      ) as PaymentInitResult['bankAccount'],
      paymentData: this.asObject(attempt.requestSnapshot),
      nextAction: this.asObject(attempt.nextAction) as
        | PaymentNextAction
        | undefined,
      canRetry: ['FAILED', 'CANCELLED', 'EXPIRED'].includes(attempt.status),
      canSimulate:
        this.isMockMode() &&
        this.allowPaymentSimulation() &&
        attempt.status !== 'PAID',
      webhookRetryCount: Number(attempt.webhookRetryCount ?? 0),
      webhookFirstRetriedAt: attempt.webhookFirstRetriedAt?.toISOString(),
      webhookLastRetriedAt: attempt.webhookLastRetriedAt?.toISOString(),
      webhookLastRetryReason: attempt.webhookLastRetryReason ?? undefined,
      finalizationFailureCount: Number(attempt.finalizationFailureCount ?? 0),
      finalizationFirstFailedAt:
        attempt.finalizationFirstFailedAt?.toISOString(),
      finalizationLastFailedAt: attempt.finalizationLastFailedAt?.toISOString(),
      finalizationLastFailureReason:
        attempt.finalizationLastFailureReason ?? undefined,
      finalizationCompensationStatus:
        attempt.finalizationCompensationStatus ?? undefined,
      orderIds: orders.map((order) => order.id),
      summary: {
        items: items.map((item) => ({
          name: String(item.name ?? item.productName ?? 'Item'),
          quantity: Number(item.quantity ?? 1),
          price: Number(item.price ?? item.unitPrice ?? 0),
        })),
        subtotal,
        shippingCost,
        discount,
        grandTotal,
        shippingName: String(firstOrder.customerName ?? ''),
        shippingCity: String(shippingAddress.city ?? ''),
        shippingState: String(shippingAddress.state ?? ''),
      },
    };
  }

  private async applyAttemptStatus(
    reference: string,
    userId: string,
    nextStatus: PaymentAttemptStatus,
    source: 'verify' | 'simulation' | 'webhook' | 'reconcile' | 'initialize',
    payload?: AttemptStatusUpdatePayload,
  ) {
    const now = new Date();
    const eventPayload = payload?.eventPayload ?? null;
    const responseSnapshotPatch = payload?.responseSnapshotPatch ?? null;
    const transitionResult = await this.prisma.$transaction(async (tx) => {
      const attempt = await lockPaymentAttempt(tx, reference);

      const systemSources: Array<typeof source> = ['webhook', 'reconcile'];
      if (!attempt) {
        throw new NotFoundException('Payment attempt not found');
      }
      if (systemSources.includes(source)) {
        if (
          attempt.buyerId &&
          userId &&
          attempt.buyerId !== userId &&
          source !== 'webhook'
        ) {
          throw new NotFoundException('Payment attempt not found');
        }
      } else if (!userId || !attempt.buyerId || attempt.buyerId !== userId) {
        throw new NotFoundException('Payment attempt not found');
      }

      if (this.isTerminalStatus(attempt.status as PaymentAttemptStatus)) {
        return {
          attempt,
          transitionedToPaid: false,
          transitioned: false,
        };
      }

      const customerFeeMode = this.asObject(attempt.requestSnapshot).customerFeePolicy === PAYSTACK_LOCAL_CUSTOMER_FEE_POLICY;
      const feeBreakdown = responseSnapshotPatch?.providerCustomerFeeBreakdown as Extract<ProviderCustomerFeeProof, {outcome: 'PROVEN'}> | undefined;
      if (customerFeeMode && nextStatus === 'PAID' && (!feeBreakdown || feeBreakdown.outcome !== 'PROVEN' || feeBreakdown.orderNetMinor !== Number(toExactMinorUnits(attempt.amount, attempt.currency)) || feeBreakdown.grossMinor !== feeBreakdown.orderNetMinor + feeBreakdown.feeMinor || feeBreakdown.grossMinor !== Math.round(Number(responseSnapshotPatch?.providerVerificationAmount) * 100) || feeBreakdown.feeMinor !== responseSnapshotPatch?.providerVerificationFeesMinor || !this.ledgerService?.postBuyerFundedPaymentProviderFee)) {
        throw new ServiceUnavailableException('Buyer-funded processor fee is awaiting verified reconciliation.');
      }
      const settlement = await this.fxRateService.resolveSettlement({
        attempt,
        gateway: attempt.provider,
        payload: eventPayload ?? undefined,
      });

      const updated = await tx.paymentAttempt.update({
        where: { reference },
        data: {
          status: nextStatus,
          correlationId: payload?.correlationId ?? attempt.correlationId,
          confirmedAt: nextStatus === 'PAID' ? now : attempt.confirmedAt,
          finalizedAt: this.isTerminalStatus(nextStatus)
            ? now
            : attempt.finalizedAt,
          lastVerifiedAt: now,
          providerReference:
            payload?.providerReference ?? attempt.providerReference,
          providerTransactionId:
            payload?.providerTransactionId ?? attempt.providerTransactionId,
          providerAccessCode:
            payload?.providerAccessCode ?? attempt.providerAccessCode,
          providerChannel:
            payload?.providerChannel ??
            attempt.providerChannel ??
            attempt.channel,
          channel: payload?.providerChannel ?? attempt.channel,
          settlementCurrency: settlement.settlementCurrency,
          settlementAmount: settlement.settlementAmount,
          exchangeRateSnapshotId: settlement.exchangeRateSnapshotId,
          responseSnapshot:
            responseSnapshotPatch &&
            Object.keys(responseSnapshotPatch).length > 0
              ? (mergePaymentReviewSnapshot(this.asObject(attempt.responseSnapshot), responseSnapshotPatch, {
                  nextStatus, source, providerTransactionId: payload?.providerTransactionId,
                }) as Prisma.InputJsonValue)
              : attempt.responseSnapshot,
          failureCode:
            nextStatus === 'FAILED'
              ? source === 'simulation'
                ? 'MOCK_FAILURE'
                : source === 'initialize'
                  ? 'PAYMENT_INITIALIZATION_FAILED'
                  : 'PAYMENT_FAILED'
              : nextStatus === 'CANCELLED'
                ? 'PAYMENT_CANCELLED'
                : nextStatus === 'EXPIRED'
                  ? 'PAYMENT_EXPIRED'
                  : null,
          failureMessage:
            nextStatus === 'FAILED'
              ? source === 'simulation'
                ? 'Mock payment marked as failed.'
                : source === 'initialize'
                  ? 'Payment provider initialization failed before checkout opened.'
                  : 'Payment provider reported the payment as failed.'
              : nextStatus === 'CANCELLED'
                ? source === 'simulation'
                  ? 'Mock payment was cancelled.'
                  : 'Payment provider reported the payment as cancelled.'
                : nextStatus === 'EXPIRED'
                  ? source === 'simulation'
                    ? 'Mock payment expired before completion.'
                    : 'Payment provider reported that the payment expired before completion.'
                  : null,
        },
      });

      if (nextStatus === 'PAID') {
        await registerCaptureEvidence(tx, {
          attempt: updated,
          providerTransactionId:
            payload?.providerTransactionId ?? updated.providerTransactionId,
          amount: responseSnapshotPatch?.providerVerificationAmount ?? updated.amount,
          currency:
            responseSnapshotPatch?.providerVerificationCurrency ?? updated.currency,
          disposition: 'APPLIED',
          source,
        });
        const fee = providerFeeToPost({
          provider: updated.provider,
          feesMinor:
            responseSnapshotPatch?.providerVerificationFeesMinor ??
            responseSnapshotPatch?.providerWebhookFeesMinor,
          captureAmount:
            responseSnapshotPatch?.providerVerificationAmount ??
            responseSnapshotPatch?.providerWebhookAmount ??
            updated.amount,
          captureCurrency:
            responseSnapshotPatch?.providerVerificationCurrency ??
            responseSnapshotPatch?.providerWebhookCurrency ??
            updated.currency,
        });
        if (fee && customerFeeMode && feeBreakdown && this.ledgerService?.postBuyerFundedPaymentProviderFee) {
          await this.ledgerService.postBuyerFundedPaymentProviderFee(tx, {
            paymentAttemptId: updated.id,
            paymentReference: updated.reference,
            feeAmount: providerMinorToMajorDecimal(fee.feeMinor.toString(), fee.currency),
            currency: fee.currency,
          });
        } else if (fee && this.ledgerService?.postPaymentProviderFee) {
          await this.ledgerService.postPaymentProviderFee(tx, {
            paymentAttemptId: updated.id,
            paymentReference: updated.reference,
            feeAmount: providerMinorToMajorDecimal(
              fee.feeMinor.toString(),
              fee.currency,
            ),
            currency: fee.currency,
          });
        }
      }

      await tx.order.updateMany({
        where: {
          paymentReference: reference,
          buyerId: attempt.buyerId ?? undefined,
        },
        data: {
          paymentStatus: this.mapAttemptStatusToOrderPaymentStatus(nextStatus),
          paidAt: nextStatus === 'PAID' ? now : null,
        },
      });

      await tx.paymentEvent.create({
        data: {
          paymentAttemptId: updated.id,
          type: `STATUS_${nextStatus}`,
          source,
          correlationId: payload?.correlationId ?? attempt.correlationId,
          providerEventType:
            source === 'webhook'
              ? this.extractWebhookEvent(
                  String(attempt.provider || ''),
                  eventPayload ?? {},
                )
              : nextStatus,
          providerEventReceivedAt: source === 'webhook' ? now : null,
          processedAt: now,
          payload: eventPayload,
        },
      });

      if (nextStatus === 'PAID' || nextStatus === 'FAILED' || nextStatus === 'CANCELLED' || nextStatus === 'EXPIRED') {
        await this.stageBuyerPaymentStatusNotice(tx, updated, nextStatus);
      }
      return {
        attempt: updated,
        transitionedToPaid: nextStatus === 'PAID',
        transitioned: true,
      };
    });

    const updatedAttempt = transitionResult.attempt;

    if (
      transitionResult.transitioned &&
      ['PAID', 'FAILED', 'CANCELLED', 'EXPIRED'].includes(updatedAttempt.status)
    ) {
      this.telegramEvents?.record(paymentOutcome(updatedAttempt, source));
    }

    if (transitionResult.transitionedToPaid) {
      await this.rememberVerifiedCheckoutCard(
        updatedAttempt,
        payload?.providerAuthorization,
      );
    }

    if (updatedAttempt.subjectType === PaymentSubjectType.UNIFIED_CHECKOUT) {
      if (transitionResult.transitionedToPaid) {
        await this.finalizeUnifiedCheckoutAttempt(
          updatedAttempt.reference,
          userId,
        );
      } else if (
        ['FAILED', 'CANCELLED', 'EXPIRED'].includes(updatedAttempt.status)
      ) {
        await this.releaseUnifiedCheckoutAttempt(
          updatedAttempt.reference,
          userId,
          {
            reason: `ATTEMPT_${updatedAttempt.status}`,
          },
        );
      }
    }

    const linkedOrders =
      transitionResult.transitionedToPaid &&
      updatedAttempt.subjectType === PaymentSubjectType.STANDARD_ORDER
        ? await loadStandardPaymentOrders(this.prisma, reference, updatedAttempt.buyerId)
        : [];

    if (transitionResult.transitionedToPaid && linkedOrders.length > 0) {
      await this.standardOrderFinanceSyncService.syncPaidOrdersByReferences([
        reference,
      ]);
      await this.notifyFinanceAdminsOfStandardPayment(
        updatedAttempt,
        linkedOrders,
      );
      await this.notifyOrderPlacementAfterPayment(linkedOrders);
    }

    return updatedAttempt;
  }

  private buildRecoveryOnlyInitResult(attempt: NonNullable<PaymentAttemptRecord>, reused: boolean): PaymentInitResult {
    // Recovery is status-only for the exact admitted reference. Do not return
    // another hosted action, bank transfer destination, or access credential.
    const active=ACTIVE_UNIFIED_ATTEMPT_STATUSES.includes(attempt.status as PaymentAttemptStatus);
    return {
      reused,
      paymentAttemptId:attempt.id,reference:attempt.reference,correlationId:attempt.correlationId ?? undefined,
      gateway:attempt.provider,status:attempt.status as PaymentAttemptStatus,currency:attempt.currency,
      settlementCurrency:attempt.settlementCurrency,settlementAmount:Number(attempt.settlementAmount ?? attempt.amount ?? 0),
      exchangeRateSnapshotId:attempt.exchangeRateSnapshotId ?? undefined,channel:(attempt.channel as PaymentChannel | null) ?? undefined,
      ...(active ? {nextAction:{type:'PENDING_CONFIRMATION' as const,title:'Payment status',
        description:'Check the status of this existing payment before taking any further action.',
        instructions:['Do not pay again while this payment is unresolved.']}} : {}),
    };
  }

  private buildInitResultFromAttempt(
    attempt: NonNullable<PaymentAttemptRecord>,
  ): PaymentInitResult {
    return {
      reused: false,
      paymentAttemptId: attempt.id,
      reference: attempt.reference,
      correlationId: attempt.correlationId ?? undefined,
      gateway: attempt.provider,
      status: attempt.status as PaymentAttemptStatus,
      currency: attempt.currency,
      settlementCurrency: attempt.settlementCurrency,
      settlementAmount: Number(attempt.settlementAmount ?? attempt.amount ?? 0),
      exchangeRateSnapshotId: attempt.exchangeRateSnapshotId ?? undefined,
      channel: (attempt.channel as PaymentChannel | null) ?? undefined,
      callbackUrl: attempt.callbackUrl ?? undefined,
      providerAccessCode: attempt.providerAccessCode ?? undefined,
      authorizationUrl: attempt.authorizationUrl ?? undefined,
      bankAccount: this.asObject(
        attempt.bankAccount,
      ) as PaymentInitResult['bankAccount'],
      nextAction: this.asObject(attempt.nextAction) as
        | PaymentNextAction
        | undefined,
    };
  }

  private buildVerifyResult(
    attempt: NonNullable<PaymentAttemptRecord>,
    orders: Array<{
      id: string;
      totalAmount: Prisma.Decimal;
      shippingCost: Prisma.Decimal;
      currency: string;
    }>,
    success: boolean,
  ): PaymentVerifyResult {
    const amount = orders.reduce(
      (sum, order) => sum + Number(order.totalAmount ?? 0),
      0,
    );

    const lateNotice = !success
      ? resolveLateCaptureCustomerNotice(
          this.asObject(attempt.responseSnapshot),
          null,
          'checkout',
        )
      : null;
    return {
      success,
      status: attempt.status as PaymentAttemptStatus,
      paymentAttemptId: attempt.id,
      paymentBreakdown: presentPaymentBreakdown(attempt),
      reference: attempt.reference,
      correlationId: attempt.correlationId ?? undefined,
      amount,
      currency: orders[0]?.currency ?? attempt.currency,
      settlementCurrency: attempt.settlementCurrency,
      settlementAmount: Number(attempt.settlementAmount ?? amount),
      exchangeRateSnapshotId: attempt.exchangeRateSnapshotId ?? undefined,
      paidAt: attempt.confirmedAt?.toISOString(),
      channel: attempt.channel ?? undefined,
      gatewayResponse: success
        ? this.getProviderModeForAttempt(attempt) === 'mock'
          ? 'Mock payment verified successfully'
          : 'Payment verified successfully'
        : lateNotice
          ? lateNotice.gatewayResponse
          : this.getProviderModeForAttempt(attempt) === 'mock'
            ? 'Mock payment remains unresolved or failed'
            : 'Payment remains unresolved or failed',
      failureMessage: lateNotice
        ? lateNotice.failureMessage
        : (attempt.failureMessage ?? undefined),
      ...(lateNotice ? { lateRecoveryStatus: lateNotice.recoveryState } : {}),
      orderIds: orders.map((order) => order.id),
    };
  }

  private readVerifiedCustomerFee(attempt: NonNullable<PaymentAttemptRecord>) {
    const breakdown = this.asObject(this.asObject(attempt.responseSnapshot).providerCustomerFeeBreakdown);
    if (attempt.status !== 'PAID' || breakdown.outcome !== 'PROVEN' ||
      this.asObject(attempt.requestSnapshot).customerFeePolicy !== PAYSTACK_LOCAL_CUSTOMER_FEE_POLICY ||
      !Number.isSafeInteger(breakdown.orderNetMinor) || !Number.isSafeInteger(breakdown.feeMinor) ||
      !Number.isSafeInteger(breakdown.grossMinor) || breakdown.grossMinor !== breakdown.orderNetMinor + breakdown.feeMinor ||
      breakdown.orderNetMinor !== Number(toExactMinorUnits(attempt.amount, attempt.currency))) return undefined;
    return { orderNetMinor: breakdown.orderNetMinor as number, feeMinor: breakdown.feeMinor as number, grossMinor: breakdown.grossMinor as number };
  }

  private buildUnifiedVerifyResult(
    attempt: NonNullable<PaymentAttemptRecord>,
    success: boolean,
    finalized?: UnifiedCheckoutFinalizeResult,
  ): PaymentVerifyResult {
    const summary = finalized?.summary;
    const amount = this.roundMoney(
      Number(summary?.grandTotal ?? attempt.amount ?? 0),
    );
    const lateNotice = !success
      ? resolveLateCaptureCustomerNotice(
          this.asObject(attempt.responseSnapshot),
          null,
          'checkout session',
        )
      : null;

    return {
      success,
      status: attempt.status as PaymentAttemptStatus,
      paymentAttemptId: attempt.id,
      paymentBreakdown: presentPaymentBreakdown(attempt),
      reference: attempt.reference,
      correlationId: attempt.correlationId ?? undefined,
      amount,
      providerFeeBreakdown: this.readVerifiedCustomerFee(attempt),
      currency: summary?.currency ?? attempt.currency,
      settlementCurrency: attempt.settlementCurrency,
      settlementAmount: Number(
        attempt.settlementAmount ?? attempt.amount ?? amount,
      ),
      exchangeRateSnapshotId: attempt.exchangeRateSnapshotId ?? undefined,
      paidAt: attempt.confirmedAt?.toISOString(),
      channel: attempt.channel ?? undefined,
      gatewayResponse: success
        ? this.getProviderModeForAttempt(attempt) === 'mock'
          ? 'Mock payment verified successfully'
          : 'Payment verified successfully'
        : lateNotice
          ? lateNotice.gatewayResponse
          : this.getProviderModeForAttempt(attempt) === 'mock'
            ? 'Mock payment remains unresolved or failed'
            : 'Payment remains unresolved or failed',
      failureMessage: lateNotice
        ? lateNotice.failureMessage
        : (attempt.failureMessage ?? undefined),
      ...(lateNotice ? { lateRecoveryStatus: lateNotice.recoveryState } : {}),
      orderIds: finalized?.orderIds ?? [],
      customOrderIds: finalized?.customOrderIds ?? [],
      checkoutSessionId:
        finalized?.checkoutSessionId ?? attempt.checkoutSessionId ?? undefined,
      summary: summary
        ? {
            items: summary.items,
            subtotal: summary.subtotal,
            shippingCost: summary.shippingCost,
            discount: summary.discount,
            grandTotal: summary.grandTotal,
            shippingName: summary.shippingName,
            shippingCity: summary.shippingCity,
            shippingState: summary.shippingState,
          }
        : undefined,
    };
  }

  private async getOwnedOrdersForAttempt(
    attempt: NonNullable<PaymentAttemptRecord>,
    userId: string,
  ) {
    return this.prisma.order.findMany({
      where: {
        id: { in: attempt.orderIds },
        buyerId: userId,
      },
      select: {
        id: true,
        customerName: true,
        items: true,
        shippingAddress: true,
        totalAmount: true,
        shippingCost: true,
        discountAmount: true,
        currency: true,
      },
      orderBy: { createdAt: 'asc' },
    });
  }

  private async notifyFinanceAdminsOfStandardPayment(
    attempt: NonNullable<PaymentAttemptRecord>,
    linkedOrders: Array<{
      id: string;
      brandId: string;
      buyerId: string | null;
    }>,
  ) {
    const recipients = await this.prisma.user.findMany({
      where: {
        role: { in: [Role.SuperAdmin, Role.Admin] },
        OR: [
          { role: Role.SuperAdmin },
          {
            adminPermissionGrants: {
              some: { permissionCode: ADMIN_PERMISSIONS.PAYOUTS_READ },
            },
          },
        ],
      },
      select: { id: true },
    });

    const recipientIds = Array.from(
      new Set(recipients.map((recipient) => recipient.id).filter(Boolean)),
    );
    if (recipientIds.length === 0) {
      return;
    }

    const amount = this.roundMoney(Number(attempt.amount ?? 0)).toFixed(2);
    const orderCount = linkedOrders.length;
    const subjectLabel =
      orderCount === 1 ? 'standard order' : 'standard orders';

    await this.notificationsService.createForRecipients(recipientIds, NotificationType.ADMIN_ACTION, {
      actorId: linkedOrders[0]?.buyerId ?? undefined,
      dedupeMs: 5 * 60 * 1000,
      payload: {
        action: 'FINANCE_PAYMENT_RECEIVED', paymentAttemptId: attempt.id, reference: attempt.reference,
        amount: Number(attempt.amount ?? 0), currency: attempt.currency,
        orderIds: linkedOrders.map(order => order.id),
        message: `Payment received: ${attempt.reference} for ${orderCount} ${subjectLabel} worth ${attempt.currency} ${amount}.`,
        targetUrl: '/admin/finance',
      },
    });
  }

  private async ensureStandardOrderPlacedMessage(order: {
    id: string;
    brandId: string;
    buyerId: string | null;
    customerName: string | null;
    totalAmount: Prisma.Decimal;
    currency: string;
    brand: {
      ownerId: string;
      name: string;
    } | null;
  }) {
    if (!order.buyerId || !order.brand?.ownerId) {
      return null;
    }

    const pairKey = `BUYER_BRAND:${order.buyerId}:${order.brandId}`;
    const bodyText = `A new order for ${order.brand.name} has been placed by ${order.customerName || 'Customer'}.`;

    return withMessagingTransaction(this.prisma, async (tx) => {
      await tx.$executeRaw(
        Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${'wiez-message-pair-' + pairKey}, 0))`,
      );
      const selected = await lockStandardPlacementThread(tx, {
        orderId: order.id,
        brandId: order.brandId,
        buyerId: order.buyerId!,
        pairKey,
      });
      const current = selected
        ? await loadStandardPlacementContext(tx, selected.id, order.id)
        : null;
      if (selected && !current)
        throw new NotFoundException('Message thread not found');
      const placementMessageId = current?.placementMessageId ?? null;
      const thread =
        current ??
        (await tx.messageThread.create({
          data: {
            contextType: MessageContextType.DIRECT,
            conversationType: MessageConversationType.BUYER_BRAND,
            brandId: order.brandId,
            buyerId: order.buyerId,
            buyerUserId: order.buyerId,
            brandOwnerUserId: order.brand!.ownerId,
            pairKey,
            status: MessageThreadStatus.OPEN,
            subjectSnapshotJson: {
              type: 'BUYER_BRAND_CONVERSATION',
              brandName: order.brand!.name,
            },
          },
        }));
      if (selected?.origin === 'LEGACY') {
        await tx.messageThread.update({
          where: { id: thread.id },
          data: {
            contextType: MessageContextType.DIRECT,
            conversationType: MessageConversationType.BUYER_BRAND,
            buyerUserId: order.buyerId,
            brandOwnerUserId: order.brand!.ownerId,
            pairKey,
            status: MessageThreadStatus.OPEN,
          },
        });
      }
      await tx.messageThreadOrderLink.createMany({
        data: [{ threadId: thread.id, orderId: order.id }],
        skipDuplicates: true,
      });

      await tx.messageThreadParticipant.createMany({
        data: [
          {
            threadId: thread.id,
            userId: order.buyerId,
            role: MessageParticipantRole.BUYER,
          },
          {
            threadId: thread.id,
            userId: order.brand.ownerId,
            role: MessageParticipantRole.BRAND_OWNER,
          },
        ],
        skipDuplicates: true,
      });

      if (placementMessageId) return { id: placementMessageId };
      const createdAt = await nextMessageTimestamp(tx, thread.lastMessageAt);

      const message = await tx.message.create({
        data: {
          threadId: thread.id,
          contextType: MessageContextType.STANDARD_ORDER,
          orderId: order.id,
          senderUserId: null,
          senderRole: MessageParticipantRole.SYSTEM,
          kind: MessageKind.SYSTEM,
          bodyText,
          createdAt,
          metadataJson: {
            eventType: 'STANDARD_ORDER_PLACED',
            orderId: order.id,
            source: 'PAYMENT_ORDER_PLACEMENT',
            totalAmount: Number(order.totalAmount ?? 0),
            currency: order.currency,
          },
        },
      });

      await tx.messageThread.update({
        where: { id: thread.id },
        data: {
          lastMessageId: message.id,
          lastMessageAt: message.createdAt,
          lastVisibleMessageAt: message.createdAt,
          lastMessagePreview: bodyText.slice(0, 200),
          lastSenderUserId: null,
        },
      });

      await tx.messageNotificationOutbox.createMany({
        data: [
          {
            threadId: thread.id,
            messageId: message.id,
            recipientId: order.brand.ownerId,
            notificationType: NotificationType.MESSAGE_RECEIVED,
            payloadJson: {
              threadId: thread.id,
              messageId: message.id,
              contextType: MessageContextType.STANDARD_ORDER,
              orderId: order.id,
              actionType: 'STANDARD_ORDER_PLACED',
              targetUrl: `/studio/messages?thread=${thread.id}&orderId=${order.id}`,
              message: bodyText,
            },
          },
          {
            threadId: thread.id,
            messageId: message.id,
            recipientId: order.buyerId,
            notificationType: NotificationType.MESSAGE_RECEIVED,
            payloadJson: {
              threadId: thread.id,
              messageId: message.id,
              contextType: MessageContextType.STANDARD_ORDER,
              orderId: order.id,
              actionType: 'STANDARD_ORDER_PLACED',
              targetUrl: `/messages?thread=${thread.id}&orderId=${order.id}`,
              message: buyerStandardOrderPlacedText(order.brand!.name),
            },
          },
        ],
      });

      return message;
    });
  }

  private async notifyOrderPlacementAfterPayment(
    linkedOrders: Array<{
      id: string;
      brandId: string;
      buyerId: string | null;
      customerName: string | null;
      totalAmount: Prisma.Decimal;
      currency: string;
      brand: {
        ownerId: string;
        name: string;
      } | null;
    }>,
  ) {
    const jobs: Array<() => Promise<unknown>> = [];
    const events: NotificationEvent[] = [];

    for (const order of linkedOrders) {
      const totalAmount = Number(order.totalAmount ?? 0);
      const brandName = order.brand?.name ?? 'Brand';

      if (order.buyerId && order.brand?.ownerId) {
        jobs.push(() => this.ensureStandardOrderPlacedMessage(order));
      }

      if (order.brand?.ownerId) {
        events.push({
          recipientId: order.brand.ownerId,
          type: NotificationType.ORDER_PLACED,
          opts: {
            actorId: order.buyerId ?? undefined,
            dedupeMs: 5 * 60 * 1000,
            payload: {
              orderId: order.id,
              totalAmount,
              brandId: order.brandId,
              brandName,
              customerName: order.customerName || 'Customer',
              targetUrl: `/studio?tab=orders&orderId=${order.id}`,
            },
          },
        });
      }

      if (order.buyerId) {
        events.push({
          recipientId: order.buyerId,
          type: NotificationType.ORDER_PLACED,
          opts: {
            actorId: null,
            dedupeMs: 5 * 60 * 1000,
            payload: {
              orderId: order.id,
              totalAmount,
              brandId: order.brandId,
              brandName,
              isBuyerCopy: true,
              targetUrl: `/orders/${order.id}`,
            },
          },
        });
      }
    }

    if (jobs.length === 0 && events.length === 0) {
      return;
    }
    const noticeWork = this.sendPlacementEvents(events, 'order');
    const results: PromiseSettledResult<unknown>[] = [];
    for (let offset = 0; offset < jobs.length; offset += 4) {
      results.push(
        ...(await Promise.allSettled(
          jobs.slice(offset, offset + 4).map((run) => run()),
        )),
      );
    }
    await noticeWork;
    const rejected = results.filter((result) => result.status === 'rejected');
    if (rejected.length > 0) {
      this.logger.warn(
        `Failed to send ${rejected.length} order placement notification(s) after payment confirmation`,
      );
    }
  }

  private async notifyCustomOrderPlacementAfterPayment(
    customOrderIds: string[],
  ) {
    const ids = Array.from(new Set(customOrderIds.filter(Boolean)));
    if (ids.length === 0) {
      return;
    }

    const orders = await this.prisma.customOrder
      .findMany({
        where: { id: { in: ids } },
        select: {
          id: true,
          buyerId: true,
          currency: true,
          sourceTitleSnapshot: true,
          sourceBrandNameSnapshot: true,
          buyerPriceSummaryJson: true,
          brand: { select: { ownerId: true, name: true } },
          buyer: { select: { username: true } },
        },
      })
      .catch((error) => {
        this.logger.warn(
          `Failed to load custom-order notification recipients after payment confirmation: ${String(error)}`,
        );
        return [];
      });

    const events: NotificationEvent[] = [];

    for (const order of orders) {
      const priceSummary = this.asObject(order.buyerPriceSummaryJson);
      const orderAmount = this.roundMoney(
        Number(priceSummary.grandTotal ?? priceSummary.total ?? 0),
      );
      const sourceTitle = order.sourceTitleSnapshot || 'Untitled custom order';
      const sourceBrandName =
        order.sourceBrandNameSnapshot || order.brand?.name || 'the brand';
      const buyerUsername = order.buyer?.username || undefined;

      if (order.buyerId) {
        events.push({
          recipientId: order.buyerId,
          type: NotificationType.CUSTOM_ORDER_PAYMENT_RECEIVED,
          opts: {
            actorId: null,
            dedupeMs: 5 * 60 * 1000,
            target: { type: 'SYSTEM', id: order.id },
            payload: {
              customOrderId: order.id,
              sourceTitle,
              sourceBrandName,
              orderAmount,
              currency: order.currency,
              buyerUsername,
              targetUrl: `/custom-orders/${order.id}`,
            },
          },
        });
      }

      if (order.brand?.ownerId) {
        events.push({
          recipientId: order.brand.ownerId,
          type: NotificationType.CUSTOM_ORDER_REVIEW_REQUIRED,
          opts: {
            actorId: order.buyerId ?? undefined,
            dedupeMs: 5 * 60 * 1000,
            target: { type: 'SYSTEM', id: order.id },
            payload: {
              customOrderId: order.id,
              sourceTitle,
              sourceBrandName,
              buyerName: buyerUsername || 'A buyer',
              buyerUsername,
              orderAmount,
              currency: order.currency,
              targetUrl: `/studio/custom-orders/${order.id}`,
            },
          },
        });
      }
    }

    await this.sendPlacementEvents(events, 'custom-order');
  }

  private async sendPlacementEvents(
    events: NotificationEvent[],
    subject: string,
  ) {
    if (!events.length) return;
    try {
      const results = await this.notificationsService.createEvents(events);
      const rejected = results.filter((result) => result.status === 'rejected');
      if (rejected.length)
        this.logger.warn(
          `Failed to send ${rejected.length} ${subject} placement notification(s) after payment confirmation`,
        );
    } catch (error) {
      this.logger.warn(
        `Failed ${subject} placement notification batch after payment confirmation: ${String(error)}`,
      );
    }
  }

  async resolveCardValidationSessionForInitialize(params: {
    paymentMethod: PaymentMethod;
    validationSessionId?: string | null;
    userId: string;
    gatewayPaymentData: Record<string, any>;
    sanitizedPaymentData: Record<string, any>;
  }): Promise<CardValidationSessionBinding | null> {
    const storedSession =
      await this.assertCardValidationSessionForInitialize(params);
    if (!storedSession) {
      return null;
    }

    return {
      sessionId: storedSession.sessionId,
      savedPaymentMethodId: storedSession.savedPaymentMethodId,
      canonicalSessionId:
        storedSession.storage === 'canonical' ? storedSession.sessionId : null,
      storage: storedSession.storage,
    };
  }

  async consumeCardValidationSessionForInitialize(
    tx: Prisma.TransactionClient,
    userId: string,
    session: CardValidationSessionBinding | null,
  ): Promise<void> {
    if (
      !session ||
      session.storage !== 'canonical' ||
      !session.canonicalSessionId
    ) {
      return;
    }

    const cardValidationSessionModel = (tx as any)['cardValidationSession'];
    if (!cardValidationSessionModel) {
      return;
    }

    const consumedAt = new Date();
    const updateResult = await cardValidationSessionModel.updateMany({
      where: {
        id: session.canonicalSessionId,
        buyerId: userId,
        status: 'VALIDATED',
        consumedAt: null,
        expiresAt: { gt: consumedAt },
      },
      data: {
        status: 'USED',
        consumedAt,
      },
    });

    if (Number(updateResult?.count ?? 0) === 0) {
      throw new BadRequestException(
        'Card validation session is no longer usable. Validate your payment details again.',
      );
    }
  }

  private async assertCardValidationSessionForInitialize(params: {
    paymentMethod: PaymentMethod;
    validationSessionId?: string | null;
    userId: string;
    gatewayPaymentData: Record<string, any>;
    sanitizedPaymentData: Record<string, any>;
  }): Promise<StoredCardValidationSession | null> {
    if (params.paymentMethod !== PaymentMethod.PAYSTACK) {
      return null;
    }

    const userId = String(params.userId ?? '').trim();
    if (!userId) {
      return null;
    }

    const channel = String(params.gatewayPaymentData.channel ?? '')
      .trim()
      .toUpperCase();
    if (channel !== 'CARD') {
      return null;
    }

    if (!this.isValidationGateEnabledForUser(userId)) {
      return null;
    }

    if (
      !Boolean(params.gatewayPaymentData.useSavedCard) &&
      !this.hasRawPaystackCardDetails(params.gatewayPaymentData)
    ) {
      return null;
    }

    const sessionId = String(params.validationSessionId ?? '').trim();
    if (!sessionId) {
      throw new BadRequestException(
        'Complete card validation on the payment step before placing your order.',
      );
    }

    const storedSession = await this.getStoredCardValidationSession(
      sessionId,
      userId,
    );
    if (!storedSession) {
      throw new BadRequestException(
        'Card validation session was not found. Validate your payment details again.',
      );
    }

    if (storedSession.status !== 'VALIDATED') {
      throw new BadRequestException(
        'Card validation session is no longer usable. Validate your payment details again.',
      );
    }

    if (new Date(storedSession.expiresAt).getTime() <= Date.now()) {
      throw new BadRequestException(
        'Your card validation session has expired. Validate your payment details again.',
      );
    }

    if (
      storedSession.paymentMethod !== PaymentMethod.PAYSTACK ||
      storedSession.gateway !== 'PAYSTACK' ||
      storedSession.channel !== 'CARD'
    ) {
      throw new BadRequestException(
        'Card validation session is invalid for this checkout attempt',
      );
    }

    const useSavedCard = Boolean(params.gatewayPaymentData.useSavedCard);
    if (useSavedCard !== storedSession.useSavedCard) {
      throw new BadRequestException(
        'Payment card selection changed after validation. Validate again before placing your order.',
      );
    }

    if (useSavedCard) {
      const savedCardId = String(
        params.gatewayPaymentData.savedCardId ?? '',
      ).trim();
      if (
        !savedCardId ||
        savedCardId !== String(storedSession.savedCardId ?? '').trim()
      ) {
        throw new BadRequestException(
          'Selected saved card changed after validation. Validate again before placing your order.',
        );
      }
    }

    const fingerprint = this.buildPaymentDataFingerprint(
      params.sanitizedPaymentData,
    );
    if (storedSession.paymentDataFingerprint !== fingerprint) {
      throw new BadRequestException(
        'Payment details changed after validation. Validate again before placing your order.',
      );
    }

    const payerEmail = String(params.gatewayPaymentData.email ?? '')
      .trim()
      .toLowerCase();
    if (payerEmail && storedSession.email.trim().toLowerCase() !== payerEmail) {
      throw new BadRequestException(
        'Payment email changed after validation. Validate again before placing your order.',
      );
    }

    return storedSession;
  }

  private async createCardValidationSession(params: {
    userId: string;
    paymentMethod: PaymentMethod;
    sanitizedPaymentData: Record<string, any>;
    useSavedCard: boolean;
    savedPaymentMethodId: string | null;
    savedCardId: string | null;
    email: string;
    cardSummary: CardValidationSessionSummary['cardSummary'];
  }): Promise<CardValidationSessionSummary> {
    const now = new Date();
    const ttlMinutes = this.getCardValidationSessionTtlMinutes();
    const expiresAt = new Date(now.getTime() + ttlMinutes * 60 * 1000);
    const sessionId = uuidv4();
    const paymentDataFingerprint = this.buildPaymentDataFingerprint(
      params.sanitizedPaymentData,
    );

    const session: StoredCardValidationSession = {
      sessionId,
      status: 'VALIDATED',
      gateway: 'PAYSTACK',
      channel: 'CARD',
      useSavedCard: params.useSavedCard,
      savedPaymentMethodId: params.savedPaymentMethodId,
      savedCardId: params.useSavedCard ? params.savedCardId : null,
      email: params.email,
      validatedAt: now.toISOString(),
      expiresAt: expiresAt.toISOString(),
      cardSummary: params.cardSummary,
      paymentMethod: params.paymentMethod,
      paymentDataFingerprint,
      storage: 'idempotency',
    };

    const cardValidationSessionModel = this.getCardValidationSessionModel();
    if (cardValidationSessionModel) {
      await cardValidationSessionModel.create({
        data: {
          id: sessionId,
          buyerId: params.userId,
          paymentMethod: params.paymentMethod,
          gateway: 'PAYSTACK',
          channel: 'CARD',
          status: 'VALIDATED',
          email: params.email,
          useSavedCard: params.useSavedCard,
          savedPaymentMethodId: params.savedPaymentMethodId,
          savedCardLegacyId: params.savedCardId,
          paymentDataFingerprint,
          cardSummary: params.cardSummary,
          validatedAt: now,
          expiresAt,
        },
      });

      return this.toCardValidationSessionSummary({
        ...session,
        storage: 'canonical',
      });
    }

    const idempotencyKeyModel = this.getIdempotencyKeyModel();
    const sessionKey = this.buildCardValidationSessionKey(sessionId);

    await idempotencyKeyModel.create({
      data: {
        id: uuidv4(),
        userId: params.userId,
        key: sessionKey,
        method: CARD_VALIDATION_SESSION_METHOD,
        path: CARD_VALIDATION_SESSION_PATH,
        requestHash: createHash('sha256')
          .update(paymentDataFingerprint)
          .digest('hex'),
        responseBody: session,
        statusCode: 201,
        expiresAt,
      },
    });

    if (Math.random() < 0.05) {
      void idempotencyKeyModel.deleteMany({
        where: {
          path: CARD_VALIDATION_SESSION_PATH,
          method: CARD_VALIDATION_SESSION_METHOD,
          expiresAt: { lt: new Date() },
        },
      });
    }

    return this.toCardValidationSessionSummary(session);
  }

  private async getStoredCardValidationSession(
    sessionId: string,
    userId: string,
  ): Promise<StoredCardValidationSession | null> {
    const normalizedSessionId = String(sessionId ?? '').trim();
    if (!normalizedSessionId) {
      return null;
    }

    const cardValidationSessionModel = this.getCardValidationSessionModel();
    if (cardValidationSessionModel) {
      const persistedSession = await cardValidationSessionModel.findFirst({
        where: {
          id: normalizedSessionId,
          buyerId: userId,
        },
        select: {
          id: true,
          paymentMethod: true,
          gateway: true,
          channel: true,
          status: true,
          email: true,
          useSavedCard: true,
          savedPaymentMethodId: true,
          savedCardLegacyId: true,
          paymentDataFingerprint: true,
          cardSummary: true,
          validatedAt: true,
          expiresAt: true,
        },
      });

      if (persistedSession) {
        const cardSummary = this.asObject(persistedSession.cardSummary);
        const cardLast4 = this.normalizeCardLast4(cardSummary.last4);
        if (!cardLast4) {
          return null;
        }

        const normalizedStatus = String(persistedSession.status ?? '')
          .trim()
          .toUpperCase();
        const isExpired =
          normalizedStatus !== 'VALIDATED' ||
          persistedSession.expiresAt.getTime() <= Date.now();

        return {
          sessionId: normalizedSessionId,
          status: isExpired ? 'EXPIRED' : 'VALIDATED',
          gateway: 'PAYSTACK',
          channel: 'CARD',
          useSavedCard: Boolean(persistedSession.useSavedCard),
          savedPaymentMethodId:
            String(persistedSession.savedPaymentMethodId ?? '').trim() || null,
          savedCardId:
            String(persistedSession.savedCardLegacyId ?? '').trim() ||
            String(persistedSession.savedPaymentMethodId ?? '').trim() ||
            null,
          email: String(persistedSession.email ?? '').trim(),
          validatedAt: persistedSession.validatedAt.toISOString(),
          expiresAt: persistedSession.expiresAt.toISOString(),
          cardSummary: {
            source:
              String(cardSummary.source ?? '')
                .trim()
                .toLowerCase() === 'saved'
                ? 'saved'
                : 'new',
            brand: this.normalizeCardText(cardSummary.brand),
            bank: this.normalizeCardText(cardSummary.bank),
            last4: cardLast4,
            expMonth: this.normalizeCardText(cardSummary.expMonth),
            expYear: this.normalizeCardText(cardSummary.expYear),
            holderName: this.normalizeCardText(cardSummary.holderName),
          },
          paymentMethod: PaymentMethod.PAYSTACK,
          paymentDataFingerprint: String(
            persistedSession.paymentDataFingerprint ?? '',
          ).trim(),
          storage: 'canonical',
        };
      }
    }

    const idempotencyKeyModel = this.getIdempotencyKeyModel();
    const sessionKey = this.buildCardValidationSessionKey(normalizedSessionId);

    const persisted = await idempotencyKeyModel.findUnique({
      where: {
        userId_key_method_path: {
          userId,
          key: sessionKey,
          method: CARD_VALIDATION_SESSION_METHOD,
          path: CARD_VALIDATION_SESSION_PATH,
        },
      },
      select: {
        responseBody: true,
        expiresAt: true,
      },
    });

    if (!persisted) {
      return null;
    }

    const payload = this.asObject(persisted.responseBody);
    const fingerprint = String(payload.paymentDataFingerprint ?? '').trim();
    const email = String(payload.email ?? '').trim();
    const validatedAt = String(payload.validatedAt ?? '').trim();
    const cardSummary = this.asObject(payload.cardSummary);
    const cardLast4 = this.normalizeCardLast4(cardSummary.last4);

    if (!fingerprint || !email || !validatedAt || !cardLast4) {
      return null;
    }

    return {
      sessionId: normalizedSessionId,
      status:
        String(payload.status ?? '')
          .trim()
          .toUpperCase() === 'EXPIRED'
          ? 'EXPIRED'
          : 'VALIDATED',
      gateway: 'PAYSTACK',
      channel: 'CARD',
      useSavedCard: Boolean(payload.useSavedCard),
      savedPaymentMethodId: null,
      savedCardId: String(payload.savedCardId ?? '').trim() || null,
      email,
      validatedAt,
      expiresAt: persisted.expiresAt.toISOString(),
      cardSummary: {
        source:
          String(cardSummary.source ?? '')
            .trim()
            .toLowerCase() === 'saved'
            ? 'saved'
            : 'new',
        brand: this.normalizeCardText(cardSummary.brand),
        bank: this.normalizeCardText(cardSummary.bank),
        last4: cardLast4,
        expMonth: this.normalizeCardText(cardSummary.expMonth),
        expYear: this.normalizeCardText(cardSummary.expYear),
        holderName: this.normalizeCardText(cardSummary.holderName),
      },
      paymentMethod: PaymentMethod.PAYSTACK,
      paymentDataFingerprint: fingerprint,
      storage: 'idempotency',
    };
  }

  private getCardValidationSessionTtlMinutes(): number {
    const parsed = Number.parseInt(
      String(process.env.PAYMENT_CARD_VALIDATION_TTL_MINUTES ?? ''),
      10,
    );

    if (!Number.isFinite(parsed)) {
      return DEFAULT_CARD_VALIDATION_TTL_MINUTES;
    }

    return Math.min(240, Math.max(5, parsed));
  }

  private resolveRetentionDays(name: string, fallback: number): number {
    const parsed = Number.parseInt(String(process.env[name] ?? ''), 10);
    if (!Number.isFinite(parsed)) {
      return fallback;
    }

    return Math.max(30, Math.min(730, parsed));
  }

  private buildCardValidationSessionKey(sessionId: string): string {
    const normalized = String(sessionId ?? '').trim();
    return `${CARD_VALIDATION_SESSION_KEY_PREFIX}${normalized}`;
  }

  private getIdempotencyKeyModel() {
    const idempotencyKeyModel = (this.prisma as any)['idempotencyKey'];
    if (!idempotencyKeyModel) {
      throw new InternalServerErrorException(
        'Prisma model delegate "idempotencyKey" is not available on PrismaService',
      );
    }

    return idempotencyKeyModel;
  }

  private getSavedPaymentMethodModel() {
    return (this.prisma as any)['savedPaymentMethod'] ?? null;
  }

  private getCardValidationSessionModel() {
    return (this.prisma as any)['cardValidationSession'] ?? null;
  }

  private toCardValidationSessionSummary(
    session: StoredCardValidationSession,
  ): CardValidationSessionSummary {
    return {
      sessionId: session.sessionId,
      status: session.status,
      gateway: session.gateway,
      channel: session.channel,
      useSavedCard: session.useSavedCard,
      savedPaymentMethodId: session.savedPaymentMethodId,
      savedCardId: session.savedCardId,
      email: session.email,
      validatedAt: session.validatedAt,
      expiresAt: session.expiresAt,
      cardSummary: session.cardSummary,
    };
  }

  private parseBooleanEnv(name: string, defaultValue: boolean) {
    const raw = String(process.env[name] ?? '')
      .trim()
      .toLowerCase();
    if (!raw) {
      return defaultValue;
    }
    if (['1', 'true', 'yes', 'on'].includes(raw)) {
      return true;
    }
    if (['0', 'false', 'no', 'off'].includes(raw)) {
      return false;
    }
    return defaultValue;
  }

  private isValidationGateEnabledForUser(_userId: string) {
    void _userId;
    if (!this.parseBooleanEnv(PAYMENT_VALIDATION_GATE_FLAG, true)) {
      return false;
    }

    return true;
  }

  private normalizeSavedCardIdentifier(value: string) {
    return String(value ?? '').trim();
  }

  private mapSavedPaymentMethodToSummary(
    savedMethod: any,
  ): SavedPaymentCardSummary {
    const createdAt = savedMethod?.createdAt
      ? new Date(savedMethod.createdAt).toISOString()
      : new Date().toISOString();
    const updatedAt = savedMethod?.updatedAt
      ? new Date(savedMethod.updatedAt).toISOString()
      : createdAt;
    const lastUsedAt = savedMethod?.lastUsedAt
      ? new Date(savedMethod.lastUsedAt).toISOString()
      : updatedAt;

    return {
      id: String(savedMethod?.id ?? '').trim(),
      gateway: 'PAYSTACK',
      brand: this.normalizeCardText(savedMethod?.brand),
      bank: this.normalizeCardText(savedMethod?.bank),
      last4: this.normalizeCardLast4(savedMethod?.last4) ?? '0000',
      expMonth: this.normalizeCardText(savedMethod?.expMonth),
      expYear: this.normalizeCardText(savedMethod?.expYear),
      reusable:
        String(savedMethod?.status ?? '')
          .trim()
          .toUpperCase() === 'ACTIVE' &&
        Boolean(savedMethod?.providerAuthorizationCodeEncrypted) &&
        this.asObject(savedMethod?.providerAuthorizationMeta).reusable !==
          false,
      isDefault: Boolean(savedMethod?.isDefault),
      nickname: this.normalizeCardText(savedMethod?.nickname),
      addedAt: createdAt,
      lastUsedAt,
    };
  }

  private async listCanonicalSavedPaymentCards(
    userId: string,
  ): Promise<SavedPaymentCardSummary[]> {
    const savedPaymentMethodModel = this.getSavedPaymentMethodModel();
    if (!savedPaymentMethodModel) {
      return [];
    }

    const methods = await savedPaymentMethodModel.findMany({
      where: {
        buyerId: userId,
        provider: 'PAYSTACK',
        paymentMethod: PaymentMethod.PAYSTACK,
        status: 'ACTIVE',
      },
      orderBy: [
        { isDefault: 'desc' },
        { lastUsedAt: 'desc' },
        { updatedAt: 'desc' },
      ],
      take: 50,
    });

    return methods.map((method: any) =>
      this.mapSavedPaymentMethodToSummary(method),
    );
  }

  private async resolveCanonicalSavedPaymentMethodId(
    userId: string,
    savedCardId: string,
  ): Promise<string | null> {
    const normalizedId = this.normalizeSavedCardIdentifier(savedCardId);
    if (!normalizedId) {
      return null;
    }

    const savedPaymentMethodModel = this.getSavedPaymentMethodModel();
    if (!savedPaymentMethodModel) {
      return null;
    }

    const method = await savedPaymentMethodModel.findFirst({
      where: {
        id: normalizedId,
        buyerId: userId,
        provider: 'PAYSTACK',
        paymentMethod: PaymentMethod.PAYSTACK,
        status: 'ACTIVE',
      },
      select: { id: true },
    });

    return method?.id ?? null;
  }

  private getSavedPaymentMethodEncryptionKey(): Buffer | null {
    const secret = String(
      process.env[PAYMENT_SAVED_METHODS_SECRET] ?? '',
    ).trim();
    if (!secret) {
      return null;
    }
    return createHash('sha256').update(secret).digest();
  }

  private encryptSavedPaymentMethodAuthorizationCode(
    value: string | null,
  ): string | null {
    const raw = String(value ?? '').trim();
    if (!raw) {
      return null;
    }

    const key = this.getSavedPaymentMethodEncryptionKey();
    if (!key) {
      this.logger.warn(
        `${PAYMENT_SAVED_METHODS_SECRET} is not configured. Cards cannot be saved for reuse.`,
      );
      return null;
    }

    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
    const encrypted = Buffer.concat([
      cipher.update(raw, 'utf8'),
      cipher.final(),
    ]);
    const tag = cipher.getAuthTag();
    return `${iv.toString('base64')}.${tag.toString('base64')}.${encrypted.toString('base64')}`;
  }

  private decryptSavedPaymentMethodAuthorizationCode(
    value?: string | null,
  ): string | null {
    const payload = String(value ?? '').trim();
    if (!payload) {
      return null;
    }

    const key = this.getSavedPaymentMethodEncryptionKey();
    if (!key) {
      return null;
    }

    try {
      if (payload.length > 16384) return null;
      const [ivText, tagText, encryptedText, extra] = payload.split('.');
      if (!ivText || !tagText || !encryptedText || extra !== undefined) {
        return null;
      }
      const iv = Buffer.from(ivText, 'base64'), tag = Buffer.from(tagText, 'base64'), encrypted = Buffer.from(encryptedText, 'base64');
      if (iv.length !== 12 || tag.length !== 16 || !encrypted.length || iv.toString('base64') !== ivText ||
        tag.toString('base64') !== tagText || encrypted.toString('base64') !== encryptedText) return null;

      const decipher = createDecipheriv(
        'aes-256-gcm',
        key,
        iv,
        { authTagLength: 16 },
      );
      decipher.setAuthTag(tag);
      const decrypted = Buffer.concat([
        decipher.update(encrypted),
        decipher.final(),
      ]);
      return decrypted.toString('utf8');
    } catch {
      return null;
    }
  }

  private extractErrorMessage(error: any): string {
    if (Array.isArray(error?.response?.message)) {
      return error.response.message
        .map((entry: unknown) => String(entry))
        .join('; ');
    }

    if (typeof error?.response?.message === 'string') {
      return error.response.message;
    }

    return String(error?.message || 'Unknown reconciliation failure');
  }

  private emitReliabilityAlert(
    code: string,
    details: Record<string, unknown>,
  ): void {
    const safeDetails = redactSensitiveLogValue(details) as Record<
      string,
      unknown
    >;
    const category = this.resolveMonitoringCategory(code);
    const severity = this.resolveMonitoringSeverity(code);
    this.monitoring?.emitAlert({
      category,
      severity,
      event: code,
      message: code,
      correlationId:
        typeof details.correlationId === 'string'
          ? details.correlationId
          : undefined,
      userId: typeof details.userId === 'string' ? details.userId : undefined,
      entityType:
        typeof details.entityType === 'string' ? details.entityType : undefined,
      entityId:
        typeof details.paymentAttemptId === 'string'
          ? details.paymentAttemptId
          : typeof details.entityId === 'string'
            ? details.entityId
            : undefined,
      metadata: safeDetails,
    });
    this.logger.error(`ALERT ${code} ${JSON.stringify(safeDetails)}`);
  }

  private resolveMonitoringCategory(code: string): AlertCategory {
    if (code.includes('WEBHOOK')) return 'WEBHOOK';
    if (code.includes('PAYMENT') || code.includes('FINALIZATION')) {
      return 'PAYMENT';
    }
    if (code.includes('RANKING') || code.includes('MARKET')) return 'RANKING';
    if (code.includes('MIGRATION')) return 'MIGRATION';
    return 'SYSTEM';
  }

  private resolveMonitoringSeverity(code: string): AlertSeverity {
    if (
      code.includes('AMOUNT_CURRENCY_MISMATCH') ||
      code.includes('FINALIZATION') ||
      code.includes('COMPENSATION_REQUIRED')
    ) {
      return 'critical';
    }
    if (
      code.includes('FAILED') ||
      code.includes('FAILURE') ||
      code.includes('UNAVAILABLE')
    ) {
      return 'error';
    }
    if (
      code.includes('INVALID_SIGNATURE') ||
      code.includes('UNKNOWN_REFERENCE') ||
      code.includes('MISMATCH')
    ) {
      return 'warning';
    }
    return 'info';
  }

  private validatePaymentRequest(
    paymentMethod: PaymentMethod,
    paymentData?: Record<string, any>,
  ): Record<string, any> {
    if (
      this.getProviderMode() === 'live' &&
      paymentMethod !== PaymentMethod.PAYSTACK
    ) {
      throw new BadRequestException(
        'Only Paystack is enabled in live mode for this checkout phase',
      );
    }

    if (!paymentData || typeof paymentData !== 'object') {
      throw new BadRequestException(
        'Payment details are required for the selected method',
      );
    }

    const email = String(paymentData.email ?? '').trim();
    const rawPhone = String(paymentData.phone ?? '').trim();
    for (const key of ['consentAccepted', 'billingSameAsShipping', 'saveNewCard', 'saveNewCardConsent', 'useSavedCard']) {
      const value = paymentData[key];
      if (value === undefined) continue;
      if (value === 'true' || value === 'false') paymentData[key] = value === 'true';
      else if (typeof value !== 'boolean') throw new BadRequestException('Invalid payment preference');
    }
    const consentAccepted = paymentData.consentAccepted === true;

    if (!email) {
      throw new BadRequestException('Customer email is required');
    }
    if (isEmptyPhone(rawPhone)) {
      throw new BadRequestException(PHONE_REQUIRED_MESSAGE);
    }
    const phone = normalizePhoneToE164(rawPhone);
    if (!phone) {
      throw new BadRequestException(PHONE_INVALID_MESSAGE);
    }
    (paymentData as { phone?: string }).phone = phone;
    if (!consentAccepted) {
      throw new BadRequestException('Payment consent must be accepted');
    }

    if (!paymentData.billingSameAsShipping && !paymentData.billingAddress) {
      throw new BadRequestException(
        'Billing address is required when different from shipping',
      );
    }

    if (paymentMethod === PaymentMethod.PAYSTACK) {
      if (
        !['CARD', 'BANK_TRANSFER'].includes(
          String(paymentData.channel || '').toUpperCase(),
        )
      ) {
        throw new BadRequestException(
          'Paystack requires a supported hosted checkout channel',
        );
      }

      if (
        String(paymentData.channel || '').toUpperCase() === 'CARD' &&
        paymentData.useSavedCard
      ) {
        if (!String(paymentData.savedCardId ?? '').trim()) {
          throw new BadRequestException(
            'Select a saved card or switch to a new card',
          );
        }
        return paymentData;
      }

      if (this.hasRawPaystackCardDetails(paymentData)) {
        if (!this.isPaystackCustomCardEntryEnabled()) {
          throw new BadRequestException(
            'Do not send raw card details to ARU. Enter card number, CVV, PIN, and OTP on the hosted secure checkout screen.',
          );
        }

        this.validatePaystackCardDraft(paymentData);
        return paymentData;
      }

      return paymentData;
    }

    if (paymentMethod === PaymentMethod.FLUTTERWAVE) {
      const channel = paymentData.channel as PaymentChannel;
      if (!channel) {
        throw new BadRequestException(
          'Flutterwave payment channel is required',
        );
      }

      if (
        channel === 'BANK_ACCOUNT' &&
        (!paymentData.bankAccount?.bankCode ||
          !paymentData.bankAccount?.accountNumber ||
          !paymentData.bankAccount?.accountName)
      ) {
        throw new BadRequestException(
          'Bank account payments require bank, account number, and account name',
        );
      }

      if (channel === 'USSD') {
        if (!paymentData.ussd?.bankCode || !paymentData.ussd?.bankName) {
          throw new BadRequestException(
            'USSD payments require a supported bank selection',
          );
        }
      }

      if (channel === 'MOBILE_MONEY') {
        if (
          !paymentData.mobileMoney?.countryCode ||
          !paymentData.mobileMoney?.networkId ||
          !paymentData.mobileMoney?.networkName ||
          !paymentData.mobileMoney?.phone
        ) {
          throw new BadRequestException(
            'Mobile money payments require country, network, and phone details',
          );
        }
        const mmPhone = normalizePhoneToE164(paymentData.mobileMoney.phone);
        if (!mmPhone) {
          throw new BadRequestException(PHONE_INVALID_MESSAGE);
        }
        paymentData.mobileMoney.phone = mmPhone;
      }

      return paymentData;
    }

    if (paymentMethod === PaymentMethod.BANK_TRANSFER) {
      if (
        !paymentData.senderName ||
        !paymentData.senderPhone ||
        !paymentData.senderBankName ||
        !paymentData.transferPurpose
      ) {
        throw new BadRequestException(
          'Bank transfer requires sender name, phone, bank name, and payment purpose',
        );
      }
      const senderPhone = normalizePhoneToE164(paymentData.senderPhone);
      if (!senderPhone) {
        throw new BadRequestException(PHONE_INVALID_MESSAGE);
      }
      paymentData.senderPhone = senderPhone;
      return paymentData;
    }

    return paymentData;
  }

  private resolveVerificationStatus(
    attempt: NonNullable<PaymentAttemptRecord>,
    dto: VerifyPaymentDto,
  ): PaymentAttemptStatus {
    const authoritative = this.extractAttemptAuthoritativeStatus(attempt);
    const requested = this.normalizeStatusHint(dto.statusHint);
    const attemptProvider = String(attempt.provider || '')
      .trim()
      .toUpperCase();

    if (
      this.getProviderModeForAttempt(attempt) === 'live' ||
      this.getProviderMode() === 'live' ||
      this.isHostedNonDevEnvironment() ||
      this.hasLivePaystackCredentialConfigured() ||
      attemptProvider === 'PAYSTACK'
    ) {
      if (requested && authoritative && requested !== authoritative) {
        throw new BadRequestException(
          'Payment verification payload does not match the provider-confirmed attempt status',
        );
      }

      if (authoritative) {
        return authoritative;
      }

      return this.isPendingVerificationStatus(attempt.status)
        ? (attempt.status as PaymentAttemptStatus)
        : 'PROCESSING';
    }

    const normalized =
      requested ??
      authoritative ??
      this.normalizeStatusHint(
        this.asObject(attempt.responseSnapshot)?.mockReturnStatus,
      );

    if (!normalized) {
      return attempt.status as PaymentAttemptStatus;
    }

    return normalized;
  }

  private mapAttemptStatusToOrderPaymentStatus(
    status: PaymentAttemptStatus,
  ): PaymentStatus {
    switch (status) {
      case 'PAID':
        return PaymentStatus.PAID;
      case 'FAILED':
      case 'CANCELLED':
      case 'EXPIRED':
        return PaymentStatus.FAILED;
      default:
        return PaymentStatus.PENDING;
    }
  }

  private resolveCallbackBaseUrl(_callbackUrl?: string): string {
    void _callbackUrl;
    return (
      process.env.FRONTEND_PUBLIC_CHECKOUT_CALLBACK_URL?.trim() ||
      `${resolveWebAppBaseUrl()}/bag/payment-return`
    );
  }

  private buildMockReturnUrl(
    callbackBaseUrl: string,
    reference: string,
    gateway: string,
    status: string,
  ): string {
    const url = new URL(callbackBaseUrl);
    url.searchParams.set('reference', reference);
    url.searchParams.set('gateway', gateway);
    url.searchParams.set('status', status);
    url.searchParams.set('mode', 'mock');
    return url.toString();
  }

  private getProviderMode(): 'mock' | 'live' {
    return this.isMockMode() ? 'mock' : 'live';
  }

  private isMockMode(): boolean {
    const mode = (process.env.PAYMENTS_MODE ?? 'live').trim().toLowerCase();
    if (mode === 'live') return false;
    if (mode === 'mock' && isPaystackSandbox() && process.env.ALLOW_PAYMENT_SIMULATION === 'true') return true;
    throw new Error('Unapproved payment execution mode.');

  }

  private hasRedisRuntimeConfiguration(): boolean {
    const redisUrl = String(process.env.REDIS_URL ?? '').trim();
    if (redisUrl) {
      return true;
    }

    const redisHost = String(process.env.REDIS_HOST ?? '').trim();
    const redisPort = String(process.env.REDIS_PORT ?? '').trim();
    return Boolean(redisHost && redisPort);
  }

  private resolveUnifiedInitLockTtlMs(): number {
    const configured = Number(
      String(process.env.PAYMENT_UNIFIED_INIT_LOCK_TTL_MS ?? '').trim(),
    );
    if (!Number.isFinite(configured) || configured <= 0) {
      return PAYMENT_UNIFIED_INIT_LOCK_TTL_MS;
    }

    return Math.max(5_000, Math.min(120_000, Math.trunc(configured)));
  }

  private resolveCorrelationId(candidate: unknown, prefix = 'payment'): string {
    const normalized = String(candidate ?? '').trim();
    if (normalized) {
      return normalized.slice(0, 128);
    }

    return `${prefix}-${uuidv4()}`;
  }

  private async withUnifiedCheckoutInitializationLock<T>(
    userId: string,
    correlationId: string,
    callback: () => Promise<T>,
  ): Promise<T> {
    const normalizedUserId = String(userId ?? '').trim();
    if (!normalizedUserId) {
      throw new BadRequestException(
        'Unable to resolve buyer identity for checkout initialization',
      );
    }

    const redis = await this.webhookEventsQueue
      .getRedisClient()
      .catch((error) => {
        this.logger.error(
          `Failed to resolve Redis client for checkout initialization lock [corr=${correlationId}]: ${this.extractErrorMessage(error)}`,
        );
        throw new InternalServerErrorException(
          'Unable to enforce checkout initialization concurrency lock.',
        );
      });

    const lockKey = paymentUnifiedInitLockKey(normalizedUserId);
    const ownerToken = uuidv4();
    const ttlMs = this.resolveUnifiedInitLockTtlMs();

    let acquired = false;
    try {
      const result = await redis.set(lockKey, ownerToken, 'NX', 'PX', ttlMs);
      acquired = result === 'OK';
    } catch (error) {
      this.logger.error(
        `Checkout initialization lock acquisition failed for user=${normalizedUserId} [corr=${correlationId}]: ${this.extractErrorMessage(error)}`,
      );
      throw new InternalServerErrorException(
        'Unable to enforce checkout initialization concurrency lock.',
      );
    }

    if (!acquired) {
      throw new ConflictException(
        'A checkout initialization is already in progress for this account. Please retry in a few seconds.',
      );
    }

    try {
      return await callback();
    } finally {
      try {
        await redis.eval(
          'if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end',
          1,
          lockKey,
          ownerToken,
        );
      } catch (error) {
        this.logger.warn(
          `Checkout initialization lock release failed for user=${normalizedUserId} [corr=${correlationId}]: ${this.extractErrorMessage(error)}`,
        );
      }
    }
  }

  private assertProductionCheckoutCallbackConfiguration(): void {
    const callbackUrl = this.resolveCallbackBaseUrl();

    let parsed: URL;
    try {
      parsed = new URL(callbackUrl);
    } catch {
      throw new Error(
        'FRONTEND_PUBLIC_CHECKOUT_CALLBACK_URL (or WEB_APP_URL) must be a valid absolute URL in production.',
      );
    }

    if (parsed.protocol !== 'https:') {
      throw new Error(
        'Checkout callback URL must use HTTPS in production (set FRONTEND_PUBLIC_CHECKOUT_CALLBACK_URL).',
      );
    }

    if (this.isPrivateOrLoopbackHostname(parsed.hostname)) {
      throw new Error(
        'Checkout callback URL cannot point to loopback/private network hosts in production.',
      );
    }
  }

  private isPrivateOrLoopbackHostname(hostname: string): boolean {
    const normalized = String(hostname ?? '')
      .trim()
      .toLowerCase();
    if (!normalized) {
      return true;
    }

    if (
      normalized === 'localhost' ||
      normalized === '127.0.0.1' ||
      normalized === '::1'
    ) {
      return true;
    }

    if (/^10\./.test(normalized)) {
      return true;
    }
    if (/^192\.168\./.test(normalized)) {
      return true;
    }
    if (/^169\.254\./.test(normalized)) {
      return true;
    }

    const octets = normalized.split('.');
    if (octets.length === 4 && octets.every((part) => /^\d+$/.test(part))) {
      const first = Number(octets[0]);
      const second = Number(octets[1]);
      if (first === 172 && second >= 16 && second <= 31) {
        return true;
      }
    }

    return false;
  }

  private allowPaymentSimulationFlagSet(): boolean {
    return (
      isPaystackSandbox() && process.env.ALLOW_PAYMENT_SIMULATION === 'true'
    );
  }

  private hasLivePaystackCredentialConfigured(): boolean {
    return hasLivePaystackSecret();
  }

  private isHostedNonDevEnvironment(): boolean {
    const nodeEnv = String(process.env.NODE_ENV ?? '')
      .trim()
      .toLowerCase();
    const appEnv = String(
      process.env.APP_ENV ??
        process.env.DEPLOYMENT_ENV ??
        process.env.VERCEL_ENV ??
        '',
    )
      .trim()
      .toLowerCase();

    if (
      ['production', 'prod', 'staging', 'stage', 'sit', 'uat', 'preview'].includes(
        appEnv,
      )
    ) {
      return true;
    }

    return nodeEnv !== 'test' && nodeEnv !== 'development';
  }

  private allowPaymentSimulation(): boolean {
    return (
      this.allowPaymentSimulationFlagSet() &&
      this.isMockMode() &&
      !this.isHostedNonDevEnvironment() &&
      !this.hasLivePaystackCredentialConfigured()
    );
  }

  private resolveMockReturnStatus(paymentData: Record<string, any>): string {
    const hint = String(
      paymentData.mockScenario ?? paymentData.email ?? '',
    ).toLowerCase();
    if (hint.includes('fail')) return 'failed';
    if (hint.includes('cancel')) return 'cancelled';
    if (hint.includes('expire')) return 'expired';
    if (hint.includes('pending') || hint.includes('process'))
      return 'processing';
    return 'success';
  }

  private normalizeStatusHint(
    value: unknown,
  ): PaymentAttemptStatus | undefined {
    const normalized = String(value ?? '')
      .trim()
      .toLowerCase();
    switch (normalized) {
      case 'success':
      case 'paid':
        return 'PAID';
      case 'failed':
      case 'fail':
        return 'FAILED';
      case 'cancel':
      case 'cancelled':
        return 'CANCELLED';
      case 'expired':
      case 'expire':
        return 'EXPIRED';
      case 'processing':
      case 'pending':
        return 'PROCESSING';
      default:
        return undefined;
    }
  }

  private isTerminalStatus(status: PaymentAttemptStatus): boolean {
    return TERMINAL_ATTEMPT_STATUSES.has(status);
  }

  private isPendingVerificationStatus(status: string | null | undefined) {
    return ['PENDING', 'REQUIRES_ACTION', 'PROCESSING'].includes(
      String(status ?? '')
        .trim()
        .toUpperCase(),
    );
  }

  private extractAttemptAuthoritativeStatus(
    attempt: NonNullable<PaymentAttemptRecord>,
  ): PaymentAttemptStatus | null {
    const snapshot = this.asObject(attempt.responseSnapshot);
    return (
      this.normalizeStatusHint(
        snapshot?.providerVerificationStatus ??
          snapshot?.providerWebhookStatus ??
          snapshot?.providerStatus ??
          snapshot?.status,
      ) ?? null
    );
  }

  private getProviderModeForAttempt(
    attempt: NonNullable<PaymentAttemptRecord>,
  ) {
    const mode = String(attempt.providerMode).toLowerCase();
    if (mode === 'mock') return 'mock';
    if (mode === 'live' || mode === 'test') return 'live'; // Real provider transport, including the sandbox.
    throw new BadRequestException('Unrecognized payment execution mode.');

  }

  private buildVerificationUpdatePayload(
    attempt: NonNullable<PaymentAttemptRecord>,
    dto: VerifyPaymentDto,
    nextStatus: PaymentAttemptStatus,
    verifiedAt: Date,
    awaitingProviderConfirmation: boolean,
  ): AttemptStatusUpdatePayload {
    const responseSnapshotPatch = {
      providerVerificationGateway: dto.gateway,
      providerVerificationStatus: nextStatus,
      providerVerificationReference: dto.reference,
      verificationOtpProvided: Boolean(dto.otp),
      verifiedAt: verifiedAt.toISOString(),
      ...(awaitingProviderConfirmation
        ? {
            awaitingProviderConfirmation: true,
            recoveryAction: 'WAIT_FOR_PROVIDER_CONFIRMATION',
            recoveryMessage:
              'Payment is still awaiting provider callback or webhook confirmation. Recheck after returning from the gateway.',
          }
        : {
            awaitingProviderConfirmation: false,
            recoveryAction: null,
            recoveryMessage: null,
          }),
    };

    return {
      eventPayload: {
        gateway: dto.gateway,
        statusHint: dto.statusHint,
        awaitingProviderConfirmation,
      },
      responseSnapshotPatch: {
        ...(this.asObject(attempt.responseSnapshot) ?? {}),
        ...responseSnapshotPatch,
      },
    };
  }

  private verifyWebhookSignature(
    gateway: string,
    payload: Record<string, any>,
    context: WebhookContext,
  ) {
    if (this.isMockMode()) {
      return true;
    }

    if (gateway === 'FLUTTERWAVE') {
      const secret = String(
        process.env.FLUTTERWAVE_WEBHOOK_SECRET_HASH ??
          process.env.FLUTTERWAVE_SECRET_HASH ??
          '',
      ).trim();
      const signature =
        this.getHeader(context.headers, 'verif-hash') ??
        this.getHeader(context.headers, 'x-flutterwave-signature');
      if (!secret || !signature) {
        return false;
      }

      return this.safeCompare(signature, secret);
    }

    this.logger.warn(
      `Webhook verification not configured for gateway ${gateway}`,
    );
    return false;
  }

  private isAllowedPaystackWebhookIp(context: WebhookContext) {
    const disabled = String(
      process.env.PAYSTACK_WEBHOOK_IP_ALLOWLIST_DISABLED ?? '',
    )
      .trim()
      .toLowerCase();
    if (['1', 'true', 'yes'].includes(disabled)) {
      return false;
    }

    const configuredIps = String(
      process.env.PAYSTACK_WEBHOOK_IP_ALLOWLIST ?? '',
    )
      .split(',')
      .map((value) => this.normalizeIp(value))
      .filter((value): value is string => Boolean(value));
    const allowlist = new Set<string>(
      configuredIps.length > 0 ? configuredIps : [...PAYSTACK_WEBHOOK_IPS],
    );
    const candidates = this.extractRequestIps(context);
    return candidates.some((candidate) => allowlist.has(candidate));
  }

  private extractRequestIps(context: WebhookContext) {
    const directIp = this.normalizeIp(context.remoteAddress);
    return directIp ? [directIp] : [];
  }

  private normalizeIp(value: string | null | undefined) {
    const normalized = String(value ?? '').trim();
    if (!normalized) {
      return null;
    }
    if (normalized.startsWith('::ffff:')) {
      return normalized.slice(7);
    }
    return normalized;
  }

  private extractWebhookReference(
    gateway: string,
    payload: Record<string, any>,
  ) {
    if (gateway === 'PAYSTACK') {
      return (
        String(
          payload?.data?.reference ??
            payload?.data?.transaction?.reference ??
            '',
        ).trim() || null
      );
    }

    if (gateway === 'FLUTTERWAVE') {
      return (
        String(
          payload?.data?.tx_ref ??
            payload?.data?.txRef ??
            payload?.txRef ??
            payload?.tx_ref ??
            '',
        ).trim() || null
      );
    }

    return null;
  }

  private extractDisputeTransactionId(payload: Record<string, any>) {
    const value =
      payload?.data?.transaction?.id ?? payload?.data?.transaction_id ?? null;
    return value != null ? String(value).trim() || null : null;
  }

  private resolveWebhookStatus(
    gateway: string,
    payload: Record<string, any>,
  ): PaymentAttemptStatus | null {
    const rawStatus =
      gateway === 'PAYSTACK'
        ? (payload?.data?.status ?? payload?.event)
        : (payload?.data?.status ?? payload?.status ?? payload?.event);

    return this.normalizeStatusHint(rawStatus) ?? null;
  }

  private extractWebhookAmount(gateway: string, payload: Record<string, any>) {
    if (gateway === 'PAYSTACK') {
      const rawMinor = Number(payload?.data?.amount);
      if (!Number.isSafeInteger(rawMinor) || rawMinor <= 0) {
        return null;
      }
      const currency = this.extractWebhookCurrency(payload) || 'NGN';
      try {
        return providerMinorToMajorDecimal(rawMinor, currency).toNumber();
      } catch {
        return null;
      }
    }

    const rawAmount = Number(payload?.data?.amount ?? payload?.amount ?? 0);
    return Number.isFinite(rawAmount) && rawAmount > 0
      ? this.roundMoney(rawAmount)
      : null;
  }

  private extractWebhookCurrency(payload: Record<string, any>) {
    const currency = String(payload?.data?.currency ?? payload?.currency ?? '')
      .trim()
      .toUpperCase();
    return currency || null;
  }

  private extractWebhookTransactionId(
    gateway: string,
    payload: Record<string, any>,
  ) {
    if (gateway === 'PAYSTACK') {
      const value = payload?.data?.id ?? payload?.data?.transaction_id;
      return value != null ? String(value).trim() || null : null;
    }

    if (gateway === 'FLUTTERWAVE') {
      const value = payload?.data?.id ?? payload?.id;
      return value != null ? String(value).trim() || null : null;
    }

    return null;
  }

  private extractWebhookChannel(payload: Record<string, any>) {
    const value = payload?.data?.channel ?? payload?.channel;
    return value != null ? String(value).trim().toUpperCase() || null : null;
  }

  private extractWebhookEvent(gateway: string, payload: Record<string, any>) {
    return (
      String(
        gateway === 'PAYSTACK'
          ? (payload?.event ?? payload?.data?.status ?? '')
          : (payload?.event ?? payload?.type ?? payload?.data?.status ?? ''),
      ).trim() || null
    );
  }

  private webhookAmountsMatch(
    attemptAmount: number,
    attemptCurrency: string,
    payloadAmount: number | null,
    payloadCurrency: string | null,
  ) {
    if (!Number.isFinite(attemptAmount) || attemptAmount <= 0) {
      return false;
    }

    const expectedCurrency = String(attemptCurrency || '')
      .trim()
      .toUpperCase();
    const actualCurrency = String(payloadCurrency ?? '')
      .trim()
      .toUpperCase();

    if (
      !expectedCurrency ||
      !actualCurrency ||
      actualCurrency !== expectedCurrency
    ) {
      return false;
    }

    if (
      payloadAmount == null ||
      !Number.isFinite(payloadAmount) ||
      payloadAmount <= 0
    ) {
      return false;
    }

    return minorUnitsEqual(attemptAmount, payloadAmount, expectedCurrency);
  }

  private getHeader(
    headers: Record<string, string | string[] | undefined>,
    key: string,
  ) {
    const value =
      headers[key] ?? headers[key.toLowerCase()] ?? headers[key.toUpperCase()];
    if (Array.isArray(value)) {
      return value[0] ?? null;
    }
    return typeof value === 'string' ? value : null;
  }

  private safeCompare(left: string, right: string) {
    const leftBuffer = Buffer.from(String(left).trim());
    const rightBuffer = Buffer.from(String(right).trim());
    if (leftBuffer.length !== rightBuffer.length) {
      return false;
    }
    return timingSafeEqual(leftBuffer, rightBuffer);
  }

  private computeWebhookEventKey(
    gateway: string,
    payload: Record<string, any>,
    reference: string,
  ) {
    const event = this.extractWebhookEvent(gateway, payload);
    const transactionId = this.extractWebhookTransactionId(gateway, payload);
    const isPaystackDispute =
      gateway === 'PAYSTACK' &&
      String(event || '')
        .trim()
        .toLowerCase()
        .startsWith('charge.dispute.');
    if (isPaystackDispute) {
      const disputeParts = [
        gateway,
        event,
        reference,
        payload?.data?.id,
        payload?.data?.status,
        payload?.data?.resolution,
        payload?.data?.updated_at ??
          payload?.data?.updatedAt ??
          payload?.data?.created_at ??
          payload?.created_at,
      ]
        .map((value) => String(value ?? '').trim())
        .filter(Boolean);
      return disputeParts.length > 0 ? disputeParts.join(':') : null;
    }
    const paidAt =
      payload?.data?.paid_at ??
      payload?.data?.created_at ??
      payload?.created_at ??
      payload?.data?.log?.time_spent;
    const parts = [gateway, event, reference, transactionId, paidAt]
      .map((value) => String(value ?? '').trim())
      .filter(Boolean);
    return parts.length > 0 ? parts.join(':') : null;
  }

  private async markProviderEventProcessed(providerEventKey: string) {
    await this.prisma.paymentEvent.updateMany({
      where: { providerEventKey },
      data: { processedAt: new Date(), leaseExpiresAt: null, nextAttemptAt: null },
    });
  }

  private async recordWebhookIngressRejection(params: {
    provider: string;
    rejectionReason:
      | 'INVALID_SIGNATURE'
      | 'UNKNOWN_REFERENCE'
      | 'MALFORMED_PAYLOAD'
      | 'AMOUNT_CURRENCY_MISMATCH'
      | 'UNSUPPORTED_EVENT'
      | 'PROVIDER_EVIDENCE_DISCREPANCY';
    payloadSnapshot: unknown;
    context: WebhookContext;
    correlationId: string;
    reference?: string | null;
    paymentAttemptId?: string | null;
    providerEventType?: string | null;
    providerEventKey?: string | null;
  }): Promise<void> {
    this.emitReliabilityAlert(`PAYMENT_WEBHOOK_${params.rejectionReason}`, {
      provider: params.provider,
      rejectionReason: params.rejectionReason,
      reference: params.reference ?? null,
      paymentAttemptId: params.paymentAttemptId ?? null,
      providerEventType: params.providerEventType ?? null,
      providerEventKey: params.providerEventKey ?? null,
      correlationId: params.correlationId,
      remoteAddress: params.context.remoteAddress ?? null,
    });

    const auditModel = (this.prisma as any).webhookIngressAudit;
    if (!auditModel?.create) {
      this.emitReliabilityAlert('PAYMENT_WEBHOOK_AUDIT_MODEL_UNAVAILABLE', {
        provider: params.provider,
        rejectionReason: params.rejectionReason,
        reference: params.reference ?? null,
        correlationId: params.correlationId,
      });
      throw new InternalServerErrorException(
        'Webhook audit persistence is unavailable for payment webhook handling.',
      );
    }

    try {
      await auditModel.create({
        data: {
          domain: 'PAYMENT',
          provider: params.provider,
          rejectionReason: params.rejectionReason,
          correlationId: params.correlationId,
          paymentAttemptId: params.paymentAttemptId ?? null,
          reference: params.reference ?? null,
          providerEventType: params.providerEventType ?? null,
          providerEventKey: params.providerEventKey ?? null,
          remoteAddress: params.context.remoteAddress ?? null,
          headersSnapshot: this.buildWebhookHeadersSnapshot(
            params.context.headers,
          ),
          payloadSnapshot: this.sanitizeWebhookPayloadSnapshot(
            params.payloadSnapshot,
          ) as Prisma.InputJsonValue,
          receivedAt: new Date(),
        },
      });
    } catch (error) {
      this.emitReliabilityAlert('PAYMENT_WEBHOOK_AUDIT_PERSIST_FAILED', {
        provider: params.provider,
        rejectionReason: params.rejectionReason,
        reference: params.reference ?? null,
        correlationId: params.correlationId,
        providerEventType: params.providerEventType ?? null,
        providerEventKey: params.providerEventKey ?? null,
        error: this.extractErrorMessage(error),
      });
      throw new InternalServerErrorException(
        `Failed to persist webhook ingress rejection audit for ${params.provider}.`,
      );
    }
  }

  private async recordWebhookRetryAttempt(params: {
    paymentAttemptId: string;
    reference: string;
    providerEventKey: string;
    correlationId: string;
    source: WebhookProcessSource;
    queueAttempt: number | null;
    queueJobId: string | null;
    error: unknown;
  }): Promise<void> {
    const now = new Date();
    const reason = this.extractErrorMessage(params.error);

    try {
      await this.prisma.$transaction(async (tx) => {
        const current = await tx.paymentAttempt.findUnique({
          where: { id: params.paymentAttemptId },
          select: {
            id: true,
            webhookFirstRetriedAt: true,
          },
        });
        if (!current) {
          throw new NotFoundException(
            `Payment attempt ${params.paymentAttemptId} not found while recording retry metadata.`,
          );
        }

        await tx.paymentAttempt.update({
          where: { id: params.paymentAttemptId },
          data: {
            webhookRetryCount: {
              increment: 1,
            },
            webhookFirstRetriedAt: current.webhookFirstRetriedAt ?? now,
            webhookLastRetriedAt: now,
            webhookLastRetryReason: reason,
          },
        });

        const retryPayload = {
          reference: params.reference,
          providerEventKey: params.providerEventKey,
          source: params.source,
          queueAttempt: params.queueAttempt,
          queueJobId: params.queueJobId,
          reason,
          recordedAt: now.toISOString(),
        };

        await tx.paymentAttemptRetryHistory.create({
          data: {
            paymentAttemptId: params.paymentAttemptId,
            providerEventKey: params.providerEventKey,
            source: params.source,
            queueAttempt: params.queueAttempt,
            queueJobId: params.queueJobId,
            errorReason: reason,
            payload: retryPayload as Prisma.InputJsonValue,
            correlationId: params.correlationId,
            occurredAt: now,
          },
        });

        await tx.paymentEvent.create({
          data: {
            paymentAttemptId: params.paymentAttemptId,
            type: 'WEBHOOK_RETRY',
            source: 'webhook-retry',
            correlationId: params.correlationId,
            processedAt: now,
            payload: retryPayload,
          },
        });
      });
    } catch (error) {
      this.emitReliabilityAlert('PAYMENT_WEBHOOK_RETRY_PERSIST_FAILED', {
        reference: params.reference,
        providerEventKey: params.providerEventKey,
        correlationId: params.correlationId,
        source: params.source,
        error: this.extractErrorMessage(error),
      });
      throw new InternalServerErrorException(
        `Failed to persist webhook retry metadata for ${params.reference}.`,
      );
    }
  }

  private async recordWebhookProcessingFailure(params: {
    paymentAttemptId: string;
    gateway: string;
    reference: string;
    providerEventKey: string;
    providerEventType: string | null;
    payload: Record<string, any>;
    correlationId: string;
    source: WebhookProcessSource;
    queueAttempt: number | null;
    queueJobId: string | null;
    error: unknown;
  }): Promise<void> {
    const now = new Date();
    const errorMessage = this.extractErrorMessage(params.error);

    this.logger.error(
      `Webhook processing failure for ${params.gateway} ${params.reference}: ${errorMessage}`,
    );
    this.emitReliabilityAlert('PAYMENT_WEBHOOK_PROCESSING_FAILED', {
      gateway: params.gateway,
      reference: params.reference,
      paymentAttemptId: params.paymentAttemptId,
      providerEventKey: params.providerEventKey,
      providerEventType: params.providerEventType,
      correlationId: params.correlationId,
      source: params.source,
      queueAttempt: params.queueAttempt,
      queueJobId: params.queueJobId,
      error: errorMessage,
    });

    try {
      await this.prisma.paymentEvent.create({
        data: {
          paymentAttemptId: params.paymentAttemptId,
          type: 'WEBHOOK_PROCESS_FAILED',
          source: 'webhook-processor',
          correlationId: params.correlationId,
          providerEventType: params.providerEventType,
          providerEventReceivedAt: now,
          payload: {
            gateway: params.gateway,
            reference: params.reference,
            providerEventKey: params.providerEventKey,
            source: params.source,
            queueAttempt: params.queueAttempt,
            queueJobId: params.queueJobId,
            correlationId: params.correlationId,
            failedAt: now.toISOString(),
            error: errorMessage,
            providerPayload: this.sanitizeWebhookPayloadSnapshot(
              params.payload,
            ) as Prisma.InputJsonValue,
          } as Prisma.InputJsonValue,
        },
      });
    } catch (persistError) {
      this.emitReliabilityAlert(
        'PAYMENT_WEBHOOK_FAILURE_EVENT_PERSIST_FAILED',
        {
          gateway: params.gateway,
          reference: params.reference,
          providerEventKey: params.providerEventKey,
          correlationId: params.correlationId,
          error: this.extractErrorMessage(persistError),
        },
      );
      throw new InternalServerErrorException(
        `Failed to persist webhook processing failure event for ${params.reference}.`,
      );
    }
  }

  private buildWebhookHeadersSnapshot(
    headers: Record<string, string | string[] | undefined>,
  ): Record<string, string | string[]> {
    const snapshot: Record<string, string | string[]> = {};
    for (const [key, value] of Object.entries(headers ?? {})) {
      if (value == null) {
        continue;
      }

      const normalizedKey = key.toLowerCase();
      if (this.isSensitiveWebhookHeaderKey(normalizedKey)) {
        snapshot[normalizedKey] = '[REDACTED]';
        continue;
      }

      if (Array.isArray(value)) {
        snapshot[normalizedKey] = value
          .map((entry) => String(entry ?? '').trim())
          .filter(Boolean);
        continue;
      }

      const normalized = String(value).trim();
      if (normalized) {
        snapshot[normalizedKey] = normalized;
      }
    }

    return snapshot;
  }

  private isSensitiveWebhookHeaderKey(key: string): boolean {
    return /(authorization|cookie|signature|secret|token|verif-hash|api-key|apikey|key)$/i.test(
      key,
    );
  }

  private sanitizeWebhookPayloadSnapshot(value: unknown): unknown {
    if (value == null) {
      return null;
    }

    if (Array.isArray(value)) {
      return value.map((entry) => this.sanitizeWebhookPayloadSnapshot(entry));
    }

    if (typeof value !== 'object') {
      return value;
    }

    const sanitized: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(
      value as Record<string, unknown>,
    )) {
      if (this.isSensitiveWebhookPayloadKey(key)) {
        sanitized[key] = '[REDACTED]';
        continue;
      }
      sanitized[key] = this.sanitizeWebhookPayloadSnapshot(entry);
    }
    return sanitized;
  }

  private isSensitiveWebhookPayloadKey(key: string): boolean {
    return /^(authorization|authorization_code|authorizationcode|signature|secret|token|access_code|accesscode|card|customer|metadata|account_number|accountnumber|bank_account|bankaccount|email|phone|mobile)$/i.test(
      key,
    );
  }

  private async parseJsonResponse(response: Response) {
    try {
      return (await response.json()) as Record<string, any>;
    } catch {
      return null;
    }
  }

  private getRequiredEnv(name: string) {
    const value = String(process.env[name] ?? '').trim();
    if (!value) {
      throw new BadRequestException(
        `${name} is required for live payment processing`,
      );
    }
    return value;
  }

  private resolvePaystackSecret() {
    return resolvePaystackSecretFromEnv();
  }

  private getRequiredPaystackSecret(contextLabel: string) {
    const secret = this.resolvePaystackSecret();
    if (!secret) {
      throw new BadRequestException(
        `Paystack secret is required for ${contextLabel}. Configure one of: ${describePaystackSecretEnvKeys()}`,
      );
    }
    return secret;
  }

  private isPaystackCustomCardEntryEnabled(): boolean {
    return process.env.PAYSTACK_CUSTOM_CARD_ENTRY_ENABLED === 'true';
  }

  private resolvePaystackCardholderNameMatchMode(): PaystackCardholderNameMatchMode {
    const configured = String(
      process.env.PAYSTACK_CARDHOLDER_NAME_MATCH_MODE ?? '',
    )
      .trim()
      .toLowerCase();

    if (
      configured === 'strict' ||
      configured === 'soft' ||
      configured === 'off'
    ) {
      return configured;
    }

    const envMarker = String(
      process.env.APP_ENV ??
        process.env.DEPLOY_ENV ??
        process.env.NODE_ENV ??
        '',
    )
      .trim()
      .toLowerCase();

    return ['development', 'dev', 'test', 'qa', 'uat', 'local'].includes(
      envMarker,
    )
      ? 'soft'
      : 'strict';
  }

  private sanitizePaymentDataForStorage(
    paymentMethod: PaymentMethod,
    paymentData: Record<string, any>,
  ): Record<string, any> {
    const next = paymentRequestSnapshot(paymentMethod, paymentData);
    if (paymentMethod !== PaymentMethod.PAYSTACK) return next;

    if (this.hasRawPaystackCardDetails(paymentData)) {
      const draft = this.getNormalizedPaystackCardDraft(paymentData);
      next.newCardDraft = {
        cardHolderName: draft.cardHolderName,
        expiry: `${draft.expiryMonth}/${draft.expiryYear}`,
        last4: draft.last4,
        maskedCardNumber: draft.maskedCardNumber,
      };
    } else {
      const storedDraft = this.asObject(paymentData.newCardDraft);
      const storedLast4 = this.normalizeCardLast4(storedDraft.last4);
      if (!storedLast4) {
        next.newCardDraft = null;
      } else {
        next.newCardDraft = {
          cardHolderName:
            this.normalizeCardText(storedDraft.cardHolderName) ?? '',
          expiry: this.normalizeCardText(storedDraft.expiry) ?? '',
          last4: storedLast4,
          maskedCardNumber: `******${storedLast4}`,
        };
      }
    }

    next.saveNewCard = paymentData.channel === 'CARD' && paymentData.saveNewCard === true && paymentData.saveNewCardConsent === true && paymentData.useSavedCard !== true;
    next.saveNewCardConsent = next.saveNewCard;
    return next;
  }

  private normalizeNameTokens(value: string): string[] {
    return String(value ?? '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/gi, ' ')
      .split(' ')
      .map((token) => token.trim())
      .filter(Boolean)
      .sort();
  }

  private namesMatch(left: string, right: string): boolean {
    const leftTokens = this.normalizeNameTokens(left);
    const rightTokens = this.normalizeNameTokens(right);
    if (leftTokens.length === 0 || rightTokens.length === 0) {
      return true;
    }
    if (leftTokens.length !== rightTokens.length) {
      return false;
    }
    return leftTokens.every((token, index) => token === rightTokens[index]);
  }

  private namesSoftMatch(left: string, right: string): boolean {
    const leftTokens = this.normalizeNameTokens(left);
    const rightTokens = this.normalizeNameTokens(right);
    if (leftTokens.length === 0 || rightTokens.length === 0) {
      return true;
    }

    const rightTokenSet = new Set(rightTokens);
    return leftTokens.some((token) => rightTokenSet.has(token));
  }

  private isLuhnValid(value: string): boolean {
    const digits = String(value ?? '').replace(/\D/g, '');
    if (digits.length < 12) {
      return false;
    }

    let sum = 0;
    let shouldDouble = false;
    for (let index = digits.length - 1; index >= 0; index -= 1) {
      let digit = Number(digits[index]);
      if (shouldDouble) {
        digit *= 2;
        if (digit > 9) {
          digit -= 9;
        }
      }
      sum += digit;
      shouldDouble = !shouldDouble;
    }

    return sum % 10 === 0;
  }

  private getNormalizedPaystackCardDraft(paymentData: Record<string, any>) {
    const draft = this.asObject(paymentData.newCardDraft) ?? {};
    const cardNumber = String(draft.cardNumber ?? paymentData.cardNumber ?? '')
      .replace(/\D/g, '')
      .trim();
    const cvv = String(draft.cvv ?? paymentData.cvv ?? '')
      .replace(/\D/g, '')
      .trim();
    const expiry = String(draft.expiry ?? paymentData.expiry ?? '').trim();
    const expiryMatch = expiry.match(/^(\d{2})\/(\d{2})$/);
    const expiryMonth = expiryMatch?.[1] ?? '';
    const expiryYear = expiryMatch?.[2] ?? '';
    const last4 = cardNumber.length >= 4 ? cardNumber.slice(-4) : '';
    const maskedCardNumber =
      cardNumber.length >= 4
        ? `${'*'.repeat(Math.max(cardNumber.length - 4, 6))}${last4}`
        : '';

    return {
      cardHolderName: String(
        draft.cardHolderName ?? paymentData.cardHolderName ?? '',
      ).trim(),
      cardNumber,
      cvv,
      expiry,
      expiryMonth,
      expiryYear,
      last4,
      maskedCardNumber,
    };
  }

  private validatePaystackCardDraft(paymentData: Record<string, any>) {
    const draft = this.getNormalizedPaystackCardDraft(paymentData);

    if (!draft.cardHolderName) {
      throw new BadRequestException('Card holder name is required');
    }

    if (
      draft.cardNumber.length < 12 ||
      draft.cardNumber.length > 19 ||
      !this.isLuhnValid(draft.cardNumber)
    ) {
      throw new BadRequestException('Enter a valid card number');
    }

    if (!draft.expiryMonth || !draft.expiryYear) {
      throw new BadRequestException('Expiry must be in MM/YY format');
    }

    const expiryMonth = Number(draft.expiryMonth);
    const expiryYear = Number(draft.expiryYear);
    if (expiryMonth < 1 || expiryMonth > 12) {
      throw new BadRequestException('Enter a valid expiry month');
    }

    const expiryDate = new Date(
      2000 + expiryYear,
      expiryMonth,
      0,
      23,
      59,
      59,
      999,
    );
    if (
      Number.isNaN(expiryDate.getTime()) ||
      expiryDate.getTime() < Date.now()
    ) {
      throw new BadRequestException('Card expiry date has passed');
    }

    if (draft.cvv.length < 3 || draft.cvv.length > 4) {
      throw new BadRequestException('CVV must be 3 or 4 digits');
    }

    const cardholderMode = this.resolvePaystackCardholderNameMatchMode();
    if (cardholderMode === 'strict' || cardholderMode === 'soft') {
      const billingAddress = this.asObject(paymentData.billingAddress);
      const billingName =
        `${String(billingAddress?.firstName ?? '').trim()} ${String(
          billingAddress?.lastName ?? '',
        ).trim()}`.trim();

      if (billingName) {
        const nameMatches =
          cardholderMode === 'strict'
            ? this.namesMatch(draft.cardHolderName, billingName)
            : this.namesSoftMatch(draft.cardHolderName, billingName);

        if (!nameMatches) {
          throw new BadRequestException(
            cardholderMode === 'strict'
              ? 'Card holder name must match the billing name for this order'
              : 'Card holder name must closely match the billing name for this order',
          );
        }
      }
    }
  }

  private async resolveSavedPaystackAuthorization(
    buyerId: string,
    savedCardId: string,
  ): Promise<{
    authorizationCode: string;
    authorizationEmail: string | null;
  }> {
    const normalizedSavedCardId =
      this.normalizeSavedCardIdentifier(savedCardId);
    if (!normalizedSavedCardId) {
      throw new BadRequestException(
        'Select a valid saved card before continuing',
      );
    }

    const savedPaymentMethodModel = this.getSavedPaymentMethodModel();
    const savedMethod = savedPaymentMethodModel
      ? await savedPaymentMethodModel.findFirst({
          where: {
            id: normalizedSavedCardId,
            buyerId,
            provider: 'PAYSTACK',
            paymentMethod: PaymentMethod.PAYSTACK,
            status: 'ACTIVE',
          },
          select: {
            id: true,
            paystackMerchantId: true, paystackEnvironment: true,
            providerAuthorizationCodeEncrypted: true,
            providerAuthorizationMeta: true,
            sourcePaymentAttemptId: true,
          },
        })
      : null;
    if (!savedMethod) {
      throw new BadRequestException(
        'The selected saved card is no longer available',
      );
    }

    assertActivePaystackOrigin(savedMethod);
    const authorizationCode = this.decryptSavedPaymentMethodAuthorizationCode(
      savedMethod.providerAuthorizationCodeEncrypted,
    );
    if (!authorizationCode) {
      throw new BadRequestException(
        'This saved card can no longer be used. Remove it and add a new reusable card.',
      );
    }

    const meta = this.asObject(savedMethod.providerAuthorizationMeta);
    if (meta.reusable === false) {
      throw new BadRequestException(
        'This saved card is not reusable. Pay with a new card and ARU will save it for next time.',
      );
    }

    await savedPaymentMethodModel.update({
      where: { id: savedMethod.id },
      data: { lastUsedAt: new Date() },
    });

    return {
      authorizationCode,
      authorizationEmail:
        this.normalizeCardText(meta.authorizationEmail) ??
        (await this.resolveAttemptPayerEmail(
          savedMethod.sourcePaymentAttemptId,
          buyerId,
        )),
    };
  }

  private async resolveAttemptPayerEmail(
    attemptId: string | null | undefined,
    buyerId: string,
  ): Promise<string | null> {
    const normalizedAttemptId = String(attemptId ?? '').trim();
    if (normalizedAttemptId) {
      const attempt = await this.prisma.paymentAttempt.findFirst({
        where: { id: normalizedAttemptId, buyerId },
        select: { requestSnapshot: true },
      });
      const snapshotEmail = this.normalizeCardText(
        this.asObject(attempt?.requestSnapshot)?.email,
      );
      if (snapshotEmail) {
        return snapshotEmail;
      }
    }

    return this.resolveBuyerAccountEmail(buyerId);
  }

  private async resolveBuyerAccountEmail(
    buyerId: string,
  ): Promise<string | null> {
    const normalizedBuyerId = String(buyerId ?? '').trim();
    if (!normalizedBuyerId) {
      return null;
    }
    const buyer = await this.prisma.user.findUnique({
      where: { id: normalizedBuyerId },
      select: { email: true },
    });
    return this.normalizeCardText(buyer?.email);
  }

  private hasRawPaystackCardDetails(paymentData: Record<string, any>) {
    const sensitiveFields = [
      'cardNumber',
      'cvv',
      'expiry',
      'cardHolderName',
      'pin',
      'otp',
      'phoneOtp',
      'pan',
      'cvc',
    ];
    const draft = this.asObject(paymentData.newCardDraft);

    return sensitiveFields.some((field) =>
      this.hasMeaningfulCardDetailValue(draft[field] ?? paymentData[field]),
    );
  }

  private hasMeaningfulCardDetailValue(value: unknown) {
    if (typeof value === 'string') {
      return value.trim().length > 0;
    }

    return typeof value === 'number';
  }

  private normalizeCardText(value: unknown): string | null {
    const normalized = String(value ?? '').trim();
    return normalized.length > 0 ? normalized : null;
  }

  private normalizeCardLast4(value: unknown): string | null {
    const digits = String(value ?? '').replace(/\D/g, '');
    if (digits.length < 4) {
      return null;
    }
    return digits.slice(-4);
  }

  private extractPaystackAuthorizationSnapshot(
    raw: unknown,
  ): PaystackAuthorizationSnapshot | null {
    const authorization = this.asObject(raw);
    if (!authorization) {
      return null;
    }

    const last4 = this.normalizeCardLast4(
      authorization.last4 ?? authorization.last_4 ?? authorization.lastDigits,
    );
    if (!last4) {
      return null;
    }

    return {
      brand: this.normalizeCardText(
        authorization.brand ??
          authorization.card_type ??
          authorization.cardType,
      ),
      bank: this.normalizeCardText(authorization.bank),
      last4,
      expMonth: this.normalizeCardText(
        authorization.exp_month ?? authorization.expMonth,
      ),
      expYear: this.normalizeCardText(
        authorization.exp_year ?? authorization.expYear,
      ),
      reusable: authorization.reusable === true,
      signature: this.normalizeCardText(authorization.signature),
      channel: this.normalizeCardText(authorization.channel),
      authorizationCode: this.normalizeCardText(
        authorization.authorization_code ?? authorization.authorizationCode,
      ),
    };
  }

  private toStoredCardSummary(
    authorization: PaystackAuthorizationSnapshot | null,
  ) {
    return authorization
      ? {
          brand: authorization.brand,
          bank: authorization.bank,
          last4: authorization.last4,
          expMonth: authorization.expMonth,
          expYear: authorization.expYear,
          reusable: authorization.reusable,
        }
      : null;
  }

  private async paystackEvidenceExpectation(
    attempt: NonNullable<PaymentAttemptRecord>,
  ) {
    const request = this.asObject(attempt.requestSnapshot);
    const savedMethodId = String(attempt.savedPaymentMethodId ?? '').trim();
    const savedMethod =
      savedMethodId && typeof this.prisma.savedPaymentMethod?.findUnique === 'function'
        ? await this.prisma.savedPaymentMethod.findUnique({
            where: { id: savedMethodId },
            select: { providerAuthorizationSignature: true },
          })
        : null;
    const usesSavedCard = Boolean(savedMethodId || request.useSavedCard);
    return {
      reference: attempt.reference,
      currency: String(attempt.currency || '').trim().toUpperCase(),
      amount: attempt.amount ?? 0,
      environment: attempt.paystackEnvironment,
      authorizationSignature: savedMethod?.providerAuthorizationSignature ?? null,
      customerEmail: usesSavedCard ? null : this.normalizeCardText(request.email),
      customerFeePolicy: attempt.subjectType === PaymentSubjectType.UNIFIED_CHECKOUT && attempt.provider === 'PAYSTACK'
        ? request.customerFeePolicy ?? null : null,
    };
  }

  private async verifyPaystackAttempt(
    attempt: NonNullable<PaymentAttemptRecord>,
  ): Promise<{
    status: PaymentAttemptStatus;
    evidence: PaystackEvidenceVerdict;
    rawStatus: string;
    reference: string;
    transactionId: string | null;
    amount: number | null;
    currency: string | null;
    channel: string | null;
    paidAt: string | null;
    message: string | null;
    authorization: PaystackAuthorizationSnapshot | null;
    feesMinor: number | null;
    legacyCustomerFeeCandidate?: ProviderCustomerFeeProof;
  }> {
    const secret = originatingPaystackSecret(attempt.paystackMerchantId, attempt.paystackEnvironment);
    const response = await fetch(
      `${this.paystackVerificationBaseUrl.replace(/\/$/, '')}/transaction/verify/${encodeURIComponent(attempt.reference)}`,
      {
        headers: {
          Authorization: `Bearer ${secret}`,
          Accept: 'application/json',
        },
        signal: AbortSignal.timeout(PAYSTACK_VERIFY_TIMEOUT_MS),
      },
    );

    const payload = await this.parseJsonResponse(response);
    if (isPaystackTransactionNotFound(response.status, payload)) {
      throw new PaystackTransactionNotFoundError();
    }
    if (!response.ok || payload?.status === false || !payload?.data) {
      throw new ServiceUnavailableException(
        'Payment provider verification is temporarily unavailable',
      );
    }

    const evidence = classifyPaystackTransaction(
      payload.data,
      await this.paystackEvidenceExpectation(attempt),
    );
    const currency = evidence.currency;
    let amount: number | null = null;
    if (evidence.amountMinor !== null && currency) {
      try {
        amount = this.roundMoney(
          providerMinorToMajorDecimal(evidence.amountMinor, currency).toNumber(),
        );
      } catch {
        amount = null;
      }
    }
    const legacyCustomerFeeCandidate = evidence.outcome === 'DISCREPANCY' && evidence.reasons.length === 1 && evidence.reasons[0] === 'OVERPAID' && evidence.expectedMinor !== null
      ? provePaystackCustomerFee({ policy: PAYSTACK_LOCAL_CUSTOMER_FEE_POLICY, currency: evidence.currency, expectedNetMinor: evidence.expectedMinor, evidence: payload.data })
      : undefined;
    const authorization =
      evidence.outcome === 'CONFIRMED'
        ? this.extractPaystackAuthorizationSnapshot(payload?.data?.authorization)
        : null;

    return {
      status: evidenceAttemptStatus(evidence.outcome),
      evidence,
      rawStatus: evidence.rawStatus ?? '',
      reference: evidence.reference ?? attempt.reference,
      transactionId: evidence.transactionId,
      amount,
      currency,
      channel:
        payload.data.channel != null
          ? String(payload.data.channel).trim().toUpperCase() || null
          : null,
      paidAt:
        payload.data.paid_at != null
          ? String(payload.data.paid_at).trim() || null
          : null,
      message:
        payload?.data?.gateway_response != null
          ? String(payload.data.gateway_response)
          : payload?.data?.message != null
            ? String(payload.data.message)
            : payload?.message != null
              ? String(payload.message)
              : null,
      authorization,
      feesMinor:
        evidence.outcome === 'CONFIRMED' ? paystackFeesMinor(payload.data) : null,
      legacyCustomerFeeCandidate,
    };
  }

  private resolveShippingCostForState(state: string): number {
    const normalizedState = normalizeCheckoutShippingState(state);
    if (!normalizedState) {
      return CHECKOUT_DEFAULT_SHIPPING_RATE;
    }

    return (
      CHECKOUT_SHIPPING_RATES[normalizedState] ?? CHECKOUT_DEFAULT_SHIPPING_RATE
    );
  }

  private buildPaymentReturnPath(reference: string, gateway: string) {
    const safeGateway = String(gateway || 'PAYSTACK').trim() || 'PAYSTACK';
    return `/bag/payment-return?reference=${encodeURIComponent(reference)}&gateway=${encodeURIComponent(safeGateway)}`;
  }

  private assertUnifiedStandardLineMeasurementSnapshots(
    lines: UnifiedCheckoutStandardLineDraft[],
  ): void {
    for (const line of lines) {
      const requiredMeasurementKeys = this.normalizeRequiredMeasurementKeys(
        line.requiredMeasurementKeys,
      );
      if (requiredMeasurementKeys.length === 0) {
        continue;
      }

      const sizeFitData = this.asObject(line.sizeFitData);
      const measurements = this.asObject(sizeFitData.measurements);
      const snapshot = this.asObject(sizeFitData.measurementSnapshot);
      const snapshotKeys = this.normalizeRequiredMeasurementKeys(
        snapshot.requiredMeasurementKeys,
      );
      const missingMeasurementKeys = requiredMeasurementKeys.filter((key) => {
        const raw = measurements[key];
        const rawRecord = this.asObject(raw);
        const value = Object.keys(rawRecord).length > 0 ? rawRecord.value : raw;
        const numeric = Number(value);
        return (
          !snapshotKeys.includes(key) ||
          !Number.isFinite(numeric) ||
          numeric <= 0
        );
      });

      if (missingMeasurementKeys.length > 0) {
        throw new BadRequestException(
          `Required measurement snapshot is missing for ${line.productName}: ${missingMeasurementKeys.join(', ')}`,
        );
      }
    }
  }

  private async loadUnifiedStandardLineDrafts(
    userId: string,
    reservedAdjustments?: {
      byVariantId: Map<string, number>;
      byProductSize: Map<string, number>;
      byProductId: Map<string, number>;
    } | null,
    db: Pick<Prisma.TransactionClient, 'cartItem'> = this.prisma,
    exactCartItemId?: string,
  ): Promise<UnifiedCheckoutStandardLineDraft[]> {
    const cartItems = await db.cartItem.findMany({
      where: { userId, ...(exactCartItemId ? { id: exactCartItemId } : {}) },
      include: {
        product: {
          select: {
            id: true,
            brandId: true,
            name: true,
            thumbnail: true,
            currency: true,
            price: true,
            salePrice: true,
            saleStartAt: true,
            saleEndAt: true,
            isActive: true,
            deletedAt: true,
            standardCheckoutEnabled: true,
            sizes: true,
            colors: true,
            totalStock: true,
            sizeStock: true,
            trackInventory: true,
            allowBackorders: true,
            sizingMode: true,
            customMeasurementKeys: true,
            ...CHECKOUT_OFFER_SELECT,
            brand: {
              select: {
                ownerId: true,
                isStoreOpen: true,
                verificationStatus: true,
                owner: { select: OWNER_STANDING_SELECT },
              },
            },
            variants: {
              select: {
                id: true,
                size: true,
                color: true,
                price: true,
                stock: true,
              },
            },
          },
        },
      },
      orderBy: { createdAt: 'asc' },
    });

    if (cartItems.length === 0) {
      return [];
    }

    const selfOwned = cartItems.find(
      (item) => item.product?.brand?.ownerId === userId,
    );
    if (selfOwned) {
      throw new BadRequestException(
        'You cannot place orders on your own products',
      );
    }

    return cartItems.map((item) => {
      const product = item.product;
      if (!product || !product.isActive || product.deletedAt) {
        throw new BadRequestException(
          'One or more cart products are no longer available',
        );
      }
      if (product.standardCheckoutEnabled === false) {
        throw new BadRequestException(
          `Product is not available for checkout: ${product.name}`,
        );
      }
      if (!product.brand?.isStoreOpen) {
        throw new BadRequestException(
          `Store is closed for product: ${product.name}`,
        );
      }
      if (ownerRestrictsDelegates(product.brand?.owner)) {
        throw new BadRequestException(
          `Store is closed for product: ${product.name}`,
        );
      }
      if (!isOfferedForCheckout(product)) {
        throw new BadRequestException(
          `Product is no longer available: ${product.name}`,
        );
      }
      if (!isBrandStoreVerified(product.brand?.verificationStatus)) {
        throw new BadRequestException(BRAND_ORDER_VERIFICATION_MESSAGE);
      }

      const variants = Array.isArray(product.variants) ? product.variants : [];
      const hasVariantSizes = variants.some((variant) => Boolean(variant.size));
      const hasVariantColors = variants.some((variant) =>
        Boolean(variant.color),
      );

      if ((hasVariantSizes || product.sizes.length > 0) && !item.selectedSize) {
        throw new BadRequestException(
          `Please select a size for ${product.name}`,
        );
      }
      if (
        item.selectedSize &&
        product.sizes.length > 0 &&
        !product.sizes.includes(item.selectedSize)
      ) {
        throw new BadRequestException(
          `Invalid size selected for ${product.name}`,
        );
      }

      if (
        (hasVariantColors || product.colors.length > 0) &&
        !item.selectedColor
      ) {
        throw new BadRequestException(
          `Please select a color for ${product.name}`,
        );
      }
      if (
        item.selectedColor &&
        product.colors.length > 0 &&
        !product.colors.includes(item.selectedColor)
      ) {
        throw new BadRequestException(
          `Invalid color selected for ${product.name}`,
        );
      }

      const selectedVariant =
        variants.length > 0
          ? variants.find(
              (variant) =>
                (variant.size || null) === (item.selectedSize || null) &&
                (variant.color || null) === (item.selectedColor || null),
            )
          : null;

      if (variants.length > 0 && !selectedVariant) {
        throw new BadRequestException(
          `Selected variant is not available for ${product.name}`,
        );
      }

      const quantity = requireCartQuantity(item.quantity);

      const baseUnitPrice = selectedVariant?.price
        ? Number(selectedVariant.price)
        : Number(product.price);
      const onSale = this.isProductOnSale(product);
      const unitPrice = selectedVariant?.price
        ? baseUnitPrice
        : onSale && product.salePrice
          ? Number(product.salePrice)
          : baseUnitPrice;

      if (!Number.isFinite(unitPrice) || unitPrice < 0) {
        throw new BadRequestException(
          `Invalid pricing detected for ${product.name}`,
        );
      }

      const reserveInventory =
        Boolean(product.trackInventory) && !product.allowBackorders;
      if (reserveInventory) {
        if (selectedVariant) {
          const heldByCurrentSession =
            reservedAdjustments?.byVariantId.get(selectedVariant.id) ?? 0;
          if (Number(selectedVariant.stock ?? 0) + heldByCurrentSession < quantity) {
            throw new BadRequestException(
              `Insufficient stock for ${product.name} (${item.selectedSize || ''} ${item.selectedColor || ''})`,
            );
          }
        } else {
          const sizeStock = this.parseSizeStock(product.sizeStock);
          if (
            item.selectedSize &&
            sizeStock &&
            sizeStock[item.selectedSize] !== undefined
          ) {
            const heldByCurrentSession =
              reservedAdjustments?.byProductSize.get(
                `${product.id}:${item.selectedSize}`,
              ) ?? 0;
            if (
              Number(sizeStock[item.selectedSize] ?? 0) + heldByCurrentSession <
              quantity
            ) {
              throw new BadRequestException(
                `Only ${sizeStock[item.selectedSize] || 0} left for ${product.name} (${item.selectedSize})`,
              );
            }
          } else {
            const heldByCurrentSession =
              reservedAdjustments?.byProductId.get(product.id) ?? 0;
            if (
              Number(product.totalStock ?? 0) + heldByCurrentSession <
              quantity
            ) {
              throw new BadRequestException(
                `Only ${product.totalStock} left for ${product.name}`,
              );
            }
          }
        }
      }

      const sizingMode = this.normalizeSizingModeValue(
        item.sizingMode ?? product.sizingMode ?? null,
      );
      const requiredMeasurementKeys = this.normalizeRequiredMeasurementKeys(
        item.requiredMeasurementKeys,
      );
      const sizeFitData = this.asObject(item.sizeFitData);
      const sizeRecommendationSnapshot = this.asObject(
        item.sizeRecommendationSnapshot,
      );

      return {
        cartItemId: item.id,
        brandId: product.brandId,
        productId: product.id,
        productName: product.name,
        thumbnail: product.thumbnail ?? null,
        quantity,
        selectedSize: item.selectedSize ?? null,
        selectedColor: item.selectedColor ?? null,
        currency: String(product.currency || 'NGN')
          .trim()
          .toUpperCase(),
        unitPrice: this.roundMoney(unitPrice),
        lineTotal: commerceAmount(new Prisma.Decimal(unitPrice).times(quantity)),
        sizingMode,
        requiredMeasurementKeys,
        sizeFitData: Object.keys(sizeFitData).length > 0 ? sizeFitData : null,
        sizeRecommendationSnapshot:
          Object.keys(sizeRecommendationSnapshot).length > 0
            ? sizeRecommendationSnapshot
            : null,
        sourceSection: resolveDiscoveryAttribution(item).sourceSection,
        variantId: selectedVariant?.id ?? null,
        reserveInventory,
        sourceProduct: {
          id: product.id,
          trackInventory: Boolean(product.trackInventory),
          allowBackorders: Boolean(product.allowBackorders),
          totalStock: Number(product.totalStock ?? 0),
          sizeStock: this.parseSizeStock(product.sizeStock),
          sizes: Array.isArray(product.sizes) ? product.sizes : [],
          colors: Array.isArray(product.colors) ? product.colors : [],
        },
      };
    });
  }

  private async loadUnifiedCustomLineDrafts(userId: string, db: Prisma.TransactionClient | PrismaService = this.prisma): Promise<{
    lines: UnifiedCheckoutCustomLineDraft[];
    blocked: UnifiedCheckoutBlockedCustomLine[];
  }> {
    const sessions = await db.customOrderCheckoutSession.findMany({
      where: {
        buyerId: userId,
        customOrderId: null,
        // Both sides must belong to the authenticated buyer, including legacy
        // or inconsistent session rows. Never enrich another buyer's intent.
        checkoutIntent: { buyerId: userId },
      },
      include: {
        checkoutIntent: {
          select: {
            id: true,
            configurationId: true,
            configurationVersionId: true,
            queueDisclosureVersion: true,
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
        lines: [],
        blocked: [],
      };
    }

    const configurationIds = Array.from(
      new Set(
        sessions.map((session) => session.checkoutIntent.configurationId),
      ),
    );
    const configurations = await db.customOrderConfiguration.findMany({
      where: {
        id: {
          in: configurationIds,
        },
      },
      select: {
        id: true,
        brandId: true,
        sourceType: true,
        sourceId: true,
        title: true,
        brand: {
          select: {
            name: true,
            policy: { select: { shippingRules: true } },
          },
        },
      },
    });
    const configurationById = new Map(
      configurations.map((configuration) => [configuration.id, configuration]),
    );

    const now = Date.now();
    const lines: UnifiedCheckoutCustomLineDraft[] = [];
    const blocked: UnifiedCheckoutBlockedCustomLine[] = [];

    for (const session of sessions) {
      const configuration = configurationById.get(
        session.checkoutIntent.configurationId,
      );
      if (!configuration) {
        blocked.push({
          type: 'CUSTOM_ORDER',
          sessionId: session.id,
          checkoutIntentId: session.checkoutIntent.id,
          sourceTitle: 'Custom order item',
          reason: 'CONFIGURATION_NOT_FOUND',
        });
        continue;
      }

      const sourceTitle = String(configuration.title || 'Custom order item');
      if (session.checkoutIntent.consumedAt) {
        blocked.push({
          type: 'CUSTOM_ORDER',
          sessionId: session.id,
          checkoutIntentId: session.checkoutIntent.id,
          sourceTitle,
          reason: 'INTENT_ALREADY_CONSUMED',
        });
        continue;
      }

      if (session.checkoutIntent.expiresAt.getTime() <= now) {
        blocked.push({
          type: 'CUSTOM_ORDER',
          sessionId: session.id,
          checkoutIntentId: session.checkoutIntent.id,
          sourceTitle,
          reason: 'PRICE_LOCK_EXPIRED',
        });
        continue;
      }

      const requestSnapshot = this.asObject(
        session.checkoutIntent.requestSnapshotJson,
      );
      const capabilityError = storeCustomOrderCapabilityError(configuration.brand?.policy?.shippingRules, requestSnapshot.rushSelected === true);
      if (capabilityError) {
        blocked.push({ type: 'CUSTOM_ORDER', sessionId: session.id, checkoutIntentId: session.checkoutIntent.id, sourceTitle, reason: capabilityError.code });
        continue;
      }
      const chartLock = this.asObject(requestSnapshot.chartLock);
      const quoteStatus = String(chartLock.quoteStatus || '')
        .trim()
        .toUpperCase();
      if (quoteStatus === 'MANUAL_QUOTE_REQUIRED') {
        blocked.push({
          type: 'CUSTOM_ORDER',
          sessionId: session.id,
          checkoutIntentId: session.checkoutIntent.id,
          sourceTitle,
          reason: 'MANUAL_QUOTE_REQUIRED',
        });
        continue;
      }

      const summary = this.asObject(
        session.checkoutIntent.buyerPriceSummaryJson,
      );
      const grandTotal = this.roundMoney(Number(summary.grandTotal ?? 0));
      if (!Number.isFinite(grandTotal) || grandTotal <= 0) {
        blocked.push({
          type: 'CUSTOM_ORDER',
          sessionId: session.id,
          checkoutIntentId: session.checkoutIntent.id,
          sourceTitle,
          reason: 'INVALID_PRICE_LOCK',
        });
        continue;
      }

      const lineCurrency = String(session.checkoutIntent.currency || 'NGN').trim().toUpperCase();
      const jumpFee = Number(summary.queueJumpFee ?? 0);
      let disclosure: CustomQueueDisclosureLine | undefined;
      try {
        disclosure = Number.isFinite(jumpFee) && jumpFee >= 0 && configuration.brandId
        ? { lineId: session.id, intentId: session.checkoutIntent.id, brandId: configuration.brandId,
            brandName: configuration.brand?.name ?? null, currency: lineCurrency,
            lineTotalMinor: Number(toExactMinorUnits(grandTotal, lineCurrency)),
            jumpFeeMinor: Number(toExactMinorUnits(jumpFee, lineCurrency, { allowZero: true })),
            prioritySelected: requestSnapshot.queueJumpSelected === true,
            intentExpiresAt: session.checkoutIntent.expiresAt,
            intentDigest: createHash('sha256').update(this.stableJsonSerialize({
              configurationId: session.checkoutIntent.configurationId,
              configurationVersionId: session.checkoutIntent.configurationVersionId,
              request: requestSnapshot, price: summary,
            })).digest('hex') } : undefined;
      } catch { disclosure = undefined; }
      lines.push({
        sessionId: session.id,
        checkoutIntentId: session.checkoutIntent.id,
        brandId: configuration.brandId,
        disclosure,
        queueDisclosureVersion: resolveStoredQueueDisclosureVersion(session.queueDisclosureVersion, session.checkoutIntent.queueDisclosureVersion),
        sourceTitle,
        sourceType: configuration.sourceType,
        sourceId: configuration.sourceId,
        sourcePrimaryMediaUrl: null,
        sourceBrandName: configuration.brand?.name ?? null,
        currency: String(session.checkoutIntent.currency || 'NGN')
          .trim()
          .toUpperCase(),
        lineTotal: grandTotal,
        unitPrice: grandTotal,
      });
    }

    return {
      lines,
      blocked,
    };
  }

  private async buildCurrentCustomQueueDisclosure(
    db: Prisma.TransactionClient | PrismaService,
    userId: string,
    lines: UnifiedCheckoutCustomLineDraft[],
    currency: string,
    total: number,
    now: Date,
    expiresAt: Date,
    contextDigest: string | null,
  ): Promise<QueueDisclosureOffer | null> {
    const paymentPolicyVersion = this.legalService?.getDocument?.(LegalDocumentKey.PAYMENT_POLICY)?.version;
    if (!contextDigest || !this.customOrderQueue || !paymentPolicyVersion || lines.some(line => !line.disclosure || (line.queueDisclosureVersion != null && line.queueDisclosureVersion!==CUSTOM_QUEUE_DISCLOSURE_VERSION))) return null;
    return buildQueueDisclosureOffer(db, this.customOrderQueue, {
      buyerId: userId, lines: lines.map(line => line.disclosure!), currency,
      totalMinor: Number(toExactMinorUnits(total, currency)), paymentPolicyVersion, contextDigest, now, expiresAt,
    });
  }

  private queueDisclosureRequiredForLines(lines: UnifiedCheckoutCustomLineDraft[]) {
    return lines.length > 0 && (customQueueDisclosureRequired() || lines.some(line => line.queueDisclosureVersion != null));
  }

  // Admitted attempts keep original immutable acceptance; never consume a second
  // nonce or replace an active checkout on the strength of a different quote.
  private assertExistingQueueDisclosure(summaryJson: unknown, dto: InitializeUnifiedCheckoutDto) {
    const saved = this.asObject(summaryJson);
    const acceptance = dto.customQueueDisclosureAcceptance;
    if (!saved.customQueueDisclosureQuoteId && !acceptance) return;
    if (!acceptance || acceptance.accepted !== true ||
      saved.customQueueDisclosureQuoteId !== acceptance.quoteId ||
      saved.customQueueDisclosureVersion !== acceptance.version ||
      saved.customQueueDisclosureDigest !== acceptance.digest) throw queueDisclosureRequote();
  }

  private async preflightCustomQueueDisclosure(
    dto: InitializeUnifiedCheckoutDto,
    userId: string,
    customLines: UnifiedCheckoutCustomLineDraft[],
    currency: string,
    total: number,
    contextDigest: string | null,
  ) {
    if (!customLines.length) {
      if (dto.customQueueDisclosureAcceptance) throw queueDisclosureRequote();
      return null;
    }
    if (!this.queueDisclosureRequiredForLines(customLines) && !dto.customQueueDisclosureAcceptance) return null;
    if (!dto.customQueueDisclosureAcceptance) throw queueDisclosureRequote();
    const now = new Date();
    const offer = await this.buildCurrentCustomQueueDisclosure(this.prisma, userId, customLines,
      currency,total,now,new Date(now.getTime()+UNIFIED_QUOTE_TTL_MS),contextDigest);
    await assertQueueDisclosure(this.prisma, offer, dto.customQueueDisclosureAcceptance, now);
    return requireQueueDisclosureOffer(offer);
  }

  private async lockAndValidateCustomQueueDisclosure(
    tx: Prisma.TransactionClient, dto: InitializeUnifiedCheckoutDto, userId: string,
    expectedLines: UnifiedCheckoutCustomLineDraft[], currency: string, total: number,
    contextDigest: string | null,
    checkoutContext?: {standardLineDrafts:UnifiedCheckoutStandardLineDraft[];shippingAddress:Record<string,any>;
      shippingState:string;discountAmount:number;shippingCost:number;deliveryQuoteId:string|null},
  ) {
    if (!expectedLines.length) {
      if (dto.customQueueDisclosureAcceptance) throw queueDisclosureRequote();
      return null;
    }
    const acceptance = dto.customQueueDisclosureAcceptance;
    // Order brand locks before intent locks, matching paid settlement. Legacy
    // attempts need the intent lock too so a concurrent modern quote cannot
    // mark an intent between validation and attempt admission.
    const brandIds = [...new Set(expectedLines.map(line => line.brandId))].sort();
    if (acceptance) {
      if (!this.customOrderQueue || expectedLines.some(line => !line.disclosure)) throw queueDisclosureRequote();
      for (const brandId of brandIds) await this.customOrderQueue.lockBrand(tx, brandId);
    }
    await this.lockDisclosureIntents(tx, userId, expectedLines);
    const fresh = (await this.loadUnifiedCustomLineDrafts(userId, tx)).lines;
    this.assertSameDisclosureLines(expectedLines,fresh);
    if (!acceptance) {
      if (this.queueDisclosureRequiredForLines(fresh)) throw queueDisclosureRequote();
      return null;
    }
    await tx.$queryRaw(Prisma.sql`SELECT id FROM "CustomQueueDisclosureQuote"
      WHERE id=${acceptance.quoteId}::uuid AND "buyerId"=${userId}::uuid FOR UPDATE`);
    const now = new Date();
    if (!checkoutContext || !contextDigest) throw queueDisclosureRequote();
    // Re-read the authoritative standard bag after product/variant locks.
    // Cart rows bound to the exact actor are locked so a same-value swap is
    // not accepted between verification and admission.
    if (checkoutContext.standardLineDrafts.length) {
      const ids=checkoutContext.standardLineDrafts.map(line=>line.cartItemId).sort();
      const cartRows=await tx.$queryRaw<Array<{id:string}>>(Prisma.sql`SELECT "_id" AS id FROM "CartItem"
        WHERE "userId"=${userId}::uuid AND "_id" IN (${Prisma.join(ids.map(id=>Prisma.sql`${id}::uuid`))})
        ORDER BY "_id" FOR UPDATE`);
      if(cartRows.length!==ids.length || cartRows.some((row,i)=>row.id!==ids[i])) throw queueDisclosureRequote();
    }
    const freshStandard = await this.loadUnifiedStandardLineDrafts(userId,null,tx);
    const freshContext = this.customQueueContextDigest(freshStandard,checkoutContext.shippingAddress,checkoutContext.shippingState,currency,
      checkoutContext.shippingCost,checkoutContext.discountAmount,total,checkoutContext.deliveryQuoteId);
    if (freshContext !== contextDigest) throw queueDisclosureRequote();
    const offer = await this.buildCurrentCustomQueueDisclosure(tx, userId, fresh, currency,total,
      now,new Date(now.getTime()+UNIFIED_QUOTE_TTL_MS),freshContext);
    await assertQueueDisclosure(tx, offer, acceptance, now);
    return requireQueueDisclosureOffer(offer);
  }

  private async lockDisclosureIntents(
    tx: Prisma.TransactionClient, userId: string, lines: UnifiedCheckoutCustomLineDraft[],
  ) {
    const ids = [...new Set(lines.map(line => line.checkoutIntentId))].sort();
    if (!ids.length || ids.length !== lines.length) throw queueDisclosureRequote();
    const locked = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`SELECT id FROM "CustomOrderCheckoutIntent"
      WHERE "buyerId"=${userId}::uuid AND id IN (${Prisma.join(ids.map(id=>Prisma.sql`${id}::uuid`))})
      ORDER BY id FOR UPDATE`);
    if (locked.length !== ids.length || locked.some((row,i)=>row.id!==ids[i])) throw queueDisclosureRequote();
    const sessions = [...new Set(lines.map(line=>line.sessionId))].sort();
    if (sessions.length !== lines.length) throw queueDisclosureRequote();
    const lockedSessions = await tx.$queryRaw<Array<{id:string;checkoutIntentId:string}>>(Prisma.sql`SELECT id,"checkoutIntentId" FROM "CustomOrderCheckoutSession"
      WHERE "buyerId"=${userId}::uuid AND "customOrderId" IS NULL AND id IN (${Prisma.join(sessions.map(id=>Prisma.sql`${id}::uuid`))})
      ORDER BY id FOR UPDATE`);
    const expected = new Map(lines.map(line=>[line.sessionId,line.checkoutIntentId]));
    if (lockedSessions.length!==sessions.length || lockedSessions.some(row=>expected.get(row.id)!==row.checkoutIntentId))
      throw queueDisclosureRequote();
  }

  private assertSameDisclosureLines(expected: UnifiedCheckoutCustomLineDraft[], fresh: UnifiedCheckoutCustomLineDraft[]) {
    const material = (lines: UnifiedCheckoutCustomLineDraft[]) => lines.map(line => ({
      sessionId:line.sessionId, intentId:line.checkoutIntentId,brandId:line.brandId,
      currency:line.currency,lineTotal:line.lineTotal,digest:line.disclosure?.intentDigest ?? null,
    })).sort((a,b)=>a.intentId.localeCompare(b.intentId));
    if (JSON.stringify(material(expected)) !== JSON.stringify(material(fresh))) throw queueDisclosureRequote();
  }

  private customQueueContextDigest(
    standard: UnifiedCheckoutStandardLineDraft[], rawDestination: unknown, shippingState: string,
    currency: string, shippingCost: number, discount: number, total: number, deliveryQuoteId: string | null,
  ): string | null {
    const raw=this.asObject(rawDestination);
    const clean=(value: unknown) => typeof value==='string' ? value.normalize('NFKC').trim().replace(/\s+/g,' ').toLowerCase() : '';
    const destination={street:clean(raw.street),apartment:clean(raw.apartment),city:clean(raw.city),
      state:clean(raw.state),postalCode:clean(raw.postalCode),country:clean(raw.country)};
    if (!destination.street || !destination.city || !destination.state || !destination.country ||
      destination.state!==clean(shippingState) || deliveryQuoteId) return null;
    const standardLines=standard.map(line=>({
      cartItemId:line.cartItemId,productId:line.productId,brandId:line.brandId,variantId:line.variantId,
      quantity:line.quantity,selectedSize:line.selectedSize,selectedColor:line.selectedColor,
      currency:line.currency,unitPriceMinor:Number(toExactMinorUnits(line.unitPrice,line.currency,{allowZero:true})),
      lineTotalMinor:Number(toExactMinorUnits(line.lineTotal,line.currency,{allowZero:true})),
      sizingMode:line.sizingMode,requiredMeasurementKeys:[...line.requiredMeasurementKeys].sort(),
      sizeFitData:line.sizeFitData,sizeRecommendationSnapshot:line.sizeRecommendationSnapshot,
    })).sort((left,right)=>left.cartItemId.localeCompare(right.cartItemId));
    return createHash('sha256').update(this.stableJsonSerialize({
      destination,standardLines,currency,shippingCostMinor:Number(toExactMinorUnits(shippingCost,currency,{allowZero:true})),
      discountMinor:Number(toExactMinorUnits(discount,currency,{allowZero:true})),
      totalMinor:Number(toExactMinorUnits(total,currency)),deliveryQuoteId,
    })).digest('hex');
  }

  private async quoteCurrentCustomDisclosure(
    buyerId: string, expected: UnifiedCheckoutCustomLineDraft[], currency: string,
    total: number, quotedAt: Date, expiresAt: Date, requestedModern: boolean, contextDigest: string | null,
  ) {
    // Mark exact actor-owned selected intents in the same transaction as
    // issuing a modern quote (including an explicit unavailable response).
    return this.prisma.$transaction(async tx => {
      await this.lockDisclosureIntents(tx,buyerId,expected);
      const fresh = (await this.loadUnifiedCustomLineDrafts(buyerId,tx)).lines;
      this.assertSameDisclosureLines(expected,fresh);
      if (!requestedModern && !this.queueDisclosureRequiredForLines(fresh)) return undefined;
      if (fresh.some(line=>line.queueDisclosureVersion != null && line.queueDisclosureVersion!==CUSTOM_QUEUE_DISCLOSURE_VERSION))
        return unavailableQueueDisclosure();
      await tx.customOrderCheckoutIntent.updateMany({
        where:{id:{in:fresh.map(line=>line.checkoutIntentId)},buyerId,queueDisclosureVersion:null},
        data:{queueDisclosureVersion:CUSTOM_QUEUE_DISCLOSURE_VERSION},
      });
      await tx.customOrderCheckoutSession.updateMany({
        where:{id:{in:fresh.map(line=>line.sessionId)},buyerId,queueDisclosureVersion:null},
        data:{queueDisclosureVersion:CUSTOM_QUEUE_DISCLOSURE_VERSION},
      });
      let offer: QueueDisclosureOffer | null = null;
      // Capability persists even if capacity cannot currently be quoted.
      // A failed database write is not swallowed as a legacy quote.
      try { offer=await this.buildCurrentCustomQueueDisclosure(tx,buyerId,fresh,currency,total,quotedAt,expiresAt,contextDigest); }
      catch { return unavailableQueueDisclosure(); }
      return offer ? issueQueueDisclosure(tx,offer,quotedAt) : unavailableQueueDisclosure();
    });
  }

  private normalizeSizingModeValue(value: unknown): SizingMode {
    const normalized = String(value ?? '')
      .trim()
      .toUpperCase();
    if (
      normalized === 'RTW' ||
      normalized === 'CUSTOM' ||
      normalized === 'RTW_PLUS_CUSTOM' ||
      normalized === 'RTW_PLUS_FITTINGS'
    ) {
      return normalized as SizingMode;
    }
    return SizingMode.NONE;
  }

  private normalizeRequiredMeasurementKeys(raw: unknown): string[] {
    if (!Array.isArray(raw)) {
      return [];
    }
    return Array.from(
      new Set(
        raw
          .map((entry) => String(entry ?? '').trim())
          .filter((entry) => entry.length > 0),
      ),
    );
  }

  private parseSizeStock(value: unknown): Record<string, number> | null {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return null;
    }

    const parsed: Record<string, number> = {};
    for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
      const numeric = Number(raw);
      if (Number.isFinite(numeric)) {
        parsed[key] = numeric;
      }
    }

    return Object.keys(parsed).length > 0 ? parsed : null;
  }

  private isProductOnSale(
    product: ProductPriceInput,
    now = new Date(),
  ): boolean {
    return resolveProductPrice(product, now)?.isOnSale ?? false;
  }

  private buildUnifiedSummaryFromSession(checkoutSession: {
    id: string;
    currency: string;
    customerName: string | null;
    shippingAddressJson: unknown;
    summaryJson: unknown;
    lines?: Array<{
      quantity: number;
      unitPrice: Prisma.Decimal;
      itemSnapshotJson: unknown;
    }>;
  }): UnifiedCheckoutFinalizeResult['summary'] {
    const summarySnapshot = this.asObject(checkoutSession.summaryJson);
    const shippingSnapshot = this.asObject(checkoutSession.shippingAddressJson);

    const itemsFromSnapshot = Array.isArray(summarySnapshot.items)
      ? summarySnapshot.items
          .map((entry) => {
            const item = this.asObject(entry);
            const name = String(item.name ?? '').trim();
            const quantity = Number(item.quantity ?? 0);
            const price = Number(item.price ?? 0);
            if (
              !name ||
              !Number.isFinite(quantity) ||
              quantity <= 0 ||
              !Number.isFinite(price)
            ) {
              return null;
            }
            return {
              name,
              quantity,
              price,
            };
          })
          .filter(
            (
              entry,
            ): entry is { name: string; quantity: number; price: number } =>
              Boolean(entry),
          )
      : [];

    const fallbackItems = Array.isArray(checkoutSession.lines)
      ? checkoutSession.lines.map((line) => {
          const snapshot = this.asObject(line.itemSnapshotJson);
          return {
            name: String(snapshot.name ?? snapshot.sourceTitle ?? 'Item'),
            quantity: Number(line.quantity ?? 1),
            price: Number(line.unitPrice ?? 0),
          };
        })
      : [];

    const items =
      itemsFromSnapshot.length > 0 ? itemsFromSnapshot : fallbackItems;
    const subtotal = this.roundMoney(
      Number(
        summarySnapshot.subtotal ??
          items.reduce(
            (sum, item) =>
              sum + Number(item.price ?? 0) * Number(item.quantity ?? 1),
            0,
          ),
      ),
    );
    const shippingCost = this.roundMoney(
      Number(summarySnapshot.shippingCost ?? 0),
    );
    const discount = this.roundMoney(Number(summarySnapshot.discount ?? 0));
    const grandTotal = this.roundMoney(
      Number(summarySnapshot.grandTotal ?? subtotal + shippingCost - discount),
    );

    return {
      currency: checkoutSession.currency,
      items,
      subtotal,
      shippingCost,
      discount,
      grandTotal,
      shippingName: String(
        summarySnapshot.shippingName ?? checkoutSession.customerName ?? '',
      ),
      shippingCity: String(
        summarySnapshot.shippingCity ?? shippingSnapshot.city ?? '',
      ),
      shippingState: String(
        summarySnapshot.shippingState ?? shippingSnapshot.state ?? '',
      ),
    };
  }

  private async reserveUnifiedStandardLineInventory(
    tx: Prisma.TransactionClient,
    checkoutSessionId: string,
    checkoutSessionLineId: string,
    line: UnifiedCheckoutStandardLineDraft,
    expiresAt: Date,
    inventory?: Map<string, LockedCheckoutProduct>,
  ): Promise<void> {
    if (!line.reserveInventory) {
      return;
    }

    if (!inventory) await tx.$queryRaw`SELECT "_id" FROM "Product" WHERE "_id" = ${line.productId}::uuid FOR UPDATE`;
    const lockedProduct = inventory ? inventory.get(line.productId) : await tx.product.findUnique({
      where: { id: line.productId },
      select: {
        id: true,
        name: true,
        totalStock: true,
        sizeStock: true,
        trackInventory: true,
        allowBackorders: true,
      },
    });

    if (!lockedProduct) {
      throw new BadRequestException(
        `Product is no longer available: ${line.productName}`,
      );
    }

    if (!lockedProduct.trackInventory || lockedProduct.allowBackorders) {
      return;
    }

    const nextSizeStock = this.parseSizeStock(lockedProduct.sizeStock);

    if (line.variantId) {
      if (!inventory) await tx.$queryRaw`SELECT "_id" FROM "ProductVariant" WHERE "_id" = ${line.variantId}::uuid FOR UPDATE`;
      const updatedVariant = await tx.productVariant.updateMany({
        where: {
          id: line.variantId,
          productId: line.productId,
          stock: { gte: line.quantity },
        },
        data: {
          stock: {
            decrement: line.quantity,
          },
        },
      });

      if (updatedVariant.count === 0) {
        throw new BadRequestException(
          `Insufficient stock for ${line.productName} (${line.selectedSize || ''} ${line.selectedColor || ''})`,
        );
      }

      if (
        line.selectedSize &&
        nextSizeStock &&
        nextSizeStock[line.selectedSize] !== undefined
      ) {
        const available = Number(nextSizeStock[line.selectedSize] ?? 0);
        if (available < line.quantity) {
          throw new BadRequestException(
            `Only ${available} left for ${line.productName} (${line.selectedSize})`,
          );
        }
        nextSizeStock[line.selectedSize] = available - line.quantity;
      }

      if (Number(lockedProduct.totalStock ?? 0) < line.quantity) {
        throw new BadRequestException(
          `Only ${lockedProduct.totalStock} left for ${line.productName}`,
        );
      }

      await tx.product.update({
        where: { id: line.productId },
        data: {
          totalStock: {
            decrement: line.quantity,
          },
          ...(nextSizeStock ? { sizeStock: nextSizeStock } : {}),
        },
      });

      if (inventory) {
        lockedProduct.totalStock -= line.quantity;
        if (nextSizeStock) lockedProduct.sizeStock = nextSizeStock;
      }
      await tx.inventoryReservation.create({
        data: {
          checkoutSessionId,
          checkoutSessionLineId,
          productId: line.productId,
          productVariantId: line.variantId,
          quantity: line.quantity,
          reservedSize: line.selectedSize,
          reservedColor: line.selectedColor,
          status: InventoryReservationStatus.RESERVED,
          expiresAt,
        },
      });
      return;
    }

    if (
      line.selectedSize &&
      nextSizeStock &&
      nextSizeStock[line.selectedSize] !== undefined
    ) {
      const available = Number(nextSizeStock[line.selectedSize] ?? 0);
      if (available < line.quantity) {
        throw new BadRequestException(
          `Only ${available} left for ${line.productName} (${line.selectedSize})`,
        );
      }
      nextSizeStock[line.selectedSize] = available - line.quantity;
    }

    if (Number(lockedProduct.totalStock ?? 0) < line.quantity) {
      throw new BadRequestException(
        `Only ${lockedProduct.totalStock} left for ${line.productName}`,
      );
    }

    await tx.product.update({
      where: { id: line.productId },
      data: {
        totalStock: {
          decrement: line.quantity,
        },
        ...(nextSizeStock ? { sizeStock: nextSizeStock } : {}),
      },
    });

    if (inventory) {
      lockedProduct.totalStock -= line.quantity;
      if (nextSizeStock) lockedProduct.sizeStock = nextSizeStock;
    }
    await tx.inventoryReservation.create({
      data: {
        checkoutSessionId,
        checkoutSessionLineId,
        productId: line.productId,
        quantity: line.quantity,
        reservedSize: line.selectedSize,
        reservedColor: line.selectedColor,
        status: InventoryReservationStatus.RESERVED,
        expiresAt,
      },
    });
  }

  private async releaseUnifiedCheckoutAttempt(
    reference: string,
    userId: string,
    options?: { reason?: string },
  ): Promise<void> {
    const reason =
      String(options?.reason ?? 'ATTEMPT_FAILED').trim() || 'ATTEMPT_FAILED';
    const now = new Date();

    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "reference" FROM "PaymentAttempt" WHERE "reference" = ${reference} FOR UPDATE`;
      const attempt = await tx.paymentAttempt.findUnique({
        where: { reference },
      });

      if (
        !attempt ||
        attempt.subjectType !== PaymentSubjectType.UNIFIED_CHECKOUT ||
        !attempt.checkoutSessionId
      ) {
        return;
      }

      if (attempt.buyerId && userId && attempt.buyerId !== userId) {
        throw new NotFoundException('Payment attempt not found');
      }

      await tx.$queryRaw`SELECT "id" FROM "CheckoutSession" WHERE "id" = ${attempt.checkoutSessionId}::uuid FOR UPDATE`;
      const checkoutSession = await tx.checkoutSession.findUnique({
        where: { id: attempt.checkoutSessionId },
        include: {
          lines: {
            select: {
              id: true,
              lineType: true,
              status: true,
              checkoutIntentId: true,
            },
          },
          inventoryReservations: {
            where: {
              status: InventoryReservationStatus.RESERVED,
            },
            select: {
              id: true,
              productId: true,
              productVariantId: true,
              quantity: true,
              reservedSize: true,
            },
          },
        },
      });

      if (
        !checkoutSession ||
        checkoutSession.status === CheckoutSessionStatus.COMPLETED
      ) {
        return;
      }

      await releaseCheckoutReservations(
        tx, checkoutSession.inventoryReservations, now, reason,
        value => this.parseSizeStock(value),
      );

      const standardLineIdsToCancel = checkoutSession.lines
        .filter(
          (line) => line.lineType === CheckoutSessionLineType.STANDARD_ITEM,
        )
        .map((line) => line.id);
      if (standardLineIdsToCancel.length > 0) {
        await tx.checkoutSessionLine.updateMany({
          where: {
            id: {
              in: standardLineIdsToCancel,
            },
          },
          data: {
            status: CheckoutSessionLineStatus.CANCELLED,
          },
        });
      }

      const customLineIdsToCancel = checkoutSession.lines
        .filter(
          (line) => line.lineType === CheckoutSessionLineType.CUSTOM_ORDER,
        )
        .map((line) => line.id);
      if (customLineIdsToCancel.length > 0) {
        await tx.checkoutSessionLine.updateMany({
          where: {
            id: {
              in: customLineIdsToCancel,
            },
          },
          data: {
            status: CheckoutSessionLineStatus.CANCELLED,
          },
        });
      }

      const customCheckoutIntentIds = Array.from(
        new Set(
          checkoutSession.lines
            .map((line) => String(line.checkoutIntentId ?? '').trim())
            .filter(Boolean),
        ),
      );
      if (customCheckoutIntentIds.length > 0) {
        await tx.customOrderCheckoutSession.updateMany({
          where: {
            checkoutIntentId: {
              in: customCheckoutIntentIds,
            },
            customOrderId: null,
          },
          data: {
            status: CustomOrderCheckoutStatus.ABANDONED,
            abandonedAt: now,
            lastAttemptId: attempt.id,
            lastAttemptReference: attempt.reference,
            lastAttemptStatus: attempt.status,
          },
        });

        await tx.paymentAttemptCheckoutIntentLink.updateMany({
          where: {
            paymentAttemptId: attempt.id,
            checkoutIntentId: {
              in: customCheckoutIntentIds,
            },
            status: {
              not: 'COMMITTED',
            },
          },
          data: {
            status: 'RELEASED',
            finalizedAt: now,
          },
        });
      }

      const failedStatus = reason.includes('EXPIRED')
        ? CheckoutSessionStatus.EXPIRED
        : reason.includes('CANCELLED')
          ? CheckoutSessionStatus.CANCELLED
          : CheckoutSessionStatus.FAILED;

      await tx.checkoutSession.update({
        where: { id: checkoutSession.id },
        data: {
          status: failedStatus,
          failedAt: now,
          failureReason: reason,
        },
      });
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
  }

  private async finalizeUnifiedCheckoutAttempt(
    reference: string,
    userId: string,
  ): Promise<UnifiedCheckoutFinalizeResult | null> {
    let finalized: UnifiedCheckoutFinalizeResult | null;
    try {
      finalized = await this.prisma.$transaction(
        async (tx) => this.finalizeUnifiedCheckoutInTx(tx, reference, userId),
        { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
      );
    } catch (error) {
      await this.recordUnifiedFinalizationFailure(reference, userId, error);
      throw error;
    }

    if (finalized) {
      await this.postUnifiedCheckoutFinalizationSideEffects(
        reference,
        userId,
        finalized,
      );
    }
    return finalized;
  }

  private async finalizeUnifiedCheckoutInTx(
    tx: Prisma.TransactionClient,
    reference: string,
    userId: string,
    recoveryDecisionId?: string,
  ): Promise<UnifiedCheckoutFinalizeResult | null> {
    const now = new Date();
    const attempt = await lockPaymentAttempt(tx, reference);

        if (
          !attempt ||
          attempt.subjectType !== PaymentSubjectType.UNIFIED_CHECKOUT ||
          !attempt.checkoutSessionId
        ) {
          return null;
        }

        if (attempt.buyerId && userId && attempt.buyerId !== userId) {
          throw new NotFoundException('Payment attempt not found');
        }

        if (attempt.status !== 'PAID') {
          return null;
        }

        const checkoutSession = await lockCheckoutSession(tx, attempt.checkoutSessionId);

        if (!checkoutSession) {
          return null;
        }

        if (
          checkoutSession.buyerId &&
          attempt.buyerId &&
          checkoutSession.buyerId !== attempt.buyerId
        ) {
          throw new NotFoundException(
            'Checkout session not found for this payment attempt',
          );
        }

        const summary = this.buildUnifiedSummaryFromSession(checkoutSession);

        const existingOrderIds = Array.from(
          new Set(
            checkoutSession.lines
              .map((line) => String(line.orderId ?? '').trim())
              .filter(Boolean),
          ),
        );
        const existingCustomOrderIds = Array.from(
          new Set(
            checkoutSession.lines
              .map((line) => String(line.customOrderId ?? '').trim())
              .filter(Boolean),
          ),
        );

        if (checkoutSession.status === CheckoutSessionStatus.COMPLETED) {
          const feeProof = this.readVerifiedCustomerFee(attempt);
          if (feeProof) await this.standardOrderFinanceSyncService.issueVerifiedUnifiedBuyerReceipt(tx, {paymentAttemptId:attempt.id, orderIds:existingOrderIds, customOrderIds:existingCustomOrderIds, currency:attempt.currency, settlementCurrency:attempt.settlementCurrency ?? attempt.currency, settlementAmount:Number(attempt.settlementAmount ?? attempt.amount), issuedToName:checkoutSession.customerName ?? null, proof:feeProof});
          return {
            checkoutSessionId: checkoutSession.id,
            orderIds: existingOrderIds,
            customOrderIds: existingCustomOrderIds,
            summary,
          } satisfies UnifiedCheckoutFinalizeResult;
        }

        const standardPendingLines = checkoutSession.lines.filter(
          (line) =>
            line.lineType === CheckoutSessionLineType.STANDARD_ITEM &&
            !line.orderId &&
            line.status !== CheckoutSessionLineStatus.CANCELLED,
        );
        const customPendingLines = checkoutSession.lines.filter(
          (line) =>
            line.lineType === CheckoutSessionLineType.CUSTOM_ORDER &&
            !line.customOrderId &&
            line.status !== CheckoutSessionLineStatus.CANCELLED,
        );

        const customSessionLines = checkoutSession.lines.filter(
          (line) =>
            line.lineType === CheckoutSessionLineType.CUSTOM_ORDER &&
            line.status !== CheckoutSessionLineStatus.CANCELLED,
        );

        for (const line of customSessionLines) {
          const checkoutIntentId = String(line.checkoutIntentId ?? '').trim();
          if (!checkoutIntentId) {
            throw new ConflictException(
              `Unified checkout custom line ${line.id} is missing checkout intent linkage.`,
            );
          }
        }

        let linkedIntentRows =
          await tx.paymentAttemptCheckoutIntentLink.findMany({
            where: {
              paymentAttemptId: attempt.id,
            },
            select: {
              checkoutIntentId: true,
            },
          });

        if (linkedIntentRows.length === 0 && customSessionLines.length > 0) {
          await tx.paymentAttemptCheckoutIntentLink.createMany({
            data: customSessionLines.map((line) => ({
              id: uuidv4(),
              paymentAttemptId: attempt.id,
              checkoutIntentId: String(line.checkoutIntentId ?? '').trim(),
              checkoutSessionId: checkoutSession.id,
              checkoutSessionLineId: line.id,
              status: 'PENDING',
              metadataJson: {
                backfilledBy: 'finalizeUnifiedCheckoutAttempt',
              } as Prisma.InputJsonValue,
            })),
            skipDuplicates: true,
          });

          linkedIntentRows = await tx.paymentAttemptCheckoutIntentLink.findMany(
            {
              where: {
                paymentAttemptId: attempt.id,
              },
              select: {
                checkoutIntentId: true,
              },
            },
          );
        }

        const requiredCustomIntentIds = Array.from(
          new Set(
            linkedIntentRows
              .map((row) => String(row.checkoutIntentId ?? '').trim())
              .filter(Boolean),
          ),
        );

        const sessionCustomIntentIds = Array.from(
          new Set(
            customSessionLines
              .map((line) => String(line.checkoutIntentId ?? '').trim())
              .filter(Boolean),
          ),
        );

        if (sessionCustomIntentIds.length !== customSessionLines.length) {
          throw new ConflictException(
            'Duplicate or missing custom checkout intent linkage detected.',
          );
        }

        for (const sessionIntentId of sessionCustomIntentIds) {
          if (!requiredCustomIntentIds.includes(sessionIntentId)) {
            throw new ConflictException(
              `Custom checkout intent ${sessionIntentId} is not linked to payment attempt ${attempt.reference}.`,
            );
          }
        }

        const existingOrdersForRequiredIntents = requiredCustomIntentIds.length
          ? await tx.customOrder.findMany({
              where: {
                checkoutIntentId: {
                  in: requiredCustomIntentIds,
                },
              },
              select: {
                id: true,
                checkoutIntentId: true,
              },
            })
          : [];
        const existingOrderByIntentId = new Map(
          existingOrdersForRequiredIntents.map((order) => [
            String(order.checkoutIntentId ?? '').trim(),
            order.id,
          ]),
        );

        for (const linkedIntentId of requiredCustomIntentIds) {
          if (sessionCustomIntentIds.includes(linkedIntentId)) {
            continue;
          }

          if (!existingOrderByIntentId.has(linkedIntentId)) {
            throw new ConflictException(
              `Linked checkout intent ${linkedIntentId} is missing from checkout session and has no committed custom order.`,
            );
          }
        }

        const shippingAddress = this.asObject(
          checkoutSession.shippingAddressJson,
        );
        const contactInfo = this.asObject(checkoutSession.contactInfoJson);
        const shippingState = String(shippingAddress.state ?? '').trim();
        const quoteMarker = this.asObject(checkoutSession.summaryJson).standardDeliveryQuoteId;
        const acceptedDeliveryQuoteId = typeof quoteMarker === 'string' ? quoteMarker : null;
        const pilotTerms = await readAcceptedPilotSellerTermsForPlacement(tx,{
          attempt,quoteId:acceptedDeliveryQuoteId,buyerId:checkoutSession.buyerId,checkoutSessionId:checkoutSession.id,
          recoveryDecisionId,lines:checkoutSession.lines.filter(line=>line.lineType===CheckoutSessionLineType.STANDARD_ITEM),
          customLineCount:customSessionLines.length,
        });
        if (!pilotTerms) throw new ConflictException('Accepted seller policy evidence changed. The captured payment requires review.');
        const perBrandShippingCost = acceptedDeliveryQuoteId ? null : this.resolveShippingCostForState(shippingState);
        const acceptedAllocation = acceptedDeliveryQuoteId
          ? await readAcceptedStandardDeliveryAllocation(tx, {
              quoteId: acceptedDeliveryQuoteId, checkoutSessionId: checkoutSession.id, buyerId: checkoutSession.buyerId,
              recoveryDecisionId, paymentAttemptId: attempt.id, currency: checkoutSession.currency,
              shippingMinor: Number(toExactMinorUnits(checkoutSession.shippingCost, checkoutSession.currency, { allowZero: true })),
              sellerIds: checkoutSession.lines.filter(line => line.lineType === CheckoutSessionLineType.STANDARD_ITEM)
                .map(line => String(line.brandId ?? '')),
              customLineCount: customSessionLines.length,
            })
          : null;
        if (acceptedDeliveryQuoteId && (!acceptedAllocation || checkoutSession.currency !== 'NGN')) {
          throw new ConflictException('Accepted delivery evidence is unavailable. The captured payment requires review.');
        }

        const standardLinesByBrand = new Map<
          string,
          typeof standardPendingLines
        >();
        for (const line of standardPendingLines) {
          const brandId = String(line.brandId ?? '').trim();
          if (!brandId) {
            throw new BadRequestException(
              'Standard checkout line is missing brand information',
            );
          }
          if (!line.productId) {
            throw new BadRequestException(
              'Standard checkout line is missing product information',
            );
          }

          const group = standardLinesByBrand.get(brandId) ?? [];
          group.push(line);
          standardLinesByBrand.set(brandId, group);
        }

        const createdOrderIds: string[] = [];
        const cancellationWindowByBrand = new Map(
          (pilotTerms.kind==='ordinary' && standardLinesByBrand.size
            ? await tx.storePolicy.findMany({
                where: { brandId: { in: [...standardLinesByBrand.keys()] } },
                select: { brandId: true, shippingRules: true },
              })
            : []
          ).map((policy) => [
            policy.brandId,
            readCancellationWindow(policy.shippingRules),
          ]),
        );

        for (const [brandId, brandLines] of standardLinesByBrand.entries()) {
          const subtotal = this.roundMoney(
            brandLines.reduce(
              (sum, line) => sum + Number(line.lineTotal ?? 0),
              0,
            ),
          );
          const deliveryPromise = acceptedAllocation?.get(brandId);
          if (acceptedAllocation && !deliveryPromise) throw new ConflictException('Accepted seller delivery allocation is missing.');
          const shippingCost = this.roundMoney(deliveryPromise ? deliveryPromise.rateMinor / 100 : perBrandShippingCost ?? 0);
          const totalAmount = this.roundMoney(subtotal + shippingCost);

          const orderItemsPayload = brandLines.map((line) => {
            const snapshot = this.asObject(line.itemSnapshotJson);
            const sizingMode = this.normalizeSizingModeValue(
              snapshot.sizingMode,
            );
            return {
              productId: line.productId,
              name: String(snapshot.name ?? 'Item'),
              thumbnail: snapshot.thumbnail ? String(snapshot.thumbnail) : null,
              price: this.roundMoney(Number(line.unitPrice ?? 0)),
              quantity: Number(line.quantity ?? 1),
              selectedSize: line.selectedSize ?? null,
              selectedColor: line.selectedColor ?? null,
              sizingMode,
              requiredMeasurementKeys: this.normalizeRequiredMeasurementKeys(
                snapshot.requiredMeasurementKeys,
              ),
              sizeFitSnapshot: this.asObject(snapshot.sizeFitData),
              sizeRecommendationSnapshot: this.asObject(
                line.sizeRecommendationSnapshot ??
                  snapshot.sizeRecommendationSnapshot,
              ),
            };
          });

          const order = await tx.order.create({
            data: {
              id: uuidv4(),
              brandId,
              buyerId: attempt.buyerId,
              customerName:
                String(checkoutSession.customerName ?? '').trim() ||
                String(contactInfo.customerName ?? 'Customer').trim() ||
                'Customer',
              shippingAddress: shippingAddress as Prisma.InputJsonValue,
              contactInfo: contactInfo as Prisma.InputJsonValue,
              items: orderItemsPayload as Prisma.InputJsonValue,
              ...(deliveryPromise ? { deliveryPromise } : {}),
              totalAmount: new Prisma.Decimal(totalAmount.toFixed(2)),
              shippingCost: new Prisma.Decimal(shippingCost.toFixed(2)),
              discountAmount: new Prisma.Decimal('0.00'),
              currency: checkoutSession.currency,
              cancellationWindow: pilotTerms.kind==='pilot' ? pilotTerms.snapshot.cancellationWindow :
                cancellationWindowByBrand.get(brandId) ?? 'none',
              ...(pilotTerms.kind==='pilot' && pilotTerms.snapshot.cancellationWindow==='24h'
                ? {acceptedStandardSellerTerms:pilotTerms.snapshot as Prisma.InputJsonValue} : {}),
              status: 'PENDING',
              paymentStatus: PaymentStatus.PAID,
              paymentMethod: attempt.paymentMethod,
              paymentReference: attempt.reference,
              paymentGateway: attempt.provider,
              unifiedCheckoutSessionId: checkoutSession.id,
              paidAt: attempt.confirmedAt ?? now,
            },
          });

          if (orderItemsPayload.length > 0) {
            const orderItemRows = orderItemsPayload.map((item, index) => ({
              id: uuidv4(),
              orderId: order.id,
              productId: String(item.productId ?? ''),
              brandId,
              buyerId: attempt.buyerId,
              quantity: Number(item.quantity ?? 1),
              currency: checkoutSession.currency,
              unitPrice: new Prisma.Decimal(Number(item.price ?? 0).toFixed(2)),
              totalPrice: new Prisma.Decimal(
                this.roundMoney(
                  Number(item.price ?? 0) * Number(item.quantity ?? 1),
                ).toFixed(2),
              ),
              selectedSize: item.selectedSize,
              selectedColor: item.selectedColor,
              sizingMode: item.sizingMode,
              requiredMeasurementKeys: item.requiredMeasurementKeys,
              sizeFitSnapshot:
                Object.keys(item.sizeFitSnapshot).length > 0
                  ? (item.sizeFitSnapshot as Prisma.InputJsonValue)
                  : null,
              thumbnailAtPurchase: item.thumbnail,
              nameAtPurchase: item.name,
              sourceSection: resolveDiscoveryAttribution(
                this.asObject(brandLines[index].itemSnapshotJson),
              ).sourceSection,
            }));

            await tx.orderItem.createMany({
              data: orderItemRows,
            });

            const recommendationRows = orderItemsPayload
              .map((item, index) =>
                this.buildOrderSizeRecommendationSnapshotRow(
                  orderItemRows[index].id,
                  item.sizeRecommendationSnapshot,
                  item.selectedSize,
                ),
              )
              .filter(
                (
                  row,
                ): row is Prisma.OrderSizeRecommendationSnapshotCreateManyInput =>
                  Boolean(row),
              );

            if (recommendationRows.length > 0) {
              await tx.orderSizeRecommendationSnapshot.createMany({
                data: recommendationRows,
              });
            }
          }

          await tx.checkoutSessionLine.updateMany({
            where: {
              id: {
                in: brandLines.map((line) => line.id),
              },
            },
            data: {
              orderId: order.id,
              status: CheckoutSessionLineStatus.COMMITTED,
            },
          });

          createdOrderIds.push(order.id);
        }

        const customOrderIds: string[] = [];
        const customIntentIds = Array.from(
          new Set(
            customPendingLines
              .map((line) => String(line.checkoutIntentId ?? '').trim())
              .filter(Boolean),
          ),
        );

        const intents = customIntentIds.length
          ? await tx.customOrderCheckoutIntent.findMany({
              where: {
                id: {
                  in: customIntentIds,
                },
              },
            })
          : [];
        const intentById = new Map(
          intents.map((intent) => [intent.id, intent]),
        );

        const configIds = Array.from(
          new Set(intents.map((intent) => intent.configurationId)),
        );
        const configurations = configIds.length
          ? await tx.customOrderConfiguration.findMany({
              where: {
                id: {
                  in: configIds,
                },
              },
              select: {
                id: true,
                brandId: true,
                sourceType: true,
                sourceId: true,
              },
            })
          : [];
        const configurationById = new Map(
          configurations.map((configuration) => [
            configuration.id,
            configuration,
          ]),
        );

        const versionIds = Array.from(
          new Set(intents.map((intent) => intent.configurationVersionId)),
        );
        const versions = versionIds.length
          ? await tx.customOrderConfigurationVersion.findMany({
              where: {
                id: {
                  in: versionIds,
                },
              },
              select: {
                id: true,
                snapshotJson: true,
              },
            })
          : [];
        const versionById = new Map(
          versions.map((version) => [version.id, version]),
        );

        if (customPendingLines.length && !this.customOrderQueue)
          throw new Error('Custom-order queue module is unavailable');
        for (const brandId of [
          ...new Set(
            configurations.map((configuration) => configuration.brandId),
          ),
        ].sort())
          await this.customOrderQueue!.lockBrand(tx, brandId);

        const customOrdersToCreate: Prisma.CustomOrderCreateManyInput[] = [];
        for (const line of customPendingLines) {
          const checkoutIntentId = String(line.checkoutIntentId ?? '').trim();
          if (!checkoutIntentId) {
            throw new ConflictException(`Unified checkout custom line ${line.id} is missing checkout intent linkage.`);
          }
          if (existingOrderByIntentId.has(checkoutIntentId)) continue;
          const intent = intentById.get(checkoutIntentId);
          if (!intent) throw new BadRequestException('Custom checkout intent no longer exists');
          const configuration = configurationById.get(intent.configurationId);
          const version = versionById.get(intent.configurationVersionId);
          if (!configuration || !version) {
            throw new BadRequestException('Custom checkout configuration is no longer available');
          }
          customOrdersToCreate.push(this.buildUnifiedCustomOrderCreateData({
            checkoutSession, line, attempt, intent, configuration,
            versionSnapshot: this.asObject(version.snapshotJson),
            acceptedAt: attempt.confirmedAt ?? now,
          }));
        }
        if (customOrdersToCreate.length) {
          await tx.customOrder.createMany({ data: customOrdersToCreate, skipDuplicates: true });
          const committedOrders = await tx.customOrder.findMany({
            where: { checkoutIntentId: { in: customOrdersToCreate.map((order) => order.checkoutIntentId!) } },
            select: { id: true, checkoutIntentId: true },
          });
          for (const order of committedOrders) {
            existingOrderByIntentId.set(order.checkoutIntentId!, order.id);
          }
        }
        const committedLineIds: string[] = [];
        const committedLineOrderIds: string[] = [];
        const committedIntentIds: string[] = [];
        for (const line of customPendingLines) {
          const checkoutIntentId = String(line.checkoutIntentId ?? '').trim();
          const customOrderId = existingOrderByIntentId.get(checkoutIntentId) ?? null;

          if (!customOrderId) {
            throw new ConflictException(
              `Unable to commit custom order for checkout intent ${checkoutIntentId}.`,
            );
          }

          if (!this.customOrderQueue)
            throw new Error('Custom-order queue module is unavailable');
          await this.customOrderQueue.admitPaid(tx, customOrderId);
          committedLineIds.push(line.id);
          committedLineOrderIds.push(customOrderId);
          committedIntentIds.push(checkoutIntentId);
          customOrderIds.push(customOrderId);
        }
        if (committedLineIds.length) {
          const lineUpdates = await tx.$executeRaw`
            UPDATE "CheckoutSessionLine" AS l
            SET "customOrderId" = v.order_id,
                "status" = ${CheckoutSessionLineStatus.COMMITTED}::"CheckoutSessionLineStatus",
                "updatedAt" = NOW()
            FROM UNNEST(${committedLineIds}::uuid[], ${committedLineOrderIds}::uuid[]) AS v(line_id, order_id)
            WHERE l."id" = v.line_id`;
          if (lineUpdates !== committedLineIds.length)
            throw new ConflictException(
              'Unified checkout custom lines changed while the payment was being finalised.',
            );
          const paidConfirmedAt = attempt.confirmedAt ?? now;
          await tx.$executeRaw`
            UPDATE "CustomOrderCheckoutSession" AS s
            SET "customOrderId" = v.order_id,
                "status" = ${CustomOrderCheckoutStatus.PAID_CONFIRMED}::"CustomOrderCheckoutStatus",
                "paidConfirmedAt" = ${paidConfirmedAt},
                "lastAttemptId" = ${attempt.id}::uuid,
                "lastAttemptReference" = ${attempt.reference},
                "lastAttemptStatus" = ${String(attempt.status)},
                "abandonedAt" = NULL,
                "updatedAt" = NOW()
            FROM UNNEST(${committedIntentIds}::uuid[], ${committedLineOrderIds}::uuid[]) AS v(intent_id, order_id)
            WHERE s."checkoutIntentId" = v.intent_id`;
        }

        await tx.inventoryReservation.updateMany({
          where: {
            checkoutSessionId: checkoutSession.id,
            status: InventoryReservationStatus.RESERVED,
          },
          data: {
            status: InventoryReservationStatus.COMMITTED,
            committedAt: attempt.confirmedAt ?? now,
          },
        });

        if (attempt.buyerId) {
          await consumePaidCartLines(tx, attempt.buyerId, standardPendingLines);
        }

        for (const requiredIntentId of requiredCustomIntentIds) {
          if (!existingOrderByIntentId.has(requiredIntentId)) {
            throw new ConflictException(
              `Required custom checkout intent ${requiredIntentId} has no committed custom order.`,
            );
          }
        }

        if (requiredCustomIntentIds.length > 0) {
          await tx.paymentAttemptCheckoutIntentLink.updateMany({
            where: {
              paymentAttemptId: attempt.id,
              checkoutIntentId: {
                in: requiredCustomIntentIds,
              },
            },
            data: {
              status: 'COMMITTED',
              finalizedAt: now,
            },
          });
        }

        const unresolvedLines = await tx.checkoutSessionLine.findMany({
          where: {
            checkoutSessionId: checkoutSession.id,
            status: {
              not: CheckoutSessionLineStatus.CANCELLED,
            },
            OR: [
              {
                lineType: CheckoutSessionLineType.STANDARD_ITEM,
                orderId: null,
              },
              {
                lineType: CheckoutSessionLineType.CUSTOM_ORDER,
                customOrderId: null,
              },
            ],
          },
          select: {
            id: true,
            lineType: true,
            checkoutIntentId: true,
          },
        });

        if (unresolvedLines.length > 0) {
          throw new ConflictException(
            `Unified checkout finalization left ${unresolvedLines.length} unresolved line(s); refusing completion.`,
          );
        }

        const finalOrderIds = Array.from(
          new Set([...existingOrderIds, ...createdOrderIds]),
        );
        const finalCustomOrderIds = Array.from(
          new Set([...existingCustomOrderIds, ...customOrderIds]),
        );

        await tx.paymentAttempt.update({
          where: { id: attempt.id },
          data: {
            orderIds: finalOrderIds,
          },
        });

        await tx.checkoutSession.update({
          where: { id: checkoutSession.id },
          data: {
            status: CheckoutSessionStatus.COMPLETED,
            completedAt: attempt.confirmedAt ?? now,
            failedAt: null,
            failureReason: null,
          },
        });

    if (acceptedDeliveryQuoteId) await retireCompletedStandardDeliveryQuote(tx, checkoutSession.id, recoveryDecisionId,
      pilotTerms.kind==='pilot' && pilotTerms.snapshot.cancellationWindow==='24h' ? pilotTerms.snapshot : undefined);
    const feeProof = this.readVerifiedCustomerFee(attempt);
    if (feeProof) await this.standardOrderFinanceSyncService.issueVerifiedUnifiedBuyerReceipt(tx, {paymentAttemptId:attempt.id, orderIds:finalOrderIds, customOrderIds:finalCustomOrderIds, currency:attempt.currency, settlementCurrency:attempt.settlementCurrency ?? attempt.currency, settlementAmount:Number(attempt.settlementAmount ?? attempt.amount), issuedToName:checkoutSession.customerName ?? null, proof:feeProof});
    return {
      checkoutSessionId: checkoutSession.id,
      orderIds: finalOrderIds,
      customOrderIds: finalCustomOrderIds,
      summary,
    } satisfies UnifiedCheckoutFinalizeResult;
  }

  private async postUnifiedCheckoutFinalizationSideEffects(
    reference: string,
    userId: string,
    finalized: UnifiedCheckoutFinalizeResult,
  ): Promise<void> {
    await this.markUnifiedFinalizationRecovered(reference);

    let checkoutBrandNames: string[] = [];
    if (finalized && finalized.orderIds.length > 0) {
      const linkedOrders = await loadStandardPaymentOrders(this.prisma, reference, null, finalized.orderIds);

      checkoutBrandNames = Array.from(
        new Set(
          linkedOrders
            .map((order) => order.brand?.name)
            .filter((name): name is string => Boolean(name)),
        ),
      );
      if (linkedOrders.length > 0) {
        await this.standardOrderFinanceSyncService.syncPaidOrdersByReferences([
          reference,
        ]);
        const attemptForNotification =
          await this.prisma.paymentAttempt.findUnique({
            where: { reference },
          });
        if (attemptForNotification) {
          await this.notifyFinanceAdminsOfStandardPayment(
            attemptForNotification,
            linkedOrders,
          );
        }
        await this.notifyOrderPlacementAfterPayment(linkedOrders);
      }
    }

    if (finalized && finalized.customOrderIds.length > 0) {
      try {
        await this.customOrderFinanceSyncService.ensureSettlementForCustomOrderIds(
          finalized.customOrderIds,
        );
      } catch (error) {
        this.logger.error(
          `Custom-order settlement failed after unified checkout reference=${reference}: ${String(error)}`,
        );
      }

      await this.notifyCustomOrderPlacementAfterPayment(
        finalized.customOrderIds,
      );
    }

    if (
      this.telegramEvents &&
      finalized &&
      finalized.orderIds.length + finalized.customOrderIds.length > 0
    ) {
      const buyerId =
        userId ||
        (
          await this.prisma.paymentAttempt
            .findUnique({ where: { reference }, select: { buyerId: true } })
            .catch(() => null)
        )?.buyerId ||
        null;
      this.telegramEvents.record(
        checkoutCompleted({
          reference,
          buyerId,
          orderIds: finalized.orderIds,
          customOrderIds: finalized.customOrderIds,
          summary: finalized.summary,
          brandNames: checkoutBrandNames,
        }),
      );
    }
  }

  private resolveFinalizationCompensationStatus(
    failureCount: number,
  ): UnifiedFinalizationCompensationStatus {
    if (failureCount >= FINALIZATION_REFUND_REVIEW_FAILURE_THRESHOLD) {
      return 'REFUND_REVIEW';
    }
    if (failureCount >= FINALIZATION_ESCALATION_FAILURE_THRESHOLD) {
      return 'ESCALATED';
    }
    return 'PENDING_RETRY';
  }

  private async recordUnifiedFinalizationFailure(
    reference: string,
    userId: string,
    error: unknown,
  ): Promise<void> {
    const now = new Date();
    const reason = this.extractErrorMessage(error);

    let trackedFailure: {
      failureCount: number;
      compensationStatus: UnifiedFinalizationCompensationStatus;
      correlationId: string | null;
      checkoutSessionId: string | null;
    } | null = null;

    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "reference" FROM "PaymentAttempt" WHERE "reference" = ${reference} FOR UPDATE`;
      const attempt = await tx.paymentAttempt.findUnique({
        where: { reference },
        select: {
          id: true,
          buyerId: true,
          reference: true,
          provider: true,
          responseSnapshot: true,
          subjectType: true,
          status: true,
          correlationId: true,
          checkoutSessionId: true,
          finalizationFailureCount: true,
          finalizationFirstFailedAt: true,
        },
      });

      if (
        !attempt ||
        attempt.subjectType !== PaymentSubjectType.UNIFIED_CHECKOUT ||
        attempt.status !== 'PAID'
      ) {
        return;
      }

      if (attempt.buyerId && userId && attempt.buyerId !== userId) {
        throw new NotFoundException('Payment attempt not found');
      }

      const nextFailureCount =
        Number(attempt.finalizationFailureCount ?? 0) + 1;
      const compensationStatus =
        this.resolveFinalizationCompensationStatus(nextFailureCount);

      const reviewSnapshot = this.asObject(attempt.responseSnapshot);
      const shouldNotify = compensationStatus !== 'PENDING_RETRY' && shouldStageBuyerReviewNotice(reviewSnapshot);
      if (shouldNotify) await this.stageBuyerPaymentStatusNotice(tx, attempt, 'REVIEW');
      await tx.paymentAttempt.update({
        where: { id: attempt.id },
        data: {
          finalizationFailureCount: {
            increment: 1,
          },
          finalizationFirstFailedAt: attempt.finalizationFirstFailedAt ?? now,
          finalizationLastFailedAt: now,
          finalizationLastFailureReason: reason,
          finalizationCompensationStatus: compensationStatus,
          ...(shouldNotify ? { responseSnapshot: { ...reviewSnapshot, buyerPaymentReviewNoticeStaged: true, buyerPaymentReviewNoticeActive: true } as Prisma.InputJsonValue } : {}),
        },
      });

      await tx.paymentEvent.create({
        data: {
          paymentAttemptId: attempt.id,
          type: 'FINALIZATION_FAILED',
          source: 'finalize',
          correlationId: attempt.correlationId,
          processedAt: now,
          payload: {
            reference,
            reason,
            failureCount: nextFailureCount,
            compensationStatus,
            checkoutSessionId: attempt.checkoutSessionId,
            failedAt: now.toISOString(),
          } as Prisma.InputJsonValue,
        },
      });

      trackedFailure = {
        failureCount: nextFailureCount,
        compensationStatus,
        correlationId: attempt.correlationId ?? null,
        checkoutSessionId: attempt.checkoutSessionId ?? null,
      };
    });

    if (!trackedFailure) {
      return;
    }

    if (trackedFailure.compensationStatus !== 'PENDING_RETRY') {
      this.emitReliabilityAlert('UNIFIED_FINALIZATION_COMPENSATION_REQUIRED', {
        reference,
        failureCount: trackedFailure.failureCount,
        compensationStatus: trackedFailure.compensationStatus,
        correlationId: trackedFailure.correlationId,
        checkoutSessionId: trackedFailure.checkoutSessionId,
        reason,
      });
    }
  }

  private async markUnifiedFinalizationRecovered(
    reference: string,
  ): Promise<void> {
    const now = new Date();

    await this.prisma.$transaction(async (tx) => {
      const attempt = await tx.paymentAttempt.findUnique({
        where: { reference },
        select: {
          id: true,
          subjectType: true,
          status: true,
          correlationId: true,
          finalizationFailureCount: true,
          finalizationCompensationStatus: true,
        },
      });

      if (
        !attempt ||
        attempt.subjectType !== PaymentSubjectType.UNIFIED_CHECKOUT ||
        attempt.status !== 'PAID'
      ) {
        return;
      }

      if (
        Number(attempt.finalizationFailureCount ?? 0) <= 0 &&
        !attempt.finalizationCompensationStatus
      ) {
        return;
      }

      await tx.paymentAttempt.update({
        where: { id: attempt.id },
        data: {
          finalizationFailureCount: 0,
          finalizationFirstFailedAt: null,
          finalizationLastFailedAt: null,
          finalizationLastFailureReason: null,
          finalizationCompensationStatus: 'RESOLVED',
        },
      });

      await tx.paymentEvent.create({
        data: {
          paymentAttemptId: attempt.id,
          type: 'FINALIZATION_RECOVERED',
          source: 'finalize',
          correlationId: attempt.correlationId,
          processedAt: now,
          payload: {
            reference,
            recoveredAt: now.toISOString(),
          } as Prisma.InputJsonValue,
        },
      });
    });
  }

  private buildUnifiedCustomOrderCreateData(params: {
    checkoutSession: {
      id: string;
      buyerId: string;
      customerName: string | null;
      shippingAddressJson: unknown;
    };
    line: {
      id: string;
      itemSnapshotJson: unknown;
    };
    attempt: {
      paymentMethod: PaymentMethod;
      reference: string;
      confirmedAt: Date | null;
    };
    intent: {
      id: string;
      requestSnapshotJson: Prisma.JsonValue;
      buyerPriceSummaryJson: Prisma.JsonValue;
      configurationId: string;
      configurationVersionId: string;
      currency: string;
    };
    configuration: {
      id: string;
      brandId: string;
      sourceType: any;
      sourceId: string;
    };
    versionSnapshot: Record<string, any>;
    acceptedAt: Date;
  }): Prisma.CustomOrderCreateManyInput {
    const lineSnapshot = this.asObject(params.line.itemSnapshotJson);
    const requestSnapshot = this.asObject(params.intent.requestSnapshotJson);
    const buyerSummary = this.asObject(params.intent.buyerPriceSummaryJson);
    const contactInfo = this.asObject(requestSnapshot.contactInfo);
    const shippingAddress = this.asObject(
      Object.keys(this.asObject(requestSnapshot.shippingAddress)).length > 0
        ? requestSnapshot.shippingAddress
        : params.checkoutSession.shippingAddressJson,
    );
    const measurementSnapshot = this.asObject(
      requestSnapshot.measurementValues,
    );

    const baseProductionCharge = this.roundMoney(
      Number(params.versionSnapshot.baseProductionCharge ?? 0),
    );
    const fabricCostPerYard = this.roundMoney(
      Number(params.versionSnapshot.fabricCostPerYard ?? 0),
    );
    const deliveryMinDays = Math.max(
      0,
      Number(params.versionSnapshot.deliveryMinDays ?? 0),
    );
    const deliveryMaxDays = Math.max(
      deliveryMinDays,
      Number(params.versionSnapshot.deliveryMaxDays ?? deliveryMinDays),
    );
    const productionLeadDays = Math.max(
      0,
      Number(params.versionSnapshot.productionLeadDays ?? 0),
    );

    const fabricCharge = this.roundMoney(
      Number(buyerSummary.fabricCharge ?? 0),
    );
    const computedYards = this.roundMoney(
      Number(
        buyerSummary.computedYards ??
          buyerSummary.fabricYards ??
          (fabricCostPerYard > 0 ? fabricCharge / fabricCostPerYard : 0),
      ),
    );

    const rushFee = this.roundMoney(Number(buyerSummary.rushFee ?? 0));
    const customerName =
      String(requestSnapshot.customerName ?? '').trim() ||
      String(contactInfo.customerName ?? '').trim() ||
      String(params.checkoutSession.customerName ?? '').trim() ||
      'Customer';
    const acceptedAt = params.acceptedAt;
    const promisedProductionAt = new Date(
      acceptedAt.getTime() + productionLeadDays * 24 * 60 * 60 * 1000,
    );
    const promisedDispatchAt = promisedProductionAt;
    const promisedDeliveryAt = new Date(
      promisedDispatchAt.getTime() + deliveryMaxDays * 24 * 60 * 60 * 1000,
    );
    const retentionUntil = new Date(
      acceptedAt.getTime() + 180 * 24 * 60 * 60 * 1000,
    );

    return {
      brandId: params.configuration.brandId,
      buyerId: params.checkoutSession.buyerId,
      sourceType: params.configuration.sourceType,
      sourceId: params.configuration.sourceId,
      sourceTitleSnapshot:
        String(lineSnapshot.sourceTitle ?? '').trim() || 'Custom order item',
      sourceSlugSnapshot: null,
      sourcePrimaryMediaUrlSnapshot:
        lineSnapshot.sourcePrimaryMediaUrl != null
          ? String(lineSnapshot.sourcePrimaryMediaUrl)
          : null,
      sourceBrandNameSnapshot:
        lineSnapshot.sourceBrandName != null
          ? String(lineSnapshot.sourceBrandName)
          : null,
      configurationId: params.configuration.id,
      configurationVersionId: params.intent.configurationVersionId,
      status: CustomOrderStatus.ACCEPTED,
      paymentStatus: PaymentStatus.PAID,
      paymentMethod: params.attempt.paymentMethod,
      paymentReference: params.attempt.reference,
      unifiedCheckoutSessionId: params.checkoutSession.id,
      currency: params.intent.currency,
      checkoutIntentId: params.intent.id,
      baseProductionChargeSnapshot: new Prisma.Decimal(
        baseProductionCharge.toFixed(2),
      ),
      fabricCostPerYardSnapshot: new Prisma.Decimal(
        fabricCostPerYard.toFixed(2),
      ),
      computedYards: new Prisma.Decimal(computedYards.toFixed(2)),
      matchedFabricRuleId:
        typeof requestSnapshot.matchedFabricRuleId === 'string'
          ? requestSnapshot.matchedFabricRuleId
          : null,
      internalPriceBreakdownJson: {
        source: 'UNIFIED_CHECKOUT',
        checkoutSessionId: params.checkoutSession.id,
        checkoutSessionLineId: params.line.id,
        chartLock: this.asObject(requestSnapshot.chartLock),
        fabricCharge,
        rushFee,
      } as Prisma.InputJsonValue,
      buyerPriceSummaryJson: params.intent.buyerPriceSummaryJson,
      measurementSnapshotJson:
        Object.keys(measurementSnapshot).length > 0
          ? (measurementSnapshot as Prisma.InputJsonValue)
          : ({} as Prisma.InputJsonValue),
      measurementConfirmedAt:
        typeof requestSnapshot.submittedAt === 'string' &&
        requestSnapshot.submittedAt.trim().length > 0
          ? new Date(requestSnapshot.submittedAt)
          : acceptedAt,
      rushSelected: Boolean(requestSnapshot.rushSelected),
      rushFeeSnapshot:
        Number.isFinite(rushFee) && rushFee > 0
          ? new Prisma.Decimal(rushFee.toFixed(2))
          : null,
      productionLeadDaysSnapshot: productionLeadDays,
      deliveryMinDaysSnapshot: deliveryMinDays,
      deliveryMaxDaysSnapshot: deliveryMaxDays,
      shippingAddressJson: shippingAddress as Prisma.InputJsonValue,
      contactInfoJson: {
        ...contactInfo,
        customerName,
      } as Prisma.InputJsonValue,
      idempotencyKey:
        typeof requestSnapshot.submissionIdempotencyKey === 'string'
          ? requestSnapshot.submissionIdempotencyKey
          : null,
      measurementRetentionUntil: retentionUntil,
      acceptedAt,
      promisedProductionAt,
      promisedDispatchAt,
      promisedDeliveryAt,
      currentProgressStage: CustomOrderProgressStage.ORDER_RECEIVED,
      currentProgressStageEnteredAt: acceptedAt,
      lastBrandProgressUpdateAt: acceptedAt,
    };
  }

  private ensureSingleCurrency(currencies: string[]) {
    const normalized = Array.from(
      new Set(
        currencies.map((currency) =>
          String(currency || '')
            .trim()
            .toUpperCase(),
        ),
      ),
    );

    if (normalized.length > 1) {
      throw new BadRequestException(
        'All orders in a single checkout must use the same currency',
      );
    }
  }

  private roundMoney(value: number) {
    return Math.round((value + Number.EPSILON) * 100) / 100;
  }

  private canReusePendingAttempt(
    existingSnapshot: unknown,
    nextPaymentData: Record<string, any>,
  ) {
    return (
      this.buildPaymentDataFingerprint(existingSnapshot) ===
      this.buildPaymentDataFingerprint(nextPaymentData)
    );
  }

  private buildPaymentDataFingerprint(value: unknown) {
    return JSON.stringify(this.normalizePaymentDataForFingerprint(value));
  }

  private normalizePaymentDataForFingerprint(value: unknown): unknown {
    if (Array.isArray(value)) {
      return value.map((entry) =>
        this.normalizePaymentDataForFingerprint(entry),
      );
    }

    if (value && typeof value === 'object') {
      const source = value as Record<string, unknown>;
      const output: Record<string, unknown> = {};
      const keys = Object.keys(source)
        .filter(
          (key) =>
            !['consentAccepted', 'legalAcceptances', 'mockScenario'].includes(
              key,
            ),
        )
        .sort();

      for (const key of keys) {
        output[key] = this.normalizePaymentDataForFingerprint(source[key]);
      }

      return output;
    }

    if (typeof value === 'string') {
      return value.trim();
    }

    if (
      value === null ||
      typeof value === 'number' ||
      typeof value === 'boolean'
    ) {
      return value;
    }

    return null;
  }

  private buildOrderSizeRecommendationSnapshotRow(
    orderItemId: string,
    snapshot: Record<string, any>,
    selectedSize: string | null,
  ): Prisma.OrderSizeRecommendationSnapshotCreateManyInput | null {
    if (!snapshot || Object.keys(snapshot).length === 0) {
      return null;
    }

    const recommendedSize = this.toNullableString(snapshot.recommendedSize);
    const resolvedSelectedSize =
      selectedSize ?? this.toNullableString(snapshot.selectedSize);
    const confidenceScore = Number(snapshot.confidenceScore ?? 0);
    const confidenceLabel = this.normalizeRecommendationConfidenceLabel(
      snapshot.confidenceLabel,
    );
    const selectedRegion = this.normalizeSizingRegion(snapshot.selectedRegion);
    const garmentCategory = this.normalizeGarmentCategory(
      snapshot.garmentCategory,
    );

    if (!recommendedSize && !resolvedSelectedSize) {
      return null;
    }

    const wasManuallyChanged =
      Boolean(resolvedSelectedSize) &&
      Boolean(recommendedSize) &&
      resolvedSelectedSize !== recommendedSize;
    const generatedAtRaw = snapshot.generatedAt
      ? new Date(String(snapshot.generatedAt))
      : null;
    const generatedAt =
      generatedAtRaw && !Number.isNaN(generatedAtRaw.getTime())
        ? generatedAtRaw
        : new Date();

    return {
      id: uuidv4(),
      orderItemId,
      recommendedSize,
      selectedSize: resolvedSelectedSize,
      alternativeSize: this.toNullableString(snapshot.alternativeSize),
      displayRange: this.toNullableString(snapshot.displayRange),
      confidenceScore: Number.isFinite(confidenceScore) ? confidenceScore : 0,
      confidenceLabel,
      selectedRegion,
      garmentCategory,
      chartSource: this.toNullableString(snapshot.chartSource),
      chartVersionNumber: this.toNullableNumber(
        snapshot.chartVersion ?? snapshot.chartVersionNumber,
      ),
      reasonSummary: this.toNullableJson(
        snapshot.reasonSummary ?? snapshot.reasons,
      ),
      warningsSummary: this.toNullableJson(
        snapshot.warningsSummary ?? snapshot.warnings,
      ),
      userFitPreference: this.toNullableString(snapshot.userFitPreference),
      productFitType: this.normalizeProductFitType(snapshot.productFitType),
      fabricStretch: this.normalizeFabricStretch(snapshot.fabricStretch),
      wasManuallyChanged,
      manualOverrideHistory: wasManuallyChanged
        ? ([
            {
              selectedSize: resolvedSelectedSize,
              recommendedSize,
              changedAt: generatedAt.toISOString(),
              reason:
                this.toNullableString(snapshot.manualOverrideReason) ??
                'Manual size override',
            },
          ] as Prisma.InputJsonValue)
        : Prisma.JsonNull,
      generatedAt,
    };
  }

  private normalizeRecommendationConfidenceLabel(value: unknown) {
    const normalized = String(value ?? '')
      .trim()
      .toUpperCase();
    return ['VERY_HIGH', 'HIGH', 'MODERATE', 'LOW'].includes(normalized)
      ? (normalized as any)
      : 'LOW';
  }

  private normalizeSizingRegion(value: unknown) {
    const normalized = String(value ?? '')
      .trim()
      .toUpperCase();
    if (
      normalized === 'NG' ||
      normalized === 'NIGERIA' ||
      normalized === 'WEST_AFRICA'
    ) {
      return 'NG_WEST_AFRICA' as any;
    }
    return ['NG_WEST_AFRICA', 'UK', 'US', 'EU', 'INTERNATIONAL'].includes(
      normalized,
    )
      ? (normalized as any)
      : 'INTERNATIONAL';
  }

  private normalizeGarmentCategory(value: unknown) {
    const normalized = String(value ?? '')
      .trim()
      .toUpperCase();
    return [
      'TOP',
      'BOTTOM',
      'GOWN',
      'DRESS',
      'FORMAL_SHIRT',
      'JACKET',
      'SKIRT',
      'UNISEX_TOP',
      'UNISEX_BOTTOM',
      'OTHER',
    ].includes(normalized)
      ? (normalized as any)
      : 'OTHER';
  }

  private normalizeProductFitType(value: unknown) {
    const normalized = String(value ?? '')
      .trim()
      .toUpperCase();
    return ['SLIM', 'REGULAR', 'RELAXED', 'OVERSIZED', 'CUSTOM'].includes(
      normalized,
    )
      ? (normalized as any)
      : undefined;
  }

  private normalizeFabricStretch(value: unknown) {
    const normalized = String(value ?? '')
      .trim()
      .toUpperCase();
    return ['NONE', 'LOW', 'MEDIUM', 'HIGH', 'UNKNOWN'].includes(normalized)
      ? (normalized as any)
      : 'UNKNOWN';
  }

  private toNullableString(value: unknown): string | null {
    const normalized = String(value ?? '').trim();
    return normalized || null;
  }

  private toNullableNumber(value: unknown): number | null {
    const normalized = Number(value);
    return Number.isFinite(normalized) ? normalized : null;
  }

  private toNullableJson(
    value: unknown,
  ): Prisma.InputJsonValue | typeof Prisma.JsonNull {
    if (value == null) {
      return Prisma.JsonNull;
    }
    return value as Prisma.InputJsonValue;
  }

  private asObject(value: unknown): Record<string, any> {
    return value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, any>)
      : {};
  }

  private asOrderItems(value: unknown): Array<Record<string, any>> {
    return Array.isArray(value) ? (value as Array<Record<string, any>>) : [];
  }

  private stableJsonSerialize(value: unknown): string {
    if (value === null || value === undefined) return 'null';
    if (typeof value !== 'object') return JSON.stringify(value);
    if (Array.isArray(value)) {
      return `[${value.map((entry) => this.stableJsonSerialize(entry)).join(',')}]`;
    }
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, entryValue]) => entryValue !== undefined)
      .sort(([left], [right]) => left.localeCompare(right));
    return `{${entries
      .map(
        ([key, entryValue]) =>
          `${JSON.stringify(key)}:${this.stableJsonSerialize(entryValue)}`,
      )
      .join(',')}}`;
  }

  private buildActiveReservedAdjustments(
    session?: {
      inventoryReservations?: Array<{
        productId?: string | null;
        productVariantId?: string | null;
        reservedSize?: string | null;
        quantity?: number | null;
      }> | null;
    } | null,
  ) {
    const byVariantId = new Map<string, number>();
    const byProductSize = new Map<string, number>();
    const byProductId = new Map<string, number>();
    const reservations = Array.isArray(session?.inventoryReservations)
      ? session.inventoryReservations
      : [];
    for (const reservation of reservations) {
      const qty = Number(reservation?.quantity ?? 0);
      if (!Number.isFinite(qty) || qty <= 0) continue;
      if (reservation?.productVariantId) {
        byVariantId.set(
          reservation.productVariantId,
          (byVariantId.get(reservation.productVariantId) ?? 0) + qty,
        );
      }
      if (reservation?.productId && reservation?.reservedSize) {
        const key = `${reservation.productId}:${reservation.reservedSize}`;
        byProductSize.set(key, (byProductSize.get(key) ?? 0) + qty);
      }
      if (reservation?.productId) {
        byProductId.set(
          reservation.productId,
          (byProductId.get(reservation.productId) ?? 0) + qty,
        );
      }
    }
    return { byVariantId, byProductSize, byProductId };
  }

  private resolveSavedCardIdForSnapshot(
    paymentData: Record<string, any>,
  ): string | null {
    if (!paymentData?.useSavedCard) return null;
    const raw = String(paymentData.savedCardId ?? '').trim();
    return raw || null;
  }

  private normalizeShippingSnapshotForDigest(
    shippingAddress: Record<string, any>,
    shippingState: string,
  ) {
    return {
      firstName: String(shippingAddress.firstName ?? '').trim().toLowerCase(),
      lastName: String(shippingAddress.lastName ?? '').trim().toLowerCase(),
      street: String(shippingAddress.street ?? '').trim().toLowerCase(),
      apartment: String(shippingAddress.apartment ?? '').trim().toLowerCase(),
      city: String(shippingAddress.city ?? '').trim().toLowerCase(),
      state: String(shippingState || shippingAddress.state || '')
        .trim()
        .toLowerCase(),
      postalCode: String(shippingAddress.postalCode ?? '')
        .trim()
        .toLowerCase(),
      country: String(shippingAddress.country ?? '').trim().toLowerCase(),
      phone: String(shippingAddress.phone ?? '').trim(),
    };
  }

  private standardDeliveryFlag() {
    return process.env.STANDARD_DELIVERY_CHECKOUT_ENABLED === 'true';
  }

  private async standardRecoveryAllowed(attempt: NonNullable<PaymentAttemptRecord>, tx?: Prisma.TransactionClient) {
    if (process.env.STANDARD_DELIVERY_RECOVERY_ENABLED === 'true' && this.standardDeliveryFlag()) return true;
    const db = tx ?? this.prisma;
    const pilot = await boundShopperPilot(db, attempt);
    if (!pilot) return false;
    if (!tx) return true;
    await tx.$queryRaw`SELECT id FROM "StandardDeliveryPilotPermit" WHERE id=${pilot.permit.id}::uuid FOR SHARE`;
    await tx.$queryRaw`SELECT id FROM "PaymentEvent" WHERE "paymentAttemptId"=${pilot.attemptId}::uuid AND type='STANDARD_DELIVERY_PILOT_BOUND' FOR SHARE`;
    await tx.$queryRaw`SELECT id FROM "StandardDeliveryCheckoutQuote" WHERE id=${pilot.permit.quoteId!}::uuid FOR SHARE`;
    return Boolean(await boundShopperPilot(tx, attempt));
  }

  private checkoutDestinationMatches(
    address: NonNullable<ReturnType<typeof resolveOwnedDeliveryDestination>>,
    requested: Record<string, unknown>,
  ) {
    return Object.entries(address.addressVersion).every(([key, value]) => {
      if (key === 'state') return normalizeCheckoutShippingState(requested[key]) === normalizeCheckoutShippingState(value);
      const entered = String(requested[key] ?? '').normalize('NFKC').trim().replace(/\s+/g, ' ');
      return entered.toLowerCase() === value.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
    });
  }

  private async loadPendingSellerDeliverySelection(
    buyerId: string, quoteId: string, now: Date,
  ): Promise<StandardDeliverySelectionDto | null> {
    const row = await this.prisma.standardDeliveryCheckoutQuote.findFirst({ where: {
      id: quoteId, buyerId, expiresAt: { gt: now }, acceptedAt: null, checkoutSessionId: null,
    }, select: { addressId: true, windows: true } });
    if (!row || !Array.isArray(row.windows) || !row.windows.length) return null;
    const sellers: StandardDeliverySelectionDto['sellers'] = [];
    let destinationId: string | null = null;
    for (const value of row.windows) {
      if (!value || Array.isArray(value) || typeof value !== 'object' || typeof value.sellerId !== 'string' ||
          typeof value.methodId !== 'string' || typeof value.destinationId !== 'string' ||
          (destinationId && value.destinationId !== destinationId)) return null;
      destinationId = value.destinationId;
      sellers.push({ sellerId: value.sellerId, methodId: value.methodId });
    }
    return destinationId ? { addressId: row.addressId, destinationId, sellers } : null;
  }

  private async standardDeliveryContext(
    db: Prisma.TransactionClient | PrismaService, buyerId: string, input: StandardDeliveryAddressDto, sellerIds: string[],
    captured?: { admission: CapturedPilotAdmission; quoteId: string },
  ) {
    const pilot = captured ? capturedPilotForQuote(captured.admission, buyerId, captured.quoteId)
      : this.standardDeliveryFlag() ? null : await readShopperPilot(db, buyerId);
    if (captured && !pilot) return null;
    if ((captured || !this.standardDeliveryFlag()) && (!pilot || sellerIds.length !== 1 || sellerIds[0] !== pilot.sellerId)) return null;
    if (pilot && !(await db.brand.findFirst({ where: { id: pilot.sellerId, ownerId: pilot.sellerOwnerId }, select: { id: true } }))) return null;
    const destinationCatalog = pilot ? JSON.stringify(pilot.destinationCatalog) : process.env.STANDARD_DELIVERY_DESTINATION_CATALOG;
    const catalog = configuredStandardDeliveryDestinations(destinationCatalog);
    if (!input.destinationId || !sellerIds.length || !catalog.length) return null;
    const [profile, policies] = await Promise.all([
      db.userProfile.findUnique({ where: { userId: buyerId }, select: { deliveryAddresses: true } }),
      db.storePolicy.findMany({ where: { brandId: { in: sellerIds } } }),
    ]);
    const address = resolveOwnedDeliveryDestination(profile?.deliveryAddresses, input.addressId, input.destinationId, catalog);
    if (!address || policies.length !== sellerIds.length) return null;
    const configured = new Map(policies.map(policy => [policy.brandId, standardDeliverySettingsContract(policy,
      { enabled: true, destinationCatalog })]));
    if ([...configured.values()].some(contract => !contract.enabled ||
        !contract.destinations.some(row => row.destinationId === address.destinationId))) return null;
    return { address, policies, configured };
  }

  async standardDeliveryOptions(buyerId: string, input: StandardDeliveryAddressDto) {
    const pilot = this.standardDeliveryFlag() ? null : await readShopperPilot(this.prisma, buyerId);
    if (!this.standardDeliveryFlag() && !pilot) return { status: 'UNAVAILABLE', reason: 'UNSUPPORTED_CHECKOUT' } as const;
    if (!input.destinationId) {
      const profile = await this.prisma.userProfile.findUnique({
        where: { userId: buyerId }, select: { deliveryAddresses: true },
      });
      const catalog = configuredStandardDeliveryDestinations(pilot ? JSON.stringify(pilot.destinationCatalog) : process.env.STANDARD_DELIVERY_DESTINATION_CATALOG);
      const matches = catalog.filter(destination => resolveOwnedDeliveryDestination(
        profile?.deliveryAddresses, input.addressId, destination.id, catalog,
      ));
      return { status: 'UNAVAILABLE', reason: 'DESTINATION_RECONFIRMATION_REQUIRED',
        destinations: matches.map(destination => ({ destinationId: destination.id,
          countryLabel: destination.countryLabels[0], subdivisionLabel: destination.subdivisionLabels[0] })),
      } as const;
    }
    const [lines, custom] = await Promise.all([
      this.loadUnifiedStandardLineDrafts(buyerId), this.loadUnifiedCustomLineDrafts(buyerId),
    ]);
    const sellerIds = [...new Set(lines.map(line => line.brandId))].sort();
    if (custom.lines.length || custom.blocked.length || !lines.length || lines.some(line => line.currency !== 'NGN') ||
        (pilot && (lines.length !== 1 || lines[0].brandId !== pilot.sellerId || lines[0].variantId !== pilot.variantId || lines[0].quantity !== 1)))
      return { status: 'UNAVAILABLE', reason: 'UNSUPPORTED_CHECKOUT' } as const;
    const context = await this.standardDeliveryContext(this.prisma, buyerId, input, sellerIds);
    if (!context) return { status: 'UNAVAILABLE', reason: 'DESTINATION_RECONFIRMATION_REQUIRED' } as const;
    if (pilot && context.policies.some(policy => !standardSellerTermsEligible(policy, pilot)))
      return { status: 'UNAVAILABLE', reason: 'UNSUPPORTED_SELLER_TERMS' } as const;
    const sellers = context.policies.map(policy => ({
      sellerId: policy.brandId,
      methods: (parseSellerDeliveryRules(policy.standardDeliveryRules) ?? [])
        .filter(rule => rule.countryCode === context.address.countryCode &&
          rule.subdivisionCode === context.address.subdivisionCode && rule.currency === 'NGN' &&
          context.configured.get(policy.brandId)?.methods.some(method => method.methodId === rule.methodId) &&
          context.configured.get(policy.brandId)?.destinations.some(row => row.destinationId === context.address.destinationId &&
            row.timeZones.includes(rule.timeZone)))
        .map(rule => ({ methodId: rule.methodId, label: rule.methodId })),
    }));
    return sellers.every(seller => seller.methods.length)
      ? { status: 'AVAILABLE', sellers } as const
      : { status: 'UNAVAILABLE', reason: 'MISSING_SELLER_RULE' } as const;
  }

  private async buildSellerDeliveryOffer(
    db: Prisma.TransactionClient | PrismaService, buyerId: string, input: StandardDeliverySelectionDto,
    lines: UnifiedCheckoutStandardLineDraft[], quoteId: string, now: Date, captured?: CapturedPilotAdmission,
  ) {
    if (!lines.length || lines.some(line => line.currency !== 'NGN' || !line.variantId ||
      !line.reserveInventory || line.requiredMeasurementKeys.length > 0 ||
      Object.keys(this.asObject(line.sizeFitData)).length > 0)) return null;
    let exactPilot: {sellerId:string;variantId:string} | undefined;
    if (captured || !this.standardDeliveryFlag()) {
      const pilot = captured ? capturedPilotForQuote(captured, buyerId, quoteId) : await readShopperPilot(db, buyerId);
      if (!pilot || lines.length !== 1 || lines[0].brandId !== pilot.sellerId ||
          lines[0].variantId !== pilot.variantId || lines[0].quantity !== 1 || input.destinationId !== 'ng-la' ||
          (pilot.quoteId !== null && pilot.quoteId !== quoteId)) return null;
      exactPilot = {sellerId:pilot.sellerId,variantId:pilot.variantId};
    }
    if (String(process.env.PAYSTACK_CUSTOMER_FEE_POLICY ?? '').trim() !== PAYSTACK_LOCAL_CUSTOMER_FEE_POLICY ||
        String(process.env.PAYSTACK_CUSTOMER_FEE_MERCHANT_ID ?? '').trim() !== paystackMerchant() ||
        this.getProviderMode() === 'mock') return null;
    const sellerIds = [...new Set(lines.map(line => line.brandId))].sort();
    if (input.sellers.length !== sellerIds.length ||
        new Set(input.sellers.map(row => row.sellerId)).size !== sellerIds.length) return null;
    const context = await this.standardDeliveryContext(db, buyerId, input, sellerIds, captured ? { admission: captured, quoteId } : undefined);
    if (!context) return null;
    const { address, policies, configured } = context;
    if (input.sellers.some(seller =>
      !configured.get(seller.sellerId)?.methods.some(method => method.methodId === seller.methodId))) return null;
    const policyForSeller = new Map(policies.map(policy => [policy.brandId, policy.standardDeliveryRules]));
    const addressSnapshotId = createHash('sha256').update(this.stableJsonSerialize(address)).digest('hex');
    const destinations = input.sellers.map(row => ({ ...row, addressSnapshotId,
      countryCode: address.countryCode, subdivisionCode: address.subdivisionCode }));
    const rated = destinations.map(row => rateSellerDelivery(policyForSeller.get(row.sellerId),
      { ...row, currency: 'NGN' }, now));
    if (rated.some((row, index) => !row || !configured.get(destinations[index].sellerId)?.destinations.some(
      destination => destination.destinationId === address.destinationId && destination.timeZones.includes(row.timeZone),
    ))) return null;
    const shippingMinor = rated.reduce((sum, row) => sum + (row?.rateMinor ?? 0), 0);
    const subtotalMinor = lines.reduce((sum, line) => sum + line.quantity *
      Number(toExactMinorUnits(line.unitPrice, 'NGN')), 0);
    const netMinor = subtotalMinor + shippingMinor;
    if (!Number.isSafeInteger(netMinor) || netMinor <= 0 || netMinor > MAX_CHECKOUT_TOTAL_NGN * 100) return null;
    const paymentPolicy = this.legalService?.getDocument(LegalDocumentKey.PAYMENT_POLICY);
    if (!paymentPolicy?.version) return null;
    const fee = estimatePaystackLocalCustomerFee(netMinor);
    const sellerTerms = policies.map(policy => {
      const rules = this.asObject(policy.shippingRules);
      const returns = { accepted: policy.returnsAccepted, window: policy.returnWindow,
        conditions: policy.returnConditions, method: policy.refundMethod };
      const cancellation = this.asObject(rules.orderSettings).orderCancellationWindow;
      if (!standardSellerTermsEligible(policy, exactPilot)) return null;
      return { sellerId: policy.brandId, returns, cancellation,
        returnsPolicyVersion: this.stableJsonSerialize(returns),
        cancellationPolicyVersion: this.stableJsonSerialize({ cancellation }) };
    });
    if (sellerTerms.some(terms => !terms)) return null;
    const knownSellerTerms = sellerTerms.filter((terms): terms is NonNullable<typeof terms> => !!terms);
    const quotedLines = lines.map(line => ({
      lineId: line.cartItemId, sellerId: line.brandId, itemId: line.productId,
      itemName: line.productName, variantId: line.variantId!, size: line.selectedSize ?? '',
      color: line.selectedColor ?? '', quantity: line.quantity,
      unitMinor: Number(toExactMinorUnits(line.unitPrice, 'NGN')),
      inventoryPolicyVersion: 'RESERVED_VARIANT_V1', fittingPolicyVersion: 'STANDARD_NO_FITTING_V1',
    }));
    const result = bindSellerRatedStandardRecovery({
      quoteId, issuedAt: now.toISOString(), expiresAt: new Date(now.getTime() + UNIFIED_QUOTE_TTL_MS).toISOString(),
      selections: destinations,
      terms: { version: 2, buyerId, currency: 'NGN', subtotalMinor, shippingMinor, discountMinor: 0,
        netMinor, feeMinor: fee.feeMinor, grossMinor: fee.grossMinor, feePolicyVersion: PAYSTACK_LOCAL_CUSTOMER_FEE_POLICY,
        checkoutTermsVersion: `STANDARD_SELLER_DELIVERY_V1:${paymentPolicy.version}`, lines: quotedLines, sellerTerms: knownSellerTerms },
    }, destinations, policyForSeller, now);
    if (!result) return null;
    const seller24h=exactPilot && knownSellerTerms.length===1 && knownSellerTerms[0].cancellation==='24h' ? knownSellerTerms[0] : null;
    const pilotPolicy: Pilot24hQuotePolicy | undefined=seller24h ? {scope:STANDARD_PILOT_24H_SCOPE,sellerId:seller24h.sellerId,
      cancellation:'24h',cancellationPolicyVersion:seller24h.cancellationPolicyVersion,returnsPolicyVersion:seller24h.returnsPolicyVersion} : undefined;
    return { ...result, address, sellerTerms: knownSellerTerms, paymentPolicyVersion: paymentPolicy.version,
      ...(pilotPolicy ? {pilotPolicy} : {}),
      windows: result.windows.map(window => ({ ...window, destinationId: input.destinationId })) };
  }

  async quoteUnifiedCheckout(
    userId: string,
    shippingStateInput: string,
    standardDeliverySelection?: StandardDeliverySelectionDto,
    customQueueDisclosureVersion?: typeof CUSTOM_QUEUE_DISCLOSURE_VERSION,
    customQueueDisclosureDestination?: import("./payment.types").CustomQueueDisclosureDestinationDto,
  ): Promise<UnifiedCheckoutQuote> {
    const shippingState = String(shippingStateInput ?? '').trim();
    if (!shippingState) {
      throw new BadRequestException('Shipping state is required');
    }
    const activeSession = await this.prisma.checkoutSession.findFirst({
      where: {
        buyerId: userId,
        status: {
          in: [
            CheckoutSessionStatus.PENDING_PAYMENT,
            CheckoutSessionStatus.PAYMENT_PROCESSING,
          ],
        },
      },
      select: {
        inventoryReservations: {
          where: { status: InventoryReservationStatus.RESERVED },
          select: {
            productId: true,
            productVariantId: true,
            reservedSize: true,
            quantity: true,
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });
    const [standardLineDrafts, customLineResult] = await Promise.all([
      this.loadUnifiedStandardLineDrafts(
        userId,
        this.buildActiveReservedAdjustments(activeSession),
      ),
      this.loadUnifiedCustomLineDrafts(userId),
    ]);
    const customLineDrafts = customLineResult.lines;
    const quotedAt = new Date();
    const expiresAt = new Date(quotedAt.getTime() + UNIFIED_QUOTE_TTL_MS);
    const deliveryOffer = standardDeliverySelection && (this.standardDeliveryFlag() || await readShopperPilot(this.prisma, userId)) &&
      !customLineDrafts.length && !customLineResult.blocked.length
      ? await this.buildSellerDeliveryOffer(this.prisma, userId, standardDeliverySelection,
          standardLineDrafts, uuidv4(), quotedAt)
      : null;
    if (deliveryOffer && standardDeliverySelection) {
      await saveStandardDeliveryQuote(this.prisma, standardDeliverySelection.addressId, deliveryOffer);
    }
    const standardDelivery = deliveryOffer ? {
      status: 'AVAILABLE' as const, quoteId: deliveryOffer.offer.quoteId,
      expiresAt: deliveryOffer.offer.expiresAt, currency: deliveryOffer.offer.terms.currency,
      shippingMinor: deliveryOffer.offer.terms.shippingMinor, netMinor: deliveryOffer.offer.terms.netMinor,
      feeMinor: deliveryOffer.offer.terms.feeMinor, grossMinor: deliveryOffer.offer.terms.grossMinor,
      feeEstimated: true as const, feePolicyVersion: deliveryOffer.offer.terms.feePolicyVersion,
      checkoutTermsVersion: deliveryOffer.offer.terms.checkoutTermsVersion,
      paymentPolicyVersion: deliveryOffer.paymentPolicyVersion,
      sellerTerms: deliveryOffer.sellerTerms, ...(deliveryOffer.pilotPolicy ? {pilotPolicy:deliveryOffer.pilotPolicy} : {}), fittingTerms: 'STANDARD_NO_FITTING_V1' as const,
      windows: deliveryOffer.windows.map(window => ({
        sellerId: window.sellerId, methodId: window.methodId, calendar: window.calendar, timeZone: window.timeZone,
        dispatchEarliestDate: window.earliestDispatchDate, dispatchLatestDate: window.latestDispatchDate,
        deliveryEarliestDate: window.earliestDate, deliveryLatestDate: window.latestDate, rateMinor: window.rateMinor,
      })),
    } : { status: 'UNAVAILABLE' as const, reason: 'UNSUPPORTED_CHECKOUT' as const };

    if (standardLineDrafts.length === 0 && customLineDrafts.length === 0) {
      return {
        currency: SETTLEMENT_CURRENCY,
        payable: false,
        ...(standardDeliverySelection ? { standardDelivery } : {}),
        items: [],
        standardSubtotal: 0,
        customSubtotal: 0,
        subtotal: 0,
        shippingBrandCount: 0,
        shippingRatePerBrand: this.resolveShippingCostForState(shippingState),
        shippingCost: 0,
        discountAmount: 0,
        grandTotal: 0,
        grandTotalMinor: 0,
        exceedsCheckoutLimit: false,
        blockedLines: customLineResult.blocked,
        quotedAt: quotedAt.toISOString(),
        expiresAt: expiresAt.toISOString(),
      };
    }
    const snapshot = this.computeUnifiedCheckoutSnapshot({
      userId,
      standardLineDrafts,
      customLineDrafts,
      shippingAddress: { state: shippingState },
      shippingState,
      ...(deliveryOffer ? { lockedStandardShippingMinor: deliveryOffer.offer.terms.shippingMinor } : {}),
      paymentMethod: PaymentMethod.PENDING_SELECTION,
      channel: '',
      savedCardId: null,
    });
    const shippingBrandCount = new Set(
      standardLineDrafts.map((line) => line.brandId),
    ).size;
    const exceedsCheckoutLimit = snapshot.grandTotal > MAX_CHECKOUT_TOTAL_NGN;
    const queueContextDigest = customLineDrafts.length && customQueueDisclosureDestination && !standardDeliverySelection
      ? this.customQueueContextDigest(standardLineDrafts,customQueueDisclosureDestination,shippingState,snapshot.currency,
          snapshot.shippingCost,snapshot.discountAmount,snapshot.grandTotal,null)
      : null;
    const customQueueDisclosure = customLineDrafts.length &&
      (customQueueDisclosureVersion===CUSTOM_QUEUE_DISCLOSURE_VERSION || this.queueDisclosureRequiredForLines(customLineDrafts))
      ? await this.quoteCurrentCustomDisclosure(userId,customLineDrafts,snapshot.currency,
          snapshot.grandTotal,quotedAt,expiresAt,customQueueDisclosureVersion===CUSTOM_QUEUE_DISCLOSURE_VERSION,queueContextDigest)
      : undefined;
    const disclosedLines = new Map(customQueueDisclosure?.status==='AVAILABLE' ? customQueueDisclosure.lines.map(line=>[line.lineId,line]) : []);
    return {
      currency: snapshot.currency,
      payable: !exceedsCheckoutLimit && (!standardDeliverySelection || !!deliveryOffer) &&
        customQueueDisclosure?.status !== 'UNAVAILABLE',
      ...(customQueueDisclosure ? {customQueueDisclosure} : {}),
      ...(standardDeliverySelection ? { standardDelivery } : {}),
      items: [
        ...standardLineDrafts.map((line) => ({
          lineType: 'STANDARD_ITEM' as const,
          lineId: line.cartItemId,
          productId: line.productId,
          brandId: line.brandId,
          brandName: null,
          name: line.productName,
          thumbnail: line.thumbnail,
          selectedSize: line.selectedSize,
          selectedColor: line.selectedColor,
          quantity: line.quantity,
          unitPrice: line.unitPrice,
          lineTotal: line.lineTotal,
        })),
        ...customLineDrafts.map((line) => ({
          lineType: 'CUSTOM_ORDER' as const,
          lineId: line.sessionId,
          productId: null,
          brandId: customQueueDisclosure ? line.brandId : null,
          brandName: disclosedLines.has(line.sessionId) ? disclosedLines.get(line.sessionId)!.brandName : line.sourceBrandName,
          ...(customQueueDisclosure && line.disclosure ? {
            lineTotalMinor: line.disclosure.lineTotalMinor,
            queueJumpFeeMinor: line.disclosure.jumpFeeMinor,
            prioritySelected: line.disclosure.prioritySelected,
          } : {}),
          name: line.sourceTitle,
          thumbnail: line.sourcePrimaryMediaUrl,
          selectedSize: null,
          selectedColor: null,
          quantity: 1,
          unitPrice: line.unitPrice,
          lineTotal: line.lineTotal,
        })),
      ],
      standardSubtotal: snapshot.standardSubtotal,
      customSubtotal: snapshot.customSubtotal,
      subtotal: snapshot.subtotal,
      shippingBrandCount,
      shippingRatePerBrand: deliveryOffer ? null : this.resolveShippingCostForState(shippingState),
      shippingCost: snapshot.shippingCost,
      discountAmount: snapshot.discountAmount,
      grandTotal: snapshot.grandTotal,
      grandTotalMinor: Number(
        toExactMinorUnits(snapshot.grandTotal, snapshot.currency, {
          allowZero: true,
        }),
      ),
      paystackCustomerFeePolicyActive: process.env.PAYSTACK_CUSTOMER_FEE_POLICY === PAYSTACK_LOCAL_CUSTOMER_FEE_POLICY,
      paystackLocalFeeEstimate: snapshot.currency === 'NGN' && snapshot.grandTotal > 0
        ? estimatePaystackLocalCustomerFee(Number(toExactMinorUnits(snapshot.grandTotal, snapshot.currency)))
        : undefined,
      exceedsCheckoutLimit,
      blockedLines: customLineResult.blocked,
      quotedAt: quotedAt.toISOString(),
      expiresAt: expiresAt.toISOString(),
    };
  }

  private assertAcceptedCheckoutTotal(
    dto: Pick<InitializeUnifiedCheckoutDto, 'expectedTotalMinor' | 'expectedCurrency'>,
    snapshot: { currency: string; grandTotal: number },
  ): void {
    const grandTotalMinor = Number(
      toExactMinorUnits(snapshot.grandTotal, snapshot.currency, {
        allowZero: true,
      }),
    );
    if (dto.expectedTotalMinor === undefined || dto.expectedTotalMinor === null) {
      const requiredAfter = Date.parse(
        String(process.env.UNIFIED_CHECKOUT_EXPECTED_TOTAL_REQUIRED_AFTER ?? ''),
      );
      if (!Number.isFinite(requiredAfter) || Date.now() < requiredAfter) {
        this.logger.warn('Unified checkout initialized without a bound total.');
        return;
      }
      throw new ConflictException({
        code: 'CHECKOUT_TOTAL_CHANGED',
        message:
          'Confirm your total before payment. Update the app if this keeps happening.',
        currency: snapshot.currency,
        grandTotal: snapshot.grandTotal,
        grandTotalMinor,
      });
    }
    const expectedCurrency = String(dto.expectedCurrency ?? snapshot.currency)
      .trim()
      .toUpperCase();
    if (
      Number(dto.expectedTotalMinor) === grandTotalMinor &&
      expectedCurrency === snapshot.currency
    ) {
      return;
    }
    throw new ConflictException({
      code: 'CHECKOUT_TOTAL_CHANGED',
      message:
        'Your total changed before payment. Review the new total and confirm again.',
      currency: snapshot.currency,
      grandTotal: snapshot.grandTotal,
      grandTotalMinor,
    });
  }

  private computeUnifiedCheckoutSnapshot(params: {
    userId: string;
    standardLineDrafts: UnifiedCheckoutStandardLineDraft[];
    customLineDrafts: UnifiedCheckoutCustomLineDraft[];
    shippingAddress: Record<string, any>;
    shippingState: string;
    paymentMethod: PaymentMethod;
    channel: string;
    savedCardId: string | null;
    lockedStandardShippingMinor?: number;
  }) {
    const currencies = [
      ...params.standardLineDrafts.map((line) => line.currency),
      ...params.customLineDrafts.map((line) => line.currency),
    ];
    this.ensureSingleCurrency(currencies);
    const currency = assertChargeCurrency(
      currencies[0] ?? SETTLEMENT_CURRENCY,
    );

    const sumLines = (lines: Array<{ lineTotal: number }>) =>
      lines.reduce(
        (sum, line) => sum.plus(line.lineTotal),
        new Prisma.Decimal(0),
      );
    const standardDecimal = sumLines(params.standardLineDrafts);
    const customDecimal = sumLines(params.customLineDrafts);
    const standardSubtotal = commerceAmount(standardDecimal);
    const customSubtotal = commerceAmount(customDecimal);
    const distinctStandardBrands = new Set(
      params.standardLineDrafts.map((line) => line.brandId),
    ).size;
    const shippingCost = params.lockedStandardShippingMinor !== undefined
      ? params.lockedStandardShippingMinor / 100
      : distinctStandardBrands > 0
        ? this.roundMoney(
            this.resolveShippingCostForState(params.shippingState) *
              distinctStandardBrands,
          )
        : 0;
    const discountAmount = 0;
    const subtotalDecimal = standardDecimal.plus(customDecimal);
    const subtotal = commerceAmount(subtotalDecimal);
    const grandTotal = commerceAmount(
      subtotalDecimal.plus(shippingCost).minus(discountAmount),
    );

    const normalizedStandardLines = params.standardLineDrafts
      .map((line) => ({
        lineType: CheckoutSessionLineType.STANDARD_ITEM,
        productId: line.productId,
        variantId: line.variantId ?? null,
        selectedSize: line.selectedSize ?? null,
        selectedColor: line.selectedColor ?? null,
        quantity: line.quantity,
        unitPriceMinor: Number(toExactMinorUnits(line.unitPrice, line.currency)),
        lineTotalMinor: Number(toExactMinorUnits(line.lineTotal, line.currency)),
        currency: String(line.currency || currency).toUpperCase(),
      }))
      .sort((a, b) =>
        this.stableJsonSerialize(a).localeCompare(this.stableJsonSerialize(b)),
      );

    const normalizedCustomLines = params.customLineDrafts
      .map((line) => ({
        lineType: CheckoutSessionLineType.CUSTOM_ORDER,
        checkoutIntentId: line.checkoutIntentId,
        quantity: 1,
        unitPriceMinor: Number(toExactMinorUnits(line.unitPrice, line.currency)),
        lineTotalMinor: Number(toExactMinorUnits(line.lineTotal, line.currency)),
        currency: String(line.currency || currency).toUpperCase(),
      }))
      .sort((a, b) =>
        this.stableJsonSerialize(a).localeCompare(this.stableJsonSerialize(b)),
      );

    const normalizedShipping = this.normalizeShippingSnapshotForDigest(
      params.shippingAddress,
      params.shippingState,
    );

    const snapshotDigest = createHash('sha256')
      .update(
        this.stableJsonSerialize({
          buyerId: params.userId,
          currency,
          subtotalMinor: Number(
            toExactMinorUnits(subtotal, currency, { allowZero: true }),
          ),
          shippingCostMinor: Number(
            toExactMinorUnits(shippingCost, currency, { allowZero: true }),
          ),
          discountMinor: 0,
          grandTotalMinor: Number(toExactMinorUnits(grandTotal, currency)),
          shipping: normalizedShipping,
          paymentMethod: params.paymentMethod,
          channel: params.channel || null,
          savedCardId: params.savedCardId,
          standardLines: normalizedStandardLines,
          customLines: normalizedCustomLines,
        }),
      )
      .digest('hex');

    return {
      currency,
      standardSubtotal,
      customSubtotal,
      shippingCost,
      discountAmount,
      subtotal,
      grandTotal,
      normalizedShipping,
      normalizedStandardLines,
      normalizedCustomLines,
      channel: params.channel,
      paymentMethod: params.paymentMethod,
      savedCardId: params.savedCardId,
      snapshotDigest,
    };
  }

  private assertExistingSessionMatchesRequest(
    session: any,
    attempt: any,
    params: {
      userId: string;
      shippingAddress: Record<string, any>;
      shippingState: string;
      paymentMethod: PaymentMethod;
      paymentData: Record<string, any>;
      gatewayPaymentData: Record<string, any>;
      validationSessionId?: string | null;
    },
  ) {
    if (
      session.buyerId &&
      String(session.buyerId) !== String(params.userId)
    ) {
      throw new NotFoundException('Checkout session not found');
    }
    if (
      session.paymentMethod &&
      session.paymentMethod !== PaymentMethod.PENDING_SELECTION &&
      session.paymentMethod !== params.paymentMethod
    ) {
      throw new ConflictException(
        'Payment method changed for an existing idempotency key. Start a fresh checkout session.',
      );
    }
    const existingState = String(
      this.asObject(session.summaryJson).shippingState ??
        this.asObject(session.shippingAddressJson).state ??
        '',
    )
      .trim()
      .toLowerCase();
    const requestedState = String(params.shippingState ?? '')
      .trim()
      .toLowerCase();
    if (existingState && requestedState && existingState !== requestedState) {
      throw new ConflictException(
        'Shipping state changed for an existing idempotency key. Start a fresh checkout session.',
      );
    }
    const requestedChannel = String(params.gatewayPaymentData.channel ?? '')
      .trim()
      .toUpperCase();
    const attemptChannel = String(attempt?.channel ?? '')
      .trim()
      .toUpperCase();
    if (
      attemptChannel &&
      requestedChannel &&
      attemptChannel !== requestedChannel
    ) {
      throw new ConflictException(
        'Payment channel changed for an existing idempotency key. Start a fresh checkout session.',
      );
    }
    const requestedSavedCardId = this.resolveSavedCardIdForSnapshot(
      params.paymentData,
    );
    if (
      requestedSavedCardId &&
      attempt?.savedPaymentMethodId &&
      attempt.savedPaymentMethodId !== requestedSavedCardId
    ) {
      throw new ConflictException(
        'Saved payment card changed for an existing idempotency key. Start a fresh checkout session.',
      );
    }
    const requestedValidationId = String(
      params.validationSessionId ?? '',
    ).trim();
    const attemptValidationId = String(
      attempt?.cardValidationSessionId ?? '',
    ).trim();
    if (
      requestedValidationId &&
      attemptValidationId &&
      requestedValidationId !== attemptValidationId
    ) {
      throw new ConflictException(
        'Card validation session changed for an existing idempotency key. Start a fresh checkout session.',
      );
    }
  }

  private doesSessionMatchUnifiedSnapshot(
    session: any,
    attempt: any,
    snapshot: ReturnType<PaymentService['computeUnifiedCheckoutSnapshot']>,
  ): boolean {
    if (!session || !attempt) return false;
    if (session.buyerId && session.buyerId !== attempt.buyerId) return false;
    if (
      String(session.currency || '')
        .trim()
        .toUpperCase() !== snapshot.currency
    ) {
      return false;
    }
    if (
      session.paymentMethod &&
      session.paymentMethod !== PaymentMethod.PENDING_SELECTION &&
      session.paymentMethod !== snapshot.paymentMethod
    ) {
      return false;
    }
    const requestedChannel = (snapshot.channel || '').trim().toUpperCase();
    const channelAtInit = String(
      this.asObject(attempt.requestSnapshot).channel ?? '',
    )
      .trim()
      .toUpperCase();
    const attemptChannel = String(attempt.channel ?? '')
      .trim()
      .toUpperCase();
    if (
      channelAtInit !== requestedChannel &&
      attemptChannel !== requestedChannel
    ) {
      return false;
    }
    const attemptReqSavedCard = this.resolveSavedCardIdForSnapshot(
      this.asObject(attempt.requestSnapshot),
    );
    const attemptSavedCard =
      attempt.savedPaymentMethodId ?? attemptReqSavedCard ?? null;
    if ((attemptSavedCard ?? null) !== (snapshot.savedCardId ?? null)) {
      return false;
    }

    const summarySnapshot = this.asObject(session.summaryJson);
    if (typeof summarySnapshot.snapshotDigest === 'string') {
      return summarySnapshot.snapshotDigest === snapshot.snapshotDigest;
    }

    const sessionLines = Array.isArray(session.lines) ? session.lines : null;
    if (!sessionLines) return false;
    if (
      !minorUnitsEqual(
        Number(session.grandTotal ?? attempt.amount ?? 0),
        snapshot.grandTotal,
        snapshot.currency,
      ) ||
      !minorUnitsEqual(
        Number(session.shippingCost ?? 0),
        snapshot.shippingCost,
        snapshot.currency,
      )
    ) {
      return false;
    }

    const sessionShipping = this.normalizeShippingSnapshotForDigest(
      this.asObject(session.shippingAddressJson),
      String(summarySnapshot.shippingState ?? ''),
    );
    if (
      this.stableJsonSerialize(sessionShipping) !==
      this.stableJsonSerialize(snapshot.normalizedShipping)
    ) {
      return false;
    }

    const activeLines = sessionLines.filter(
      (line: any) => line.status !== CheckoutSessionLineStatus.CANCELLED,
    );
    const expectedLineCount =
      snapshot.normalizedStandardLines.length +
      snapshot.normalizedCustomLines.length;
    if (activeLines.length !== expectedLineCount) return false;

    const existingStd = activeLines
      .filter(
        (line: any) => line.lineType === CheckoutSessionLineType.STANDARD_ITEM,
      )
      .map((line: any) => ({
        productId: String(line.productId ?? ''),
        selectedSize: line.selectedSize ?? null,
        selectedColor: line.selectedColor ?? null,
        quantity: Number(line.quantity ?? 0),
        lineTotalMinor: Number(
          toExactMinorUnits(line.lineTotal ?? 0, line.currency ?? snapshot.currency, {
            allowZero: true,
          }),
        ),
        currency: String(line.currency ?? snapshot.currency).toUpperCase(),
      }))
      .sort((a, b) =>
        this.stableJsonSerialize(a).localeCompare(this.stableJsonSerialize(b)),
      );
    const expectedStd = snapshot.normalizedStandardLines
      .map((line) => ({
        productId: line.productId,
        selectedSize: line.selectedSize,
        selectedColor: line.selectedColor,
        quantity: line.quantity,
        lineTotalMinor: line.lineTotalMinor,
        currency: line.currency,
      }))
      .sort((a, b) =>
        this.stableJsonSerialize(a).localeCompare(this.stableJsonSerialize(b)),
      );
    if (
      this.stableJsonSerialize(existingStd) !==
      this.stableJsonSerialize(expectedStd)
    ) {
      return false;
    }

    const existingCustom = activeLines
      .filter(
        (line: any) => line.lineType === CheckoutSessionLineType.CUSTOM_ORDER,
      )
      .map((line: any) => ({
        checkoutIntentId: String(line.checkoutIntentId ?? ''),
        lineTotalMinor: Number(
          toExactMinorUnits(line.lineTotal ?? 0, line.currency ?? snapshot.currency, {
            allowZero: true,
          }),
        ),
        currency: String(line.currency ?? snapshot.currency).toUpperCase(),
      }))
      .sort((a, b) =>
        this.stableJsonSerialize(a).localeCompare(this.stableJsonSerialize(b)),
      );
    const expectedCustom = snapshot.normalizedCustomLines
      .map((line) => ({
        checkoutIntentId: line.checkoutIntentId,
        lineTotalMinor: line.lineTotalMinor,
        currency: line.currency,
      }))
      .sort((a, b) =>
        this.stableJsonSerialize(a).localeCompare(this.stableJsonSerialize(b)),
      );

    return (
      this.stableJsonSerialize(existingCustom) ===
      this.stableJsonSerialize(expectedCustom)
    );
  }

  private async recordAdditionalCaptureForReview(
    tx: Prisma.TransactionClient,
    attempt: NonNullable<PaymentAttemptRecord>,
    capture: {
      disposition: CaptureDisposition;
      settledTransactionId: string | null;
      providerTransactionId: string | null;
      amount: number | null;
      currency: string | null;
      discoverySource: string;
      correlationId: string;
    },
  ): Promise<void> {
    const liabilityLedgerTxId =
      capture.disposition === 'EXCESS_REVIEW'
        ? await this.postExcessCaptureLiability(tx, attempt, capture.providerTransactionId)
        : null;
    await tx.paymentEvent.create({
      data: {
        paymentAttemptId: attempt.id,
        type: 'ADDITIONAL_CAPTURE_DETECTED',
        source: capture.discoverySource,
        correlationId: capture.correlationId,
        providerEventType: 'charge.success',
        providerEventReceivedAt: new Date(),
        processedAt: new Date(),
        payload: {
          reference: attempt.reference,
          attemptStatus: attempt.status,
          disposition: capture.disposition,
          settledTransactionId: capture.settledTransactionId,
          providerTransactionId: capture.providerTransactionId,
          amount: capture.amount,
          currency: capture.currency,
          liabilityLedgerTxId,
        } as Prisma.InputJsonValue,
      },
    });
    const bookedCopy = liabilityLedgerTxId
      ? 'It is booked as unapplied customer funds owed to the buyer; refund or reconcile it.'
      : 'It was not booked to the ledger; reconcile it manually.';
    const dedupeKey = `payment-additional-capture:${capture.providerTransactionId ?? attempt.id}`;
    await (tx as any).operationalAlert?.upsert?.({
      where: { dedupeKey },
      create: {
        category: 'PAYMENT',
        severity: 'CRITICAL',
        event: 'PAYMENT_ADDITIONAL_CAPTURE',
        title: 'Additional provider capture needs finance review',
        message: `${attempt.provider} confirmed another capture (${capture.currency ?? attempt.currency} ${capture.amount ?? 'unknown'}) for ${attempt.reference}, which is already ${attempt.status === 'PAID' ? 'paid' : 'flagged as a late capture'}. It was recorded without fulfilment. ${bookedCopy}`,
        userId: attempt.buyerId,
        entityType: 'PaymentAttempt',
        entityId: attempt.id,
        correlationId: capture.correlationId,
        dedupeKey,
        metadata: {
          reference: attempt.reference,
          disposition: capture.disposition,
          settledTransactionId: capture.settledTransactionId,
          providerTransactionId: capture.providerTransactionId,
          discoverySource: capture.discoverySource,
          liabilityLedgerTxId,
        } as Prisma.InputJsonValue,
      },
      update: {
        lastSeenAt: new Date(),
        occurrenceCount: { increment: 1 },
      },
    });
  }

  private async postExcessCaptureLiability(
    tx: Prisma.TransactionClient,
    attempt: NonNullable<PaymentAttemptRecord>,
    providerTransactionId: string | null,
  ): Promise<string | null> {
    if (!this.ledgerService) return null;
    const identity = captureEvidenceIdentity(attempt, providerTransactionId);
    if (!identity) return null;
    const evidence = await tx.paymentCaptureEvidence.findUnique({
      where: { provider_environment_providerTransactionId: identity },
      select: { id: true, amountMinor: true, currency: true },
    });
    if (
      !evidence ||
      evidence.amountMinor <= 0n ||
      evidence.amountMinor > BigInt(Number.MAX_SAFE_INTEGER)
    ) {
      return null;
    }
    const ledgerTx = await this.ledgerService.postExcessCaptureUnappliedReceived(tx, {
      captureEvidenceId: evidence.id,
      paymentAttemptId: attempt.id,
      paymentReference: attempt.reference,
      providerTransactionId: identity.providerTransactionId,
      totalAmount: providerMinorToMajorDecimal(evidence.amountMinor.toString(), evidence.currency),
      currency: evidence.currency,
    });
    return ledgerTx?.id ?? null;
  }

  private async readStandardRecoveryDecisionAttempt(reference: string, buyerId: string) {
    const attempt = await this.prisma.paymentAttempt.findUnique({ where: { reference } });
    if (!attempt || attempt.buyerId !== buyerId || !/^TH-UC-[A-Za-z0-9-]{1,110}$/.test(reference) ||
        attempt.provider !== 'PAYSTACK' || attempt.paystackEnvironment !== 'test' ||
        process.env.PAYSTACK_DEPLOYMENT?.trim().toLowerCase() !== 'sit' || !sandboxActorAllowed(buyerId) ||
        this.asObject(attempt.requestSnapshot).customerFeePolicy !== PAYSTACK_LOCAL_CUSTOMER_FEE_POLICY) throw new NotFoundException('Payment recovery unavailable');
    return attempt;
  }

  private async priorStandardDecisionAllowed(attempt: NonNullable<PaymentAttemptRecord>,
    prior: NonNullable<Awaited<ReturnType<PrismaService['standardDeliveryRecoveryDecision']['findUnique']>>>) {
    if (prior.paymentAttemptId !== attempt.id || prior.buyerId !== attempt.buyerId ||
        prior.reference !== attempt.reference || prior.checkoutSessionId !== attempt.checkoutSessionId ||
        prior.providerTransactionId !== attempt.providerTransactionId ||
        !/^[a-f0-9]{64}$/.test(prior.proposalDigest) ||
        !['ACCEPT_UPDATED_TERMS','REFUND_REVIEW'].includes(prior.choice) ||
        (prior.choice === 'ACCEPT_UPDATED_TERMS' && (attempt.status !== 'PAID' || attempt.orderIds.length !== 1)) ||
        (prior.choice === 'REFUND_REVIEW' && attempt.orderIds.length !== 0)) return false;
    // A general rollout must not bypass missing/malformed historic pilot evidence.
    if (process.env.STANDARD_DELIVERY_RECOVERY_ENABLED === 'true' && this.standardDeliveryFlag()) {
      const [pilot, boundEvents] = await Promise.all([
        this.prisma.standardDeliveryPilotPermit.findUnique({where:{reference:attempt.reference},select:{id:true}}),
        this.prisma.paymentEvent.count({where:{paymentAttemptId:attempt.id,type:'STANDARD_DELIVERY_PILOT_BOUND'}}),
      ]);
      if (!pilot && boundEvents === 0) return true;
    }
    return priorBoundPilotDecisionAllowed(this.prisma,attempt,prior);
  }

  private async freshStandardDecisionProof(attempt: NonNullable<PaymentAttemptRecord>) {
    if (attempt.status !== 'EXPIRED' || !this.asObject(attempt.responseSnapshot).lateProviderCaptureDetectedAt ||
        !attempt.holdReleasedAt || !attempt.providerTransactionId) throw deliveryRequote();
    const verified = await this.verifyPaystackAttempt(attempt);
    const fee = verified.evidence.customerFeeProof;
    if (verified.status !== 'PAID' || verified.evidence.outcome !== 'CONFIRMED' || fee?.outcome !== 'PROVEN' ||
        verified.reference !== attempt.reference || verified.transactionId !== attempt.providerTransactionId ||
        verified.currency !== 'NGN' || verified.amount === null ||
        toExactMinorUnits(verified.amount, 'NGN') !== BigInt(fee.grossMinor)) throw deliveryRequote();
    return verified;
  }

  async getStandardDeliveryRecoveryProposal(reference: string, buyerId: string) {
    const attempt = await this.readStandardRecoveryDecisionAttempt(reference, buyerId);
    const prior = await this.prisma.standardDeliveryRecoveryDecision.findUnique({ where: { paymentAttemptId: attempt.id } });
    if (prior) {
      if (!(await this.priorStandardDecisionAllowed(attempt,prior))) throw new NotFoundException('Payment recovery unavailable');
      return { status: prior.choice === 'REFUND_REVIEW' ? 'REFUND_REVIEW_REQUESTED' : 'UPDATED_TERMS_ACCEPTED',
        reference, orderIds: attempt.orderIds };
    }
    if (!(await this.standardRecoveryAllowed(attempt))) throw new NotFoundException('Payment recovery unavailable');
    const verified = await this.freshStandardDecisionProof(attempt);
    const result = await this.tryRecoverRecordedSellerDelivery(attempt, verified, 'buyer-explicit-recovery', { kind: 'PROPOSAL' });
    if (result?.kind !== 'PROPOSAL') throw deliveryRequote();
    return result.proposal;
  }

  async decideStandardDeliveryRecovery(reference: string, buyerId: string, proposalId: string,
    choice: 'ACCEPT_UPDATED_TERMS' | 'REFUND_REVIEW') {
    const attempt = await this.readStandardRecoveryDecisionAttempt(reference, buyerId);
    const prior = await this.prisma.standardDeliveryRecoveryDecision.findUnique({ where: { paymentAttemptId: attempt.id } });
    if (prior) {
      if (prior.proposalDigest !== proposalId || prior.choice !== choice || !(await this.priorStandardDecisionAllowed(attempt,prior))) throw deliveryRequote();
      return { status: choice === 'REFUND_REVIEW' ? 'REFUND_REVIEW_REQUESTED' : 'PAID', reference, orderIds: attempt.orderIds };
    }
    if (!(await this.standardRecoveryAllowed(attempt))) throw new NotFoundException('Payment recovery unavailable');
    const verified = await this.freshStandardDecisionProof(attempt);
    const result = await this.tryRecoverRecordedSellerDelivery(attempt, verified, 'buyer-explicit-recovery', { kind: choice, proposalId });
    if (result?.kind === 'PLACED') return { status: 'PAID', reference, orderIds: [result.orderId] };
    if (result?.kind === 'REFUND_REVIEW') return { status: 'REFUND_REVIEW_REQUESTED', reference, orderIds: [] };
    throw deliveryRequote();
  }

  private displayRecoveryTerms(terms: StandardRecoveryTermsV2 | null) {
    if (!terms) return null;
    return { currency: terms.currency, subtotalMinor: terms.subtotalMinor, shippingMinor: terms.shippingMinor,
      netMinor: terms.netMinor, feeMinor: terms.feeMinor, grossMinor: terms.grossMinor,
      items: terms.lines.map(line => ({ name: line.itemName, size: line.size, color: line.color,
        quantity: line.quantity, unitMinor: line.unitMinor })), delivery: terms.delivery.map(window => ({
          methodId: window.methodId, earliestDate: window.earliestDate,
          latestDate: window.latestDate, rateMinor: window.rateMinor,
        })), sellerTerms: terms.sellerTerms.map(terms => ({
          returnsPolicyVersion: terms.returnsPolicyVersion, cancellationPolicyVersion: terms.cancellationPolicyVersion,
        })), checkoutTermsVersion: terms.checkoutTermsVersion };
  }

  private async tryRecoverRecordedSellerDelivery(
    attempt: NonNullable<PaymentAttemptRecord>,
    verified: Awaited<ReturnType<PaymentService['verifyPaystackAttempt']>>,
    resolutionSource: 'terminal-capture' | 'buyer-explicit-recovery' = 'terminal-capture',
    action?: { kind: 'PROPOSAL' } | { kind: 'ACCEPT_UPDATED_TERMS' | 'REFUND_REVIEW'; proposalId: string },
  ) {
    const fee = verified.evidence.customerFeeProof;
    if (!(await this.standardRecoveryAllowed(attempt)) ||
        process.env.PAYSTACK_DEPLOYMENT?.trim().toLowerCase() !== 'sit' ||
        !attempt.buyerId || !sandboxActorAllowed(attempt.buyerId) || !attempt.checkoutSessionId ||
        attempt.subjectType !== PaymentSubjectType.UNIFIED_CHECKOUT || fee?.outcome !== 'PROVEN' ||
        verified.evidence.outcome !== 'CONFIRMED' || !verified.transactionId ||
        !attempt.paystackMerchantId || !this.ledgerService) return;
    const buyerId = attempt.buyerId;
    const ledger = this.ledgerService;
    const result = await this.prisma.$transaction(async tx => {
      const locked = await lockPaymentAttempt(tx, attempt.reference);
      if (!locked || locked.status === 'PAID' || locked.buyerId !== buyerId ||
          locked.customOrderId || locked.orderIds.length || !locked.holdReleasedAt || !locked.checkoutSessionId ||
          !(await this.standardRecoveryAllowed(locked, tx))) return null;
      const session = await lockCheckoutSession(tx, locked.checkoutSessionId);
      if (!session || session.buyerId !== buyerId || session.status !== 'EXPIRED' ||
          session.failureReason !== 'ATTEMPT_EXPIRED' || session.lines.length !== 1) return null;
      const line = session.lines[0], quoteId = this.asObject(session.summaryJson).standardDeliveryQuoteId;
      if (typeof quoteId !== 'string' || line.lineType !== CheckoutSessionLineType.STANDARD_ITEM ||
          line.status !== CheckoutSessionLineStatus.CANCELLED || !line.productId || !line.brandId || !line.cartItemId ||
          line.orderId || line.customOrderId) return null;
      const row = await tx.standardDeliveryCheckoutQuote.findFirst({ where: {
        id: quoteId, checkoutSessionId: session.id, buyerId, acceptedAt: { not: null },
      } });
      if (!row?.acceptedAt || !Array.isArray(row.windows) || row.windows.length !== 1 ||
          !row.offer || typeof row.offer !== 'object' || Array.isArray(row.offer)) return null;
      const prior = row.offer as unknown as Parameters<typeof preserveAcceptedStandardRecovery>[0];
      const window = this.asObject(row.windows[0]);
      if (typeof window.destinationId !== 'string' || typeof window.methodId !== 'string') return null;
      const selection: StandardDeliverySelectionDto = { addressId: row.addressId, destinationId: window.destinationId,
        sellers: [{sellerId:line.brandId,methodId:window.methodId}] };
      const accepted = preserveAcceptedStandardRecovery(prior,{
        buyerId, quoteId, acceptedAt:row.acceptedAt, terms:prior.terms,
      });
      if (!accepted) return null;
      const snapshot = this.asObject(locked.responseSnapshot);
      if (snapshot.supersededAt || snapshot.hasActivePaystackDispute || snapshot.hasLostPaystackChargeback ||
          snapshot.releasedBuyerDecision === 'REFUND_REVIEW_REQUESTED') return null;
      const [reservation,existingOrders,existingCustomOrders,unsettled,otherAttempts] = await Promise.all([
        tx.inventoryReservation.findMany({ where:{checkoutSessionLineId:line.id,productId:line.productId,status:'RELEASED',
          releaseReason:'ATTEMPT_EXPIRED'},take:2 }),
        tx.order.count({ where:{OR:[{paymentReference:attempt.reference},{unifiedCheckoutSessionId:session.id}]} }),
        tx.customOrder.count({where:{paymentReference:attempt.reference}}),
        tx.inventoryReservation.count({where:{checkoutSessionId:session.id,status:{in:['RESERVED','COMMITTED']}}}),
        tx.paymentAttempt.count({where:{checkoutSessionId:session.id,id:{not:locked.id},status:{in:['PENDING','PROCESSING','REQUIRES_ACTION','PAID']}}}),
      ]);
      if (reservation.length !== 1 || existingOrders || existingCustomOrders || unsettled || otherAttempts) return null;
      await tx.$queryRaw`SELECT "_id" FROM "User" WHERE "_id"=${buyerId}::uuid FOR SHARE`;
      await tx.$queryRaw`SELECT "_id" FROM "UserProfile" WHERE "userId"=${buyerId}::uuid FOR SHARE`;
      await tx.$queryRaw`SELECT "_id" FROM "Brand" WHERE "_id"=${line.brandId}::uuid FOR SHARE`;
      await tx.$queryRaw`SELECT "_id" FROM "StorePolicy" WHERE "brandId"=${line.brandId}::uuid FOR SHARE`;
      const inventory = await lockCheckoutProducts(tx,[line.productId]);
      await lockCheckoutVariants(tx,reservation.flatMap(item=>item.productVariantId?[item.productVariantId]:[]));
      const seller = await tx.brand.findUnique({where:{id:line.brandId},select:{ownerId:true}});
      if(!seller?.ownerId)return null;
      await tx.$queryRaw`SELECT "_id" FROM "User" WHERE "_id"=${seller.ownerId}::uuid FOR SHARE`;
      const brand = await tx.brand.findUnique({where:{id:line.brandId},select:{isStoreOpen:true,
        verificationStatus:true,owner:{select:OWNER_STANDING_SELECT}}});
      const shopper = await tx.user.findUnique({where:{id:buyerId},select:{status:true}});
      const fresh = await this.loadUnifiedStandardLineDrafts(buyerId,null,tx,line.cartItemId).catch(error=>{
        if(error instanceof BadRequestException) return [];
        throw error;
      });
      const matchesStock = fresh.length===1 && fresh[0].productId===line.productId && fresh[0].brandId===line.brandId &&
          fresh[0].quantity===reservation[0].quantity && fresh[0].variantId===reservation[0].productVariantId &&
          fresh[0].selectedSize===reservation[0].reservedSize && fresh[0].selectedColor===reservation[0].reservedColor;
      const now = new Date();
      const captured = process.env.STANDARD_DELIVERY_RECOVERY_ENABLED === 'true' && this.standardDeliveryFlag()
        ? undefined : await boundShopperPilot(tx, locked);
      if (!(process.env.STANDARD_DELIVERY_RECOVERY_ENABLED === 'true' && this.standardDeliveryFlag()) && !captured) return null;
      if (captured && captured.attemptId !== locked.id) return null;
      const pilot24h=Boolean(captured && accepted.terms.sellerTerms.length===1 &&
        accepted.terms.sellerTerms[0].cancellationPolicyVersion==='{"cancellation":"24h"}');
      const provedPilotFields=pilot24h ? provedPilot24hCaptureFields(locked,verified) : undefined;
      if (pilot24h && !provedPilotFields) return null; // Uncertain provider amounts/fee consent remain in review.
      const offer = matchesStock ? await this.buildSellerDeliveryOffer(tx,buyerId,selection,fresh,quoteId,now,captured ?? undefined) : null;
      const current = offer && this.checkoutDestinationMatches(offer.address,this.asObject(session.shippingAddressJson)) ? offer : null;
      if (!current && !action) return null;
      const proof = { buyerId, attemptId:locked.id, providerNamespace:`PAYSTACK:test:${attempt.paystackMerchantId}`,
        transactionId:verified.transactionId!, currency:'NGN',netMinor:fee.orderNetMinor,feeMinor:fee.feeMinor,grossMinor:fee.grossMinor };
      const classification = classifyStandardRecovery(accepted,proof,current?.offer.terms ?? null,{
        sellerEligible:brand?.isStoreOpen===true&&brand.verificationStatus==='APPROVED'&&!ownerRestrictsDelegates(brand.owner),
        shopperEligible:shopper?.status==='ACTIVE',exactStockAvailable:matchesStock&&isSellableAfterLock(inventory.get(line.productId)),
      },current?.windows[0].checkoutDate ?? now.toISOString().slice(0,10));
      const captureProof = { attemptId:locked.id,buyerId,reference:attempt.reference,merchant:attempt.paystackMerchantId!,
        transactionId:verified.transactionId!,currency:'NGN',netMinor:fee.orderNetMinor,feeMinor:fee.feeMinor,grossMinor:fee.grossMinor };
      let recoveryDecisionId: string | undefined;
      if (action) {
        if (classification.kind === 'MATCH') return null;
        await validateRecordedLateCaptureLiability(tx, captureProof);
        const expiresAt = new Date((Math.floor(now.getTime() / 300000) + 1) * 300000);
        const proposalId = createHash('sha256').update(this.stableJsonSerialize({
          buyerId, reference: attempt.reference, attemptId: locked.id, sessionId: session.id, quoteId,
          transactionId: verified.transactionId, accepted, originalWindows: row.windows,
          current: current?.offer.terms ?? null, windows: current?.windows ?? null, fee,
          classification, expiresAt: expiresAt.toISOString(),
        })).digest('hex');
        const canAcceptUpdatedTerms = Boolean(current && classification.kind === 'CONFIRM' &&
          classification.changes.every(change => change === 'DELIVERY'));
        const proposal = { status: 'DECISION_REQUIRED' as const, reference: attempt.reference, proposalId,
          expiresAt: expiresAt.toISOString(), canAcceptUpdatedTerms, canRequestRefundReview: true,
          original: this.displayRecoveryTerms(accepted.terms), current: this.displayRecoveryTerms(current?.offer.terms ?? null),
          changes: classification.kind === 'CONFIRM' ? classification.changes : [],
          reason: classification.kind === 'REVIEW' ? classification.reason : null };
        if (action.kind === 'PROPOSAL') return { kind: 'PROPOSAL' as const, proposal };
        if (action.proposalId !== proposalId || (action.kind === 'ACCEPT_UPDATED_TERMS' && (!canAcceptUpdatedTerms ||
            !ledger.postBuyerFundedPaymentProviderFee || !this.standardOrderFinanceSyncService?.ensureHoldsForReferenceInTransaction))) throw deliveryRequote();
        const decision = await tx.standardDeliveryRecoveryDecision.create({ data: {
          id: uuidv4(), paymentAttemptId: locked.id, checkoutSessionId: session.id, buyerId, reference: attempt.reference,
          providerTransactionId: verified.transactionId!, originalQuoteId: quoteId, proposalDigest: proposalId,
          choice: action.kind, acceptedAt: now, expiresAt, originalOffer: accepted as unknown as Prisma.InputJsonValue,
          originalWindows: row.windows as Prisma.InputJsonValue,
          currentOffer: current ? current.offer as unknown as Prisma.InputJsonValue : Prisma.JsonNull,
          currentWindows: current ? current.windows as unknown as Prisma.InputJsonValue : Prisma.JsonNull,
          currency: 'NGN', netMinor: BigInt(fee.orderNetMinor), feeMinor: BigInt(fee.feeMinor), grossMinor: BigInt(fee.grossMinor),
        } });
        if (action.kind === 'REFUND_REVIEW') {
          await tx.paymentAttempt.update({ where: { id: locked.id }, data: { responseSnapshot: {
            ...snapshot, releasedBuyerDecision: 'REFUND_REVIEW_REQUESTED', recoveryAction: 'REFUND_REVIEW',
            recoveryMessage: 'You requested a refund review of your original payment. No refund has been sent.',
            buyerPaymentReviewNoticeActive: true,
          } as Prisma.InputJsonValue } });
          await tx.paymentEvent.create({ data: { paymentAttemptId: locked.id, type: 'STANDARD_DELIVERY_REFUND_REVIEW_REQUESTED',
            source: 'buyer-explicit-recovery', correlationId: locked.correlationId, processedAt: now,
            payload: { buyerId, reference: locked.reference, decisionId: decision.id, proposalId } } });
          const dedupeKey = `buyer-released-capture-refund-review:${locked.id}`;
          await tx.operationalAlert.upsert({ where: { dedupeKey }, create: { dedupeKey, category: 'PAYMENT', severity: 'WARNING',
            event: 'BUYER_RELEASED_CAPTURE_REFUND_REVIEW_REQUESTED', entityType: 'PaymentAttempt', entityId: locked.id,
            message: `Shopper requested refund review for reference ${locked.reference}. No provider refund has been sent.`,
            metadata: { reference: locked.reference, decisionId: decision.id, currency: 'NGN', grossMinor: fee.grossMinor, feeMinor: fee.feeMinor } },
            update: { lastSeenAt: now } });
          return { kind: 'REFUND_REVIEW' as const };
        }
        recoveryDecisionId = decision.id;
      } else if (classification.kind !== 'MATCH') return null;
      if(!current || !ledger.postBuyerFundedPaymentProviderFee ||
          !this.standardOrderFinanceSyncService?.ensureHoldsForReferenceInTransaction) {
        if (recoveryDecisionId) throw deliveryRequote();
        return null;
      }
      return adoptRecordedLateCaptureLiability(tx,ledger,captureProof,async()=>{
        await this.reserveUnifiedStandardLineInventory(tx,session.id,line.id,fresh[0],new Date(now.getTime()+60000),inventory);
        const restored=await tx.checkoutSessionLine.updateMany({where:{id:line.id,checkoutSessionId:session.id,status:'CANCELLED'},data:{status:'RESERVED'}});
        if(restored.count!==1) throw deliveryRequote();
        await ledger.postBuyerFundedPaymentProviderFee(tx,{paymentAttemptId:locked.id,paymentReference:locked.reference,
          currency:'NGN',feeAmount:providerMinorToMajorDecimal(String(fee.feeMinor),'NGN')});
        const paid=await tx.paymentAttempt.update({where:{id:locked.id},data:{
          status:'PAID',confirmedAt:now,finalizedAt:now,lastVerifiedAt:now,
          failureCode:null,failureMessage:null,providerReference:verified.reference,
          responseSnapshot:{...snapshot,providerCustomerFeeBreakdown:fee,providerVerificationStatus:'PAID',
            providerVerificationTransactionId:verified.transactionId,...(provedPilotFields ?? {}),requiresRefundOrManualReconciliation:false,
            lateCaptureRecoveryState:'RECONCILED_PAID',buyerPaymentReviewNoticeActive:false} as Prisma.InputJsonValue,
        }});
        const finalized=await this.finalizeUnifiedCheckoutInTx(tx,attempt.reference,buyerId,recoveryDecisionId);
        if(!finalized||finalized.orderIds.length!==1||finalized.customOrderIds.length)throw deliveryRequote();
        const committedReservations=await tx.inventoryReservation.count({where:{checkoutSessionLineId:line.id,status:'COMMITTED',quantity:line.quantity}});
        if(committedReservations!==1)throw deliveryRequote();
        await this.standardOrderFinanceSyncService.ensureHoldsForReferenceInTransaction(tx,attempt.reference);
        await this.stageBuyerPaymentStatusNotice(tx,paid,'PAID');
        if (resolutionSource === 'buyer-explicit-recovery') await tx.paymentEvent.create({ data: {
          paymentAttemptId: locked.id, type: 'STANDARD_CAPTURE_EXPLICIT_RECOVERY_APPLIED',
          source: resolutionSource, correlationId: locked.correlationId, processedAt: now,
          payload: { buyerId, reference: locked.reference, orderId: finalized.orderIds[0],
            providerTransactionId: verified.transactionId, quoteId },
        } });
        return {kind:'PLACED' as const,orderId:finalized.orderIds[0],finalized};
      });
    },{isolationLevel:Prisma.TransactionIsolationLevel.Serializable});
    if(result?.kind === 'PLACED') await this.postUnifiedCheckoutFinalizationSideEffects(attempt.reference,buyerId,result.finalized)
      .catch(error=>this.logger.error(`Recovered seller delivery side effects pending: ${this.extractErrorMessage(error)}`));
    return result;
  }

  private async recordLatePaymentOnTerminalAttempt(
    attempt: NonNullable<PaymentAttemptRecord>,
    gateway: string,
    payload: Record<string, any>,
    payloadAmount: number | null,
    payloadCurrency: string | null,
    providerTransactionId: string | null,
    providerEventKey: string,
    correlationId: string,
    discoverySource = 'webhook-reconcile',
  ): Promise<void> {
    let sellerVerified: Awaited<ReturnType<PaymentService['verifyPaystackAttempt']>> | null = null;
    const existingGeneralRecovery = process.env.STANDARD_DELIVERY_RECOVERY_ENABLED === 'true' && this.standardDeliveryFlag();
    const boundCandidate = !existingGeneralRecovery && providerTransactionId && payloadCurrency === 'NGN' && payloadAmount !== null
      ? await boundPilotCaptureCandidate(this.prisma, attempt).catch(() => null) : null;
    const exactCandidate = (() => {
      try { return boundCandidate && payloadAmount !== null && toExactMinorUnits(payloadAmount, 'NGN') === boundCandidate.grossMinor; }
      catch { return false; }
    })();
    if (this.asObject(attempt.requestSnapshot).customerFeePolicy === PAYSTACK_LOCAL_CUSTOMER_FEE_POLICY &&
        (existingGeneralRecovery || exactCandidate) &&
        process.env.PAYSTACK_DEPLOYMENT?.trim().toLowerCase() === 'sit' && !!attempt.buyerId &&
        sandboxActorAllowed(attempt.buyerId) && attempt.checkoutSessionId) {
      const session = await this.prisma.checkoutSession.findUnique({where:{id:attempt.checkoutSessionId},select:{summaryJson:true}});
      if(typeof this.asObject(session?.summaryJson).standardDeliveryQuoteId==='string') {
        const verified = await this.verifyPaystackAttempt(attempt).catch(() => null);
        const fee = verified?.evidence.customerFeeProof;
        if(verified?.evidence.outcome==='CONFIRMED' && fee?.outcome==='PROVEN' && verified.transactionId===providerTransactionId &&
            verified.currency===payloadCurrency && payloadAmount!==null &&
            toExactMinorUnits(payloadAmount,'NGN')===BigInt(fee.grossMinor)) sellerVerified=verified;
      }
    }
    if (!sellerVerified && this.asObject(attempt.requestSnapshot).customerFeePolicy === PAYSTACK_LOCAL_CUSTOMER_FEE_POLICY) {
      // A terminal late capture can require different refund funding. Preserve
      // authenticated gross evidence but require an operator to reconcile net/fee.
      await this.prisma.$transaction(async (tx) => {
        const locked = await lockPaymentAttempt(tx, attempt.reference);
        if (!locked) return;
        await registerCaptureEvidence(tx, {
          attempt: locked, providerTransactionId, amount: payloadAmount,
          currency: payloadCurrency, disposition: 'UNRESOLVED_REVIEW', source: discoverySource,
        });
      });
      await this.recordProviderEvidenceDiscrepancy(attempt, {
        outcome: 'DISCREPANCY', reasons: ['CUSTOMER_FEE_UNVERIFIED'],
        rawStatus: 'success', reference: attempt.reference, transactionId: providerTransactionId,
        currency: payloadCurrency, amountMinor: payloadAmount == null ? null : Math.round(payloadAmount * 100),
        expectedMinor: Number(toExactMinorUnits(attempt.amount, attempt.currency)),
      }, discoverySource, providerEventKey, correlationId, 'BUYER_FEE_LATE_CAPTURE_REVIEW');
      return;
    }
    const nowIso = new Date().toISOString();
    let recordedNewCapture = false;
    await this.prisma.$transaction(async (tx) => {
      const locked = await lockPaymentAttempt(tx, attempt.reference);
      if (!locked) return;

      const snapshot = this.asObject(locked.responseSnapshot);
      const alreadyLateCaptured = Boolean(snapshot.lateProviderCaptureDetectedAt);
      const settledTransactionId =
        locked.status === 'PAID'
          ? locked.providerTransactionId
          : alreadyLateCaptured
            ? (snapshot.lateProviderTransactionId ?? locked.providerTransactionId)
            : null;
      const captureDisposition = classifyAdditionalCapture({
        attemptStatus: locked.status,
        alreadyLateCaptured,
        settledTransactionId,
        incomingTransactionId: providerTransactionId,
      });
      const newCaptureEvidence = await registerCaptureEvidence(tx, {
        attempt: locked,
        providerTransactionId,
        amount: payloadAmount,
        currency: payloadCurrency,
        disposition: captureDisposition,
        source: discoverySource,
      });
      if (sellerVerified && !newCaptureEvidence) {
        const previous = await tx.paymentCaptureEvidence.findFirst({where:{paymentAttemptId:locked.id,
          provider:'PAYSTACK',environment:'test',providerTransactionId:providerTransactionId??'',disposition:'LATE_LIABILITY'}});
        if(!previous)return;
      }
      const additionalCapture =
        captureDisposition === 'EXCESS_REVIEW' ||
        (captureDisposition === 'UNRESOLVED_REVIEW' && Boolean(providerTransactionId));
      if (additionalCapture) {
        if (newCaptureEvidence) {
          await this.recordAdditionalCaptureForReview(tx, locked, {
            disposition: captureDisposition,
            settledTransactionId: settledTransactionId ?? null,
            providerTransactionId: providerTransactionId ?? null,
            amount: payloadAmount,
            currency: payloadCurrency,
            discoverySource,
            correlationId,
          });
        }
        return;
      }
      if (locked.status === 'PAID') return;

      const alreadySameEvent = Boolean(
        snapshot.lateProviderCaptureDetectedAt &&
          (snapshot.lateProviderEventKey === providerEventKey ||
            discoverySource !== 'webhook-reconcile'),
      );
      if (alreadySameEvent) {
        return;
      }
      recordedNewCapture = true;
      const disposition = snapshot.supersededAt
        ? 'SUPERSEDED_REFUND_OR_RECONCILE'
        : 'TERMINAL_REFUND_OR_RECONCILE';

      const recoveryRow = await this.lateCaptureRecovery?.recordConfirmedLateCapture(
        tx,
        {
          attempt: {
            id: locked.id,
            reference: locked.reference,
            buyerId: locked.buyerId,
            provider: locked.provider,
            providerMode: locked.providerMode,
            providerTransactionId: locked.providerTransactionId,
            amount: locked.amount,
            currency: locked.currency,
          },
          payloadAmount,
          payloadCurrency,
          providerTransactionId,
          providerEventKey,
          disposition,
          discoverySource,
        },
      );

      if (shouldStageBuyerReviewNotice(snapshot)) await this.stageBuyerPaymentStatusNotice(tx, locked, 'REVIEW');
      await tx.paymentAttempt.update({
        where: { id: locked.id },
        data: {
          providerTransactionId:
            providerTransactionId ?? locked.providerTransactionId,
          lateCaptureNextCheckAt: null,
          responseSnapshot: {
            ...snapshot,
            buyerPaymentReviewNoticeStaged: true,
            buyerPaymentReviewNoticeActive: true,
            lateProviderCaptureDetectedAt:
              snapshot.lateProviderCaptureDetectedAt ?? nowIso,
            lateProviderCaptureAmount: payloadAmount,
            lateProviderCaptureCurrency: payloadCurrency,
            lateProviderTransactionId: providerTransactionId,
            lateProviderEventKey: providerEventKey,
            lateCaptureCheckedAt: nowIso,
            lateCaptureRecoveryState: recoveryRow
              ? toSnapshotRecoveryState(recoveryRow.status)
              : (snapshot.lateCaptureRecoveryState ?? 'PENDING_RECOVERY_REVIEW'),
            lateCaptureRecoveryId:
              recoveryRow?.id ?? snapshot.lateCaptureRecoveryId ?? null,
            lateCaptureDisposition: disposition,
            requiresRefundOrManualReconciliation: true,
          } as Prisma.InputJsonValue,
        },
      });

      await tx.paymentEvent.create({
        data: {
          paymentAttemptId: locked.id,
          type: 'LATE_PAYMENT_ON_TERMINAL_ATTEMPT',
          source: discoverySource,
          correlationId,
          providerEventType: 'charge.success',
          providerEventReceivedAt: new Date(),
          processedAt: new Date(),
          payload: {
            previousStatus: locked.status,
            reference: locked.reference,
            checkoutSessionId: locked.checkoutSessionId ?? null,
            amount: payloadAmount,
            currency: payloadCurrency,
            providerTransactionId,
            providerEventKey,
            superseded: Boolean(snapshot.supersededAt),
            disposition,
            recoveryId: recoveryRow?.id ?? null,
            rawPayload: payload,
          } as Prisma.InputJsonValue,
        },
      });

      await tx.operationalAlert?.upsert?.({
        where: { dedupeKey: `late-payment-terminal:${locked.id}` },
        create: {
          category: 'PAYMENT',
          severity: 'CRITICAL',
          event: 'LATE_PAYMENT_ON_TERMINAL_ATTEMPT',
          title: `Late provider capture on ${locked.status} attempt`,
          message: `${gateway} reported PAID (${payloadCurrency ?? locked.currency} ${payloadAmount ?? locked.amount}) for ${locked.status} attempt ${locked.reference}. Do not auto-fulfill; refund or reconcile manually.`,
          userId: locked.buyerId,
          entityType: 'PaymentAttempt',
          entityId: locked.id,
          correlationId,
          dedupeKey: `late-payment-terminal:${locked.id}`,
          metadata: {
            reference: locked.reference,
            checkoutSessionId: locked.checkoutSessionId ?? null,
            previousStatus: locked.status,
            disposition,
            discoverySource,
            recoveryId: recoveryRow?.id ?? null,
            amount: payloadAmount,
            currency: payloadCurrency,
            providerTransactionId,
          } as Prisma.InputJsonValue,
        },
        update: {
          severity: 'CRITICAL',
          lastSeenAt: new Date(),
          occurrenceCount: { increment: 1 },
          correlationId,
        },
      });
    });

    if (sellerVerified) {
      await this.tryRecoverRecordedSellerDelivery(attempt,sellerVerified).catch(() => {
        this.logger.warn('Seller delivery capture remains in review after an atomic recovery attempt');
      });
    }
    if (recordedNewCapture) {
      this.emitReliabilityAlert('LATE_PAYMENT_ON_TERMINAL_ATTEMPT', {
        gateway,
        reference: attempt.reference,
        paymentAttemptId: attempt.id,
        previousStatus: attempt.status,
        discoverySource,
        amount: payloadAmount,
        currency: payloadCurrency,
        providerTransactionId,
        correlationId,
      });
    }
  }

  async reconcileLateCaptureToPaid(
    idOrReference: string,
    actorId: string,
    options?: {
      note?: string;
      expectedReference?: string;
      ipAddress?: string | null;
      userAgent?: string | null;
    },
  ) {
    if (!this.lateCaptureRecovery) {
      throw new ConflictException('Late-capture recovery service unavailable');
    }

    const now = new Date();
    const note =
      String(options?.note ?? '')
        .trim()
        .slice(0, 500) ||
      'Authorized late-capture reconciliation against valid original transaction';

    const outcome = await this.prisma.$transaction(
      async (tx) => {
        const { recovery, attempt } =
          await this.lateCaptureRecovery!.loadAndLockTarget(
            tx,
            idOrReference,
            options?.expectedReference,
          );

        if (attempt.status === 'PAID') {
          throw new ConflictException('LATE_CAPTURE_ALREADY_APPLIED_AS_PAID');
        }
        if (
          recovery.status !== LateCaptureRecoveryStatus.DETECTED &&
          recovery.status !== LateCaptureRecoveryStatus.REFUND_FAILED
        ) {
          throw new ConflictException(
            `LATE_CAPTURE_RECONCILE_BLOCKED_IN_STATE_${recovery.status}`,
          );
        }

        const [stdRefunds, customRefunds] = await Promise.all([
          (tx as any).standardOrderRefund?.count?.({
            where: {
              paymentAttemptId: attempt.id,
              status: { notIn: ['FAILED', 'CANCELLED', 'REJECTED'] },
            },
          }) ?? 0,
          (tx as any).customOrderQueueRefund?.count?.({
            where: {
              paymentAttemptId: attempt.id,
              status: { notIn: ['FAILED', 'CANCELLED', 'REJECTED'] },
            },
          }) ?? 0,
        ]);
        if (stdRefunds > 0 || customRefunds > 0) {
          throw new ConflictException(
            'LATE_CAPTURE_HAS_ACTIVE_OR_SETTLED_REFUNDS',
          );
        }

        const fulfillable = await this.canAttemptStillFulfillSafely(
          attempt,
          now,
          {
            tx,
            requireUnexpiredTarget: true,
          },
        );
        if (!fulfillable) {
          throw new ConflictException(
            'LATE_CAPTURE_TARGET_NO_LONGER_FULFILLABLE',
          );
        }

        const ensured =
          await this.lateCaptureRecovery!.ensureUnappliedLedgerPostedInTx(
            tx,
            recovery,
            attempt,
          );

        let reversalTx: any = null;
        if (
          this.ledgerService &&
          new Prisma.Decimal(ensured.captureAmount ?? 0).greaterThan(0)
        ) {
          reversalTx =
            await this.ledgerService.postLateCaptureReconciliationReversal(tx, {
              recoveryId: ensured.id,
              paymentAttemptId: attempt.id,
              paymentReference: attempt.reference,
              totalAmount: ensured.captureAmount,
              currency: String(ensured.captureCurrency || attempt.currency),
              createdById: actorId,
              metadata: { note },
            });
        }

        const settlement = await this.fxRateService.resolveSettlement({
          attempt,
          gateway: attempt.provider,
          payload: this.asObject(attempt.responseSnapshot),
        });

        const snap = this.asObject(attempt.responseSnapshot);
        const updatedAttempt = await tx.paymentAttempt.update({
          where: { id: attempt.id },
          data: {
            status: 'PAID',
            confirmedAt: attempt.confirmedAt ?? now,
            finalizedAt: now,
            lastVerifiedAt: now,
            settlementCurrency: settlement.settlementCurrency,
            settlementAmount: settlement.settlementAmount,
            exchangeRateSnapshotId: settlement.exchangeRateSnapshotId,
            failureCode: null,
            failureMessage: null,
            responseSnapshot: {
              ...snap,
              lateCaptureRecoveryState: toSnapshotRecoveryState(
                LateCaptureRecoveryStatus.RECONCILED_PAID,
              ),
              lateCaptureResolvedAt: now.toISOString(),
              lateCaptureReconciledById: actorId,
              requiresRefundOrManualReconciliation: false,
            } as Prisma.InputJsonValue,
          },
        });

        let finalizedUnified: UnifiedCheckoutFinalizeResult | null = null;
        if (attempt.subjectType === PaymentSubjectType.UNIFIED_CHECKOUT) {
          finalizedUnified = await this.finalizeUnifiedCheckoutInTx(
            tx,
            updatedAttempt.reference,
            updatedAttempt.buyerId ?? '',
          );
        } else if (
          attempt.subjectType === PaymentSubjectType.STANDARD_ORDER &&
          attempt.orderIds?.length
        ) {
          await tx.order.updateMany({
            where: {
              id: { in: attempt.orderIds },
              paymentReference: updatedAttempt.reference,
            },
            data: {
              paymentStatus: PaymentStatus.PAID,
              paidAt: now,
            },
          });
          if (
            this.standardOrderFinanceSyncService
              ?.ensureHoldsForReferenceInTransaction
          ) {
            await this.standardOrderFinanceSyncService.ensureHoldsForReferenceInTransaction(
              tx,
              updatedAttempt.reference,
            );
          }
        } else if (
          attempt.subjectType === PaymentSubjectType.CUSTOM_ORDER &&
          attempt.customOrderId
        ) {
          await tx.customOrder.updateMany({
            where: { id: attempt.customOrderId },
            data: {
              paymentStatus: PaymentStatus.PAID,
              status: CustomOrderStatus.ACCEPTED,
              acceptedAt: now,
            },
          });
        }

        const updatedRecovery = await (tx as any).lateCaptureRecovery.update({
          where: { id: ensured.id },
          data: {
            status: LateCaptureRecoveryStatus.RECONCILED_PAID,
            resolutionType: LateCaptureResolutionType.RECONCILED_TO_PAID,
            settlementLedgerTxId:
              reversalTx?.id ?? ensured.settlementLedgerTxId,
            resolvedById: actorId,
            resolvedAt: now,
            resolutionNote: note,
            lastError: null,
          },
        });

        await tx.paymentEvent.create({
          data: {
            paymentAttemptId: attempt.id,
            type: 'LATE_CAPTURE_RECONCILED_TO_PAID',
            source: 'admin-finance',
            correlationId:
              attempt.correlationId ?? `late-reconcile-${ensured.id}`,
            payload: {
              recoveryId: ensured.id,
              actorId,
              note,
              reversalLedgerTxId: reversalTx?.id ?? null,
              orderIds: finalizedUnified?.orderIds ?? attempt.orderIds,
              customOrderIds:
                finalizedUnified?.customOrderIds ??
                (attempt.customOrderId ? [attempt.customOrderId] : []),
            } as Prisma.InputJsonValue,
          },
        });

        await tx.operationalAlert?.updateMany?.({
          where: {
            dedupeKey: {
              in: [
                `late-payment-terminal:${attempt.id}`,
                `late-capture-refund:${ensured.id}:attention`,
              ],
            },
            status: { in: ['OPEN', 'ACKNOWLEDGED'] },
          },
          data: { status: 'RESOLVED', resolvedAt: now },
        });

        if ((tx as any).adminAuditLog?.create) {
          await (tx as any).adminAuditLog.create({
            data: {
              id: uuidv4(),
              actorUserId: actorId,
              action: AdminAuditAction.ADMIN_FINANCE_LATE_PAYMENT_RECONCILE,
              targetType: 'LateCaptureRecovery',
              targetId: ensured.id,
              previousState: {
                status: recovery.status,
                attemptStatus: attempt.status,
              },
              newState: {
                status: LateCaptureRecoveryStatus.RECONCILED_PAID,
                attemptStatus: 'PAID',
                reversalLedgerTxId: reversalTx?.id ?? null,
              },
              ipAddress: options?.ipAddress ?? null,
              userAgent: options?.userAgent ?? null,
            },
          });
        }

        return { updatedRecovery, updatedAttempt, finalizedUnified };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
    );

    if (outcome.finalizedUnified) {
      await this.postUnifiedCheckoutFinalizationSideEffects(
        outcome.updatedAttempt.reference,
        outcome.updatedAttempt.buyerId ?? '',
        outcome.finalizedUnified,
      );
    } else if (
      outcome.updatedAttempt.subjectType === PaymentSubjectType.STANDARD_ORDER
    ) {
      await this.standardOrderFinanceSyncService
        .syncPaidOrdersByReferences?.([outcome.updatedAttempt.reference])
        .catch(() => undefined);
    } else if (
      outcome.updatedAttempt.subjectType === PaymentSubjectType.CUSTOM_ORDER &&
      outcome.updatedAttempt.customOrderId
    ) {
      await this.customOrderFinanceSyncService
        .ensureSettlementForCustomOrderIds?.([
          outcome.updatedAttempt.customOrderId,
        ])
        .catch(() => undefined);
    }

    return this.lateCaptureRecovery.getRecovery(outcome.updatedRecovery.id);
  }

  private async recordUnknownDisputeOperationalAlert(
    payload: Record<string, any>,
    reference: string | null,
    correlationId: string,
  ): Promise<void> {
    const data = this.asObject(payload?.data);
    const disputeId = String(data.id ?? reference ?? correlationId).trim();
    const dedupeKey = `paystack-dispute-unknown:${disputeId}`;
    await (this.prisma as any).operationalAlert
      ?.upsert?.({
        where: { dedupeKey },
        create: {
          category: 'PAYMENT',
          severity: 'ERROR',
          event: 'PAYSTACK_DISPUTE_UNKNOWN_REFERENCE',
          title: 'Unmatched Paystack dispute webhook',
          message: `Paystack sent ${String(payload?.event ?? 'charge.dispute')} for unknown reference ${reference ?? 'missing'}. Immediate manual investigation required.`,
          entityType: 'PaymentAttempt',
          entityId: reference ?? disputeId,
          correlationId,
          dedupeKey,
          metadata: {
            disputeId,
            event: payload?.event ?? null,
            reference,
            transactionId: this.extractDisputeTransactionId(payload),
          } as Prisma.InputJsonValue,
        },
        update: {
          lastSeenAt: new Date(),
          occurrenceCount: { increment: 1 },
          correlationId,
        },
      })
      .catch(() => undefined);
  }

  private async processPaystackDisputeWebhook(
    attemptInput: NonNullable<PaymentAttemptRecord>,
    payload: Record<string, any>,
    eventType: string,
    providerEventKey: string,
    correlationId: string,
  ): Promise<void> {
    const normalizedEvent = eventType.trim().toLowerCase();
    const data = this.asObject(payload?.data);
    const disputeId = String(data.id ?? '').trim() || providerEventKey;
    const rawDisputeStatus = String(data.status ?? '').trim().toLowerCase();
    const rawResolution = String(data.resolution ?? '').trim().toLowerCase();
    const rawMinorAmount =
      data.refund_amount ?? data.amount ?? data.transaction?.amount ?? null;
    const disputeCurrency = String(
      data.currency ?? data.transaction?.currency ?? attemptInput.currency,
    )
      .trim()
      .toUpperCase();

    const wonResolutions = new Set(['declined', 'won', 'merchant-won', 'reversed']);
    const lostResolutions = new Set([
      'merchant-lost',
      'merchant-accepted',
      'customer-won',
      'lost',
      'accepted',
      'chargeback',
    ]);
    const isOpenEvent =
      normalizedEvent === 'charge.dispute.create' ||
      normalizedEvent === 'charge.dispute.remind';
    const isResolve = normalizedEvent === 'charge.dispute.resolve';
    const isWon = isResolve && wonResolutions.has(rawResolution);
    const isLost = isResolve && !isWon && lostResolutions.has(rawResolution);
    const isUnrecognizedDisputeOutcome =
      (!isOpenEvent && !isResolve) || (isResolve && !isWon && !isLost);

    let unrecognizedError: ConflictException | null = null;

    await this.prisma.$transaction(async (tx) => {
      const attempt = await lockPaymentAttempt(tx, attemptInput.reference);
      if (!attempt) return;

      const snapshot = this.asObject(attempt.responseSnapshot);
      const disputesMap = {
        ...this.asObject(snapshot.paystackDisputes),
      } as Record<string, any>;
      const priorRecord = this.asObject(disputesMap[disputeId]);
      const priorOutcome = String(priorRecord.outcome ?? '').trim().toUpperCase();

      if (priorOutcome === 'LOST' || priorOutcome === 'WON') {
        await tx.paymentEvent.create({
          data: {
            paymentAttemptId: attempt.id,
            type: 'PAYSTACK_DISPUTE_STALE_EVENT',
            source: 'webhook-dispute',
            correlationId,
            providerEventType: eventType,
            providerEventReceivedAt: new Date(),
            processedAt: new Date(),
            payload: {
              disputeId,
              ignoredEvent: eventType,
              priorOutcome,
            } as Prisma.InputJsonValue,
          },
        });
        return;
      }

      const [standardOrders, customOrders] = await Promise.all([
        tx.order.findMany({
          where: { paymentReference: attempt.reference },
          select: { id: true, brandId: true, totalAmount: true, currency: true },
          orderBy: { createdAt: 'asc' },
        }),
        tx.customOrder.findMany({
          where: { paymentReference: attempt.reference },
          select: {
            id: true,
            brandId: true,
            buyerPriceSummaryJson: true,
            currency: true,
          },
          orderBy: { createdAt: 'asc' },
        }),
      ]);

      const attemptCurrency = String(
        attempt.settlementCurrency || attempt.currency || 'NGN',
      )
        .trim()
        .toUpperCase();
      const validDisputeMinor =
        rawMinorAmount != null &&
        Number.isSafeInteger(Number(rawMinorAmount)) &&
        Number(rawMinorAmount) > 0 &&
        disputeCurrency === String(attempt.currency || '').toUpperCase();
      const rawDisputeMajor = validDisputeMinor
        ? new Prisma.Decimal(Number(rawMinorAmount)).dividedBy(100)
        : new Prisma.Decimal(attempt.settlementAmount ?? attempt.amount ?? 0);
      const attemptGross = new Prisma.Decimal(
        attempt.settlementAmount ?? attempt.amount ?? 0,
      );
      const boundedDisputeMajor = Prisma.Decimal.min(
        attemptGross,
        Prisma.Decimal.max(0, rawDisputeMajor),
      );

      if (isUnrecognizedDisputeOutcome) {
        for (const order of standardOrders) {
          if (this.standardEscrow?.freezeHold) {
            await this.standardEscrow.freezeHold(
              tx,
              order.id,
              'system-paystack-dispute',
              `PAYSTACK_DISPUTE:${disputeId}`,
            );
          }
        }

        disputesMap[disputeId] = {
          disputeId,
          outcome: 'OPEN',
          status: rawDisputeStatus || 'unknown',
          resolution: rawResolution || null,
          amount: boundedDisputeMajor.toFixed(2),
          currency: attemptCurrency,
          updatedAt: new Date().toISOString(),
        };

        await tx.paymentAttempt.update({
          where: { id: attempt.id },
          data: {
            responseSnapshot: {
              ...snapshot,
              hasActivePaystackDispute: true,
              paystackDisputes: disputesMap,
            } as Prisma.InputJsonValue,
          },
        });

        await tx.paymentEvent.create({
          data: {
            paymentAttemptId: attempt.id,
            type: 'PAYSTACK_DISPUTE_UNRECOGNIZED_OUTCOME',
            source: 'webhook-dispute',
            correlationId,
            providerEventType: eventType,
            providerEventReceivedAt: new Date(),
            processedAt: null,
            payload: {
              disputeId,
              status: rawDisputeStatus || null,
              resolution: rawResolution || null,
            } as Prisma.InputJsonValue,
          },
        });

        await tx.operationalAlert?.upsert?.({
          where: { dedupeKey: `paystack-dispute-unrecognized:${disputeId}` },
          create: {
            category: 'PAYMENT',
            severity: 'ERROR',
            event: 'PAYSTACK_DISPUTE_UNRECOGNIZED_OUTCOME',
            title: `Unrecognized Paystack dispute event (${disputeId})`,
            message: `Received ${eventType} with status="${rawDisputeStatus || 'missing'}" resolution="${rawResolution || 'missing'}" for ${attempt.reference}. Funds remain frozen pending manual review.`,
            userId: attempt.buyerId,
            entityType: 'PaymentAttempt',
            entityId: attempt.id,
            correlationId,
            dedupeKey: `paystack-dispute-unrecognized:${disputeId}`,
            metadata: {
              disputeId,
              eventType,
              status: rawDisputeStatus || null,
              resolution: rawResolution || null,
              reference: attempt.reference,
            } as Prisma.InputJsonValue,
          },
          update: {
            lastSeenAt: new Date(),
            occurrenceCount: { increment: 1 },
            correlationId,
          },
        });

        this.emitReliabilityAlert('PAYSTACK_DISPUTE_UNRECOGNIZED_OUTCOME', {
          disputeId,
          eventType,
          status: rawDisputeStatus || null,
          resolution: rawResolution || null,
          reference: attempt.reference,
          correlationId,
        });

        unrecognizedError = new ConflictException(
          `Unrecognized or malformed Paystack dispute outcome for ${eventType} (resolution="${rawResolution || 'empty'}")`,
        );
        return;
      }

      if (isOpenEvent) {
        for (const order of standardOrders) {
          if (this.standardEscrow?.freezeHold) {
            await this.standardEscrow.freezeHold(
              tx,
              order.id,
              'system-paystack-dispute',
              `PAYSTACK_DISPUTE:${disputeId}`,
            );
          } else {
            await tx.escrowHold?.updateMany?.({
              where: {
                orderId: order.id,
                status: {
                  in: [EscrowHoldStatus.HELD, EscrowHoldStatus.PARTIALLY_RELEASED],
                },
              },
              data: {
                status: EscrowHoldStatus.FROZEN,
                frozenAt: new Date(),
                frozenReason: `PAYSTACK_DISPUTE:${disputeId}`,
              },
            });
          }
        }

        disputesMap[disputeId] = {
          disputeId,
          outcome: 'OPEN',
          status: rawDisputeStatus || 'open',
          amount: boundedDisputeMajor.toFixed(2),
          currency: attemptCurrency,
          updatedAt: new Date().toISOString(),
        };

        await tx.paymentAttempt.update({
          where: { id: attempt.id },
          data: {
            responseSnapshot: {
              ...snapshot,
              hasActivePaystackDispute: true,
              paystackDisputes: disputesMap,
            } as Prisma.InputJsonValue,
          },
        });

        await tx.paymentEvent.create({
          data: {
            paymentAttemptId: attempt.id,
            type:
              normalizedEvent === 'charge.dispute.remind'
                ? 'PAYSTACK_DISPUTE_REMINDER'
                : 'PAYSTACK_DISPUTE_OPENED',
            source: 'webhook-dispute',
            correlationId,
            providerEventType: eventType,
            providerEventReceivedAt: new Date(),
            processedAt: new Date(),
            payload: {
              disputeId,
              status: rawDisputeStatus,
              amount: boundedDisputeMajor.toFixed(2),
              currency: attemptCurrency,
            } as Prisma.InputJsonValue,
          },
        });

        await tx.operationalAlert?.upsert?.({
          where: { dedupeKey: `paystack-dispute:${disputeId}` },
          create: {
            category: 'PAYMENT',
            severity: 'ERROR',
            event: 'PAYSTACK_DISPUTE_OPENED',
            title: `Paystack dispute opened (${disputeId})`,
            message: `Dispute ${disputeId} (${attemptCurrency} ${boundedDisputeMajor.toFixed(2)}) opened for payment ${attempt.reference}. Releasable escrow/payouts are frozen.`,
            userId: attempt.buyerId,
            entityType: 'PaymentAttempt',
            entityId: attempt.id,
            correlationId,
            dedupeKey: `paystack-dispute:${disputeId}`,
            metadata: {
              disputeId,
              reference: attempt.reference,
              amount: boundedDisputeMajor.toFixed(2),
              currency: attemptCurrency,
            } as Prisma.InputJsonValue,
          },
          update: {
            lastSeenAt: new Date(),
            occurrenceCount: { increment: 1 },
            correlationId,
          },
        });
        return;
      }

      if (isWon) {
        disputesMap[disputeId] = {
          disputeId,
          outcome: 'WON',
          status: rawDisputeStatus || 'resolved',
          resolution: rawResolution,
          resolvedAt: new Date().toISOString(),
        };
        const stillOpen = Object.values(disputesMap).some(
          (entry: any) => String(entry?.outcome ?? '').toUpperCase() === 'OPEN',
        );

        await tx.paymentAttempt.update({
          where: { id: attempt.id },
          data: {
            responseSnapshot: {
              ...snapshot,
              hasActivePaystackDispute: stillOpen,
              paystackDisputes: disputesMap,
            } as Prisma.InputJsonValue,
          },
        });

        if (!stillOpen) {
          for (const order of standardOrders) {
            const hold = await tx.escrowHold?.findUnique?.({
              where: { orderId: order.id },
              select: { status: true, frozenReason: true },
            });
            if (
              hold?.status === EscrowHoldStatus.FROZEN &&
              String(hold.frozenReason ?? '').startsWith('PAYSTACK_DISPUTE:')
            ) {
              if (this.standardEscrow?.unfreezeHold) {
                await this.standardEscrow.unfreezeHold(tx, order.id);
              }
            }
          }

          if (snapshot.hasLostPaystackChargeback !== true) {
            const restoredAt = new Date();
            for (const customOrder of customOrders) {
              const liveCustom = await (tx as any).customOrder?.findUnique?.({
                where: { id: customOrder.id },
                select: {
                  id: true,
                  brandId: true,
                  currency: true,
                  status: true,
                  paymentStatus: true,
                  cancelledAt: true,
                  disputes: {
                    where: {
                      status: {
                        in: [...ACTIVE_DISPUTE_STATUSES],
                      },
                    },
                    select: { id: true },
                    take: 1,
                  },
                },
              });
              if (
                !liveCustom ||
                liveCustom.paymentStatus !== 'PAID' ||
                liveCustom.cancelledAt ||
                (liveCustom.disputes?.length ?? 0) > 0 ||
                [
                  'CANCELLED',
                  'REFUND_IN_PROGRESS',
                  'REFUNDED',
                  'REFUNDED_AND_CLOSED',
                ].includes(String(liveCustom.status || '').toUpperCase())
              ) {
                continue;
              }

              const eligibleTypes: string[] =
                liveCustom.status === CustomOrderStatus.COMPLETED
                  ? ['BRAND_ACCEPTANCE_PORTION', 'FINAL_COMPLETION_PORTION']
                  : [
                        CustomOrderStatus.ACCEPTED,
                        CustomOrderStatus.IN_PRODUCTION,
                        CustomOrderStatus.READY_FOR_DISPATCH,
                        CustomOrderStatus.IN_TRANSIT,
                        CustomOrderStatus.DELIVERED_PENDING_BUYER_CONFIRMATION,
                      ].includes(liveCustom.status)
                    ? ['BRAND_ACCEPTANCE_PORTION']
                    : [];

              if (eligibleTypes.length === 0) {
                continue;
              }

              const heldAllocations =
                (await tx.customOrderLedgerAllocation?.findMany?.({
                  where: {
                    customOrderId: liveCustom.id,
                    status: CustomOrderLedgerAllocationStatus.HELD,
                    allocationType: { in: eligibleTypes as any },
                  },
                })) ?? [];
              if (heldAllocations.length === 0) {
                continue;
              }

              const promoted =
                await tx.customOrderLedgerAllocation?.updateMany?.({
                  where: {
                    id: { in: heldAllocations.map((a: any) => a.id) },
                    status: CustomOrderLedgerAllocationStatus.HELD,
                  },
                  data: {
                    status: CustomOrderLedgerAllocationStatus.PAYOUT_ELIGIBLE,
                    eligibleAt: restoredAt,
                  },
                });
              if ((promoted?.count ?? 0) <= 0) {
                continue;
              }

              const acceptanceRestored = heldAllocations.find(
                (a: any) =>
                  a.allocationType ===
                  CustomOrderLedgerAllocationType.BRAND_ACCEPTANCE_PORTION,
              );
              if (
                acceptanceRestored &&
                this.ledgerService?.postCustomOrderImmediateRelease
              ) {
                const existingAcceptanceTx =
                  await (tx as any).ledgerTransaction?.findUnique?.({
                    where: {
                      idempotencyKey: `ledger:custom-order:${liveCustom.id}:acceptance_release`,
                    },
                    select: { id: true },
                  });
                if (!existingAcceptanceTx) {
                  await this.ledgerService.postCustomOrderImmediateRelease(tx, {
                    customOrderId: liveCustom.id,
                    brandId: liveCustom.brandId,
                    currency: acceptanceRestored.currency ?? liveCustom.currency,
                    amount: Number(acceptanceRestored.amount ?? 0),
                    commissionAmount: Number(
                      acceptanceRestored.commissionAmount ?? 0,
                    ),
                    netBrandAmount: Number(
                      acceptanceRestored.netBrandAmount ?? 0,
                    ),
                  });
                }
              }

              const finalRestored = heldAllocations.find(
                (a: any) => a.allocationType === 'FINAL_COMPLETION_PORTION',
              );
              if (
                finalRestored &&
                this.ledgerService?.postCustomOrderFinalRelease
              ) {
                const existingFinalTx =
                  await (tx as any).ledgerTransaction?.findUnique?.({
                    where: {
                      idempotencyKey: `ledger:custom-order:${liveCustom.id}:final_release`,
                    },
                    select: { id: true },
                  });
                if (!existingFinalTx) {
                  await this.ledgerService.postCustomOrderFinalRelease(tx, {
                    customOrderId: liveCustom.id,
                    brandId: liveCustom.brandId,
                    currency: finalRestored.currency ?? liveCustom.currency,
                    amount: Number(finalRestored.amount ?? 0),
                    commissionAmount: Number(
                      finalRestored.commissionAmount ?? 0,
                    ),
                    netBrandAmount: Number(finalRestored.netBrandAmount ?? 0),
                  });
                }
              }

              if (this.brandBalance) {
                await this.brandBalance.lockBrand?.(tx, liveCustom.brandId);
                await this.brandBalance.reconcileRecoveries?.(
                  tx,
                  liveCustom.brandId,
                  liveCustom.currency,
                );
              }
            }
          }
        }

        await tx.paymentEvent.create({
          data: {
            paymentAttemptId: attempt.id,
            type: 'PAYSTACK_DISPUTE_RESOLVED_WON',
            source: 'webhook-dispute',
            correlationId,
            providerEventType: eventType,
            providerEventReceivedAt: new Date(),
            processedAt: new Date(),
            payload: {
              disputeId,
              resolution: rawResolution,
            } as Prisma.InputJsonValue,
          },
        });

        await tx.operationalAlert?.updateMany?.({
          where: { dedupeKey: `paystack-dispute:${disputeId}`, status: 'OPEN' },
          data: { status: 'RESOLVED', resolvedAt: new Date() },
        });
        await tx.operationalAlert?.updateMany?.({
          where: {
            dedupeKey: `paystack-dispute-unrecognized:${disputeId}`,
            status: 'OPEN',
          },
          data: { status: 'RESOLVED', resolvedAt: new Date() },
        });
        return;
      }

      if (isLost) {
        let remainingDisputeExposure = boundedDisputeMajor;

        for (const order of standardOrders) {
          if (remainingDisputeExposure.lessThanOrEqualTo(0)) break;
          const hold = this.standardEscrow?.lockHoldByOrderId
            ? await this.standardEscrow.lockHoldByOrderId(tx, order.id)
            : await tx.escrowHold?.findUnique?.({ where: { orderId: order.id } });
          if (
            !hold ||
            hold.status === EscrowHoldStatus.REFUNDED ||
            hold.status === EscrowHoldStatus.REFUND_PENDING
          ) {
            continue;
          }

          const existingRefund = await tx.standardOrderRefund?.findUnique?.({
            where: { orderId: order.id },
            select: { status: true, settlementAmount: true },
          });
          const refundStatus = String(existingRefund?.status ?? '')
            .trim()
            .toUpperCase();
          const refundIsActive =
            Boolean(existingRefund) &&
            !['FAILED', 'CANCELLED', 'REJECTED'].includes(refundStatus);
          const alreadyRefunded = refundIsActive
            ? new Prisma.Decimal(existingRefund!.settlementAmount ?? 0)
            : new Prisma.Decimal(0);
          const orderNetExposure = Prisma.Decimal.min(
            remainingDisputeExposure,
            Prisma.Decimal.max(0, hold.totalAmount.minus(alreadyRefunded)),
          );
          if (orderNetExposure.lessThanOrEqualTo(0)) continue;
          remainingDisputeExposure =
            remainingDisputeExposure.minus(orderNetExposure);

          await tx.escrowHold?.updateMany?.({
            where: { id: hold.id },
            data: {
              status: EscrowHoldStatus.FROZEN,
              frozenAt: hold.frozenAt ?? new Date(),
              frozenById: hold.frozenById ?? 'system-paystack-chargeback',
              frozenReason: `PAYSTACK_CHARGEBACK:${disputeId}`,
            },
          });

          const zero = new Prisma.Decimal(0);
          const releasedGross = (
            hold.firstReleasedAt ? hold.firstReleaseAmount : zero
          ).plus(hold.secondReleasedAt ? hold.secondReleaseAmount : zero);
          const releasedCommission = (
            hold.firstReleasedAt ? hold.firstReleaseCommissionAmount : zero
          ).plus(
            hold.secondReleasedAt ? hold.secondReleaseCommissionAmount : zero,
          );
          const releasedNet = (
            hold.firstReleasedAt ? hold.firstReleaseNetAmount : zero
          ).plus(hold.secondReleasedAt ? hold.secondReleaseNetAmount : zero);
          const unreleasedGross = Prisma.Decimal.max(
            0,
            hold.totalAmount.minus(releasedGross),
          );

          const unreleasedDebit =
            releasedGross.lte(0)
              ? orderNetExposure
              : Prisma.Decimal.min(unreleasedGross, orderNetExposure);
          const releasedDebitTotal = orderNetExposure.minus(unreleasedDebit);
          const releasedNetDebit =
            releasedDebitTotal.greaterThan(0) && releasedGross.greaterThan(0)
              ? Prisma.Decimal.min(
                  releasedNet,
                  releasedNet
                    .times(releasedDebitTotal)
                    .dividedBy(releasedGross)
                    .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP),
                )
              : zero;
          const releasedCommissionDebit =
            releasedDebitTotal.minus(releasedNetDebit);

          if (releasedNetDebit.greaterThan(0) && this.brandBalance) {
            await this.brandBalance.raiseAdjustment(tx, {
              brandId: hold.brandId,
              type: BrandBalanceAdjustmentType.CHARGEBACK,
              amount: releasedNetDebit,
              currency: hold.currency,
              reason: `Paystack chargeback (${disputeId}) finalized on order ${order.id}`,
              orderId: order.id,
              sourceKey: `paystack-chargeback:${disputeId}:order:${order.id}`,
            });
          }

          if (this.ledgerService) {
            await this.ledgerService.postTransaction(tx, {
              idempotencyKey: `ledger:chargeback:${disputeId}:order:${order.id}`,
              type: 'REVERSAL' as any,
              description: `Paystack chargeback (${disputeId}) on order ${order.id}`,
              referenceType: 'Order',
              referenceId: order.id,
              totalAmount: orderNetExposure,
              currency: hold.currency,
              metadata: {
                disputeId,
                paymentReference: attempt.reference,
                resolution: rawResolution,
              } as Prisma.InputJsonValue,
              lines: [
                {
                  code: 'SYSTEM:STANDARD_ORDER_ESCROW',
                  name: 'Standard Order Escrow',
                  type: 'LIABILITY',
                  subType: 'STANDARD_ORDER_ESCROW',
                  isSystemAccount: true,
                  direction: 'DEBIT',
                  amount: unreleasedDebit,
                },
                {
                  code: 'SYSTEM:PLATFORM_COMMISSION_REVENUE',
                  name: 'Platform Commission Revenue',
                  type: 'REVENUE',
                  subType: 'PLATFORM_COMMISSION',
                  isSystemAccount: true,
                  direction: 'DEBIT',
                  amount: releasedCommissionDebit,
                },
                {
                  code: `BRAND_WALLET:${hold.brandId}`,
                  name: `Brand Wallet ${hold.brandId}`,
                  type: 'LIABILITY',
                  subType: 'BRAND_AVAILABLE',
                  entityType: 'BRAND',
                  entityId: hold.brandId,
                  direction: 'DEBIT',
                  amount: releasedNetDebit,
                },
                {
                  code: 'SYSTEM:GATEWAY_RECEIVABLES',
                  name: 'Gateway Receivables',
                  type: 'ASSET',
                  subType: 'GATEWAY_RECEIVABLES',
                  isSystemAccount: true,
                  direction: 'CREDIT',
                  amount: orderNetExposure,
                },
              ],
            });
          }
        }

        for (const customOrder of customOrders) {
          if (remainingDisputeExposure.lessThanOrEqualTo(0)) break;
          const allocations =
            (await tx.customOrderLedgerAllocation?.findMany?.({
              where: {
                customOrderId: customOrder.id,
                status: {
                  in: [
                    CustomOrderLedgerAllocationStatus.HELD,
                    CustomOrderLedgerAllocationStatus.PAYOUT_ELIGIBLE,
                    CustomOrderLedgerAllocationStatus.PAID_OUT,
                  ],
                },
              },
            })) ?? [];
          if (allocations.length === 0) continue;

          const refundAgg = await tx.customOrderQueueRefund?.aggregate?.({
            where: {
              customOrderId: customOrder.id,
              status: { notIn: ['FAILED', 'CANCELLED', 'REJECTED'] },
            },
            _sum: { amount: true },
          });
          const alreadyRefunded = new Prisma.Decimal(
            refundAgg?._sum?.amount ?? 0,
          );
          const splitAllocations = allocations.filter(
            (row: any) =>
              row.allocationType !==
              CustomOrderLedgerAllocationType.PLACEMENT_CAPTURE,
          );
          const accountingAllocations =
            splitAllocations.length > 0 ? splitAllocations : allocations;

          const customSummary = this.asObject(customOrder.buyerPriceSummaryJson);
          const customTotal = new Prisma.Decimal(
            customSummary.grandTotal ??
              accountingAllocations.reduce(
                (sum: Prisma.Decimal, row: any) => sum.plus(row.amount ?? 0),
                new Prisma.Decimal(0),
              ),
          );
          const customExposure = Prisma.Decimal.min(
            remainingDisputeExposure,
            Prisma.Decimal.max(0, customTotal.minus(alreadyRefunded)),
          );
          if (customExposure.lessThanOrEqualTo(0)) continue;
          remainingDisputeExposure =
            remainingDisputeExposure.minus(customExposure);

          await tx.customOrderLedgerAllocation?.updateMany?.({
            where: {
              customOrderId: customOrder.id,
              OR: [
                { status: CustomOrderLedgerAllocationStatus.HELD },
                {
                  status: CustomOrderLedgerAllocationStatus.PAYOUT_ELIGIBLE,
                  payoutId: null,
                  paidOutAt: null,
                },
              ],
            },
            data: { status: CustomOrderLedgerAllocationStatus.REVERSED },
          });

          const unreleasedAllocations = accountingAllocations.filter(
            (row: any) =>
              row.status === CustomOrderLedgerAllocationStatus.HELD ||
              (row.status ===
                CustomOrderLedgerAllocationStatus.PAYOUT_ELIGIBLE &&
                row.payoutId == null &&
                row.paidOutAt == null),
          );
          const paidOutOrReserved = accountingAllocations.filter(
            (row: any) =>
              row.status === CustomOrderLedgerAllocationStatus.PAID_OUT ||
              (row.status ===
                CustomOrderLedgerAllocationStatus.PAYOUT_ELIGIBLE &&
                row.payoutId != null),
          );

          const zero = new Prisma.Decimal(0);
          const unreleasedGross = unreleasedAllocations.reduce(
            (sum: Prisma.Decimal, row: any) => sum.plus(row.amount ?? 0),
            zero,
          );
          const releasedGross = paidOutOrReserved.reduce(
            (sum: Prisma.Decimal, row: any) => sum.plus(row.amount ?? 0),
            zero,
          );
          const releasedNet = paidOutOrReserved.reduce(
            (sum: Prisma.Decimal, row: any) =>
              sum.plus(row.netBrandAmount ?? 0),
            zero,
          );

          const unreleasedDebit =
            releasedGross.lte(0)
              ? customExposure
              : Prisma.Decimal.min(unreleasedGross, customExposure);
          const releasedDebitTotal = customExposure.minus(unreleasedDebit);
          const releasedNetDebit =
            releasedDebitTotal.greaterThan(0) && releasedGross.greaterThan(0)
              ? Prisma.Decimal.min(
                  releasedNet,
                  releasedNet
                    .times(releasedDebitTotal)
                    .dividedBy(releasedGross)
                    .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP),
                )
              : zero;
          const releasedCommissionDebit =
            releasedDebitTotal.minus(releasedNetDebit);

          if (releasedNetDebit.greaterThan(0) && this.brandBalance) {
            await this.brandBalance.raiseAdjustment(tx, {
              brandId: customOrder.brandId,
              type: BrandBalanceAdjustmentType.CHARGEBACK,
              amount: releasedNetDebit,
              currency: customOrder.currency,
              reason: `Paystack chargeback (${disputeId}) finalized on custom order ${customOrder.id}`,
              customOrderId: customOrder.id,
              sourceKey: `paystack-chargeback:${disputeId}:custom:${customOrder.id}`,
            });
          }

          if (this.ledgerService) {
            await this.ledgerService.postTransaction(tx, {
              idempotencyKey: `ledger:chargeback:${disputeId}:custom:${customOrder.id}`,
              type: 'REVERSAL' as any,
              description: `Paystack chargeback (${disputeId}) on custom order ${customOrder.id}`,
              referenceType: 'CustomOrder',
              referenceId: customOrder.id,
              totalAmount: customExposure,
              currency: customOrder.currency,
              metadata: {
                disputeId,
                paymentReference: attempt.reference,
                resolution: rawResolution,
              } as Prisma.InputJsonValue,
              lines: [
                {
                  code: 'SYSTEM:CUSTOM_ORDER_ESCROW',
                  name: 'Custom Order Escrow',
                  type: 'LIABILITY',
                  subType: 'CUSTOM_ORDER_ESCROW',
                  isSystemAccount: true,
                  direction: 'DEBIT',
                  amount: unreleasedDebit,
                },
                {
                  code: 'SYSTEM:PLATFORM_COMMISSION_REVENUE',
                  name: 'Platform Commission Revenue',
                  type: 'REVENUE',
                  subType: 'PLATFORM_COMMISSION',
                  isSystemAccount: true,
                  direction: 'DEBIT',
                  amount: releasedCommissionDebit,
                },
                {
                  code: `BRAND_WALLET:${customOrder.brandId}`,
                  name: `Brand Wallet ${customOrder.brandId}`,
                  type: 'LIABILITY',
                  subType: 'BRAND_AVAILABLE',
                  entityType: 'BRAND',
                  entityId: customOrder.brandId,
                  direction: 'DEBIT',
                  amount: releasedNetDebit,
                },
                {
                  code: 'SYSTEM:GATEWAY_RECEIVABLES',
                  name: 'Gateway Receivables',
                  type: 'ASSET',
                  subType: 'GATEWAY_RECEIVABLES',
                  isSystemAccount: true,
                  direction: 'CREDIT',
                  amount: customExposure,
                },
              ],
            });
          }
        }

        disputesMap[disputeId] = {
          disputeId,
          outcome: 'LOST',
          status: rawDisputeStatus || 'resolved',
          resolution: rawResolution,
          amount: boundedDisputeMajor.toFixed(2),
          currency: attemptCurrency,
          resolvedAt: new Date().toISOString(),
        };
        const stillOpen = Object.values(disputesMap).some(
          (entry: any) => String(entry?.outcome ?? '').toUpperCase() === 'OPEN',
        );

        await tx.paymentAttempt.update({
          where: { id: attempt.id },
          data: {
            responseSnapshot: {
              ...snapshot,
              hasActivePaystackDispute: stillOpen,
              hasLostPaystackChargeback: true,
              paystackDisputes: disputesMap,
            } as Prisma.InputJsonValue,
          },
        });

        await tx.paymentEvent.create({
          data: {
            paymentAttemptId: attempt.id,
            type: 'PAYSTACK_CHARGEBACK_FINALIZED',
            source: 'webhook-dispute',
            correlationId,
            providerEventType: eventType,
            providerEventReceivedAt: new Date(),
            processedAt: new Date(),
            payload: {
              disputeId,
              resolution: rawResolution,
              amount: boundedDisputeMajor.toFixed(2),
              currency: attemptCurrency,
            } as Prisma.InputJsonValue,
          },
        });

        await tx.operationalAlert?.upsert?.({
          where: { dedupeKey: `paystack-dispute:${disputeId}` },
          create: {
            category: 'PAYMENT',
            severity: 'CRITICAL',
            event: 'PAYSTACK_CHARGEBACK_FINALIZED',
            title: `Paystack chargeback finalized (${disputeId})`,
            message: `Chargeback ${disputeId} (${attemptCurrency} ${boundedDisputeMajor.toFixed(2)}) lost on payment ${attempt.reference}.`,
            userId: attempt.buyerId,
            entityType: 'PaymentAttempt',
            entityId: attempt.id,
            correlationId,
            dedupeKey: `paystack-dispute:${disputeId}`,
            metadata: {
              disputeId,
              reference: attempt.reference,
              resolution: rawResolution,
            } as Prisma.InputJsonValue,
          },
          update: {
            severity: 'CRITICAL',
            event: 'PAYSTACK_CHARGEBACK_FINALIZED',
            lastSeenAt: new Date(),
            occurrenceCount: { increment: 1 },
            correlationId,
          },
        });
      }
    });

    if (unrecognizedError) {
      throw unrecognizedError;
    }
  }
}
