-- Date by which ARU decides a claimed custom order dispute (7 business days
-- after the first claim). Disputes claimed earlier keep NULL here and get
-- their date from claimedAt when read.
ALTER TABLE "CustomOrderDispute" ADD COLUMN IF NOT EXISTS "decisionDueAt" TIMESTAMP(3);
