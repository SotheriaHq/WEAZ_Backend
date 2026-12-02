import { IsNumber, IsOptional, Max, Min } from 'class-validator';
import { MAX_COMMERCE_AMOUNT } from '../../common/pricing/commerce-amount';

const MONEY = { allowNaN: false, allowInfinity: false, maxDecimalPlaces: 2 };

export class ProductPricePreviewDto {
  @IsNumber(MONEY)
  @Min(0)
  @Max(MAX_COMMERCE_AMOUNT)
  newPrice!: number;

  /** `null` clears the sale price. */
  @IsOptional()
  @IsNumber(MONEY)
  @Min(0)
  @Max(MAX_COMMERCE_AMOUNT)
  newSalePrice?: number | null;
}
