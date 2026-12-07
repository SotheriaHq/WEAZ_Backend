ALTER TABLE "StoreDraft" DROP CONSTRAINT "StoreDraft_ownerId_fkey";

ALTER TABLE "Brand" ADD COLUMN     "contactEmail" TEXT,
ADD COLUMN     "socialInstagram" TEXT,
ADD COLUMN     "socialTiktok" TEXT,
ADD COLUMN     "socialTwitter" TEXT,
ADD COLUMN     "socialWebsite" TEXT,
ADD COLUMN     "tagline" TEXT,
ADD COLUMN     "tags" TEXT[] DEFAULT ARRAY[]::TEXT[];

DROP TABLE "StoreDraft";

DROP TYPE "StoreDraftStatus";
