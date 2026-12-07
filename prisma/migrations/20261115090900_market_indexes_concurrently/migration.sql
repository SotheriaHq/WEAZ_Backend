SET lock_timeout = '5s';
SET statement_timeout = '10min';

CREATE INDEX CONCURRENTLY "Product_market_first_publication_idx"
  ON "Product" ("firstPublishedAt" DESC, "_id" DESC)
  WHERE "isActive" AND "publicationStatus"='PUBLISHED'
    AND "deletedAt" IS NULL AND "archivedAt" IS NULL;

CREATE INDEX CONCURRENTLY "Product_market_effective_price_idx"
  ON "Product" ("effectivePrice", "_id")
  WHERE "isActive" AND "publicationStatus"='PUBLISHED'
    AND "deletedAt" IS NULL AND "archivedAt" IS NULL;

CREATE INDEX CONCURRENTLY "Product_market_category_publication_idx"
  ON "Product" ("categoryId", "firstPublishedAt" DESC, "_id" DESC)
  WHERE "isActive" AND "publicationStatus"='PUBLISHED'
    AND "deletedAt" IS NULL AND "archivedAt" IS NULL;

CREATE INDEX CONCURRENTLY "Product_market_brand_publication_idx"
  ON "Product" ("brandId", "firstPublishedAt" DESC, "_id" DESC)
  WHERE "isActive" AND "publicationStatus"='PUBLISHED'
    AND "deletedAt" IS NULL AND "archivedAt" IS NULL;

CREATE INDEX CONCURRENTLY "Product_market_tags_idx" ON "Product" USING GIN (tags);

CREATE INDEX CONCURRENTLY "Product_market_price_change_idx"
  ON "Product" ("priceChangeXid", "_id");

CREATE INDEX CONCURRENTLY "Product_market_price_boundary_idx"
  ON "Product" ("effectivePriceValidUntil", "_id")
  WHERE "effectivePriceValidUntil" IS NOT NULL;

CREATE INDEX CONCURRENTLY "Product_market_effective_price_desc_idx"
  ON "Product" ("effectivePrice" DESC, "_id" ASC)
  WHERE "isActive" AND "publicationStatus"='PUBLISHED'
    AND "deletedAt" IS NULL AND "archivedAt" IS NULL;

CREATE INDEX CONCURRENTLY "Product_market_price_computed_idx"
  ON "Product" ("effectivePriceComputedAt", "_id");

CREATE INDEX CONCURRENTLY "user_seen_items_createdAt__id_idx"
  ON "user_seen_items" ("createdAt", "_id");

CREATE INDEX CONCURRENTLY "market_section_signals_createdAt__id_idx"
  ON "market_section_signals" ("createdAt", "_id");

CREATE INDEX CONCURRENTLY "suggestion_signals_createdAt__id_idx"
  ON "suggestion_signals" ("createdAt", "_id");

CREATE INDEX CONCURRENTLY "market_signal_batch_receipts_createdAt__id_idx"
  ON "market_signal_batch_receipts" ("createdAt", "_id");

RESET statement_timeout;
RESET lock_timeout;
