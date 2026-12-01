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
    const { scopes, groups } = marketFacetQueries({
      filters: { colors: ['red'] },
      now,
    });
    expect(groups).toHaveLength(8);
    // Products are read only through the shared public set, or through a
    // matched set (or the size group's split of one) drawn from it...
    const publicJoin =
      '"Product" p JOIN market_facet_public pub ON pub.id=p."_id"';
    const unguarded = (text: string) =>
      occurrences(text, '"Product" p') -
      occurrences(text, publicJoin) -
      occurrences(text, '"Product" p JOIN facet_scope_') -
      occurrences(text, '"Product" p JOIN base b ON');
    for (const query of [...scopes, ...groups])
      expect(unguarded(query.text)).toBe(0);
    for (const scope of scopes) expect(scope.text).toContain(publicJoin);
    // ...whose single definition carries eligibility and the cover rule.
    const statement = marketFacetStatementSql({ now }, groups, scopes).text;
    expect(occurrences(statement, cover)).toBe(1);
    expect(occurrences(statement, 'market_facet_public AS MATERIALIZED')).toBe(
      1,
    );
    // Filtered products are joined as small id sets, never through a filter
    // in the join condition (that planned as a per-row rescan of the public
    // set). Facets of equal layers share one: only colour drops its own.
    expect(scopes).toHaveLength(2);
    for (const name of ['facet_scope_0', 'facet_scope_1'])
      expect(occurrences(statement, `${name} AS MATERIALIZED`)).toBe(1);
  });
  it('matches each distinct layer set once for the whole statement', () => {
    const plan = (
      filters: Parameters<typeof marketFacetQueries>[0]['filters'],
    ) => marketFacetQueries({ filters, now });
    const shared = plan({ colors: ['red'] });
    const toggles = shared.groups[7].text;
    // All seven toggle rows count the set shared with every facet but colour.
    expect(occurrences(toggles, 'JOIN facet_scope_0 s ON')).toBe(7);
    // Only the sets scan the public catalogue.
    expect(occurrences(toggles, 'market_facet_public')).toBe(0);
    // SKU stock is matched by the set and re-checked only by the in-stock and
    // ready-to-wear rows, which close the custom channel.
    expect(occurrences(toggles, 'FROM "ProductVariant" filter_variant')).toBe(
      2,
    );
    expect(plan({}).scopes).toHaveLength(1);
    // A selection is dropped only for its own facet.
    expect(plan({ colors: ['red'], audience: ['MEN'] }).scopes).toHaveLength(3);
    expect(
      plan({ onSale: true, inStockOnly: true, fulfilment: 'MADE_TO_ORDER' })
        .scopes,
    ).toHaveLength(4);
  });
  it('reads worker vocabularies as bound arrays instead of rescanning the catalogue', () => {
    const publicRows = '"Product" p JOIN market_facet_public pub';
    const text = (vocabulary?: { sizes: string[]; colors: string[] }) =>
      marketFacetQueries({
        filters: { colors: ['red'] },
        now,
        vocabulary,
      })
        .groups.map((query) => query.text)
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
