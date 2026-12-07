CREATE TYPE "MessageContextType" AS ENUM ('CUSTOM_ORDER', 'STANDARD_ORDER');

CREATE TYPE "MessageThreadStatus" AS ENUM ('OPEN', 'READ_ONLY', 'ARCHIVED', 'BLOCKED');

CREATE TYPE "MessageParticipantRole" AS ENUM ('BUYER', 'BRAND_OWNER', 'ADMIN', 'SYSTEM');

CREATE TYPE "MessageKind" AS ENUM ('USER', 'SYSTEM', 'MODERATION_NOTICE');

CREATE TYPE "MessageVisibilityState" AS ENUM ('VISIBLE', 'HIDDEN', 'REDACTED');

CREATE TYPE "MessageAttachmentKind" AS ENUM ('IMAGE', 'DOCUMENT');

CREATE TYPE "MessageOutboxStatus" AS ENUM ('PENDING', 'PROCESSING', 'COMPLETED', 'FAILED');



ALTER TYPE "FileType" ADD VALUE 'MESSAGE_IMAGE';
ALTER TYPE "FileType" ADD VALUE 'MESSAGE_DOCUMENT';



ALTER TYPE "NotificationType" ADD VALUE 'MESSAGE_RECEIVED';
ALTER TYPE "NotificationType" ADD VALUE 'MESSAGE_UNREAD_REMINDER';
ALTER TYPE "NotificationType" ADD VALUE 'MESSAGE_THREAD_REOPENED';
ALTER TYPE "NotificationType" ADD VALUE 'MESSAGE_MODERATED';

DROP INDEX "CustomOrder_checkoutIntentId_idx";

CREATE TABLE "MessageThread" (
    "id" UUID NOT NULL,
    "contextType" "MessageContextType" NOT NULL,
    "customOrderId" UUID,
    "orderId" UUID,
    "brandId" UUID,
    "buyerId" UUID,
    "status" "MessageThreadStatus" NOT NULL DEFAULT 'OPEN',
    "subjectSnapshotJson" JSONB,
    "lastMessageId" UUID,
    "lastMessageAt" TIMESTAMP(3),
    "lastVisibleMessageAt" TIMESTAMP(3),
    "lastMessagePreview" TEXT,
    "lastSenderUserId" UUID,
    "readOnlyAt" TIMESTAMP(3),
    "archivedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "MessageThread_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "MessageThreadParticipant" (
    "id" UUID NOT NULL,
    "threadId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "role" "MessageParticipantRole" NOT NULL,
    "joinedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastReadMessageId" UUID,
    "lastReadAt" TIMESTAMP(3),
    "mutedUntil" TIMESTAMP(3),
    "archivedAt" TIMESTAMP(3),

    CONSTRAINT "MessageThreadParticipant_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "Message" (
    "id" UUID NOT NULL,
    "threadId" UUID NOT NULL,
    "senderUserId" UUID,
    "senderRole" "MessageParticipantRole" NOT NULL,
    "kind" "MessageKind" NOT NULL DEFAULT 'USER',
    "visibilityState" "MessageVisibilityState" NOT NULL DEFAULT 'VISIBLE',
    "clientMessageId" TEXT,
    "bodyText" TEXT,
    "metadataJson" JSONB,
    "moderatedById" UUID,
    "moderatedAt" TIMESTAMP(3),
    "moderationReason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "editedAt" TIMESTAMP(3),

    CONSTRAINT "Message_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "MessageAttachment" (
    "id" UUID NOT NULL,
    "messageId" UUID NOT NULL,
    "fileUploadId" UUID NOT NULL,
    "kind" "MessageAttachmentKind" NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "MessageAttachment_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "MessageNotificationOutbox" (
    "id" UUID NOT NULL,
    "threadId" UUID NOT NULL,
    "messageId" UUID NOT NULL,
    "recipientId" UUID NOT NULL,
    "notificationType" "NotificationType" NOT NULL,
    "payloadJson" JSONB,
    "status" "MessageOutboxStatus" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "availableAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "processedAt" TIMESTAMP(3),
    "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "MessageNotificationOutbox_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "MessageThread_customOrderId_key" ON "MessageThread"("customOrderId");

CREATE UNIQUE INDEX "MessageThread_orderId_key" ON "MessageThread"("orderId");

CREATE INDEX "MessageThread_contextType_lastMessageAt_idx" ON "MessageThread"("contextType", "lastMessageAt");

CREATE INDEX "MessageThread_brandId_lastMessageAt_idx" ON "MessageThread"("brandId", "lastMessageAt");

CREATE INDEX "MessageThread_buyerId_lastMessageAt_idx" ON "MessageThread"("buyerId", "lastMessageAt");

CREATE INDEX "MessageThreadParticipant_userId_lastReadAt_idx" ON "MessageThreadParticipant"("userId", "lastReadAt");

CREATE UNIQUE INDEX "MessageThreadParticipant_threadId_userId_key" ON "MessageThreadParticipant"("threadId", "userId");

CREATE INDEX "Message_threadId_createdAt_id_idx" ON "Message"("threadId", "createdAt", "id");

CREATE INDEX "Message_threadId_visibilityState_createdAt_idx" ON "Message"("threadId", "visibilityState", "createdAt");

CREATE UNIQUE INDEX "Message_threadId_senderUserId_clientMessageId_key" ON "Message"("threadId", "senderUserId", "clientMessageId");

CREATE INDEX "MessageAttachment_messageId_idx" ON "MessageAttachment"("messageId");

CREATE INDEX "MessageAttachment_fileUploadId_idx" ON "MessageAttachment"("fileUploadId");

CREATE INDEX "MessageNotificationOutbox_status_availableAt_createdAt_idx" ON "MessageNotificationOutbox"("status", "availableAt", "createdAt");

CREATE INDEX "MessageNotificationOutbox_recipientId_createdAt_idx" ON "MessageNotificationOutbox"("recipientId", "createdAt");

ALTER TABLE "MessageThread" ADD CONSTRAINT "MessageThread_customOrderId_fkey" FOREIGN KEY ("customOrderId") REFERENCES "CustomOrder"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "MessageThread" ADD CONSTRAINT "MessageThread_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order"("_id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "MessageThreadParticipant" ADD CONSTRAINT "MessageThreadParticipant_threadId_fkey" FOREIGN KEY ("threadId") REFERENCES "MessageThread"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "MessageThreadParticipant" ADD CONSTRAINT "MessageThreadParticipant_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("_id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "Message" ADD CONSTRAINT "Message_threadId_fkey" FOREIGN KEY ("threadId") REFERENCES "MessageThread"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "Message" ADD CONSTRAINT "Message_senderUserId_fkey" FOREIGN KEY ("senderUserId") REFERENCES "User"("_id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "MessageAttachment" ADD CONSTRAINT "MessageAttachment_messageId_fkey" FOREIGN KEY ("messageId") REFERENCES "Message"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "MessageAttachment" ADD CONSTRAINT "MessageAttachment_fileUploadId_fkey" FOREIGN KEY ("fileUploadId") REFERENCES "FileUpload"("_id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "MessageNotificationOutbox" ADD CONSTRAINT "MessageNotificationOutbox_threadId_fkey" FOREIGN KEY ("threadId") REFERENCES "MessageThread"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER INDEX "CustomOrder_measurementRetentionUntil_retentionHoldUntil_anonym" RENAME TO "CustomOrder_measurementRetentionUntil_retentionHoldUntil_an_idx";
