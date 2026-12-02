import { BadRequestException } from '@nestjs/common';

/**
 * Page-size ceiling shared by the query DTOs (`@Max(100)`); routes whose
 * clients already rely on a larger page pass their own `max`.
 */
export const MAX_QUERY_LIMIT = 100;

/**
 * Highest page number accepted for offset paging. With the largest page size
 * any route allows (200) the resulting offset stays inside the 32-bit range
 * Prisma accepts for `skip`.
 */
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

/**
 * Page size from a query string. Missing means the route default; text that
 * is not a positive whole number is refused (it used to reach the database as
 * NaN or a negative `take` and fail with a 500); a size above the route's
 * ceiling is served at the ceiling, so existing clients keep working.
 */
export function queryLimit(
  raw: unknown,
  { fallback = 20, max = MAX_QUERY_LIMIT, name = 'limit' } = {},
): number {
  const value = parseWholeNumber(raw, name);
  return value === undefined ? fallback : Math.min(value, max);
}

/** One-based page number from a query string; missing means the first page. */
export function queryPage(raw: unknown, name = 'page'): number {
  const value = parseWholeNumber(raw, name) ?? 1;
  if (value > MAX_QUERY_PAGE) {
    throw new BadRequestException(`${name} is out of range`);
  }
  return value;
}
