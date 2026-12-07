DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM "Product" p
    LEFT JOIN "StoreCollectionProduct" m ON m."productId" = p."_id" AND m."isPrimary"
    WHERE p."collectionId" IS DISTINCT FROM m."collectionId"
  ) THEN
    RAISE EXCEPTION 'Product primary collection pointers disagree with primary memberships. Reconcile them before enforcing the projection.';
  END IF;
END $$;

CREATE FUNCTION product_primary_membership_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  target uuid;
BEGIN
  IF TG_TABLE_NAME = 'Product' THEN
    target := NEW."_id";
  ELSIF TG_OP = 'DELETE' THEN
    target := OLD."productId";
  ELSE
    target := NEW."productId";
  END IF;
  IF EXISTS (
    SELECT 1 FROM "Product" p
    LEFT JOIN "StoreCollectionProduct" m ON m."productId" = p."_id" AND m."isPrimary"
    WHERE p."_id" = target AND p."collectionId" IS DISTINCT FROM m."collectionId"
  ) THEN
    RAISE EXCEPTION 'PRODUCT_PRIMARY_COLLECTION_PROJECTION_MISMATCH' USING ERRCODE = '23514';
  END IF;
  IF TG_TABLE_NAME = 'StoreCollectionProduct' AND TG_OP = 'UPDATE' THEN
    IF OLD."productId" <> NEW."productId" AND EXISTS (
      SELECT 1 FROM "Product" p
      LEFT JOIN "StoreCollectionProduct" m ON m."productId" = p."_id" AND m."isPrimary"
      WHERE p."_id" = OLD."productId" AND p."collectionId" IS DISTINCT FROM m."collectionId"
    ) THEN
      RAISE EXCEPTION 'PRODUCT_PRIMARY_COLLECTION_PROJECTION_MISMATCH' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NULL;
END $$;

CREATE CONSTRAINT TRIGGER "StoreCollectionProduct_primary_projection"
  AFTER INSERT OR UPDATE OR DELETE ON "StoreCollectionProduct"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION product_primary_membership_guard();
CREATE CONSTRAINT TRIGGER "Product_primary_projection"
  AFTER INSERT OR UPDATE OF "collectionId" ON "Product"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION product_primary_membership_guard();
