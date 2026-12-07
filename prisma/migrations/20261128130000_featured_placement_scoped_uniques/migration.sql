BEGIN;
DROP INDEX "FeaturedItem_active_entity_key";
CREATE UNIQUE INDEX "FeaturedItem_active_entity_key"
  ON "FeaturedItem" ("placementKey", "entityType", "entityId") WHERE "isActive";
DROP INDEX "FeaturedItem_active_brand_key";
CREATE UNIQUE INDEX "FeaturedItem_active_brand_key"
  ON "FeaturedItem" ("brandId") WHERE "isActive" AND "placementKey" = 'HOME_FEATURED';
COMMIT;

ALTER TYPE "AdminAuditAction" ADD VALUE IF NOT EXISTS 'ADMIN_FEATURED_REORDER';
