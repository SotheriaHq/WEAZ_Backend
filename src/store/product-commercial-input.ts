import { BadRequestException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { commerceAmount } from '../common/pricing/commerce-amount';
import type { UpdateProductDto } from './dto/create-product.dto';

const MAX_STOCK = 2_147_483_647; // PostgreSQL integer

function assertStock(value: unknown) {
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < 0 ||
    value > MAX_STOCK
  ) {
    throw new BadRequestException(
      'Stock must be a nonnegative whole number within the supported range',
    );
  }
}

function assertPrice(value: unknown) {
  if (value == null) return;
  if (typeof value !== 'number' || !Number.isFinite(value))
    throw new BadRequestException('Invalid product price');
  commerceAmount(new Prisma.Decimal(value));
}

export function validateProductCommercialInput(dto: UpdateProductDto) {
  if (dto.price === null)
    throw new BadRequestException('Invalid product price');
  for (const value of [dto.price, dto.salePrice, dto.costPerItem])
    assertPrice(value);
  for (const value of [dto.totalStock, dto.lowStockThreshold]) {
    if (value !== undefined) assertStock(value);
  }
  if (dto.sizeStock != null) {
    if (typeof dto.sizeStock !== 'object' || Array.isArray(dto.sizeStock))
      throw new BadRequestException('Invalid size stock');
    for (const value of Object.values(dto.sizeStock)) assertStock(value);
  }
  if (dto.variants != null) {
    if (!Array.isArray(dto.variants))
      throw new BadRequestException('Invalid product variants');
    let totalStock = 0;
    for (const variant of dto.variants) {
      if (!variant || typeof variant !== 'object' || Array.isArray(variant))
        throw new BadRequestException('Invalid product variant');
      assertPrice(variant.price);
      const stock = variant.stock === undefined ? 0 : variant.stock;
      assertStock(stock);
      totalStock += stock;
    }
    assertStock(totalStock);
  }
}
