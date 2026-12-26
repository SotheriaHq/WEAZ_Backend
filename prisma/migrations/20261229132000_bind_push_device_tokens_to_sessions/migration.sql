-- Existing token rows deliberately remain unbound. No device identifier is guessed.
ALTER TABLE "PushDeviceToken" ADD COLUMN "sessionId" UUID;
CREATE INDEX "PushDeviceToken_sessionId_idx" ON "PushDeviceToken"("sessionId");
ALTER TABLE "PushDeviceToken" ADD CONSTRAINT "PushDeviceToken_sessionId_fkey"
  FOREIGN KEY ("sessionId") REFERENCES "RefreshToken"("_id") ON DELETE SET NULL ON UPDATE CASCADE;
