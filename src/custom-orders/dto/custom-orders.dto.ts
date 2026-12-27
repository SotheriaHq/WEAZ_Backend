import { Transform, Type } from 'class-transformer';
import {
  CustomOrderExtensionResponseStatus,
  CustomOrderExtensionTargetType,
  CustomOrderIssueType,
  CustomOrderLane,
  CustomOrderProgressStage,
  CustomOrderStatus,
} from '@prisma/client';
import {
  IsBoolean,
  IsEnum,
  IsInt,
  IsIn,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';

export type CustomOrderChartFamily =
  | 'UK'
  | 'US'
  | 'NIGERIA'
  | 'ASIA'
  | 'HYBRID_UK_NIGERIA'
  | 'HYBRID_US_NIGERIA';
export type CustomOrderResolverPolicy =
  | 'PRIMARY_ONLY'
  | 'MAX_OF_BOTH'
  | 'WEIGHTED_AVERAGE_TO_NEAREST_BAND';

export class CustomOrderPricePreviewDto {
  @IsOptional()
  @IsUUID()
  previousOrderId?: string;
  @IsOptional()
  @Transform(({ obj, key }) => obj[key])
  @IsBoolean()
  queueJumpSelected?: boolean;
  @IsUUID()
  configurationId: string;

  @IsOptional()
  @IsUUID()
  configurationVersionId?: string;

  @IsObject()
  measurementValues: Record<string, number>;

  @IsOptional()
  @Transform(({ obj, key }) => obj[key])
  @IsBoolean()
  rushSelected?: boolean;

  @IsOptional()
  @IsObject()
  shippingAddress?: Record<string, unknown>;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  idempotencyKey?: string;

  @IsOptional()
  @IsString()
  pricingChartFamily?: CustomOrderChartFamily;

  @IsOptional()
  @IsString()
  displayChartFamily?: CustomOrderChartFamily;

  @IsOptional()
  @IsString()
  resolverPolicy?: CustomOrderResolverPolicy;
}

export class CreateCustomOrderDto {
  @IsOptional()
  @IsUUID()
  previousOrderId?: string;
  @IsOptional()
  @Transform(({ obj, key }) => obj[key])
  @IsBoolean()
  queueJumpSelected?: boolean;
  @IsUUID()
  checkoutIntentId: string;

  @IsUUID()
  configurationId: string;

  @IsOptional()
  @IsUUID()
  configurationVersionId?: string;

  @IsObject()
  measurementValues: Record<string, number>;

  @Transform(({ obj, key }) => obj[key])
  @IsBoolean()
  rushSelected: boolean;

  @IsObject()
  shippingAddress: Record<string, unknown>;

  @IsObject()
  contactInfo: Record<string, unknown>;

  @IsString()
  @Length(3, 120)
  customerName: string;

  @IsString()
  @MaxLength(120)
  idempotencyKey: string;

  @IsOptional()
  @Transform(({ obj, key }) => obj[key])
  @IsBoolean()
  noDirectMatchAcknowledged?: boolean;
}

export class UpdateDisplayChartPreferenceDto {
  @IsString()
  displayChartFamily: CustomOrderChartFamily;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  updatedAtMs?: number;
}

export class CreateExceptionReviewRequestDto {
  @IsString()
  @MinLength(5)
  @MaxLength(500)
  reason: string;

  @IsOptional()
  @IsString()
  @MaxLength(50)
  requestedQuoteTotal?: string;
}

export class VerifyCustomOrderPaymentDto {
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

export class ConfirmCustomOrderDeliveryDto {
  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}

export class ReportCustomOrderIssueDto {
  @IsEnum(CustomOrderIssueType)
  issueType: CustomOrderIssueType;

  @IsString()
  @MinLength(10)
  @MaxLength(2000)
  description: string;

  @IsOptional()
  @IsObject()
  evidenceJson?: Record<string, unknown>;
}

export class RespondToCustomOrderDisputeDto {
  @IsString()
  @MinLength(5)
  @MaxLength(2000)
  response: string;
}

export class UpdateCustomOrderMeasurementsDto {
  @IsObject()
  measurementValues: Record<string, number>;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;
}

export class RespondToCustomOrderExtensionDto {
  @IsEnum(CustomOrderExtensionResponseStatus)
  response: CustomOrderExtensionResponseStatus;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(3)
  counterDays?: number;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}

export class CloseCustomOrderDisputeDto {
  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}

export class AcceptCustomOrderDto {
  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;

  @IsOptional()
  @Transform(({ obj, key }) => obj[key])
  @IsBoolean()
  acknowledgeDebt?: boolean;
}

export class UpdateCustomOrderProgressStageDto {
  @IsEnum(CustomOrderProgressStage)
  stage: CustomOrderProgressStage;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  note?: string;
}

export class CreateCustomOrderExtensionRequestDto {
  @IsEnum(CustomOrderExtensionTargetType)
  targetType: CustomOrderExtensionTargetType;

  @IsInt()
  @Min(1)
  @Max(3)
  requestedExtraDays: number;

  @IsString()
  @MinLength(5)
  @MaxLength(1000)
  reason: string;
}

export class BrandRespondToCustomOrderExtensionCounterDto {
  @IsEnum(CustomOrderExtensionResponseStatus)
  response: CustomOrderExtensionResponseStatus;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}

export class UpdateCustomOrderLifecycleStatusDto {
  @IsEnum(CustomOrderStatus)
  status: CustomOrderStatus;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}

export class QueryCustomOrdersDto {
  @IsOptional()
  @IsIn(['queue', 'newest', 'oldest'])
  sort?: 'queue' | 'newest' | 'oldest';
  @IsOptional()
  @Transform(({ value }) => value === undefined ? undefined : value === true || value === 'true' || value === '1')
  @Transform(({ obj, key }) => obj[key])
  @IsBoolean()
  cancelled?: boolean;

  @IsOptional()
  @IsEnum(CustomOrderLane)
  queueLane?: CustomOrderLane;
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;

  @IsOptional()
  @IsEnum(CustomOrderStatus)
  status?: CustomOrderStatus;

  @IsOptional()
  @IsEnum(CustomOrderProgressStage)
  stage?: CustomOrderProgressStage;

  @IsOptional()
  @IsString()
  q?: string;
}
