import { Prisma } from '@prisma/client';
import { ownerInGoodStandingSqlFor } from '../../brands/permissions/owner-standing';
import { productEffectivePriceSql } from '../../common/pricing/product-price.sql';
import { normalizeTokenSql } from '../../common/utils/sql-text-normalization';
import { CanonicalMarketFilters } from './market-filters';
import { filtersForMarketFacet, MarketFacetKey } from './market-facet-filters';
import {
  marketCatalogLayerFiltersSql,
  marketCatalogProductFiltersSql,
} from './market-filter.sql';
import {
  marketStockOptionRowsSql,
  marketStockSelectionSql,
} from './market-stock-selection.sql';
import { MarketCatalogScope } from './market-catalog-scope';

export const MARKET_FACET_LIMITS = Object.freeze({
  category: 128,
  type: 256,
  brand: 12,
  tag: 64,
  color: 64,
  size: 96,
  dimensionValues: 64,
  dimensions: 32,
});

export interface MarketFacetsInput {
  readonly filters: CanonicalMarketFilters;
  readonly fixedFilters?: CanonicalMarketFilters;
  readonly scope?: MarketCatalogScope;
  /** The surrounding repeatable-read transaction's captured database clock. */
  readonly now: Date;
  /** Worker-computed public size/colour vocabularies; absent means live. */
  readonly vocabulary?: MarketFacetVocabulary;
}

/** Facet groups plus the matched-product id sets they join. */
export interface MarketFacetQuerySet {
  /** Statement-level CTEs, one per distinct layer set; see `marketFacetQueries`. */
  readonly scopes: readonly Prisma.Sql[];
  readonly groups: readonly Prisma.Sql[];
}

/** Normalised size and colour tokens of the whole public catalogue. They do
 * not depend on any filter, so the worker computes them on the price sweep. */
export interface MarketFacetVocabulary {
  readonly sizes: readonly string[];
  readonly colors: readonly string[];
}

const selectedSql = (value: Prisma.Sql, values: readonly string[] = []) =>
  values.length
    ? Prisma.sql`${value} IN (${Prisma.join([...values])})`
    : Prisma.sql`false`;
const positiveWhole = (value: Prisma.Sql) => Prisma.sql`CASE
  WHEN jsonb_typeof(${value})='number' THEN
    (${value} #>> '{}')::numeric BETWEEN 1 AND 2147483647
    AND trunc((${value} #>> '{}')::numeric)=(${value} #>> '{}')::numeric
  ELSE false END`;

/** Size vocabulary is declared sizes plus actual positive inventory, never a
 * fabricated finite enumeration of the custom-fit channel. */
export const sizeVocabulary = Prisma.sql`SELECT unnest(p.sizes) AS value
  UNION SELECT v.size FROM "ProductVariant" v WHERE v."productId"=p."_id" AND v.stock>0
  UNION SELECT s.key FROM jsonb_each(CASE WHEN jsonb_typeof(p."sizeStock"::jsonb)='object'
    THEN p."sizeStock"::jsonb ELSE '{}'::jsonb END) s WHERE ${positiveWhole(Prisma.sql`s.value`)}`;
export const colorVocabulary = Prisma.sql`SELECT unnest(p.colors) AS value
  WHERE p."customOrderEnabled"=true OR NOT EXISTS(SELECT 1 FROM "ProductVariant" any_variant WHERE any_variant."productId"=p."_id")
  UNION SELECT v.color FROM "ProductVariant" v WHERE v."productId"=p."_id" AND v.stock>0`;

/** The same vocabularies over a whole relation (aliased `p`) in one pass each,
 * instead of one lateral per product. Rows may repeat; callers take DISTINCT. */
const sizeVocabularyRows = (source: Prisma.Sql) =>
  Prisma.sql`SELECT unnest(p.sizes) AS value FROM ${source} p
  UNION ALL SELECT v.size FROM ${source} p JOIN "ProductVariant" v ON v."productId"=p."_id" AND v.stock>0
  UNION ALL SELECT s.key FROM ${source} p CROSS JOIN LATERAL jsonb_each(CASE WHEN jsonb_typeof(p."sizeStock"::jsonb)='object'
    THEN p."sizeStock"::jsonb ELSE '{}'::jsonb END) s WHERE ${positiveWhole(Prisma.sql`s.value`)}`;
const colorVocabularyRows = (source: Prisma.Sql) =>
  Prisma.sql`SELECT unnest(p.colors) AS value FROM ${source} p
  WHERE p."customOrderEnabled"=true OR NOT EXISTS(SELECT 1 FROM "ProductVariant" any_variant WHERE any_variant."productId"=p."_id")
  UNION ALL SELECT v.color FROM ${source} p JOIN "ProductVariant" v ON v."productId"=p."_id" AND v.stock>0`;

/** `option_rows`, `tokens` and `counts` CTEs: distinct products per token.
 * Each distinct raw option is normalised once, not once per product row.
 * Distinct (product, token) pairs are counted with hashing: a
 * `count(DISTINCT ...)` per token forced a sort on the collated token text.
 * `token` must read `raw.value`. */
const optionCounts = (token: Prisma.Sql, rows: Prisma.Sql) =>
  Prisma.sql`option_rows AS MATERIALIZED (
    SELECT DISTINCT id,value FROM (${rows}) admitted WHERE value IS NOT NULL
  ), tokens AS (
    SELECT raw.value AS raw,${token} AS value FROM (SELECT DISTINCT value FROM option_rows) raw
  ), counts AS (
    SELECT pairs.value,count(*) AS count FROM (
      SELECT DISTINCT o.id,t.value FROM option_rows o JOIN tokens t ON t.raw=o.value
    ) pairs GROUP BY 1
  )`;

/** Bound the transferred rows, preserve selected approved options, and expose
 * the pre-limit cardinality. No per-option database round trips. */
function boundedOptions(
  query: Prisma.Sql,
  limit: number,
  categoryLimit?: number,
): Prisma.Sql {
  const bound =
    categoryLimit === undefined
      ? Prisma.sql`${limit}::int`
      : Prisma.sql`CASE WHEN key='category' THEN ${categoryLimit}::int ELSE ${limit}::int END`;
  return Prisma.sql`WITH options AS (${query}), visible AS (
    SELECT * FROM options WHERE count>0 OR selected
  ), ranked AS (
    SELECT *, count(*) OVER(PARTITION BY key) AS available,
      row_number() OVER(PARTITION BY key ORDER BY count DESC,value COLLATE "C") AS position,
      max(count) OVER(PARTITION BY key) AS nonzero
    FROM visible
  ) SELECT key,value,label,count::text,selected,"categoryId",name,"isMulti",
      available::text,${bound} AS limit
    FROM ranked WHERE nonzero>0 AND (position<=${bound} OR selected)
    ORDER BY key COLLATE "C",count DESC,value COLLATE "C"`;
}

/** Statement-level CTE name holding the canonical public catalogue ids. */
const MARKET_FACET_PUBLIC = Prisma.raw('market_facet_public');
/** Public catalogue rows; every facet adds only its own layers and scope. */
const products = Prisma.sql`(SELECT p.* FROM "Product" p JOIN ${MARKET_FACET_PUBLIC} pub ON pub.id=p."_id")`;

/** Live public vocabularies: one normalised token per distinct raw option. */
const sizeVocabularySql = Prisma.sql`SELECT DISTINCT ${normalizeTokenSql(Prisma.sql`option.value`)} AS value
    FROM (SELECT DISTINCT value FROM (${sizeVocabularyRows(products)}) raw) option`;
const colorVocabularySql = Prisma.sql`SELECT DISTINCT lower(${normalizeTokenSql(Prisma.sql`option.value`)}) AS value
    FROM (SELECT DISTINCT value FROM (${colorVocabularyRows(products)}) raw) option`;
const cachedVocabularySql = (values: readonly string[] | undefined) =>
  values ? Prisma.sql`SELECT unnest(${[...values]}::text[]) AS value` : null;
/**
 * Options to list: the vocabulary plus every token that has counts. A live
 * vocabulary already holds every counted token, so the union changes nothing
 * then; with a cached vocabulary it keeps an option with stock visible even if
 * it appeared after the worker's last sweep.
 */
const knownOptions = Prisma.sql`(SELECT value FROM vocabulary UNION SELECT value FROM counts)`;

/** Worker only: both public vocabularies in one statement, bounded per token. */
export function marketFacetVocabularySql(now: Date): Prisma.Sql {
  const list = (kind: string, vocabulary: Prisma.Sql) =>
    Prisma.sql`SELECT ${kind}::text AS kind,
      coalesce(array_agg(v.value ORDER BY v.value COLLATE "C"),'{}'::text[]) AS "values"
    FROM (${vocabulary}) v WHERE v.value IS NOT NULL AND v.value<>'' AND char_length(v.value)<=120`;
  return marketFacetStatementSql({ now }, [
    list('sizes', sizeVocabularySql),
    list('colors', colorVocabularySql),
  ]);
}

/**
 * Wraps the facet groups in one statement. Canonical eligibility and the
 * renderable-cover rule are planned and evaluated once, not once per group:
 * planning that repeated predicate dominated the statement's cost.
 */
export function marketFacetStatementSql(
  input: Pick<MarketFacetsInput, 'now'>,
  groups: readonly Prisma.Sql[],
  scopes: readonly Prisma.Sql[] = [],
): Prisma.Sql {
  if (!groups.length) throw new RangeError('Empty catalogue facet statement');
  return Prisma.sql`WITH ${MARKET_FACET_PUBLIC} AS MATERIALIZED (
    SELECT p."_id" AS id,p."brandId" AS brand_id FROM "Product" p
    WHERE ${marketCatalogProductFiltersSql([{}], input.now)}
  )${scopes.length ? Prisma.sql`,${Prisma.join(scopes, ',')}` : Prisma.empty} ${Prisma.join(groups, ' UNION ALL ')}`;
}

export function marketFacetQueries(
  input: MarketFacetsInput,
): MarketFacetQuerySet {
  const { filters, now } = input,
    fixed = input.fixedFilters ?? {};
  const layers = (key: MarketFacetKey) => [
    filtersForMarketFacet(filters, key),
    fixed,
  ];
  const predicate = (key: MarketFacetKey) =>
    marketCatalogLayerFiltersSql(layers(key), now, 'p', input.scope);
  const stockLayers = (key: MarketFacetKey) => [
    ...layers(key),
    ...(input.scope?.filterLayers ?? []),
  ];
  const row = (
    key: string,
    value: Prisma.Sql,
    label: Prisma.Sql,
    count: Prisma.Sql,
    selected: Prisma.Sql,
    category = Prisma.sql`NULL::text`,
    name = Prisma.sql`NULL::text`,
    multi = Prisma.sql`NULL::boolean`,
  ) => Prisma.sql`${key}::text AS key,${value}::text AS value,
      ${label}::text AS label,${count}::bigint AS count,(${selected})::boolean AS selected,
      ${category} AS "categoryId",${name} AS name,${multi} AS "isMulti"`;
  /**
   * The facet's matching products, filtered once and kept as a small id set.
   * Joining products with the predicate in the ON clause let the planner
   * expect one row and re-run the whole public scan per outer row (a size
   * filter made the tag group take 2.2 s on 9.4k products).
   * Facets whose layers are equal (every facet but the filtered ones) share
   * one statement-level set: one public scan per distinct layer set instead
   * of one per group. The set is a subset of the public catalogue, so groups
   * join it to "Product" directly.
   */
  const scopeSql: Prisma.Sql[] = [];
  const scopeNames = new Map<string, Prisma.Sql>();
  const matched = (key: MarketFacetKey) => {
    const id = JSON.stringify(filtersForMarketFacet(filters, key));
    let name = scopeNames.get(id);
    if (!name) {
      name = Prisma.raw(`facet_scope_${scopeNames.size}`);
      scopeNames.set(id, name);
      scopeSql.push(Prisma.sql`${name} AS MATERIALIZED (
    SELECT p."_id",p."categoryId",p."categoryTypeId",p."brandId" FROM ${products} p WHERE ${predicate(key)}
  )`);
    }
    return name;
  };
  const taxonomy = boundedOptions(
    Prisma.sql`SELECT ${row(
      'category',
      Prisma.sql`c."_id"`,
      Prisma.sql`c.name`,
      Prisma.sql`count(p."_id")`,
      selectedSql(Prisma.sql`c."_id"::text`, filters.categoryIds),
    )}
    FROM "CollectionCategory" c LEFT JOIN ${matched('category')} p ON p."categoryId"=c."_id"
    WHERE c."isActive"=true GROUP BY c."_id",c.name
    UNION ALL
    SELECT ${row(
      'type',
      Prisma.sql`t."_id"`,
      Prisma.sql`t.name`,
      Prisma.sql`count(p."_id")`,
      selectedSql(Prisma.sql`t."_id"::text`, filters.categoryTypeIds),
      Prisma.sql`t."categoryId"::text`,
    )}
    FROM "CollectionCategoryType" t JOIN "CollectionCategory" c ON c."_id"=t."categoryId" AND c."isActive"=true
    LEFT JOIN ${matched('type')} p ON p."categoryTypeId"=t."_id" AND p."categoryId"=t."categoryId"
    WHERE t."isActive"=true GROUP BY t."_id",t.name,t."categoryId"`,
    MARKET_FACET_LIMITS.type,
    MARKET_FACET_LIMITS.category,
  );
  const brands = boundedOptions(
    Prisma.sql`SELECT ${row(
      'brand',
      Prisma.sql`b."_id"`,
      Prisma.sql`b.name`,
      Prisma.sql`count(p."_id")`,
      selectedSql(Prisma.sql`b."_id"::text`, filters.brandIds),
    )}
    FROM "Brand" b JOIN "User" u ON u."_id"=b."ownerId" AND ${ownerInGoodStandingSqlFor('u')}
    LEFT JOIN ${matched('brand')} p ON p."brandId"=b."_id"
    WHERE b."isStoreOpen"=true AND EXISTS(SELECT 1 FROM ${MARKET_FACET_PUBLIC} pub WHERE pub.brand_id=b."_id")
    GROUP BY b."_id",b.name`,
    MARKET_FACET_LIMITS.brand,
  );
  const tags = boundedOptions(
    Prisma.sql`WITH RECURSIVE roots AS (
    SELECT t."_id",t."normalizedName" AS value,t."displayName" AS label,t."aliasOfTagId",
      ARRAY[t."_id"] AS path,0 AS depth
    FROM "Tag" t WHERE t.status='APPROVED' AND t."isBanned"=false
      AND (t."aliasOfTagId" IS NULL OR ${selectedSql(Prisma.sql`t."normalizedName"`, filters.tags)})
    UNION ALL
    SELECT t."_id",r.value,r.label,t."aliasOfTagId",r.path||t."_id",r.depth+1
    FROM roots r JOIN "Tag" t ON t."_id"=r."aliasOfTagId"
    WHERE r.depth<16 AND NOT t."_id"=ANY(r.path) AND t.status='APPROVED' AND t."isBanned"=false
  ) SELECT ${row(
    'tag',
    Prisma.sql`r.value`,
    Prisma.sql`r.label`,
    Prisma.sql`count(DISTINCT p."_id")`,
    selectedSql(Prisma.sql`r.value`, filters.tags),
  )}
    FROM roots r LEFT JOIN "TagBinding" binding ON binding."tagId"=r."_id" AND binding."entityType"='PRODUCT'
    LEFT JOIN ${matched('tag')} p ON p."_id"=binding."entityId"
    WHERE r."aliasOfTagId" IS NULL GROUP BY r.value,r.label
    HAVING count(DISTINCT p."_id")>=2 OR ${selectedSql(Prisma.sql`r.value`, filters.tags)}`,
    MARKET_FACET_LIMITS.tag,
  );
  const selectedDimension = Object.entries(filters.dimensions ?? {}).map(
    ([slug, values]) =>
      Prisma.sql`(d.slug=${slug} AND ${selectedSql(Prisma.sql`v.slug`, values)})`,
  );
  const dimensionPredicate = marketCatalogLayerFiltersSql(
    [filters, fixed],
    now,
    'p',
    input.scope,
    Prisma.sql`d.slug`,
  );
  const dimensionRows = Prisma.sql`SELECT ${row(
    '',
    Prisma.sql`v.slug`,
    Prisma.sql`v.name`,
    // EntityFilter is unique on (filterValueId, entityType, entityId), so a
    // value counts each product at most once without DISTINCT.
    Prisma.sql`count(p."_id")`,
    selectedDimension.length
      ? Prisma.sql`(${Prisma.join(selectedDimension, ' OR ')})`
      : Prisma.sql`false`,
    Prisma.sql`NULL::text`,
    Prisma.sql`d.name`,
    Prisma.sql`d."isMulti"`,
  )},d.slug AS dimension
    FROM "FilterDimension" d JOIN "FilterValue" v ON v."dimensionId"=d."_id" AND v."isActive"=true
    LEFT JOIN "EntityFilter" binding ON binding."filterValueId"=v."_id" AND binding."entityType"='PRODUCT'
    LEFT JOIN ${products} p ON p."_id"=binding."entityId" AND ${dimensionPredicate}
    WHERE d."isActive"=true AND 'PRODUCT'=ANY(d."appliesTo")
    GROUP BY d."_id",v."_id"`;
  const dimensions = Prisma.sql`WITH raw AS (${dimensionRows}), options AS (
    SELECT 'dim.'||dimension AS key,value,label,count,selected,"categoryId",name,"isMulti" FROM raw
  ), visible AS (SELECT * FROM options WHERE count>0 OR selected), ranked AS (
    SELECT *,count(*) OVER(PARTITION BY key) AS available,
      row_number() OVER(PARTITION BY key ORDER BY count DESC,value COLLATE "C") AS position,
      max(count) OVER(PARTITION BY key) AS nonzero FROM visible
  ), keys AS (SELECT key,bool_or(selected) AS selected FROM ranked WHERE nonzero>0 GROUP BY key),
  chosen AS (SELECT *,count(*) OVER() AS "keysAvailable",
    row_number() OVER(ORDER BY selected DESC,key COLLATE "C") AS position FROM keys)
  SELECT r.key,r.value,r.label,r.count::text,r.selected,r."categoryId",r.name,r."isMulti",
    r.available::text,${MARKET_FACET_LIMITS.dimensionValues}::int AS limit,c."keysAvailable"::text
  FROM ranked r JOIN chosen c ON c.key=r.key
  WHERE r.nonzero>0 AND (r.position<=${MARKET_FACET_LIMITS.dimensionValues}::int OR r.selected)
    AND (c.position<=${MARKET_FACET_LIMITS.dimensions}::int OR c.selected)
  ORDER BY r.key COLLATE "C",r.count DESC,r.value COLLATE "C"`;
  const colors = boundedOptions(
    Prisma.sql`WITH vocabulary AS (
    ${cachedVocabularySql(input.vocabulary?.colors) ?? colorVocabularySql}
  ), color_rows AS NOT MATERIALIZED (
    SELECT p.* FROM "Product" p JOIN ${matched('color')} b ON b."_id"=p."_id"
  ), ${optionCounts(
    Prisma.sql`lower(${normalizeTokenSql(Prisma.sql`raw.value`)})`,
    marketStockOptionRowsSql(
      stockLayers('color'),
      Prisma.sql`color_rows`,
      'color',
    ),
  )} SELECT ${row(
    'color',
    Prisma.sql`v.value`,
    Prisma.sql`v.value`,
    Prisma.sql`coalesce(c.count,0)`,
    filters.colors?.length
      ? Prisma.sql`v.value IN (${Prisma.join(filters.colors.map((color) => Prisma.sql`lower(${normalizeTokenSql(Prisma.sql`${color}::text`)})`))})`
      : Prisma.sql`false`,
  )}
    FROM ${knownOptions} v LEFT JOIN counts c ON c.value=v.value
    WHERE v.value IS NOT NULL AND v.value<>'' AND char_length(v.value)<=120
      AND v.value !~ '[[:cntrl:]�]'`,
    MARKET_FACET_LIMITS.color,
  );
  const sizeLayers = stockLayers('size');
  const custom = marketStockSelectionSql(sizeLayers, 'p', {
    channel: 'CUSTOM',
  });
  const sizes = boundedOptions(
    Prisma.sql`WITH base AS MATERIALIZED (
    SELECT p."_id" AS id,(${custom}) AS custom FROM "Product" p JOIN ${matched('size')} s ON s."_id"=p."_id"
  ), custom AS (SELECT count(*) FILTER (WHERE b.custom) AS count FROM base b), stock_base AS NOT MATERIALIZED (
    SELECT p.* FROM "Product" p JOIN base b ON b.id=p."_id" WHERE NOT b.custom
  ), vocabulary AS (
    ${cachedVocabularySql(input.vocabulary?.sizes) ?? sizeVocabularySql}
    ${
      filters.sizes?.length
        ? Prisma.sql`UNION SELECT unnest(ARRAY[${Prisma.join([...filters.sizes])}]::text[])
      WHERE EXISTS(SELECT 1 FROM ${products} p WHERE p."customOrderEnabled"=true)`
        : Prisma.empty
    }
  ), ${optionCounts(
    normalizeTokenSql(Prisma.sql`raw.value`),
    marketStockOptionRowsSql(sizeLayers, Prisma.sql`stock_base`, 'size'),
  )} SELECT ${row(
    'size',
    Prisma.sql`v.value`,
    Prisma.sql`v.value`,
    Prisma.sql`coalesce(c.count,0)+custom.count`,
    selectedSql(Prisma.sql`v.value`, filters.sizes),
  )}
    FROM ${knownOptions} v LEFT JOIN counts c ON c.value=v.value CROSS JOIN custom
    WHERE v.value IS NOT NULL AND v.value<>'' AND char_length(v.value)<=120
      AND v.value !~ '[[:cntrl:]�]'
    UNION ALL SELECT ${row('sizeCustomFit', Prisma.sql`'ANY'`, Prisma.sql`'Custom fit'`, Prisma.sql`custom.count`, Prisma.sql`false`)}
    FROM custom`,
    MARKET_FACET_LIMITS.size,
  );
  const effective = productEffectivePriceSql(now, 'p');
  const price = Prisma.sql`WITH prices AS MATERIALIZED (
    SELECT (${effective})::numeric AS amount FROM "Product" p JOIN ${matched('price')} s ON s."_id"=p."_id"
  ), stats AS (SELECT count(*)::text AS count,min(amount)::text AS min,max(amount)::text AS max,
    percentile_cont(ARRAY[0.30,0.60,0.85]) WITHIN GROUP(ORDER BY amount) AS percentiles FROM prices),
  cuts AS (SELECT DISTINCT round(value/(CASE WHEN value<100000 THEN 5000 ELSE 10000 END))
      *(CASE WHEN value<100000 THEN 5000 ELSE 10000 END) AS amount
    FROM stats CROSS JOIN LATERAL unnest(percentiles) value
    WHERE value>min::numeric AND value<max::numeric),
  endpoints AS (SELECT amount FROM cuts CROSS JOIN stats WHERE amount>min::numeric AND amount<max::numeric
    UNION SELECT max::numeric FROM stats WHERE max IS NOT NULL),
  ranges AS (SELECT lag(amount) OVER(ORDER BY amount) AS previous,amount AS upper FROM endpoints)
  SELECT stats.count,stats.min,stats.max,stats.percentiles,
    CASE WHEN ranges.previous IS NULL THEN stats.min ELSE (ranges.previous+0.01)::text END AS "bandMin",
    ranges.upper::text AS "bandMax",count(prices.amount)::text AS "bandCount"
  FROM stats LEFT JOIN ranges ON true LEFT JOIN prices
    ON prices.amount>=coalesce(ranges.previous+0.01,stats.min::numeric) AND prices.amount<=ranges.upper
  GROUP BY stats.count,stats.min,stats.max,stats.percentiles,ranges.previous,ranges.upper ORDER BY ranges.upper`;
  /*
   * Adding a layer only narrows a match: more conditions, more colour/size
   * lists, and the custom channel can only close (in stock / ready to wear).
   * So every product matching `layers(key) + candidate` also matches
   * `layers(key)`, and each toggle row is evaluated only inside that key's
   * matched set (shared with the other facets of equal layers) instead of
   * each row scanning the whole public catalogue.
   * A candidate without colour, size, in-stock or ready-to-wear leaves the
   * SKU stock selection unchanged, so inside the set only its own column
   * conditions remain. The two that close the custom channel keep the full
   * predicate.
   */
  const booleanGroup = (
    key: MarketFacetKey,
    value: string,
    label: string,
    candidate: CanonicalMarketFilters,
  ) =>
    Prisma.sql`SELECT ${row(
      key,
      Prisma.sql`${value}`,
      Prisma.sql`${label}`,
      Prisma.sql`count(*)`,
      Prisma.sql`${
        key === 'audience'
          ? Boolean(filters.audience?.some((item) => item === value))
          : key === 'fulfilment'
            ? filters.fulfilment === value
            : key === 'onSale'
              ? Boolean(filters.onSale)
              : Boolean(filters.inStockOnly)
      }`,
    )}
      FROM "Product" p JOIN ${matched(key)} s ON s."_id"=p."_id"
      WHERE ${
        candidate.inStockOnly || candidate.fulfilment === 'READY_TO_WEAR'
          ? marketCatalogLayerFiltersSql(
              [...layers(key), candidate],
              now,
              'p',
              input.scope,
            )
          : marketCatalogLayerFiltersSql([candidate], now, 'p')
      }`;
  const toggleRows = Prisma.join(
    [
      booleanGroup('audience', 'MEN', 'Menswear', { audience: ['MEN'] }),
      booleanGroup('audience', 'WOMEN', 'Womenswear', {
        audience: ['WOMEN'],
      }),
      booleanGroup('audience', 'UNISEX', 'Unisex', { audience: ['UNISEX'] }),
      booleanGroup('fulfilment', 'READY_TO_WEAR', 'Ready to wear', {
        fulfilment: 'READY_TO_WEAR',
      }),
      booleanGroup('fulfilment', 'MADE_TO_ORDER', 'Made to order', {
        fulfilment: 'MADE_TO_ORDER',
      }),
      booleanGroup('onSale', 'true', 'On sale', { onSale: true }),
      booleanGroup('inStockOnly', 'true', 'In stock', { inStockOnly: true }),
    ],
    ' UNION ALL ',
  );
  const toggles = boundedOptions(toggleRows, 8);
  return {
    scopes: scopeSql,
    groups: [taxonomy, brands, tags, dimensions, colors, sizes, price, toggles],
  };
}
