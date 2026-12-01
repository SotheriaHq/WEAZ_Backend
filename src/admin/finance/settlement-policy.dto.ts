import { PartialType } from '@nestjs/mapped-types';
import {
  SettlementFinalReleaseTrigger,
  SettlementOrderType,
  SettlementPolicyScope,
  SettlementReleaseMode,
} from '@prisma/client';
import {
  IsBoolean,
  IsDateString,
  IsEnum,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  Min,
} from 'class-validator';
import {
  RequestBoolean,
  RequestDecimal,
} from '../../common/decorators/request-scalar';

export class SettlementPolicyDto {
  @IsEnum(SettlementOrderType)
  orderType: SettlementOrderType;

  @IsOptional()
  @IsEnum(SettlementPolicyScope)
  scope?: SettlementPolicyScope;

  @IsOptional()
  @IsUUID()
  brandId?: string | null;

  @IsOptional()
  @IsString()
  @Matches(/^[A-Za-z]{3}$/)
  currency?: string | null;

  @IsOptional()
  @IsEnum(SettlementReleaseMode)
  releaseMode?: SettlementReleaseMode;

  @IsOptional()
  @IsBoolean()
  @RequestBoolean()
  upfrontReleaseEnabled?: boolean;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(100)
  @RequestDecimal()
  upfrontReleasePercent?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(2147483647)
  @RequestDecimal()
  settlementDelayHours?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(2147483647)
  @RequestDecimal()
  autoReleaseDays?: number;

  @IsOptional()
  @IsEnum(SettlementFinalReleaseTrigger)
  finalReleaseTrigger?: SettlementFinalReleaseTrigger;

  @IsOptional()
  @IsBoolean()
  @RequestBoolean()
  isDefault?: boolean;

  @IsOptional()
  @IsBoolean()
  @RequestBoolean()
  isActive?: boolean;

  @IsOptional()
  @IsDateString()
  effectiveFrom?: string;

  @IsOptional()
  @IsDateString()
  effectiveTo?: string | null;
}

export class UpdateSettlementPolicyDto extends PartialType(
  SettlementPolicyDto,
) {}
