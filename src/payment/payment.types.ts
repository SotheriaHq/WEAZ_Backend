import { CUSTOM_QUEUE_DISCLOSURE_VERSION, type QueueDisclosureResponse } from './custom-queue-disclosure';
import type { PaymentBreakdown } from './payment-breakdown';
import { PaymentMethod } from '@prisma/client';
import { Type } from 'class-transformer';
import { RequestBoolean } from '../common/decorators/request-scalar';
import {
  IsArray,
  ArrayMaxSize,
  ArrayMinSize,
  Equals,
  IsBoolean,
  IsUUID,
  IsEmail,
  IsDefined,
  IsEnum,
  IsInt,
  IsNotEmpty,
  IsNumberString,
  IsObject,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Matches,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import {
  IsPhoneNumberField,
  ToE164Phone,
} from '../common/decorators/is-phone-number.decorator';
import { PHONE_E164_MAX_LENGTH } from '../common/utils/phone-number';

export interface ShippingAddress {
  firstName: string;
  lastName: string;
  street: string;
  apartment?: string;
  city: string;
  state: string;
  postalCode?: string;
  country: string;
  phone: string;
}

export class ShippingAddressDto implements ShippingAddress {
  @IsString()
  @IsNotEmpty()
  @MaxLength(80)
  firstName: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(80)
  lastName: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(160)
  street: string;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  apartment?: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(80)
  city: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(80)
  state: string;

  @IsOptional()
  @IsString()
  @MaxLength(32)
  postalCode?: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(80)
  country: string;

  @ToE164Phone()
  @IsString()
  @IsNotEmpty()
  @IsPhoneNumberField()
  @MaxLength(PHONE_E164_MAX_LENGTH)
  phone: string;
}

export class CheckoutContactInfoDto {
  @ToE164Phone()
  @IsString()
  @IsNotEmpty()
  @IsPhoneNumberField()
  @MaxLength(PHONE_E164_MAX_LENGTH)
  phone: string;

  @IsOptional()
  @IsEmail()
  @MaxLength(254)
  email?: string;

  @IsOptional()
  @IsBoolean()
  @RequestBoolean()
  billingSameAsShipping?: boolean;

  @IsOptional()
  @ValidateNested()
  @Type(() => ShippingAddressDto)
  billingAddress?: ShippingAddressDto;

  @IsOptional()
  @IsString()
  @MaxLength(32)
  channel?: string;
}

export class FxDisplayQueryDto {
  @IsOptional()
  @IsString()
  @MaxLength(100)
  country?: string;

  @IsOptional()
  @IsString()
  @MaxLength(3)
  currency?: string;
}

export class FxQuoteQueryDto {
  @IsString()
  @MaxLength(3)
  from: string;

  @IsOptional()
  @IsString()
  @MaxLength(3)
  to?: string;

  @IsOptional()
  @IsNumberString()
  amount?: string;
}

class StandardDeliverySellerSelectionDto {
  @IsUUID()
  sellerId: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  methodId: string;
}

export class StandardDeliveryAddressDto {
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  destinationId?: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  addressId: string;
}

export class StandardDeliverySelectionDto extends StandardDeliveryAddressDto {
  @IsDefined()
  declare destinationId: string;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(40)
  @ValidateNested({ each: true })
  @Type(() => StandardDeliverySellerSelectionDto)
  sellers: StandardDeliverySellerSelectionDto[];
}

class CustomQueueDisclosureAcceptanceDto {
  @IsUUID()
  quoteId: string;
  @Equals(CUSTOM_QUEUE_DISCLOSURE_VERSION)
  version: typeof CUSTOM_QUEUE_DISCLOSURE_VERSION;
  @IsString()
  @Matches(/^[a-f0-9]{64}$/)
  digest: string;
  @Equals(true)
  accepted: true;
}

class StandardDeliveryAcceptanceDto {
  @IsUUID()
  quoteId: string;

  @Equals(true)
  accepted: true;
}

export class InitializeUnifiedCheckoutDto {
  @IsOptional()
  @IsObject()
  @ValidateNested()
  @Type(() => CustomQueueDisclosureAcceptanceDto)
  customQueueDisclosureAcceptance?: CustomQueueDisclosureAcceptanceDto;

  @IsOptional()
  @IsObject()
  @ValidateNested()
  @Type(() => StandardDeliveryAcceptanceDto)
  standardDeliveryAcceptance?: StandardDeliveryAcceptanceDto;

  @IsString()
  @IsNotEmpty()
  @MaxLength(160)
  customerName: string;

  @IsDefined()
  @IsObject()
  @ValidateNested()
  @Type(() => ShippingAddressDto)
  shippingAddress: ShippingAddressDto;

  @IsDefined()
  @IsObject()
  @ValidateNested()
  @Type(() => CheckoutContactInfoDto)
  contactInfo: CheckoutContactInfoDto;

  @IsEnum(PaymentMethod)
  paymentMethod: PaymentMethod;

  @IsEmail()
  @MaxLength(254)
  email: string;

  @IsOptional()
  @IsString()
  @MaxLength(512)
  callbackUrl?: string;

  @IsOptional()
  @IsObject()
  paymentData?: Record<string, any>;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  promoCode?: string;

  @IsOptional()
  @IsString()
  @MaxLength(128)
  idempotencyKey?: string;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  validationSessionId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(128)
  correlationId?: string;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(Number.MAX_SAFE_INTEGER)
  expectedTotalMinor?: number;

  @IsOptional()
  @IsString()
  @MaxLength(3)
  expectedCurrency?: string;

  @IsOptional()
  @IsBoolean()
  acceptPaystackProviderFee?: boolean;
}

export class CustomQueueDisclosureDestinationDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(160)
  street: string;
  @IsOptional()
  @IsString()
  @MaxLength(80)
  apartment?: string;
  @IsString()
  @IsNotEmpty()
  @MaxLength(80)
  city: string;
  @IsString()
  @IsNotEmpty()
  @MaxLength(80)
  state: string;
  @IsOptional()
  @IsString()
  @MaxLength(32)
  postalCode?: string;
  @IsString()
  @IsNotEmpty()
  @MaxLength(80)
  country: string;
}

export class UnifiedCheckoutQuoteDto {
  @IsOptional()
  @IsObject()
  @ValidateNested()
  @Type(() => CustomQueueDisclosureDestinationDto)
  customQueueDisclosureDestination?: CustomQueueDisclosureDestinationDto;

  @ValidateIf((_dto, value)=>value!==undefined)
  @Equals(CUSTOM_QUEUE_DISCLOSURE_VERSION)
  customQueueDisclosureVersion?: typeof CUSTOM_QUEUE_DISCLOSURE_VERSION;

  @IsOptional()
  @IsObject()
  @ValidateNested()
  @Type(() => StandardDeliverySelectionDto)
  standardDeliverySelection?: StandardDeliverySelectionDto;

  @IsString()
  @IsNotEmpty()
  @MaxLength(80)
  shippingState: string;
}

export interface UnifiedCheckoutQuoteLine {
  lineType: 'STANDARD_ITEM' | 'CUSTOM_ORDER';
  lineId: string;
  productId: string | null;
  brandId: string | null;
  brandName: string | null;
  name: string;
  thumbnail: string | null;
  selectedSize: string | null;
  selectedColor: string | null;
  quantity: number;
  unitPrice: number;
  lineTotal: number;
  // Present for custom items with an authoritative disclosure draft.
  lineTotalMinor?: number;
  queueJumpFeeMinor?: number;
  prioritySelected?: boolean;
}

export interface UnifiedCheckoutQuote {
  customQueueDisclosure?: QueueDisclosureResponse;
  standardDelivery?: { status: 'UNAVAILABLE'; reason: string } | {
    status: 'AVAILABLE'; quoteId: string; expiresAt: string; currency: string;
    shippingMinor: number; netMinor: number; feeMinor: number; grossMinor: number; feeEstimated: true;
    feePolicyVersion: string; checkoutTermsVersion: string; paymentPolicyVersion: string;
    pilotPolicy?: { scope: 'SIT_EXACT_STANDARD_DELIVERY_PILOT_V1'; sellerId: string; cancellation: '24h';
      cancellationPolicyVersion: string; returnsPolicyVersion: string }; fittingTerms: 'STANDARD_NO_FITTING_V1';
    sellerTerms: { sellerId: string; returns: { accepted: boolean; window: string | null; conditions: string[]; method: string | null };
      cancellation: string; returnsPolicyVersion: string; cancellationPolicyVersion: string }[];
    windows: { sellerId: string; methodId: string; calendar: 'CALENDAR_DAYS'; timeZone: string; dispatchEarliestDate: string;
      dispatchLatestDate: string; deliveryEarliestDate: string; deliveryLatestDate: string; rateMinor: number }[];
  };
  currency: string;
  payable: boolean;
  items: UnifiedCheckoutQuoteLine[];
  standardSubtotal: number;
  customSubtotal: number;
  subtotal: number;
  shippingBrandCount: number;
  shippingRatePerBrand: number | null;
  shippingCost: number;
  discountAmount: number;
  grandTotal: number;
  grandTotalMinor: number;
  paystackCustomerFeePolicyActive?: boolean;
  paystackLocalFeeEstimate?: { orderNetMinor: number; feeMinor: number; grossMinor: number };
  exceedsCheckoutLimit: boolean;
  blockedLines: Array<{
    type: 'CUSTOM_ORDER';
    sessionId: string;
    checkoutIntentId: string;
    sourceTitle: string;
    reason: string;
  }>;
  quotedAt: string;
  expiresAt: string;
}

export type PaymentChannel =
  | 'CARD'
  | 'BANK_TRANSFER'
  | 'BANK_ACCOUNT'
  | 'USSD'
  | 'MOBILE_MONEY';

export interface PaymentNextAction {
  type:
    | 'REDIRECT'
    | 'INLINE_POPUP'
    | 'BANK_TRANSFER_INSTRUCTIONS'
    | 'USSD_INSTRUCTIONS'
    | 'MOBILE_MONEY_APPROVAL'
    | 'BANK_ACCOUNT_AUTH'
    | 'PENDING_CONFIRMATION';
  title: string;
  description: string;
  instructions: string[];
  ctaLabel?: string;
  expiresAt?: string;
  ussdCode?: string;
  metadata?: Record<string, string>;
}

export type PaymentAttemptStatus =
  | 'PENDING'
  | 'REQUIRES_ACTION'
  | 'PROCESSING'
  | 'PAID'
  | 'FAILED'
  | 'CANCELLED'
  | 'EXPIRED';

export interface PaymentInitResult {
  // True only when an already admitted exact checkout attempt is reused.
  reused: boolean;
  paymentAttemptId: string;
  reference: string;
  correlationId?: string;
  gateway: string;
  status: PaymentAttemptStatus;
  currency: string;
  settlementCurrency: string;
  settlementAmount: number;
  exchangeRateSnapshotId?: string;
  channel?: PaymentChannel;
  providerAccessCode?: string;
  authorizationUrl?: string;
  callbackUrl?: string;
  bankAccount?: {
    bankName: string;
    accountNumber: string;
    accountName: string;
    expiresAt: string;
    amount?: number;
    narration?: string;
  };
  directApproval?: boolean;
  nextAction?: PaymentNextAction;
  checkoutSessionId?: string;
  summary?: {
    items: PaymentAttemptOrderSummaryItem[];
    subtotal: number;
    shippingCost: number;
    discount: number;
    grandTotal: number;
    shippingName: string;
    shippingCity: string;
    shippingState: string;
  };
  blockedLines?: Array<{
    type: 'CUSTOM_ORDER';
    sessionId: string;
    checkoutIntentId: string;
    sourceTitle: string;
    reason: string;
  }>;
}

export class VerifyPaymentDto {
  @IsString()
  reference: string;

  @IsString()
  gateway: string;

  @IsOptional()
  @IsString()
  otp?: string;

  @IsOptional()
  @IsString()
  statusHint?: string;
}

export class ValidatePaymentCardDto {
  @IsEnum(PaymentMethod)
  paymentMethod: PaymentMethod;

  @IsObject()
  paymentData: Record<string, any>;
}

export interface CardValidationSessionSummary {
  sessionId: string;
  status: 'VALIDATED' | 'EXPIRED';
  gateway: 'PAYSTACK';
  channel: 'CARD';
  useSavedCard: boolean;
  savedPaymentMethodId?: string | null;
  savedCardId?: string | null;
  email: string;
  validatedAt: string;
  expiresAt: string;
  cardSummary: {
    source: 'saved' | 'new';
    brand: string | null;
    bank: string | null;
    last4: string;
    expMonth: string | null;
    expYear: string | null;
    holderName: string | null;
  };
}

export interface PaymentClientCheckoutPolicy {
  paystack: {
    customCardEntryEnabled: boolean;
    cardholderNameMatchMode: 'strict' | 'soft' | 'off';
    validationSessionRequired: boolean;
  };
  savedMethods: {
    canonicalEnabled: boolean;
  };
}

export class ReconcileStalePaymentsDto {
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(240)
  olderThanMinutes?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(200)
  limit?: number;
}

export interface ReconcileStalePaymentsResult {
  scanned: number;
  updated: number;
  skipped: string[];
  reconciled: string[];
  failed: Array<{ reference: string; reason: string }>;
}

export interface PaymentVerifyResult {
  success: boolean;
  status: PaymentAttemptStatus;
  paymentAttemptId?: string;
  reference: string;
  correlationId?: string;
  amount: number;
  currency: string;
  paymentBreakdown?: PaymentBreakdown;
  providerFeeBreakdown?: { orderNetMinor: number; feeMinor: number; grossMinor: number };
  settlementCurrency: string;
  settlementAmount: number;
  exchangeRateSnapshotId?: string;
  paidAt?: string;
  channel?: string;
  gatewayResponse?: string;
  failureMessage?: string;
  lateRecoveryStatus?: string;
  orderIds?: string[];
  customOrderIds?: string[];
  checkoutSessionId?: string;
  summary?: {
    items: PaymentAttemptOrderSummaryItem[];
    subtotal: number;
    shippingCost: number;
    discount: number;
    grandTotal: number;
    shippingName: string;
    shippingCity: string;
    shippingState: string;
  };
}

export interface PaymentAttemptOrderSummaryItem {
  name: string;
  quantity: number;
  price: number;
}

export interface PaymentAttemptSummary {
  paymentAttemptId: string;
  reference: string;
  correlationId?: string;
  subjectType: 'STANDARD_ORDER' | 'CUSTOM_ORDER' | 'UNIFIED_CHECKOUT';
  customOrderId?: string;
  customOrderIds?: string[];
  checkoutIntentId?: string;
  checkoutSessionId?: string;
  gateway: string;
  providerMode: 'mock' | 'test' | 'live';
  paymentMethod: PaymentMethod;
  status: PaymentAttemptStatus;
  currency: string;
  paymentBreakdown?: PaymentBreakdown;
  providerFeeBreakdown?: { orderNetMinor: number; feeMinor: number; grossMinor: number };
  settlementCurrency: string;
  settlementAmount: number;
  exchangeRateSnapshotId?: string;
  channel?: PaymentChannel;
  providerAccessCode?: string;
  authorizationUrl?: string;
  callbackUrl?: string;
  bankAccount?: {
    bankName: string;
    accountNumber: string;
    accountName: string;
    expiresAt: string;
    amount?: number;
    narration?: string;
  };
  paymentData?: Record<string, any>;
  nextAction?: PaymentNextAction;
  canRetry: boolean;
  canSimulate: boolean;
  webhookRetryCount?: number;
  webhookFirstRetriedAt?: string;
  webhookLastRetriedAt?: string;
  webhookLastRetryReason?: string;
  finalizationFailureCount?: number;
  finalizationFirstFailedAt?: string;
  finalizationLastFailedAt?: string;
  finalizationLastFailureReason?: string;
  finalizationCompensationStatus?: string;
  lateRecoveryStatus?: string;
  orderIds: string[];
  summary: {
    items: PaymentAttemptOrderSummaryItem[];
    subtotal: number;
    shippingCost: number;
    discount: number;
    grandTotal: number;
    shippingName: string;
    shippingCity: string;
    shippingState: string;
  };
}

export interface SavedPaymentCardSummary {
  nickname?: string | null;
  id: string;
  gateway: 'PAYSTACK';
  brand: string | null;
  bank: string | null;
  last4: string;
  expMonth: string | null;
  expYear: string | null;
  reusable: boolean;
  isDefault?: boolean;
  addedAt: string;
  lastUsedAt: string;
}

export interface SavedPaymentMethodMutationResult {
  success: boolean;
  method: SavedPaymentCardSummary;
}

export class SimulatePaymentAttemptDto {
  @IsString()
  outcome: PaymentAttemptStatus;
}

export interface CheckoutRequestDto {
  customerName: string;
  shippingAddress: ShippingAddress;
  contactInfo: { phone: string; email?: string };
  paymentMethod: PaymentMethod;
  promoCode?: string;
}

export const SHIPPING_RATES: Record<string, number> = {
  LAGOS: 2500,
  ABUJA: 3500,
  'PORT HARCOURT': 3500,
  DEFAULT: 4000,
};

/** Reads a saved state the way shoppers write it: "Lagos", "lagos state" and "Lagos State" are the same state. */
export function normalizeCheckoutShippingState(state: unknown): string {
  const key = String(state ?? '')
    .trim()
    .toUpperCase()
    .replace(/[.,]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/ STATE$/, '');
  if (key === 'FEDERAL CAPITAL TERRITORY' || key === 'FCT ABUJA' || key === 'ABUJA FCT') return 'FCT';
  return key;
}

export function calculateShipping(state: string): number {
  const key = normalizeCheckoutShippingState(state);
  return SHIPPING_RATES[key] ?? SHIPPING_RATES.DEFAULT;
}
