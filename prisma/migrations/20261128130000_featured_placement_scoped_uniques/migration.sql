-- Curated Market placements (WP10f, owner approval required before release).
-- The one-active-row-per-item and one-per-brand rules were written when home
-- featuring was the only placement. Scope them to placements: an item may be
-- active once per placement, and the one-per-brand quota stays home-only.
-- Both new indexes are strictly looser, so existing rows always satisfy them.
BEGIN;
DROP INDEX "FeaturedItem_active_entity_key";
CREATE UNIQUE INDEX "FeaturedItem_active_entity_key"
  ON "FeaturedItem" ("placementKey", "entityType", "entityId") WHERE "isActive";
DROP INDEX "FeaturedItem_active_brand_key";
CREATE UNIQUE INDEX "FeaturedItem_active_brand_key"
  ON "FeaturedItem" ("brandId") WHERE "isActive" AND "placementKey" = 'HOME_FEATURED';
COMMIT;

-- Reordering inside a curated section gets its own audit action.
ALTER TYPE "AdminAuditAction" ADD VALUE IF NOT EXISTS 'ADMIN_FEATURED_REORDER';
