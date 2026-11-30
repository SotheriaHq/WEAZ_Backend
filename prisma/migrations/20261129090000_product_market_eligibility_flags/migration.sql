-- WP17: stored Market eligibility flags so catalogue, search and sections stop
-- re-deriving brand/owner/collection/cover rules per row on every read.
--   marketEligibleBase = eligibleProductSql minus the publishAt clock check
--   marketCoverReady   = marketRenderableCoverSql
-- publishAt stays a live predicate in readers because it changes with time,
-- not with a row write. Writes to Product recompute the flags in a BEFORE
-- trigger; writes to the other source tables refresh affected products. Those
-- refreshes skip rows locked by another transaction (never wait, never
-- deadlock); the price sweep calls aru_market_repair_product_flags to repair
-- any row left stale by such a race.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE "Product"
  ADD COLUMN "marketEligibleBase" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "marketCoverReady" BOOLEAN NOT NULL DEFAULT false;

-- ECMAScript WhiteSpace plus LineTerminator, matching trimSql().
CREATE FUNCTION aru_market_trim(value text) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT btrim(value, U&'\0009\000a\000b\000c\000d\0020\00a0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200a\2028\2029\202f\205f\3000\feff')
$$;

-- plpgsql, not sql: a sql function taking a row cannot be inlined and would be
-- re-planned on every call; plpgsql caches its plans per session.
CREATE FUNCTION aru_market_product_base_eligible(p "Product") RETURNS boolean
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
        AND eligibility_owner.status = 'ACTIVE'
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

CREATE FUNCTION aru_market_product_cover_ready(p "Product") RETURNS boolean
LANGUAGE plpgsql STABLE AS $$
BEGIN
  RETURN EXISTS (
    SELECT 1 FROM (
      SELECT COALESCE(NULLIF(aru_market_trim(p.thumbnail), ''), (
        SELECT aru_market_trim(cover_image.value)
        FROM unnest(p.images) WITH ORDINALITY cover_image(value, position)
        WHERE length(aru_market_trim(cover_image.value)) > 0
        ORDER BY cover_image.position LIMIT 1
      )) AS url
    ) card_cover
    JOIN "ProductMedia" cover_media ON cover_media."productId" = p."_id"
    JOIN "FileUpload" cover_file ON cover_file."_id" = cover_media."fileUploadId"
    WHERE char_length(card_cover.url) <= 4096
      AND cover_media."reviewStatus" = 'APPROVED' AND cover_file."processingStatus" = 'READY'
      AND cover_file."originalDeletedAt" IS NULL
      AND cover_file."mimeType" IN ('image/jpeg','image/png','image/webp','image/avif','image/gif')
      AND (aru_market_trim(cover_file."s3Url") = card_cover.url OR EXISTS (
        SELECT 1 FROM "FileVariant" cover_variant
        WHERE cover_variant."fileUploadId" = cover_file."_id"
          AND cover_variant."assetVersion" = cover_file."assetVersion"
          AND cover_variant."s3Url" = card_cover.url
      ))
  );
END;
$$;

-- Product writes: the flags are always derived, so a direct write of either
-- flag is overwritten with the computed value. The one exception is the write
-- made by aru_market_refresh_products from inside another trigger (depth > 1)
-- that changes no source column: it already carries freshly computed values.
CREATE FUNCTION aru_market_product_flags() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND pg_trigger_depth() > 1
     AND (NEW."isActive", NEW."publicationStatus", NEW."deletedAt", NEW."archivedAt", NEW.price,
          NEW."totalStock", NEW."customOrderEnabled", NEW.thumbnail, NEW.images, NEW."brandId")
         IS NOT DISTINCT FROM
         (OLD."isActive", OLD."publicationStatus", OLD."deletedAt", OLD."archivedAt", OLD.price,
          OLD."totalStock", OLD."customOrderEnabled", OLD.thumbnail, OLD.images, OLD."brandId") THEN
    RETURN NEW;
  END IF;
  NEW."marketEligibleBase" := aru_market_product_base_eligible(NEW);
  NEW."marketCoverReady" := aru_market_product_cover_ready(NEW);
  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_product_market_flags
BEFORE INSERT OR UPDATE OF "isActive","publicationStatus","deletedAt","archivedAt","price",
  "totalStock","customOrderEnabled","thumbnail","images","brandId",
  "marketEligibleBase","marketCoverReady"
ON "Product"
FOR EACH ROW EXECUTE FUNCTION aru_market_product_flags();

-- Called from the source-table triggers. Computes each rule once, then locks
-- and writes only rows whose flags differ, skipping rows another transaction
-- holds (rows locked by this transaction are not skipped). A row skipped here
-- is repaired by aru_market_repair_product_flags.
CREATE FUNCTION aru_market_refresh_products(ids uuid[]) RETURNS integer
LANGUAGE plpgsql AS $$
DECLARE
  changed integer;
BEGIN
  IF ids IS NULL OR cardinality(ids) = 0 THEN
    RETURN 0;
  END IF;
  WITH computed AS MATERIALIZED (
    SELECT s."_id", aru_market_product_base_eligible(s) AS base,
      aru_market_product_cover_ready(s) AS cover
    FROM "Product" s
    WHERE s."_id" = ANY(ids)
  ), stale AS (
    SELECT p."_id", computed.base, computed.cover
    FROM "Product" p JOIN computed ON computed."_id" = p."_id"
    WHERE p."marketEligibleBase" IS DISTINCT FROM computed.base
       OR p."marketCoverReady" IS DISTINCT FROM computed.cover
    ORDER BY p."_id"
    FOR UPDATE OF p SKIP LOCKED
  )
  UPDATE "Product" p SET "marketEligibleBase" = stale.base, "marketCoverReady" = stale.cover
  FROM stale WHERE p."_id" = stale."_id";
  GET DIAGNOSTICS changed = ROW_COUNT;
  RETURN changed;
END;
$$;

-- Bounded drift repair for the scheduled sweep. Returns rows repaired.
CREATE FUNCTION aru_market_repair_product_flags(max_rows integer) RETURNS integer
LANGUAGE plpgsql AS $$
DECLARE
  changed integer;
BEGIN
  WITH stale AS (
    SELECT s."_id" FROM "Product" s
    WHERE s."marketEligibleBase" IS DISTINCT FROM aru_market_product_base_eligible(s)
       OR s."marketCoverReady" IS DISTINCT FROM aru_market_product_cover_ready(s)
    ORDER BY s."_id"
    LIMIT GREATEST(max_rows, 0)
    FOR UPDATE SKIP LOCKED
  )
  UPDATE "Product" p SET "marketEligibleBase" = NOT p."marketEligibleBase"
  FROM stale WHERE p."_id" = stale."_id";
  GET DIAGNOSTICS changed = ROW_COUNT;
  RETURN changed;
END;
$$;

CREATE FUNCTION aru_market_flags_brand() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM aru_market_refresh_products(ARRAY(
    SELECT p."_id" FROM "Product" p WHERE p."brandId" = NEW."_id"));
  RETURN NULL;
END;
$$;
CREATE TRIGGER trg_brand_market_flags
AFTER UPDATE OF "isStoreOpen","ownerId" ON "Brand"
FOR EACH ROW EXECUTE FUNCTION aru_market_flags_brand();

CREATE FUNCTION aru_market_flags_user() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status IS DISTINCT FROM OLD.status THEN
    PERFORM aru_market_refresh_products(ARRAY(
      SELECT p."_id" FROM "Product" p JOIN "Brand" b ON b."_id" = p."brandId"
      WHERE b."ownerId" = NEW."_id"));
  END IF;
  RETURN NULL;
END;
$$;
CREATE TRIGGER trg_user_market_flags
AFTER UPDATE OF status ON "User"
FOR EACH ROW EXECUTE FUNCTION aru_market_flags_user();

CREATE FUNCTION aru_market_flags_store_collection() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM aru_market_refresh_products(ARRAY(
    SELECT l."productId" FROM "StoreCollectionProduct" l
    WHERE l."collectionId" = NEW."_id"));
  RETURN NULL;
END;
$$;
CREATE TRIGGER trg_store_collection_market_flags
AFTER UPDATE OF status,"isAvailableInStore","deletedAt" ON "StoreCollection"
FOR EACH ROW EXECUTE FUNCTION aru_market_flags_store_collection();

CREATE FUNCTION aru_market_flags_product_ref() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP IN ('UPDATE','DELETE') THEN
    PERFORM aru_market_refresh_products(ARRAY[OLD."productId"]);
  END IF;
  IF TG_OP IN ('INSERT','UPDATE') THEN
    PERFORM aru_market_refresh_products(ARRAY[NEW."productId"]);
  END IF;
  RETURN NULL;
END;
$$;
CREATE TRIGGER trg_collection_link_market_flags
AFTER INSERT OR UPDATE OR DELETE ON "StoreCollectionProduct"
FOR EACH ROW EXECUTE FUNCTION aru_market_flags_product_ref();
CREATE TRIGGER trg_product_media_market_flags_insert
AFTER INSERT OR DELETE ON "ProductMedia"
FOR EACH ROW EXECUTE FUNCTION aru_market_flags_product_ref();
CREATE TRIGGER trg_product_media_market_flags_update
AFTER UPDATE OF "productId","fileUploadId","reviewStatus" ON "ProductMedia"
FOR EACH ROW EXECUTE FUNCTION aru_market_flags_product_ref();

CREATE FUNCTION aru_market_flags_file_upload() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM aru_market_refresh_products(ARRAY(
    SELECT m."productId" FROM "ProductMedia" m WHERE m."fileUploadId" = NEW."_id"));
  RETURN NULL;
END;
$$;
CREATE TRIGGER trg_file_upload_market_flags
AFTER UPDATE OF "processingStatus","originalDeletedAt","mimeType","s3Url","assetVersion" ON "FileUpload"
FOR EACH ROW EXECUTE FUNCTION aru_market_flags_file_upload();

CREATE FUNCTION aru_market_flags_file_variant() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  files uuid[] := ARRAY[]::uuid[];
BEGIN
  IF TG_OP IN ('UPDATE','DELETE') THEN
    files := files || OLD."fileUploadId";
  END IF;
  IF TG_OP IN ('INSERT','UPDATE') THEN
    files := files || NEW."fileUploadId";
  END IF;
  PERFORM aru_market_refresh_products(ARRAY(
    SELECT m."productId" FROM "ProductMedia" m WHERE m."fileUploadId" = ANY(files)));
  RETURN NULL;
END;
$$;
CREATE TRIGGER trg_file_variant_market_flags_insert
AFTER INSERT OR DELETE ON "FileVariant"
FOR EACH ROW EXECUTE FUNCTION aru_market_flags_file_variant();
CREATE TRIGGER trg_file_variant_market_flags_update
AFTER UPDATE OF "s3Url","assetVersion","fileUploadId" ON "FileVariant"
FOR EACH ROW EXECUTE FUNCTION aru_market_flags_file_variant();

-- Current statistics first, so the rule plans use indexes during the backfill.
ANALYZE "Product", "Brand", "User", "StoreCollection", "StoreCollectionProduct",
  "ProductMedia", "FileUpload", "FileVariant";

-- Backfill the flags and nothing else. Every BEFORE UPDATE trigger on Product
-- would run for each row (trg_product_publication_dates would infer
-- firstPublishedAt and trg_product_price_cache would recompute effectivePrice),
-- doing the bounded market backfill's work inside this transaction. Product's
-- user triggers are off for this one statement, and the flags are computed
-- explicitly. Rows already correct are left alone.
ALTER TABLE "Product" DISABLE TRIGGER USER;
UPDATE "Product" p
SET "marketEligibleBase" = aru_market_product_base_eligible(p),
    "marketCoverReady" = aru_market_product_cover_ready(p)
WHERE p."marketEligibleBase" IS DISTINCT FROM aru_market_product_base_eligible(p)
   OR p."marketCoverReady" IS DISTINCT FROM aru_market_product_cover_ready(p);
ALTER TABLE "Product" ENABLE TRIGGER USER;

-- Statistics again, now that the flags hold real values: the readers filter on
-- them, and stats taken before the backfill say every flag is false, which
-- steers the price and newest pages off their ordered partial indexes.
ANALYZE "Product";

COMMIT;
