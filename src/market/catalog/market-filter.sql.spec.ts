import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { usableProductImageSql } from '../eligibility/market-eligibility';
import {
  marketCatalogProductFiltersSql,
  marketProductFiltersSql,
  marketRenderableCoverSql,
} from './market-filter.sql';
import { marketNewestPageSql } from './market-newest-order.sql';
import { marketPricePageSql } from './market-price-order.sql';
import { marketSnapshotPageSql } from './market-snapshot-order.sql';
import {
  marketFacetQueries,
  marketFacetStatementSql,
} from './market-facets.sql';

const now = new Date('2026-11-21T12:00:00.000Z');
const epochId = '00000000-0000-0000-0000-000000000001';
const cover = '"marketCoverReady" = true';
const occurrences = (text: string, fragment: string) =>
  text.split(fragment).length - 1;
// WP17: the cover rule lives in the migration; readers use the stored flag.
const coverRule = (() => {
  const sql = readFileSync(
    join(
      __dirname,
      '../../../prisma/migrations/20261129090000_product_market_eligibility_flags/migration.sql',
    ),
    'utf8',
  );
  const start = sql.indexOf('CREATE FUNCTION aru_market_product_cover_ready');
  return sql.slice(start, sql.indexOf('$$;', start));
})();

describe('catalogue renderable cover predicate', () => {
  it('reads the stored cover flag for the selected alias', () => {
    expect(marketRenderableCoverSql('p').text).toBe(`p.${cover}`);
  });
  it('mirrors card capture: first usable image matched to an approved, ready product image', () => {
    const text = coverRule;
    expect(text).toContain(
      'JOIN "ProductMedia" cover_media ON cover_media."productId" = p."_id"',
    );
    expect(text).toContain('cover_media."reviewStatus" = \'APPROVED\'');
    expect(text).toContain('cover_file."processingStatus" = \'READY\'');
    expect(text).toContain('cover_file."originalDeletedAt" IS NULL');
    expect(text).toContain(
      "cover_file.\"mimeType\" IN ('image/jpeg','image/png','image/webp','image/avif','image/gif')",
    );
    expect(text).toContain('char_length(card_cover.url) <= 4096');
    // Thumbnail first, then the first non-blank image in array order, trimmed
    // with the same ECMAScript whitespace set as String.prototype.trim.
    expect(text).toContain('COALESCE(NULLIF(aru_market_trim(p.thumbnail)');
    expect(text).toContain('unnest(p.images) WITH ORDINALITY');
    expect(text).toContain('ORDER BY cover_image.position LIMIT 1');
    // Original URL match (trimmed) or a variant of the file's current version.
    expect(text).toContain(
      'aru_market_trim(cover_file."s3Url") = card_cover.url',
    );
    expect(text).toContain(
      'cover_variant."assetVersion" = cover_file."assetVersion"',
    );
    expect(text).toContain('cover_variant."s3Url" = card_cover.url');
  });
  it('binds the selected product alias and refuses any other identifier', () => {
    expect(marketRenderableCoverSql('mp').text).toBe(`mp.${cover}`);
    expect(() => marketRenderableCoverSql('x' as unknown as 'p')).toThrow(
      RangeError,
    );
  });
  it('adds the cover requirement to catalogue filters without changing shared eligibility', () => {
    const base = marketProductFiltersSql([{ colors: ['red'] }], now);
    const catalogue = marketCatalogProductFiltersSql(
      [{ colors: ['red'] }],
      now,
    );
    expect(base.text).not.toContain(cover);
    expect(usableProductImageSql('p').text).not.toContain(cover);
    expect(catalogue.text).toContain(base.text);
    expect(occurrences(catalogue.text, cover)).toBe(1);
    expect(catalogue.values).toEqual(expect.arrayContaining(['red']));
  });
  it('applies the same requirement to newest, price and frozen results and counts', () => {
    expect(
      occurrences(
        marketNewestPageSql({ filters: {}, now, limit: 21 }).text,
        cover,
      ),
    ).toBe(1);
    const price = marketPricePageSql({
      filters: {},
      now,
      dirty: [],
      sort: 'price_asc',
      limit: 21,
    }).text;
    expect(occurrences(price, cover)).toBe(2);
    expect(price).toContain(`mp.${cover}`);
    for (const countOnly of [false, true])
      expect(
        occurrences(
          marketSnapshotPageSql({
            epochId,
            sort: 'popular',
            filters: {},
            now,
            limit: 21,
            countOnly,
          }).text,
          cover,
        ),
      ).toBe(1);
  });
  it('applies the same requirement to every facet count group', () => {
    const queries = marketFacetQueries({ filters: { colors: ['red'] }, now });
    expect(queries).toHaveLength(8);
    // Each group reads products only through the shared public set...
    for (const query of queries) {
      expect(occurrences(query.text, 'market_facet_public')).toBeGreaterThan(0);
      expect(
        occurrences(query.text, '"Product" p') -
          occurrences(
            query.text,
            '"Product" p JOIN market_facet_public pub ON pub.id=p."_id"',
          ),
      ).toBe(0);
    }
    // ...whose single definition carries eligibility and the cover rule.
    const statement = marketFacetStatementSql({ now }, queries).text;
    expect(occurrences(statement, cover)).toBe(1);
    expect(occurrences(statement, 'market_facet_public AS MATERIALIZED')).toBe(
      1,
    );
    // Filtered products are joined as small id sets, never through a filter
    // in the join condition (that planned as a per-row rescan of the public set).
    for (const scope of [
      'category_scope',
      'type_scope',
      'brand_scope',
      'tag_scope',
    ])
      expect(occurrences(statement, `${scope} AS MATERIALIZED`)).toBe(1);
    expect(statement).toContain(
      'color_base AS MATERIALIZED (\n    SELECT p."_id" AS id',
    );
  });
  it('matches the toggle layers once per distinct layer set', () => {
    const toggles = (
      filters: Parameters<typeof marketFacetQueries>[0]['filters'],
    ) => marketFacetQueries({ filters, now })[7].text;
    const scopes = (text: string) =>
      occurrences(text, ' AS MATERIALIZED (SELECT p."_id"');
    // All seven rows count one shared set when no toggle is selected.
    const shared = toggles({ colors: ['red'] });
    expect(scopes(shared)).toBe(1);
    expect(occurrences(shared, 'JOIN toggle_scope_0 s ON')).toBe(7);
    // Only the set scans the public catalogue.
    expect(
      occurrences(
        shared,
        '"Product" p JOIN market_facet_public pub ON pub.id=p."_id") p WHERE',
      ),
    ).toBe(1);
    // SKU stock is matched by the set and re-checked only by the in-stock and
    // ready-to-wear rows, which close the custom channel.
    expect(occurrences(shared, 'FROM "ProductVariant" filter_variant')).toBe(3);
    // A selected toggle is dropped only for its own rows.
    expect(scopes(toggles({ colors: ['red'], audience: ['MEN'] }))).toBe(2);
    expect(
      scopes(
        toggles({
          onSale: true,
          inStockOnly: true,
          fulfilment: 'MADE_TO_ORDER',
        }),
      ),
    ).toBe(4);
  });
  it('reads worker vocabularies as bound arrays instead of rescanning the catalogue', () => {
    const publicRows = '"Product" p JOIN market_facet_public pub';
    const text = (vocabulary?: { sizes: string[]; colors: string[] }) =>
      marketFacetQueries({ filters: { colors: ['red'] }, now, vocabulary })
        .map((query) => query.text)
        .join('\n');
    const live = text();
    const cached = text({ sizes: ['m'], colors: ['red'] });
    expect(occurrences(live, '::text[]) AS value')).toBe(0);
    expect(occurrences(cached, '::text[]) AS value')).toBe(2);
    // Three size and two colour vocabulary scans of the public set are gone.
    expect(
      occurrences(live, publicRows) - occurrences(cached, publicRows),
    ).toBe(5);
    // Options with counts stay listed even when the vocabulary lacks them.
    expect(
      occurrences(
        cached,
        '(SELECT value FROM vocabulary UNION SELECT value FROM counts)',
      ),
    ).toBe(2);
  });
});
