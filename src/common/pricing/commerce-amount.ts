import { BadRequestException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

// Product, CheckoutSession, Order and their line amounts use NUMERIC(10,2).
export const MAX_COMMERCE_AMOUNT = 99_999_999.99;

export function commerceAmount(value: Prisma.Decimal): number {
  if (
    !value.isFinite() ||
    value.isNegative() ||
    value.dp() > 2 ||
    value.gt(MAX_COMMERCE_AMOUNT)
  ) {
    throw new BadRequestException(
      'Amount exceeds the supported range or precision',
    );
  }
  return value.toNumber();
}
