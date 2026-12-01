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

/**
 * Writable commission-rule fields. A rate is a share of the sale (0–100%), and
 * fee bounds are NGN amounts the payout columns can hold. Cross-field rules
 * (minimum fee not above maximum, window order) belong to the commission
 * service, not to the request shape.
 */
class CommissionRuleFieldsDto {
  /** Empty text clears the currency (any currency). */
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
