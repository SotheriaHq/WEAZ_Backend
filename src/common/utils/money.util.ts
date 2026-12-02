import { BadRequestException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

const CURRENCY_DECIMALS: Record<string, number> = {
  BHD: 3,
  BIF: 0,
  CLP: 0,
  DJF: 0,
  EUR: 2,
  GBP: 2,
  GHS: 2,
  GNF: 0,
  JOD: 3,
  JPY: 0,
  KES: 2,
  KMF: 0,
  KRW: 0,
  KWD: 3,
  NGN: 2,
  OMR: 3,
  PYG: 0,
  RWF: 0,
  TND: 3,
  UGX: 0,
  USD: 2,
  VND: 0,
  VUV: 0,
  XAF: 0,
  XOF: 0,
  XPF: 0,
  ZAR: 2,
};

export function getCurrencyDecimals(currency: string): number {
  const normalized = String(currency ?? '')
    .trim()
    .toUpperCase();
  if (!/^[A-Z]{3}$/.test(normalized)) {
    throw new BadRequestException(`Unsupported or invalid currency: ${currency}`);
  }
  return normalized in CURRENCY_DECIMALS ? CURRENCY_DECIMALS[normalized] : 2;
}

export function roundCurrencyMoney(
  value: Prisma.Decimal | number | string,
  currency = 'NGN',
): number {
  const decimals = getCurrencyDecimals(currency);
  const dec =
    value instanceof Prisma.Decimal ? value : new Prisma.Decimal(String(value));
  if (!dec.isFinite()) {
    throw new BadRequestException('Monetary amount must be finite');
  }
  return dec
    .toDecimalPlaces(decimals, Prisma.Decimal.ROUND_HALF_UP)
    .toNumber();
}

/**
 * Convert a decimal major-unit amount into exact integer minor units (e.g. kobo/cents)
 * without IEEE-754 floating-point drift. Rejects non-finite, negative, unsafe-integer,
 * or over-precision inputs (e.g. > 2 decimal places for NGN).
 */
export function toExactMinorUnits(
  value: Prisma.Decimal | number | string,
  currency = 'NGN',
  options?: { allowZero?: boolean; allowExcessPrecisionRound?: boolean },
): bigint {
  const decimals = getCurrencyDecimals(currency);
  const rawString =
    value instanceof Prisma.Decimal ? value.toFixed() : String(value ?? '').trim();
  if (!rawString) {
    throw new BadRequestException('Monetary amount is required');
  }

  let dec: Prisma.Decimal;
  try {
    dec = new Prisma.Decimal(rawString);
  } catch {
    throw new BadRequestException('Invalid monetary amount');
  }

  if (!dec.isFinite()) {
    throw new BadRequestException('Monetary amount must be finite');
  }
  if (dec.isNegative() || (!options?.allowZero && dec.isZero())) {
    throw new BadRequestException(
      options?.allowZero
        ? 'Monetary amount cannot be negative'
        : 'Monetary amount must be positive',
    );
  }

  const rounded = dec.toDecimalPlaces(decimals, Prisma.Decimal.ROUND_HALF_UP);
  if (!options?.allowExcessPrecisionRound && !dec.equals(rounded)) {
    throw new BadRequestException(
      `Monetary amount exceeds supported precision (${decimals} decimals) for ${String(currency).toUpperCase()}`,
    );
  }

  const scale = new Prisma.Decimal(10).pow(decimals);
  const minorDec = rounded.times(scale);
  if (!minorDec.isInteger()) {
    throw new BadRequestException('Monetary minor-unit conversion must be integral');
  }
  const minorNumber = minorDec.toNumber();
  if (!Number.isSafeInteger(minorNumber)) {
    throw new BadRequestException('Monetary amount exceeds safe integer range');
  }

  return BigInt(minorDec.toFixed(0));
}

export function minorUnitsEqual(
  left: Prisma.Decimal | number | string,
  right: Prisma.Decimal | number | string,
  currency = 'NGN',
  options?: { allowExcessPrecisionRound?: boolean },
): boolean {
  try {
    const leftMinor = toExactMinorUnits(left, currency, {
      allowZero: true,
      allowExcessPrecisionRound: options?.allowExcessPrecisionRound,
    });
    const rightMinor = toExactMinorUnits(right, currency, {
      allowZero: true,
      allowExcessPrecisionRound: options?.allowExcessPrecisionRound,
    });
    return leftMinor === rightMinor;
  } catch {
    return false;
  }
}

export function providerMinorToMajorDecimal(
  rawMinorAmount: number | string,
  currency = 'NGN',
): Prisma.Decimal {
  const numeric = Number(rawMinorAmount);
  if (!Number.isSafeInteger(numeric) || numeric <= 0) {
    throw new BadRequestException('Invalid minor-unit monetary amount');
  }
  const decimals = getCurrencyDecimals(currency);
  const scale = new Prisma.Decimal(10).pow(decimals);
  return new Prisma.Decimal(numeric).dividedBy(scale);
}
