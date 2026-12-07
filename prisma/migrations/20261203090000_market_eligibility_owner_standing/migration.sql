BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

CREATE OR REPLACE FUNCTION aru_market_product_base_eligible(p "Product") RETURNS boolean
LANGUAGE plpgsql STABLE AS $$
BEGIN
  RETURN COALESCE(
    p."isActive" = true
    AND p."publicationStatus" = 'PUBLISHED'
    AND p."deletedAt" IS NULL AND p."archivedAt" IS NULL
    AND p.price > 0
    AND (p."totalStock" > 0 OR p."customOrderEnabled" = true)
    AND (p.thumbnail IS NOT NULL OR cardinality(p.images) > 0)
    AND EXISTS (
      SELECT 1 FROM "Brand" eligibility_brand
      JOIN "User" eligibility_owner ON eligibility_owner."_id" = eligibility_brand."ownerId"
      WHERE eligibility_brand."_id" = p."brandId"
        AND eligibility_brand."isStoreOpen" = true
        AND (eligibility_owner.status = 'ACTIVE'
          OR (eligibility_owner.status = 'SUSPENDED'
            AND eligibility_owner."adminSuspendedReason" LIKE 'Automatic security suspension%'))
    )
    AND (
      NOT EXISTS (
        SELECT 1 FROM "StoreCollectionProduct" eligibility_link
        WHERE eligibility_link."productId" = p."_id"
      )
      OR EXISTS (
        SELECT 1 FROM "StoreCollectionProduct" eligibility_link
        JOIN "StoreCollection" eligibility_collection
          ON eligibility_collection."_id" = eligibility_link."collectionId"
        WHERE eligibility_link."productId" = p."_id"
          AND eligibility_collection.status = 'PUBLISHED'
          AND eligibility_collection."isAvailableInStore" = true
          AND eligibility_collection."deletedAt" IS NULL
      )
    ),
    false);
END;
$$;

CREATE OR REPLACE FUNCTION aru_market_flags_user() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status IS DISTINCT FROM OLD.status
     OR NEW."adminSuspendedReason" IS DISTINCT FROM OLD."adminSuspendedReason" THEN
    PERFORM aru_market_refresh_products(ARRAY(
      SELECT p."_id" FROM "Product" p JOIN "Brand" b ON b."_id" = p."brandId"
      WHERE b."ownerId" = NEW."_id"));
  END IF;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_user_market_flags ON "User";
CREATE TRIGGER trg_user_market_flags
AFTER UPDATE OF status, "adminSuspendedReason" ON "User"
FOR EACH ROW EXECUTE FUNCTION aru_market_flags_user();

SELECT aru_market_refresh_products(ARRAY(
  SELECT p."_id" FROM "Product" p
  JOIN "Brand" b ON b."_id" = p."brandId"
  JOIN "User" u ON u."_id" = b."ownerId"
  WHERE u.status = 'SUSPENDED'
    AND u."adminSuspendedReason" LIKE 'Automatic security suspension%'));

COMMIT;
