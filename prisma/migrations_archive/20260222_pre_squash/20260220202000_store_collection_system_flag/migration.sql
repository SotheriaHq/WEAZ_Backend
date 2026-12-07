ALTER TABLE "StoreCollection"
  ADD COLUMN IF NOT EXISTS "isSystemGenerated" BOOLEAN NOT NULL DEFAULT false;

UPDATE "StoreCollection"
SET
  "isSystemGenerated" = true,
  "visibility" = 'PRIVATE'::"CollectionVisibility"
WHERE "title" = 'Store Products'
  AND COALESCE("description", '') IN ('', 'System bucket for standalone products.');

CREATE UNIQUE INDEX IF NOT EXISTS "StoreCollection_ownerId_system_unique_idx"
ON "StoreCollection" ("ownerId")
WHERE "isSystemGenerated" = true;
