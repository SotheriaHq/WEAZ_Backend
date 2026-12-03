import {
  AdminDisputeStatus,
  CollectionStatus,
  DisputeType,
  PayoutStatus,
  SettlementOrderType,
} from '@prisma/client';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsDateString,
  IsEnum,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';
import { MAX_COMMERCE_AMOUNT } from '../common/pricing/commerce-amount';

/**
 * Request bodies for administrative operations that previously took inline
 * object types, which skip runtime validation entirely. Each class matches
 * the shape the handler already declared; ids that reach UUID columns are
 * checked as UUIDs, text is bounded and numbers fit their columns.
 */
const INT4_MAX = 2_147_483_647;
const TEXT = 2000;
const LONG_TEXT = 4000;

export class AdminOptionalReasonDto {
  @IsOptional()
  @IsString()
  @MaxLength(TEXT)
  reason?: string;
}

export class AdminRequiredReasonDto {
  @IsString()
  @MinLength(1)
  @MaxLength(TEXT)
  reason!: string;
}

/**
 * Late-capture recovery actions (Cycle B). `expectedReference` guards against
 * acting on the wrong record; it is the payment reference the admin is looking at.
 */
export class LateCaptureRefundDto {
  @IsOptional()
  @IsString()
  @MaxLength(TEXT)
  reason?: string;

  @IsOptional()
  @IsString()
  @MaxLength(128)
  expectedReference?: string;
}

export class LateCaptureReconcileDto {
  @IsOptional()
  @IsString()
  @MaxLength(TEXT)
  note?: string;

  @IsOptional()
  @IsString()
  @MaxLength(128)
  expectedReference?: string;
}

export class AdminRequiredNoteDto {
  @IsString()
  @MinLength(1)
  @MaxLength(TEXT)
  note!: string;
}

export class EscrowReleaseDto {
  @IsIn(['STANDARD_ORDER', 'CUSTOM_ORDER'])
  holdType!: 'STANDARD_ORDER' | 'CUSTOM_ORDER';

  @IsOptional()
  @IsString()
  @MaxLength(TEXT)
  note?: string;
}

export class ReconciliationRunDto {
  @IsIn(['PAYMENTS', 'PAYOUTS', 'LEDGER_INTEGRITY'])
  scope!: 'PAYMENTS' | 'PAYOUTS' | 'LEDGER_INTEGRITY';
}

/** The service clamps to 1–100; out-of-range values are refused, not clamped. */
export class SettlementRepairDto {
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}

export class SettlementPreviewDto {
  @IsEnum(SettlementOrderType)
  orderType!: SettlementOrderType;

  @IsUUID()
  brandId!: string;

  @IsString()
  @Matches(/^[A-Za-z]{3}$/)
  currency!: string;

  @IsNumber({ allowNaN: false, allowInfinity: false, maxDecimalPlaces: 2 })
  @Min(0.01)
  @Max(MAX_COMMERCE_AMOUNT)
  amount!: number;

  @IsOptional()
  @IsDateString()
  effectiveAt?: string;
}

export class PayoutStatusDto {
  @IsEnum(PayoutStatus)
  status!: PayoutStatus;

  @IsOptional()
  @IsString()
  @MaxLength(TEXT)
  reason?: string;
}

export class TransferOtpDto {
  @IsString()
  @MinLength(1)
  @MaxLength(16)
  otp!: string;
}

export class SlaCreateDto {
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  area!: string;

  @IsInt()
  @Min(1)
  @Max(INT4_MAX)
  targetHours!: number;

  @IsOptional()
  @IsDateString()
  startDate?: string;

  @IsOptional()
  @IsDateString()
  endDate?: string;
}

export class SlaUpdateDto {
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(INT4_MAX)
  targetHours?: number;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  @IsOptional()
  @IsDateString()
  endDate?: string;
}

export class FeatureFlagCreateDto {
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  key!: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  description?: string;

  @IsOptional()
  @IsBoolean()
  isEnabled?: boolean;
}

export class SystemConfigEntryDto {
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  key!: string;

  @IsString()
  @MaxLength(10_000)
  value!: string;
}

export class SystemConfigBulkDto {
  @IsArray()
  @ArrayMaxSize(200)
  @ValidateNested({ each: true })
  @Type(() => SystemConfigEntryDto)
  entries!: SystemConfigEntryDto[];
}

const MODERATION_ACTIONS = ['UNPUBLISH', 'REPUBLISH', 'HARD_DELETE'] as const;
type ModerationAction = (typeof MODERATION_ACTIONS)[number];

export class ContentModerationDto {
  @IsOptional()
  @IsEnum(CollectionStatus)
  status?: CollectionStatus;

  @IsOptional()
  @IsIn(MODERATION_ACTIONS)
  action?: ModerationAction;

  @IsOptional()
  @IsString()
  @MaxLength(TEXT)
  reason?: string;
}

export class ProductModerationDto {
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  @IsOptional()
  @IsIn(MODERATION_ACTIONS)
  action?: ModerationAction;

  @IsOptional()
  @IsString()
  @MaxLength(TEXT)
  reason?: string;
}

export class DisputeCreateDto {
  @IsEnum(DisputeType)
  type!: DisputeType;

  @IsUUID()
  reporterId!: string;

  @IsString()
  @MinLength(1)
  @MaxLength(64)
  targetType!: string;

  @IsUUID()
  targetId!: string;

  @IsString()
  @MinLength(1)
  @MaxLength(LONG_TEXT)
  description!: string;
}

export class DisputeUpdateDto {
  @IsOptional()
  @IsEnum(AdminDisputeStatus)
  status?: AdminDisputeStatus;

  @IsOptional()
  @IsString()
  @MaxLength(LONG_TEXT)
  resolution?: string;

  @IsOptional()
  @IsString()
  @MaxLength(LONG_TEXT)
  adminNotes?: string;

  @IsOptional()
  @IsUUID()
  assignedToId?: string;
}

export class AdminNotificationSendDto {
  @IsUUID()
  targetUserId!: string;

  @IsString()
  @MinLength(1)
  @MaxLength(32)
  channel!: string;

  @IsOptional()
  @IsUUID()
  relatedAuditLogId?: string;

  @IsString()
  @MinLength(1)
  @MaxLength(100)
  messageTemplate!: string;

  @IsOptional()
  @IsString()
  @MaxLength(LONG_TEXT)
  customMessage?: string;
}

export class TagStatusDto {
  @IsOptional()
  @IsIn(['PENDING', 'APPROVED', 'REJECTED'])
  status?: 'PENDING' | 'APPROVED' | 'REJECTED';
}

export class TagMergeDto {
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  sourceTag!: string;

  @IsString()
  @MinLength(1)
  @MaxLength(100)
  targetTag!: string;
}

export class TagMetadataDto {
  @IsOptional()
  @IsString()
  @MaxLength(100)
  displayName?: string;
}
