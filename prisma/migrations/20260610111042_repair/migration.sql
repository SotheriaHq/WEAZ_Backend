DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM information_schema.tables
    WHERE table_schema = 'public'
      AND table_name = 'ProfilePhotoView'
  ) THEN
    ALTER TABLE "ProfilePhotoView"
      ALTER COLUMN "_id" DROP DEFAULT,
      ALTER COLUMN "updatedAt" DROP DEFAULT;
  END IF;
END $$;
