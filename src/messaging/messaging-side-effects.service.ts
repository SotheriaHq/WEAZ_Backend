import { MessagingAccessService } from './messaging-access.service';
import { Injectable, Logger, Optional } from '@nestjs/common';
import { randomUUID } from 'crypto';
import type { MessageNotificationOutbox } from '@prisma/client';
import {
  MessageContextType,
  MessageKind,
  MessageOutboxStatus,
  MessageParticipantRole,
  MessageThreadStatus,
  MessageThread,
  MessageVisibilityState,
  NotificationType,
  Prisma,
} from '@prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';
import { NotificationsQueueService } from 'src/queue/notifications.queue.service';
import { EventsGateway } from 'src/realtime/events.gateway';
import { Cron, CronExpression } from '@nestjs/schedule';
import { UploadService } from 'src/upload/upload.service';

const MAX_MESSAGE_OUTBOX_ATTEMPTS = 8;
const UNREAD_REMINDER_COOLDOWN_MS = 12 * 60 * 60 * 1000;
const MESSAGE_OUTBOX_COMPLETED_RETENTION_DAYS = 30;
const MESSAGE_OUTBOX_EXHAUSTED_RETENTION_DAYS = 90;
const MESSAGE_ORPHAN_UPLOAD_RETENTION_HOURS = 48;
const MESSAGE_THREAD_RETENTION_BATCH_SIZE = 200;

@Injectable()
export class MessagingSideEffectsService {
  private readonly logger = new Logger(MessagingSideEffectsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly notificationsQueue: NotificationsQueueService,
    @Optional()
    private readonly events: EventsGateway,
    private readonly uploadService: UploadService,
    private readonly access: MessagingAccessService,
  ) {}

  async dispatchMessageOutboxForMessage(messageId: string): Promise<void> {
    await this.claimAndDispatchMessageOutbox(messageId, 100);
  }

  @Cron(CronExpression.EVERY_MINUTE)
  async dispatchPendingMessageOutbox(batchSize = 100): Promise<void> {
    await this.claimAndDispatchMessageOutbox(null, batchSize);
  }

  private async claimAndDispatchMessageOutbox(messageId: string | null, batchSize: number) {
    const take = Math.min(100, Math.max(1, Math.trunc(batchSize) || 100));
    const token = randomUUID();
    const messageScope = messageId === null ? Prisma.empty : Prisma.sql`AND "messageId"=${messageId}::uuid`;
    const rows = await this.prisma.$queryRaw<MessageNotificationOutbox[]>`
      WITH due AS (
        SELECT "id" FROM "MessageNotificationOutbox"
        WHERE "availableAt"<=(CURRENT_TIMESTAMP AT TIME ZONE 'UTC') ${messageScope}
          AND (
            ("status" IN ('PENDING','FAILED') AND "attempts"<${MAX_MESSAGE_OUTBOX_ATTEMPTS})
            OR ("status"='PROCESSING' AND (
              "processingLeaseUntil"<=(CURRENT_TIMESTAMP AT TIME ZONE 'UTC')
              OR ("processingLeaseUntil" IS NULL AND "updatedAt"<=(CURRENT_TIMESTAMP AT TIME ZONE 'UTC')-INTERVAL '5 minutes')
            ))
          )
        ORDER BY "createdAt","id" LIMIT ${take} FOR UPDATE SKIP LOCKED
      )
      UPDATE "MessageNotificationOutbox" o
      SET "status"='PROCESSING',"processingLeaseToken"=${token}::uuid,
          "processingLeaseUntil"=(CURRENT_TIMESTAMP AT TIME ZONE 'UTC')+INTERVAL '5 minutes',
          "attempts"=o."attempts"+1,"lastError"=NULL,"updatedAt"=(CURRENT_TIMESTAMP AT TIME ZONE 'UTC')
      FROM due WHERE o."id"=due."id" RETURNING o.*
    `;
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(4, rows.length) }, async () => {
      while (next < rows.length) {
        const row = rows[next++];
        await this.dispatchClaimedMessageOutbox(row, token);
      }
    }));
  }

  private async dispatchClaimedMessageOutbox(row: MessageNotificationOutbox, token: string) {
    const ownership = { id: row.id, status: MessageOutboxStatus.PROCESSING, processingLeaseToken: token };
    if (row.attempts > MAX_MESSAGE_OUTBOX_ATTEMPTS) {
      await this.prisma.messageNotificationOutbox.updateMany({
        where: ownership,
        data: { status: MessageOutboxStatus.FAILED, lastError: 'DLQ_EXHAUSTED:worker lease expired', processingLeaseToken: null, processingLeaseUntil: null },
      });
      this.logger.error(`Messaging outbox exhausted retries rowId=${row.id} threadId=${row.threadId}`);
      return;
    }
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      if (!(await this.access.canReadThread(row.recipientId, row.threadId))) {
        await this.prisma.messageNotificationOutbox.updateMany({ where: ownership, data: { status: MessageOutboxStatus.COMPLETED, processedAt: new Date(), lastError: 'ACCESS_REVOKED', processingLeaseToken: null, processingLeaseUntil: null } });
        return;
      }
      const payload = this.asRecord(row.payloadJson);
      await Promise.race([
        this.notificationsQueue.enqueueFanout({
          recipientIds: [row.recipientId], notificationType: row.notificationType,
          actorId: typeof payload?.actorUserId === 'string' ? payload.actorUserId : undefined,
          payload, notificationId: row.id,
        }, { jobId: `message-outbox-${row.id}` }),
        new Promise<never>((_, reject) => { timeout = setTimeout(() => reject(new Error('Notification enqueue timed out')), 5000); }),
      ]);
      await this.prisma.messageNotificationOutbox.updateMany({
        where: ownership,
        data: { status: MessageOutboxStatus.COMPLETED, processedAt: new Date(), lastError: null, processingLeaseToken: null, processingLeaseUntil: null },
      });
    } catch (error) {
      const exhausted = row.attempts >= MAX_MESSAGE_OUTBOX_ATTEMPTS;
      await this.prisma.messageNotificationOutbox.updateMany({
        where: ownership,
        data: {
          status: MessageOutboxStatus.FAILED,
          lastError: exhausted ? `DLQ_EXHAUSTED:${this.formatError(error)}` : this.formatError(error),
          availableAt: new Date(Date.now() + Math.min(15 * 60 * 1000, 1000 * 2 ** row.attempts)),
          processingLeaseToken: null, processingLeaseUntil: null,
        },
      });
      if (exhausted) this.logger.error(`Messaging outbox exhausted retries rowId=${row.id} threadId=${row.threadId}`);
    } finally {
      if (timeout) clearTimeout(timeout);
    }
  }

  @Cron(CronExpression.EVERY_30_MINUTES)
  async enqueueUnreadMessageReminders(batchSize = 300): Promise<void> {
    const now = new Date();
    const participants = await this.prisma.messageThreadParticipant.findMany({
      where: {
        thread: {
          lastMessageAt: { not: null },
          status: {
            in: [MessageThreadStatus.OPEN, MessageThreadStatus.READ_ONLY],
          },
        },
      },
      select: {
        threadId: true,
        userId: true,
        role: true,
        lastReadAt: true,
        thread: {
          select: {
            id: true,
            contextType: true,
            orderId: true,
            customOrderId: true,
            brandId: true,
            buyerId: true,
            buyerUserId: true,
            lastMessageAt: true,
            lastMessageId: true,
            lastSenderUserId: true,
          },
        },
      },
      take: batchSize,
      orderBy: { joinedAt: 'asc' },
    });

    const participantKeys = participants.map((participant) => ({
      threadId: participant.threadId,
      recipientId: participant.userId,
    }));

    const recentReminders = participantKeys.length
      ? await this.prisma.messageNotificationOutbox.findMany({
          where: {
            notificationType: NotificationType.MESSAGE_UNREAD_REMINDER,
            createdAt: {
              gt: new Date(now.getTime() - UNREAD_REMINDER_COOLDOWN_MS),
            },
            OR: participantKeys.map((key) => ({
              threadId: key.threadId,
              recipientId: key.recipientId,
            })),
          },
          select: {
            threadId: true,
            recipientId: true,
          },
        })
      : [];

    const recentlyReminded = new Set(
      recentReminders.map((row) => `${row.threadId}:${row.recipientId}`),
    );

    const reminders: Prisma.MessageNotificationOutboxCreateManyInput[] = [];
    for (const participant of participants) {
      if (!(await this.access.canReadThread(participant.userId, participant.threadId))) continue;
      /*
        The unread nudge is for the side that OWES a reply.

        `role` was selected here and never read, so every participant on a
        thread got reminded — including the shopper, who was told "You have
        unread order messages waiting" about their own order. For a shopper
        that is not a task: they are waiting on the brand, the thread is one
        tap away in their inbox, and the reminder fires every 30 minutes until
        they open it. A brand with many orders is exactly who the nudge is for,
        because for them an unread thread IS a piece of work sitting still.

        ADMIN is included: a support agent on a thread is also on the hook for
        an answer. BUYER and SYSTEM are not.
      */
      if (
        participant.role !== MessageParticipantRole.BRAND_OWNER &&
        participant.role !== MessageParticipantRole.ADMIN
      ) {
        continue;
      }

      const lastMessageAt = participant.thread.lastMessageAt;
      if (!lastMessageAt) continue;
      if (participant.thread.lastSenderUserId === participant.userId) continue;
      if (participant.lastReadAt && participant.lastReadAt >= lastMessageAt)
        continue;

      const reminderKey = `${participant.threadId}:${participant.userId}`;
      if (recentlyReminded.has(reminderKey)) continue;

      reminders.push({
        threadId: participant.threadId,
        messageId: participant.thread.lastMessageId ?? participant.threadId,
        recipientId: participant.userId,
        notificationType: NotificationType.MESSAGE_UNREAD_REMINDER,
        payloadJson: {
          type: 'message',
          category: 'message',
          threadId: participant.thread.id,
          conversationId: participant.thread.id,
          messageId: participant.thread.lastMessageId,
          contextType: participant.thread.contextType,
          orderId: participant.thread.orderId,
          customOrderId: participant.thread.customOrderId,
          brandId: participant.thread.brandId,
          customerId:
            participant.thread.buyerUserId ?? participant.thread.buyerId,
          targetUrl: this.resolveThreadTargetUrl(
            participant.thread.contextType,
            participant.thread.orderId,
            participant.thread.customOrderId,
            participant.thread.brandId,
            participant.role,
            participant.thread.id,
            participant.thread.lastMessageId,
          ),
        },
      });
      recentlyReminded.add(reminderKey);
    }

    if (reminders.length > 0) {
      await this.prisma.messageNotificationOutbox.createMany({
        data: reminders,
      });
    }
  }

  @Cron(CronExpression.EVERY_DAY_AT_3AM)
  async cleanupMessageOutboxRows(): Promise<void> {
    const now = Date.now();
    const completedBefore = new Date(
      now - MESSAGE_OUTBOX_COMPLETED_RETENTION_DAYS * 24 * 60 * 60 * 1000,
    );
    const exhaustedBefore = new Date(
      now - MESSAGE_OUTBOX_EXHAUSTED_RETENTION_DAYS * 24 * 60 * 60 * 1000,
    );

    await this.prisma.messageNotificationOutbox.deleteMany({
      where: {
        status: MessageOutboxStatus.COMPLETED,
        processedAt: { lt: completedBefore },
      },
    });

    await this.prisma.messageNotificationOutbox.deleteMany({
      where: {
        status: MessageOutboxStatus.FAILED,
        lastError: { startsWith: 'DLQ_EXHAUSTED:' },
        updatedAt: { lt: exhaustedBefore },
      },
    });
  }

  @Cron(CronExpression.EVERY_DAY_AT_4AM)
  async cleanupOrphanedMessageUploads(batchSize = 100): Promise<void> {
    const cutoff = new Date(
      Date.now() - MESSAGE_ORPHAN_UPLOAD_RETENTION_HOURS * 60 * 60 * 1000,
    );

    try {
      await this.uploadService.cleanupOrphanedMessageFiles(cutoff, batchSize);
    } catch (error) {
      this.logger.warn(`Failed orphaned message upload cleanup: ${this.formatError(error)}`);
    }
  }

  @Cron(CronExpression.EVERY_DAY_AT_5AM)
  async cleanupExpiredClosedThreads(
    batchSize = MESSAGE_THREAD_RETENTION_BATCH_SIZE,
  ): Promise<void> {
    const now = new Date();

    const eligibleThreads = await this.prisma.messageThread.findMany({
      where: {
        contextType: MessageContextType.CUSTOM_ORDER,
        status: {
          in: [MessageThreadStatus.READ_ONLY, MessageThreadStatus.ARCHIVED],
        },
        archivedAt: null,
        customOrder: {
          is: {
            measurementRetentionUntil: { lt: now },
            OR: [
              { retentionHoldType: null },
              { retentionHoldUntil: { lte: now } },
            ],
          },
        },
      },
      select: { id: true },
      take: batchSize,
      orderBy: { updatedAt: 'asc' },
    });

    if (eligibleThreads.length === 0) {
      return;
    }

    const threadIds = eligibleThreads.map((thread) => thread.id);

    await this.prisma.$transaction(async (tx) => {
      await tx.message.updateMany({
        where: {
          threadId: { in: threadIds },
          kind: MessageKind.USER,
          OR: [{ bodyText: { not: null } }, { senderUserId: { not: null } }],
        },
        data: {
          bodyText: null,
          senderUserId: null,
          visibilityState: MessageVisibilityState.REDACTED,
          moderatedAt: now,
          moderationReason: 'RETENTION_EXPIRED',
        },
      });

      await tx.messageThread.updateMany({
        where: { id: { in: threadIds } },
        data: {
          status: MessageThreadStatus.ARCHIVED,
          archivedAt: now,
        },
      });
    });

    this.logger.log(
      `Archived and anonymized ${threadIds.length} expired messaging threads`,
    );
  }

  async emitThreadInvalidation(thread: MessageThread, recipientIds: string[]) {
    const uniqueRecipientIds = Array.from(
      new Set(recipientIds.filter(Boolean)),
    );
    for (const recipientId of uniqueRecipientIds) {
      if (!(await this.access.canReadThread(recipientId, thread.id))) continue;
      void this.events?.emitAuthorized(`USER:${recipientId}`, 'thread.updated', {
        threadId: thread.id,
        contextType: thread.contextType,
        orderId: thread.orderId,
        customOrderId: thread.customOrderId,
        ts: Date.now(),
      });
    }
  }

  async emitMessageCreated(
    thread: MessageThread,
    recipientIds: string[],
    message: {
      id: string;
      senderRole: MessageParticipantRole;
      createdAt: Date;
    },
  ) {
    const uniqueRecipientIds = Array.from(
      new Set(recipientIds.filter(Boolean)),
    );
    for (const recipientId of uniqueRecipientIds) {
      if (!(await this.access.canReadThread(recipientId, thread.id))) continue;
      void this.events?.emitAuthorized(`USER:${recipientId}`, 'message.created', {
        threadId: thread.id,
        messageId: message.id,
        senderRole: message.senderRole,
        createdAt: message.createdAt,
        contextType: thread.contextType,
        orderId: thread.orderId,
        customOrderId: thread.customOrderId,
        ts: Date.now(),
      });
    }
  }

  /** Recipients holding a live socket right now — see `getConnectedUserIds`. */
  async getConnectedRecipientIds(userIds: string[]): Promise<string[]> {
    if (!this.events?.getConnectedUserIds) return [];
    try {
      return await this.events.getConnectedUserIds(userIds);
    } catch {
      return [];
    }
  }

  /**
   * Tell the SENDER their message landed.
   *
   * This is the missing half of the tick pipeline. The recipient's arrival was
   * recorded server-side, but nothing told the sender — their client only found
   * out by refetching the thread, so the second tick appeared whenever the next
   * poll or unrelated `thread.updated` happened to fire.
   *
   * It carries the message ids so the sender's client can update those bubbles
   * in place instead of re-fetching the conversation to discover what changed.
   */
  async emitMessageDelivered(
    thread: MessageThread,
    senderUserId: string,
    messageIds: string[],
    deliveredToUserIds: string[],
  ) {
    if (!senderUserId || messageIds.length === 0) return;
    if (!(await this.access.canReadThread(senderUserId, thread.id))) return;
    void this.events?.emitAuthorized(`USER:${senderUserId}`, 'message.delivered', {
      threadId: thread.id,
      contextType: thread.contextType,
      orderId: thread.orderId,
      customOrderId: thread.customOrderId,
      messageIds,
      deliveredToUserIds,
      ts: Date.now(),
    });
  }

  async emitMessageRead(
    thread: MessageThread,
    actorId: string,
    lastReadMessageId: string | null,
    broadcastToParticipantIds?: string[],
  ) {
    const payload = {
      threadId: thread.id,
      contextType: thread.contextType,
      orderId: thread.orderId,
      customOrderId: thread.customOrderId,
      lastReadMessageId,
      readByUserId: actorId,
      ts: Date.now(),
    };

    // Emit to the reader themselves
    if (await this.access.canReadThread(actorId, thread.id)) void this.events?.emitAuthorized(`USER:${actorId}`, 'message.read', payload);

    // Also emit to all other participants so senders can update their tick status
    if (broadcastToParticipantIds?.length) {
      for (const pid of broadcastToParticipantIds) {
        if (pid !== actorId && await this.access.canReadThread(pid, thread.id)) {
          void this.events?.emitAuthorized(`USER:${pid}`, 'message.read', payload);
        }
      }
    }
  }

  private asRecord(value: unknown): Record<string, any> | undefined {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return undefined;
    }
    return value as Record<string, any>;
  }

  private formatError(error: unknown): string {
    if (error instanceof Error) return error.message;
    return String(error);
  }

  private resolveThreadTargetUrl(
    contextType: MessageContextType,
    orderId: string | null,
    customOrderId: string | null,
    brandId: string | null,
    recipientRole: MessageParticipantRole,
    threadId?: string,
    messageId?: string | null,
  ): string {
    const qp = new URLSearchParams();
    if (threadId) qp.set('thread', threadId);
    if (messageId) qp.set('messageId', messageId);

    if (contextType === MessageContextType.CUSTOM_ORDER && customOrderId) {
      if (recipientRole === MessageParticipantRole.BRAND_OWNER) {
        qp.set('customOrderId', customOrderId);
        return `/studio/messages?${qp.toString()}`;
      }
      if (recipientRole === MessageParticipantRole.ADMIN) {
        return `/admin/custom-orders/${customOrderId}#messages`;
      }
      qp.set('customOrderId', customOrderId);
      return `/messages?${qp.toString()}`;
    }

    if (contextType === MessageContextType.STANDARD_ORDER && orderId) {
      if (recipientRole === MessageParticipantRole.BRAND_OWNER) {
        qp.set('orderId', orderId);
        qp.set('openChat', '1');
        return `/studio?tab=orders&${qp.toString()}`;
      }
      qp.set('orderId', orderId);
      return `/messages?${qp.toString()}`;
    }

    return '/settings?tab=notifications';
  }
}
