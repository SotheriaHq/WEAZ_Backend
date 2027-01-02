import {
  IsArray,
  ArrayNotEmpty,
  ArrayMaxSize,
  ArrayUnique,
  IsUUID,
  ValidateIf,
  IsBoolean,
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

export class ProductMembershipCapacityDto {
  @IsArray()
  @ArrayNotEmpty()
  @ArrayMaxSize(100)
  @ArrayUnique()
  @IsUUID('all', { each: true })
  productIds: string[];

  @ValidateIf((_object, value) => value !== undefined)
  @IsUUID('all')
  collectionId?: string;
}

export class AddProductsDto {
  @IsArray()
  @IsString({ each: true })
  productIds: string[];

  @IsOptional()
  @IsBoolean()
  preserveClassification?: boolean;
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
