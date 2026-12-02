import {
  IsArray,
  IsInt,
  IsNumber,
  Max,
  IsOptional,
  IsString,
  ValidateNested,
  Min,
} from 'class-validator';
import { Type } from 'class-transformer';
import { MAX_COMMERCE_AMOUNT } from '../../common/pricing/commerce-amount';
import { RequestDecimal } from '../../common/decorators/request-scalar';

// STORE_COLLECTION_GROUPING:
// These DTOs manage explicit product membership inside a StoreCollection
// grouping/container. They do not make collection own product inventory.
export class AddProductsDto {
  @IsArray()
  @IsString({ each: true })
  productIds: string[];
}

export class RemoveProductsDto {
  @IsArray()
  @IsString({ each: true })
  productIds: string[];
}

export class ReorderCollectionProductsDto {
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => ReorderItemDto)
  items: ReorderItemDto[];
}

export class ReorderItemDto {
  @IsString()
  productId: string;

  @IsInt()
  @Min(0)
  @Max(2147483647)
  @RequestDecimal()
  orderIndex: number;
}

// STORE_COLLECTION_PRODUCT_TEMPLATE_COMPAT:
// Applies product defaults to products grouped by a StoreCollection. This is a
// deferred legacy workflow and should not be treated as collection-owned SKU,
// stock, or variant behavior in new code.
export class ApplyTemplateDto {
  @IsOptional()
  @IsString()
  description?: string;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  tags?: string[];

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(MAX_COMMERCE_AMOUNT)
  @RequestDecimal()
  basePrice?: number;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  sizeOptions?: string[];
}
