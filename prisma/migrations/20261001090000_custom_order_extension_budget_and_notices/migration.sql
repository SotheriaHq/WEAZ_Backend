
ALTER TABLE "CustomOrder"
  ADD COLUMN "originalPromisedProductionAt" TIMESTAMP(3),
  ADD COLUMN "originalPromisedDispatchAt" TIMESTAMP(3),
  ADD COLUMN "originalPromisedDeliveryAt" TIMESTAMP(3),
  ADD COLUMN "totalExtensionDaysGranted" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "approvedExtensionCount" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "buyerAdminNoticeAt" TIMESTAMP(3),
  ADD COLUMN "buyerAdminNoticeAckAt" TIMESTAMP(3),
  ADD COLUMN "adminInterventionAt" TIMESTAMP(3),
  ADD COLUMN "adminInterventionReason" TEXT,
  ADD COLUMN "adminInterventionResolvedAt" TIMESTAMP(3),
  ADD COLUMN "adminInterventionResolvedById" UUID;

ALTER TYPE "CustomOrderExtensionResponseStatus" ADD VALUE IF NOT EXISTS 'VOIDED';

ALTER TYPE "CustomOrderTimelineEventType" ADD VALUE IF NOT EXISTS 'EXTENSION_DEADLINE_WARNED';
ALTER TYPE "CustomOrderTimelineEventType" ADD VALUE IF NOT EXISTS 'EXTENSION_EXPIRED';
ALTER TYPE "CustomOrderTimelineEventType" ADD VALUE IF NOT EXISTS 'EXTENSION_VOIDED';
ALTER TYPE "CustomOrderTimelineEventType" ADD VALUE IF NOT EXISTS 'ADMIN_INTERVENTION_OPENED';
ALTER TYPE "CustomOrderTimelineEventType" ADD VALUE IF NOT EXISTS 'ADMIN_INTERVENTION_RESOLVED';
ALTER TYPE "CustomOrderTimelineEventType" ADD VALUE IF NOT EXISTS 'ADMIN_NOTICE_SENT';

ALTER TABLE "CustomOrderExtensionRequest"
  ADD COLUMN "buyerNote" TEXT,
  ADD COLUMN "brandNote" TEXT,
  ADD COLUMN "respondByAt" TIMESTAMP(3),
  ADD COLUMN "appliedExtraDays" INTEGER,
  ADD COLUMN "expiredAt" TIMESTAMP(3),
  ADD COLUMN "voidedAt" TIMESTAMP(3),
  ADD COLUMN "sequence" INTEGER NOT NULL DEFAULT 1;

UPDATE "CustomOrderExtensionRequest"
   SET "appliedExtraDays" = "requestedExtraDays"
 WHERE "buyerResponseStatus" = 'ACCEPTED'
   AND "appliedExtraDays" IS NULL;

UPDATE "CustomOrder" AS o
   SET "approvedExtensionCount" = granted."count",
       "totalExtensionDaysGranted" = granted."days"
  FROM (
         SELECT "customOrderId",
                COUNT(*)::int AS "count",
                COALESCE(SUM(COALESCE("appliedExtraDays", "requestedExtraDays")), 0)::int AS "days"
           FROM "CustomOrderExtensionRequest"
          WHERE "buyerResponseStatus" = 'ACCEPTED'
          GROUP BY "customOrderId"
       ) AS granted
 WHERE o."id" = granted."customOrderId";

CREATE INDEX "CustomOrderExtensionRequest_buyerResponseStatus_respondByAt_idx"
  ON "CustomOrderExtensionRequest" ("buyerResponseStatus", "respondByAt");
CREATE INDEX "CustomOrder_adminInterventionAt_idx"
  ON "CustomOrder" ("adminInterventionAt");
CREATE INDEX "CustomOrder_status_promisedProductionAt_idx"
  ON "CustomOrder" ("status", "promisedProductionAt");
