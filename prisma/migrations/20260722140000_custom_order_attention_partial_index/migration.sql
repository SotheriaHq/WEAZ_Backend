CREATE INDEX IF NOT EXISTS "CustomOrder_attention_active_created_idx"
  ON "CustomOrder" ("adminAttentionRequiredAt" DESC, "createdAt" DESC)
  WHERE "adminAttentionRequiredAt" IS NOT NULL
    AND "anonymizedAt" IS NULL;
