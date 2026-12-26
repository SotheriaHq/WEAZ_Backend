-- Add only the exact target/status lookup index; no changes to dispute or money records.
-- Concurrent index creation follows existing PostgreSQL migration convention.
CREATE INDEX CONCURRENTLY "Dispute_targetId_status_idx" ON "Dispute"("targetId", "status");
