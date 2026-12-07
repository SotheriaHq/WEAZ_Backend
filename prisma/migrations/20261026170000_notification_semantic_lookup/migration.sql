CREATE INDEX "Notification_recipientId_type_createdAt_idx"
  ON "Notification"("recipientId", type, "createdAt");
