import { createHash } from 'node:crypto';
import { Prisma } from '@prisma/client';
import type { MarketCatalogScope } from './market-catalog-scope';

export const MARKET_PLAN_LIMIT = 24;
const MARKER = /^\/\*market-plan:[a-z][a-z-]{0,39}\*\/ /;

export function marketPlan(label: string, sql: Prisma.Sql): Prisma.Sql {
  const marker = `/*market-plan:${label}*/ `;
  if (!MARKER.test(marker)) throw new RangeError('Invalid Market plan label');
  return Prisma.sql`${Prisma.raw(marker)}${sql}`;
}

export function marketPlanIf(
  reusable: boolean,
  label: string,
  sql: Prisma.Sql,
): Prisma.Sql {
  return reusable ? marketPlan(label, sql) : sql;
}

export function isUnfilteredMarketRead(
  filters: object,
  fixedFilters: object = {},
  scope?: MarketCatalogScope,
): boolean {
  return (
    Object.keys(filters).length === 0 &&
    Object.keys(fixedFilters).length === 0 &&
    (!scope ||
      (scope.source === undefined &&
        scope.productIds === undefined &&
        scope.collectionId === undefined &&
        scope.publishedAfter === undefined &&
        scope.lowStockMax === undefined &&
        scope.trendEvidence === undefined &&
        !scope.filterLayers?.length))
  );
}

export function createMarketPlanNames(limit = MARKET_PLAN_LIMIT) {
  const names = new Map<string, string>();
  return ({ sql }: { readonly sql: string }): string => {
    if (!MARKER.test(sql)) return '';
    const known = names.get(sql);
    if (known) return known;
    if (names.size >= limit) return '';
    const name =
      'market_' + createHash('sha256').update(sql).digest('hex').slice(0, 32);
    names.set(sql, name);
    return name;
  };
}
