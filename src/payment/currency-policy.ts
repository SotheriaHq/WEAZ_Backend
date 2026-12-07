import { BadRequestException } from '@nestjs/common';

export const SETTLEMENT_CURRENCY = 'NGN';
export const MAX_CHECKOUT_TOTAL_NGN = 5_000_000;
export const CHARGE_CURRENCIES: readonly string[] = ['NGN'];

export const normalizeCurrencyCode = (value: unknown): string =>
  typeof value === 'string' ? value.trim().toUpperCase() : '';

export const isChargeableCurrency = (value: unknown): boolean =>
  CHARGE_CURRENCIES.includes(normalizeCurrencyCode(value));

export function assertCatalogueCurrency(value: unknown): string {
  const code = normalizeCurrencyCode(value ?? SETTLEMENT_CURRENCY);
  if (!isChargeableCurrency(code)) {
    throw new BadRequestException({
      code: 'CURRENCY_NOT_SUPPORTED_FOR_PRICES',
      message:
        'Set prices in Naira (NGN). Shoppers see an estimate in their own currency automatically.',
    });
  }
  return code;
}

export function assertChargeCurrency(value: unknown): string {
  const code = normalizeCurrencyCode(value);
  if (!isChargeableCurrency(code)) {
    throw new BadRequestException({
      code: 'CHECKOUT_CURRENCY_NOT_CHARGEABLE',
      message:
        'Some items in your bag cannot be paid for right now. Remove them and try again.',
    });
  }
  return code;
}
