ALTER TYPE "CustomOrderTimelineEventType" ADD VALUE 'BUYER_CANCELLED';

ALTER INDEX "CustomOrderCheckoutIntent_configurationId_configurationVersionI" RENAME TO "CustomOrderCheckoutIntent_configurationId_configurationVers_idx";
