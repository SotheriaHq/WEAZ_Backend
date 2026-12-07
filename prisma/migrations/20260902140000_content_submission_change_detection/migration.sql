ALTER TABLE "ContentSubmission" ADD COLUMN IF NOT EXISTS "contentFingerprint" VARCHAR(64);
ALTER TABLE "ContentSubmission" ADD COLUMN IF NOT EXISTS "contentSnapshot" JSONB;
ALTER TABLE "ContentSubmission" ADD COLUMN IF NOT EXISTS "changeSummary" JSONB;
