import {
  IsString,
  IsUUID,
  ValidateIf,
  IsOptional,
  IsArray,
  IsObject,
  IsIn,
  IsBoolean,
} from 'class-validator';
import { Transform } from 'class-transformer';
import { CartQuantity } from '../../bagging/cart-quantity';
import { RequestBoolean } from '../../common/decorators/request-scalar';
import { DiscoveryAttributionDto } from 'src/common/discovery-attribution';

const normalizeSizingMode = ({ value }: { value: unknown }) =>
  value === 'RTW_PLUS_CUSTOM' ? 'RTW_PLUS_FITTINGS' : value;

/** Optional sourceSection/sourcePosition: where in Market the add began. */
export class AddToCartDto extends DiscoveryAttributionDto {
  @IsUUID()
  productId: string;

  @ValidateIf((_, value) => value !== undefined)
  @CartQuantity()
  quantity?: number = 1;

  @IsOptional()
  @IsString()
  selectedSize?: string;

  @IsOptional()
  @IsString()
  selectedColor?: string;

  @IsOptional()
  @Transform(normalizeSizingMode)
  @IsIn(['NONE', 'RTW', 'CUSTOM', 'RTW_PLUS_FITTINGS'])
  sizingMode?: 'NONE' | 'RTW' | 'CUSTOM' | 'RTW_PLUS_FITTINGS';

  @IsOptional()
  @IsObject()
  sizeFitData?: Record<string, any>;

  @IsOptional()
  @IsObject()
  sizeRecommendationSnapshot?: Record<string, any>;

  @IsOptional()
  @IsString()
  manualOverrideReason?: string;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  requiredMeasurementKeys?: string[];

  @IsOptional()
  @IsBoolean()
  @RequestBoolean()
  measurementOverrideAccepted?: boolean;
}

export class UpdateCartItemDto {
  @CartQuantity()
  quantity: number;
}
