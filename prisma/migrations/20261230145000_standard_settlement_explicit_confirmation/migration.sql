-- Existing snapshots retain their recorded settlement timing. No historical backfill.
ALTER TABLE "settlement_snapshot" ADD COLUMN "buyerConfirmationImmediate" BOOLEAN NOT NULL DEFAULT false;
