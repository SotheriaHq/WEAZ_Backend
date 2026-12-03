import { BadRequestException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  minorUnitsEqual,
  providerMinorToMajorDecimal,
  roundCurrencyMoney,
  toExactMinorUnits,
} from './money.util';

describe('money.util (CYCLE-B-B02-02)', () => {
  it('converts major units to exact integer minor units across 2, 0, and 3 decimal currencies', () => {
    expect(toExactMinorUnits('14500.50', 'NGN')).toBe(1450050n);
    expect(toExactMinorUnits(1500, 'JPY')).toBe(1500n);
    expect(toExactMinorUnits('12.345', 'BHD')).toBe(12345n);
    expect(roundCurrencyMoney(100.125, 'NGN')).toBe(100.13);
  });

  it('rejects excess fractional precision, negative/zero, non-finite, and invalid currency codes', () => {
    expect(() => toExactMinorUnits('100.123', 'NGN')).toThrow(BadRequestException);
    expect(() => toExactMinorUnits('100.5', 'JPY')).toThrow(BadRequestException);
    expect(() => toExactMinorUnits(-10, 'NGN')).toThrow(BadRequestException);
    expect(() => toExactMinorUnits(0, 'NGN')).toThrow(BadRequestException);
    expect(() => toExactMinorUnits('not-a-number', 'NGN')).toThrow(BadRequestException);
    expect(() => toExactMinorUnits(100, 'XX')).toThrow(BadRequestException);
  });

  it('compares exact minor units strictly so 1-kobo drift never passes', () => {
    expect(minorUnitsEqual(new Prisma.Decimal('100.10'), 100.1, 'NGN')).toBe(true);
    expect(minorUnitsEqual(new Prisma.Decimal('100.10'), 100.09, 'NGN')).toBe(false);
    expect(minorUnitsEqual(100.1, 100.101, 'NGN')).toBe(false);
    expect(minorUnitsEqual(1500, 1500, 'JPY')).toBe(true);
  });

  it('converts provider minor units strictly from safe positive integers', () => {
    expect(providerMinorToMajorDecimal(1450050, 'NGN').toFixed(2)).toBe('14500.50');
    expect(providerMinorToMajorDecimal(1500, 'JPY').toFixed(0)).toBe('1500');
    expect(() => providerMinorToMajorDecimal(14500.5, 'NGN')).toThrow(BadRequestException);
    expect(() => providerMinorToMajorDecimal(0, 'NGN')).toThrow(BadRequestException);
  });
});
