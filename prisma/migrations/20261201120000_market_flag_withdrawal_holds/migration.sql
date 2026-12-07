BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE market_product_flag_holds (
  "productId" uuid PRIMARY KEY,
  "createdAt" timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE OR REPLACE FUNCTION aru_market_refresh_products(ids uuid[]) RETURNS integer
LANGUAGE plpgsql AS $$
DECLARE
  changed integer;
BEGIN
  IF ids IS NULL OR cardinality(ids) = 0 THEN
    RETURN 0;
  END IF;
  WITH computed AS MATERIALIZED (
    SELECT s."_id", aru_market_product_base_eligible(s) AS base,
      aru_market_product_cover_ready(s) AS cover,
      (s."marketEligibleBase" AND s."marketCoverReady") AS shown
    FROM "Product" s
    WHERE s."_id" = ANY(ids)
  ), stale AS (
    SELECT p."_id", computed.base, computed.cover
    FROM "Product" p JOIN computed ON computed."_id" = p."_id"
    WHERE p."marketEligibleBase" IS DISTINCT FROM computed.base
       OR p."marketCoverReady" IS DISTINCT FROM computed.cover
    ORDER BY p."_id"
    FOR UPDATE OF p SKIP LOCKED
  ), updated AS (
    UPDATE "Product" p SET "marketEligibleBase" = stale.base, "marketCoverReady" = stale.cover
    FROM stale WHERE p."_id" = stale."_id"
    RETURNING p."_id"
  ), held AS (
    INSERT INTO market_product_flag_holds ("productId")
    SELECT computed."_id" FROM computed
    WHERE computed.shown AND NOT (computed.base AND computed.cover)
      AND NOT EXISTS (SELECT 1 FROM updated WHERE updated."_id" = computed."_id")
    ON CONFLICT ("productId") DO NOTHING
    RETURNING 1
  )
  SELECT count(*)::integer INTO changed FROM updated;
  RETURN changed;
END;
$$;

CREATE OR REPLACE FUNCTION aru_market_repair_product_flags(max_rows integer) RETURNS integer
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

  DELETE FROM market_product_flag_holds h
  WHERE h."productId" IN (
    SELECT held."productId" FROM market_product_flag_holds held
    LEFT JOIN "Product" p ON p."_id" = held."productId"
    WHERE p."_id" IS NULL
       OR (p."marketEligibleBase" IS NOT DISTINCT FROM aru_market_product_base_eligible(p)
           AND p."marketCoverReady" IS NOT DISTINCT FROM aru_market_product_cover_ready(p))
    ORDER BY held."productId"
    LIMIT GREATEST(max_rows, 0)
  );
  RETURN changed;
END;
$$;

ANALYZE market_product_flag_holds;

COMMIT;
