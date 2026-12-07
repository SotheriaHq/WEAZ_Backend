import { Prisma } from '@prisma/client';
import { marketRenderableCoverSql } from '../catalog/market-filter.sql';
import { eligibleProductSql } from '../eligibility/market-eligibility';

export type MarketReportRow = {
  exposures: number;
  sections: number;
  productsExposed: number;
  eligibleProducts: number;
  eligibleBrands: number;
  brandsExposed: number;
  top8Brands: number | null;
  brandGini: number | null;
  hides: number;
  tasteProfiles: number;
  regionalStates: number;
};

export const MARKET_BRAND_GINI_GUARDRAIL = 0.8;

export function marketReportSql(start: Date, end: Date): Prisma.Sql {
  const from = Prisma.sql`${start.toISOString()}::timestamptz`;
  const to = Prisma.sql`${end.toISOString()}::timestamptz`;
  return Prisma.sql`WITH cohort AS MATERIALIZED (
    SELECT p."_id",p."brandId" FROM "Product" p
    WHERE ${eligibleProductSql(end)} AND ${marketRenderableCoverSql('p')}
  ),
  exposed AS (
    SELECT e."sectionKey",e."productId",e.epoch,e.slot,p."brandId"
    FROM market_section_exposure e JOIN "Product" p ON p."_id"=e."productId"
    WHERE e.epoch>=${from} AND e.epoch<${to}
  ),
  cohort_exposed AS (
    SELECT x."productId",x."brandId" FROM exposed x JOIN cohort c ON c."_id"=x."productId"
  ),
  by_brand AS (
    SELECT count(x."productId")::float8 AS n
    FROM (SELECT DISTINCT "brandId" FROM cohort) b
    LEFT JOIN cohort_exposed x ON x."brandId"=b."brandId"
    GROUP BY b."brandId"
  ),
  ranked AS (
    SELECT n,row_number() OVER (ORDER BY n)::float8 AS i,count(*) OVER ()::float8 AS k,sum(n) OVER () AS total
    FROM by_brand
  ),
  top8 AS (
    SELECT count(DISTINCT "brandId")::float8 AS brands FROM exposed WHERE slot<8 GROUP BY "sectionKey",epoch
  )
  SELECT (SELECT count(*) FROM exposed)::int AS exposures,
    (SELECT count(DISTINCT "sectionKey") FROM exposed)::int AS sections,
    (SELECT count(DISTINCT "productId") FROM cohort_exposed)::int AS "productsExposed",
    (SELECT count(*) FROM cohort)::int AS "eligibleProducts",
    (SELECT count(DISTINCT "brandId") FROM cohort)::int AS "eligibleBrands",
    (SELECT count(DISTINCT "brandId") FROM cohort_exposed)::int AS "brandsExposed",
    (SELECT avg(brands) FROM top8)::float8 AS "top8Brands",
    (SELECT CASE WHEN max(k)>0 AND max(total)>0
      THEN 2*sum(i*n)/(max(k)*max(total))-(max(k)+1)/max(k) END FROM ranked)::float8 AS "brandGini",
    (SELECT count(*) FROM user_content_suppressions s
      WHERE s."createdAt">=${start} AND s."createdAt"<${end})::int AS hides,
    (SELECT count(*) FROM user_market_affinity a WHERE a."expiresAt">${to})::int AS "tasteProfiles",
    (SELECT count(DISTINCT state) FROM market_item_features_regional)::int AS "regionalStates"`;
}

export function renderMarketReport(row: MarketReportRow | null): string[] {
  const lines = ['🧭 Market discovery'];
  if (!row) {
    lines.push('• Metrics unavailable');
    return lines;
  }
  const coverage =
    row.eligibleProducts > 0
      ? `${Math.round((row.productsExposed / row.eligibleProducts) * 1000) / 10}%`
      : 'n/a';
  lines.push(
    `• Sections shown: ${row.sections} (${row.exposures} product placements)`,
    `• Catalogue coverage: ${coverage} of ${row.eligibleProducts} eligible products shown at least once`,
    `• Brand coverage: ${row.brandsExposed} of ${row.eligibleBrands} eligible brands shown`,
    `• Brands in the first 8 (average per section): ${row.top8Brands === null ? 'n/a' : row.top8Brands.toFixed(1)}`,
  );
  if (row.brandGini === null)
    lines.push(
      `• Brand concentration (Gini): n/a${row.eligibleBrands > 0 ? ' (nothing shown)' : ''}`,
    );
  else
    lines.push(
      `• Brand concentration (Gini): ${row.brandGini.toFixed(2)}${row.brandGini > MARKET_BRAND_GINI_GUARDRAIL ? ` ⚠️ above the ${MARKET_BRAND_GINI_GUARDRAIL} guardrail` : ''}`,
    );
  lines.push(
    `• Hides and "not interested": ${row.hides}`,
    `• Taste profiles: ${row.tasteProfiles} · regional states built: ${row.regionalStates}`,
  );
  return lines;
}
