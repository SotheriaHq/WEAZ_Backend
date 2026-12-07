import {
  IsBoolean,
  IsDateString,
  IsIn,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';
import { MAX_COMMERCE_AMOUNT } from '../../common/pricing/commerce-amount';

const MONEY = { allowNaN: false, allowInfinity: false, maxDecimalPlaces: 2 };

class CommissionRuleFieldsDto {
  @IsOptional()
  @IsString()
  @Matches(/^(?:[A-Za-z]{3})?$/)
  currency?: string | null;

  @IsOptional()
  @IsNumber(MONEY)
  @Min(0)
  @Max(MAX_COMMERCE_AMOUNT)
  minFeeAmount?: number | null;

  @IsOptional()
  @IsNumber(MONEY)
  @Min(0)
  @Max(MAX_COMMERCE_AMOUNT)
  maxFeeAmount?: number | null;

  @IsOptional()
  @IsBoolean()
  isDefault?: boolean;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  @IsOptional()
  @IsDateString()
  effectiveFrom?: string;

  @IsOptional()
  @IsDateString()
  effectiveTo?: string | null;
}

export class UpdateCommissionRuleDto extends CommissionRuleFieldsDto {
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(120)
  name?: string;

  @IsOptional()
  @IsNumber(MONEY)
  @Min(0)
  @Max(100)
  ratePercent?: number;
}

export class CreateCommissionRuleDto extends CommissionRuleFieldsDto {
  @IsString()
  @MinLength(1)
  @MaxLength(120)
  name!: string;

  @IsNumber(MONEY)
  @Min(0)
  @Max(100)
  ratePercent!: number;

  @IsOptional()
  @IsIn(['PLATFORM', 'BRAND'])
  scope?: 'PLATFORM' | 'BRAND';

  @IsOptional()
  @IsUUID()
  brandId?: string | null;
}
