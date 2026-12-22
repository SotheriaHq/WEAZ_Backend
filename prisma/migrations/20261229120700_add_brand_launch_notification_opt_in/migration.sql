ALTER TABLE "Brand" ADD COLUMN "followerLaunchNotificationsEnabled" BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TYPE "NotificationType" ADD VALUE 'FOLLOWED_BRAND_LAUNCH';

CREATE TABLE "BrandLaunchPublication" (
  kind TEXT NOT NULL CHECK (kind IN ('PRODUCT', 'DESIGN')),
  "entityId" UUID NOT NULL,
  "ownerId" UUID NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "handledAt" TIMESTAMP(3),
  PRIMARY KEY (kind, "entityId")
);

CREATE INDEX "BrandLaunchPublication_pending" ON "BrandLaunchPublication" ("createdAt", kind, "entityId") WHERE "handledAt" IS NULL;

CREATE FUNCTION record_brand_launch_publication() RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE
  launch_kind TEXT;
  launch_owner UUID;
  launch_enabled BOOLEAN;
BEGIN
  IF TG_TABLE_NAME = 'Product' THEN
    launch_kind := 'PRODUCT';
    IF NEW."publicationStatus" <> 'PUBLISHED' OR NOT NEW."isActive" OR NEW."deletedAt" IS NOT NULL OR NEW."archivedAt" IS NOT NULL
      OR (NEW."publishAt" IS NOT NULL AND NEW."publishAt" > CURRENT_TIMESTAMP) THEN RETURN NEW; END IF;
    IF TG_OP = 'UPDATE' AND OLD."publicationStatus" = 'PUBLISHED' AND OLD."isActive" THEN RETURN NEW; END IF;
    SELECT b."ownerId", b."followerLaunchNotificationsEnabled" INTO launch_owner, launch_enabled
    FROM "Brand" b WHERE b."_id" = NEW."brandId";
  ELSE
    launch_kind := 'DESIGN';
    IF NEW.status <> 'PUBLISHED' OR NEW.visibility <> 'PUBLIC' OR NEW.domain <> 'DESIGN' OR NEW."deletedAt" IS NOT NULL THEN RETURN NEW; END IF;
    IF TG_OP = 'UPDATE' AND OLD.status = 'PUBLISHED' AND OLD.visibility = 'PUBLIC' THEN RETURN NEW; END IF;
    SELECT b."ownerId", b."followerLaunchNotificationsEnabled" INTO launch_owner, launch_enabled
    FROM "Brand" b WHERE b."ownerId" = NEW."ownerId";
  END IF;
  IF launch_owner IS NOT NULL THEN
    INSERT INTO "BrandLaunchPublication" (kind, "entityId", "ownerId", "handledAt")
    VALUES (launch_kind, NEW."_id", launch_owner, CASE WHEN launch_enabled THEN NULL ELSE CURRENT_TIMESTAMP END)
    ON CONFLICT (kind, "entityId") DO NOTHING;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "Product_record_launch_publication"
AFTER INSERT OR UPDATE OF "publicationStatus", "isActive", "publishAt" ON "Product"
FOR EACH ROW EXECUTE FUNCTION record_brand_launch_publication();

CREATE TRIGGER "Collection_record_launch_publication"
AFTER INSERT OR UPDATE OF status, visibility ON "Collection"
FOR EACH ROW EXECUTE FUNCTION record_brand_launch_publication();

INSERT INTO "BrandLaunchPublication" (kind, "entityId", "ownerId", "handledAt")
SELECT 'PRODUCT', p."_id", b."ownerId", CURRENT_TIMESTAMP
FROM "Product" p JOIN "Brand" b ON b."_id" = p."brandId"
WHERE (p."publicationStatus" = 'PUBLISHED' AND p."isActive") OR p."firstPublishedAt" IS NOT NULL
ON CONFLICT DO NOTHING;

INSERT INTO "BrandLaunchPublication" (kind, "entityId", "ownerId", "handledAt")
SELECT 'DESIGN', c."_id", c."ownerId", CURRENT_TIMESTAMP
FROM "Collection" c WHERE c.domain = 'DESIGN'
  AND (c.status = 'PUBLISHED' OR c."archivedFromStatus" = 'PUBLISHED')
ON CONFLICT DO NOTHING;
