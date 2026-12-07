import { BadRequestException } from '@nestjs/common';

export const MAX_QUERY_LIMIT = 100;

export const MAX_QUERY_PAGE = 1_000_000;

const WHOLE_NUMBER = /^\d{1,9}$/;

function parseWholeNumber(raw: unknown, name: string): number | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const text = typeof raw === 'number' ? String(raw) : raw;
  if (typeof text !== 'string' || !WHOLE_NUMBER.test(text.trim())) {
    throw new BadRequestException(`${name} must be a positive whole number`);
  }
  const value = Number(text.trim());
  if (value < 1) {
    throw new BadRequestException(`${name} must be a positive whole number`);
  }
  return value;
}

export function queryLimit(
  raw: unknown,
  { fallback = 20, max = MAX_QUERY_LIMIT, name = 'limit' } = {},
): number {
  const value = parseWholeNumber(raw, name);
  return value === undefined ? fallback : Math.min(value, max);
}

export function queryPage(raw: unknown, name = 'page'): number {
  const value = parseWholeNumber(raw, name) ?? 1;
  if (value > MAX_QUERY_PAGE) {
    throw new BadRequestException(`${name} is out of range`);
  }
  return value;
}
