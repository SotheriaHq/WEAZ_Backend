import {
  IsArray,
  IsBoolean,
  ValidateNested,
  ValidateIf,
  IsObject,
  IsOptional,
  IsString,
} from 'class-validator';
import { Type } from 'class-transformer';
import { CartQuantity } from '../cart-quantity';
import { RequestBoolean } from '../../common/decorators/request-scalar';
import { DiscoveryAttributionDto } from 'src/common/discovery-attribution';

export class CollectionBagSelectionDto {
  @IsOptional()
  @IsString()
  selectedSize?: string;

  @IsOptional()
  @IsString()
  selectedColor?: string;

  @ValidateIf((_, value) => value !== undefined)
  @CartQuantity()
  quantity?: number;
}

export class CollectionBagAcknowledgementsDto {
  @IsOptional()
  @IsBoolean()
  @RequestBoolean()
  staleFittingsAccepted?: boolean;
}

/** Optional sourceSection/sourcePosition: where in Market the collection was opened. */
export class BagCollectionAllDto extends DiscoveryAttributionDto {
  @IsOptional()
  @IsObject()
  selections?: Record<string, CollectionBagSelectionDto>;

  @IsOptional()
  @IsObject()
  @ValidateNested()
  @Type(() => CollectionBagAcknowledgementsDto)
  acknowledgements?: CollectionBagAcknowledgementsDto;
}

export class BagCollectionSelectedDto extends BagCollectionAllDto {
  @IsArray()
  @IsString({ each: true })
  productIds: string[];
}
