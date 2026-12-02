import { applyDecorators, BadRequestException } from '@nestjs/common';
import { Transform } from 'class-transformer';
import { IsInt, Max, Min } from 'class-validator';

export const MAX_CART_QUANTITY = 99;

// Preserve decimal digit strings from form clients. Read the original value
// because Nest enables implicit conversion before running custom transforms.
export function normalizeCartQuantity(value: unknown): unknown {
  return typeof value === 'string' && /^\d{1,2}$/.test(value.trim())
    ? Number(value.trim())
    : value;
}

export function CartQuantity() {
  return applyDecorators(
    Transform(({ obj, key }) => normalizeCartQuantity(obj[key])),
    IsInt(),
    Min(1),
    Max(MAX_CART_QUANTITY),
  );
}

export function requireCartQuantity(value: unknown): number {
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < 1 ||
    value > MAX_CART_QUANTITY
  ) {
    throw new BadRequestException(
      'Cart quantity must be a whole number between 1 and 99',
    );
  }
  return value;
}
