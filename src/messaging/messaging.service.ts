import { assertBrandPermissionInTransaction } from 'src/brands/permissions/brand-permission-tx';
import { lockOrderCaseParticipants } from 'src/auth/access/order-case-participant-lock';
import { lockForTransaction } from 'src/common/transaction-lock.util';
import {
  forwardRef,
  BadRequestException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import {
  AdminDisputeStatus,
  AdminAuditAction,
  CustomOrderStatus,
  DisputeType,
  MessageConversationType,
  MessageContextType,
  MessageKind,
  MessageParticipantRole,
  MessageThread,
  MessageThreadStatus,
  MessageVisibilityState,
  NotificationType,
  OrderStatus,
  PaymentStatus,
  Prisma,
  UserType,
} from '@prisma/client';
import { randomUUID } from 'crypto';
import { Request } from 'express';
import { AdminAuditService } from 'src/admin/services/admin-audit.service';
import { CustomOrdersService } from 'src/custom-orders/custom-orders.service';
import { PrismaService } from 'src/prisma/prisma.service';
import { SystemConfigService } from 'src/admin/system-config/system-config.service';
import {
  CreateCustomOrderExtensionRequestDto,
  ReportCustomOrderIssueDto,
  RespondToCustomOrderExtensionDto,
} from 'src/custom-orders/dto/custom-orders.dto';
import { MessagingAttachmentService } from './messaging-attachment.service';
import { MessagingAccessService } from './messaging-access.service';
import { MessagingPolicyService } from './messaging-policy.service';
import { MessagingQueryService } from './messaging-query.service';
import { MessagingSideEffectsService } from './messaging-side-effects.service';
import { advanceMessageReadState, lockMessageThread, nextMessageTimestamp, withMessagingTransaction } from './messaging-transaction.util';
import {
  AdminSystemMessageDto,
  BulkQueryThreadSummaryDto,
  MarkThreadReadDto,
  OpenCustomOrderDisputeDto,
  OpenOrderDisputeDto,
  OrderConversationDto,
  QueryInboxDto,
  QueryMessagesDto,
  QueryThreadOrdersDto,
  QueryThreadSummaryDto,
  ResolveConversationQueryDto,
  RequestCustomOrderExtensionDto,
  RequestOrderExtensionDto,
  RespondCustomOrderExtensionDto,
  RespondOrderExtensionDto,
  SendMessageDto,
  StartConversationDto,
  UpdateThreadPreferencesDto,
} from './dto/messaging.dto';
import { BRAND_PERMISSIONS } from 'src/brands/permissions/brand-permissions';
import {
  publicUserProfileSelect,
} from 'src/common/user-profile-source.helper';
import { messageNotificationCopy, publicMessagingName, publicMessagingParticipant } from './public-messaging-identity';
import {
  resolveOutgoingDeliveryStatus,
  type OutgoingDeliveryStatus,
} from './message-delivery-status';
import { orderPlacedTextForBuyer } from './order-placed-wording';

type InboxLastMessageState = {
  id: string;
  senderUserId: string | null;
  isMine: boolean;
  deliveryStatus: OutgoingDeliveryStatus | null;
};

const ACTIVE_DISPUTE_STATUSES: ReadonlySet<AdminDisputeStatus> = new Set([
  AdminDisputeStatus.OPEN,
  AdminDisputeStatus.ASSIGNED,
  AdminDisputeStatus.IN_PROGRESS,
  AdminDisputeStatus.REOPENED,
]);

type ContentContextInput = {
  contextDesignId?: string;
  contextDesignTitle?: string;
  contextDesignCoverFileId?: string;
  contextDesignCoverUrl?: string;
  contextProductId?: string;
  contextProductTitle?: string;
  contextProductCoverFileId?: string;
  contextProductCoverUrl?: string;
};

export function buildContentContextMeta(
  dto: ContentContextInput,
): Record<string, string> | undefined {
  const keys: Array<keyof ContentContextInput> = [
    'contextDesignId',
    'contextDesignTitle',
    'contextDesignCoverFileId',
    'contextDesignCoverUrl',
    'contextProductId',
    'contextProductTitle',
    'contextProductCoverFileId',
    'contextProductCoverUrl',
  ];

  const meta: Record<string, string> = {};
  for (const key of keys) {
    const value = dto[key];
    if (typeof value === 'string' && value.trim().length > 0) {
      meta[key] = value;
    }
  }

  return Object.keys(meta).length > 0 ? meta : undefined;
}

const MESSAGE_USER_DISPLAY_SELECT = {
  id: true,
  username: true,
  type: true,
  brand: { select: { name: true, logo: true } },
  userProfile: { select: { ...publicUserProfileSelect, showUsername: true } },
} as const;

@Injectable()
export class MessagingService {
  private readonly logger = new Logger(MessagingService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly adminAudit: AdminAuditService,
    private readonly attachments: MessagingAttachmentService,
    private readonly access: MessagingAccessService,
    private readonly policy: MessagingPolicyService,
    private readonly query: MessagingQueryService,
    private readonly sideEffects: MessagingSideEffectsService,
    private readonly systemConfig: SystemConfigService,
    @Inject(forwardRef(() => CustomOrdersService))
    private readonly customOrdersService: CustomOrdersService,
  ) {}

  private mapUserDisplay(user: any, role?: string) {
    return publicMessagingParticipant(user, role);
  }

  async listCustomOrderMessagesForBuyer(
    actorId: string,
    customOrderId: string,
    queryDto: QueryMessagesDto,
  ) {
    const resolved = await this.resolveCustomOrderContext(
      customOrderId,
      actorId,
      'BUYER',
    );
    const thread = await this.getOrCreateThreadForCustomOrder(resolved, false);
    if (!thread)
      return { items: [], hasNextPage: false, endCursor: null, thread: null };
    const result = await this.query.getMessages(
      thread.id,
      { ...queryDto, actorId },
      { includeModerated: false },
    );
    await this.acknowledgeDeliveryForActor(thread.id, actorId, result.items);
    return { ...result, thread };
  }

  async listCustomOrderMessagesForBrand(
    actorId: string,
    brandId: string,
    customOrderId: string,
    queryDto: QueryMessagesDto,
  ) {
    await this.access
      .assertThreadBrandRead(
        actorId,
        await this.resolveThreadIdForCustomOrderBrandAccess(
          customOrderId,
          brandId,
        ),
      )
      .catch(async (error) => {
        if (error instanceof NotFoundException) {
          await this.assertCustomOrderMessageBrandRead(
            actorId,
            brandId,
            customOrderId,
          );
          return;
        }
        throw error;
      });
    const resolved = await this.resolveCustomOrderContext(
      customOrderId,
      actorId,
      'BRAND_OWNER',
      brandId,
    );
    const thread = await this.getOrCreateThreadForCustomOrder(resolved, false);
    if (!thread)
      return { items: [], hasNextPage: false, endCursor: null, thread: null };
    const result = await this.query.getMessages(
      thread.id,
      { ...queryDto, actorId },
      { includeModerated: false },
    );
    await this.acknowledgeDeliveryForActor(thread.id, actorId, result.items);
    return { ...result, thread };
  }

  async listOrderMessagesForBuyer(
    actorId: string,
    orderId: string,
    queryDto: QueryMessagesDto,
  ) {
    const resolved = await this.resolveStandardOrderContext(
      orderId,
      actorId,
      'BUYER',
    );
    const thread = await this.getOrCreateThreadForOrder(resolved, true);
    const result = await this.query.getMessages(
      thread.id,
      { ...queryDto, actorId },
      { includeModerated: false },
    );
    await this.acknowledgeDeliveryForActor(thread.id, actorId, result.items);
    return { ...result, thread };
  }

  async listOrderMessagesForBrand(
    actorId: string,
    brandId: string,
    orderId: string,
    queryDto: QueryMessagesDto,
  ) {
    await this.access
      .assertThreadBrandRead(
        actorId,
        await this.resolveThreadIdForOrderBrandAccess(orderId, brandId),
      )
      .catch(async (error) => {
        if (error instanceof NotFoundException) {
          await this.assertOrderMessageBrandRead(actorId, brandId, orderId);
          return;
        }
        throw error;
      });
    const resolved = await this.resolveStandardOrderContext(
      orderId,
      actorId,
      'BRAND_OWNER',
      brandId,
    );
    const thread = await this.getOrCreateThreadForOrder(resolved, true);
    const result = await this.query.getMessages(
      thread.id,
      { ...queryDto, actorId },
      { includeModerated: false },
    );
    await this.acknowledgeDeliveryForActor(thread.id, actorId, result.items);
    return { ...result, thread };
  }

  async listThreadMessagesForActor(
    actorId: string,
    threadId: string,
    queryDto: QueryMessagesDto,
  ) {
    await this.access.assertCanReadThread(actorId, threadId);
    let thread = await this.prisma.messageThread.findFirst({
      where: {
        id: threadId,
      },
      include: { participants: true },
    });
    if (!thread) {
      throw new ForbiddenException('Thread access denied');
    }

    thread = await this.syncThreadStatusIfNeeded(thread);

    const result = await this.query.getMessages(
      thread.id,
      { ...queryDto, actorId },
      { includeModerated: false },
    );
    await this.acknowledgeDeliveryForActor(thread.id, actorId, result.items);
    return { ...result, thread };
  }

  private async acknowledgeDeliveryForActor(
    threadId: string,
    actorId: string,
    items: Array<{ id: string; senderUserId?: string | null }>,
  ): Promise<void> {
    const fromOthers = items.filter(
      (m) => m.senderUserId && m.senderUserId !== actorId,
    );
    if (fromOthers.length === 0) return;

    const recorded = await this.query
      .acknowledgeDelivery(
        threadId,
        actorId,
        fromOthers.map((m) => m.id),
      )
      .catch(() => false);
    if (!recorded) return;

    const thread = await this.query.getThreadById(threadId);
    if (!thread) return;

    const bySender = new Map<string, string[]>();
    for (const message of fromOthers) {
      const senderId = message.senderUserId as string;
      const bucket = bySender.get(senderId);
      if (bucket) bucket.push(message.id);
      else bySender.set(senderId, [message.id]);
    }
    for (const [senderId, messageIds] of bySender) {
      this.sideEffects.emitMessageDelivered(thread, senderId, messageIds, [
        actorId,
      ]);
    }
  }

  private async markDeliveredToConnectedRecipients(
    thread: MessageThread,
    message: { id: string; senderUserId?: string | null },
    participantIds: string[],
  ): Promise<void> {
    const senderId = message.senderUserId;
    if (!senderId) return;

    const others = Array.from(
      new Set(participantIds.filter((userId) => userId && userId !== senderId)),
    );
    if (others.length === 0) return;

    const connected = await this.sideEffects.getConnectedRecipientIds(others);
    if (connected.length !== others.length) return;

    const results = await Promise.all(
      connected.map((recipientId) =>
        this.query
          .acknowledgeDelivery(thread.id, recipientId, [message.id])
          .catch(() => false),
      ),
    );
    if (!results.every(Boolean)) return;

    this.sideEffects.emitMessageDelivered(
      thread,
      senderId,
      [message.id],
      connected,
    );
  }

  async sendCustomOrderMessageForBuyer(
    actorId: string,
    customOrderId: string,
    dto: SendMessageDto,
    idempotencyKey?: string,
  ) {
    const resolved = await this.resolveCustomOrderContext(
      customOrderId,
      actorId,
      'BUYER',
    );
    return this.sendMessageInContext({
      contextType: MessageContextType.CUSTOM_ORDER,
      contextId: customOrderId,
      actorId,
      actorRole: MessageParticipantRole.BUYER,
      threadStatus: this.policy.resolveThreadStatusForCustomOrder(
        resolved.status,
      ),
      brandId: resolved.brandId,
      buyerId: resolved.buyerId,
      brandOwnerUserId: resolved.brandOwnerUserId,
      dto,
      idempotencyKey,
    });
  }

  async sendCustomOrderMessageForBrand(
    actorId: string,
    brandId: string,
    customOrderId: string,
    dto: SendMessageDto,
    idempotencyKey?: string,
  ) {
    await this.assertCustomOrderMessageBrandReply(
      actorId,
      brandId,
      customOrderId,
    );
    const resolved = await this.resolveCustomOrderContext(
      customOrderId,
      actorId,
      'BRAND_OWNER',
      brandId,
    );
    return this.sendMessageInContext({
      contextType: MessageContextType.CUSTOM_ORDER,
      contextId: customOrderId,
      actorId,
      actorRole: MessageParticipantRole.BRAND_OWNER,
      threadStatus: this.policy.resolveThreadStatusForCustomOrder(
        resolved.status,
      ),
      brandId: resolved.brandId,
      buyerId: resolved.buyerId,
      brandOwnerUserId: resolved.brandOwnerUserId,
      dto,
      idempotencyKey,
    });
  }

  async sendOrderMessageForBuyer(
    actorId: string,
    orderId: string,
    dto: SendMessageDto,
    idempotencyKey?: string,
  ) {
    const resolved = await this.resolveStandardOrderContext(
      orderId,
      actorId,
      'BUYER',
    );
    return this.sendMessageInContext({
      contextType: MessageContextType.STANDARD_ORDER,
      contextId: orderId,
      actorId,
      actorRole: MessageParticipantRole.BUYER,
      threadStatus: this.policy.resolveThreadStatusForOrder(resolved.status),
      brandId: resolved.brandId,
      buyerId: resolved.buyerId,
      brandOwnerUserId: resolved.brandOwnerUserId,
      dto,
      idempotencyKey,
    });
  }

  async sendOrderMessageForBrand(
    actorId: string,
    brandId: string,
    orderId: string,
    dto: SendMessageDto,
    idempotencyKey?: string,
  ) {
    await this.assertOrderMessageBrandReply(actorId, brandId, orderId);
    const resolved = await this.resolveStandardOrderContext(
      orderId,
      actorId,
      'BRAND_OWNER',
      brandId,
    );
    return this.sendMessageInContext({
      contextType: MessageContextType.STANDARD_ORDER,
      contextId: orderId,
      actorId,
      actorRole: MessageParticipantRole.BRAND_OWNER,
      threadStatus: this.policy.resolveThreadStatusForOrder(resolved.status),
      brandId: resolved.brandId,
      buyerId: resolved.buyerId,
      brandOwnerUserId: resolved.brandOwnerUserId,
      dto,
      idempotencyKey,
    });
  }

  async sendBrandEntryMessage(
    actorId: string,
    brandId: string,
    dto: SendMessageDto,
    idempotencyKey?: string,
  ) {
    const [actor, targetBrand] = await Promise.all([
      this.prisma.user.findUnique({
        where: { id: actorId },
        select: { id: true, type: true },
      }),
      this.prisma.brand.findFirst({
        where: {
          OR: [{ id: brandId }, { ownerId: brandId }],
        },
        select: { id: true, ownerId: true, name: true },
      }),
    ]);

    if (!actor) {
      throw new ForbiddenException('Actor not found');
    }
    if (!targetBrand) {
      throw new NotFoundException('Brand not found');
    }

    if (actor.type === UserType.BRAND) {
      const enabled = await this.systemConfig.getBoolean(
        'messaging.brandToBrand.enabled',
      );
      if (!enabled) {
        throw new ForbiddenException('Brand-to-brand messaging is disabled');
      }

      const actorBrand = await this.prisma.brand.findFirst({
        where: { ownerId: actorId },
        select: { id: true, ownerId: true, name: true },
      });
      if (!actorBrand) {
        throw new ForbiddenException('Brand account does not own a brand');
      }
      if (actorBrand.id === targetBrand.id) {
        throw new BadRequestException('Cannot message your own brand');
      }

      const thread = await withMessagingTransaction(this.prisma, (tx) =>
        this.getOrCreateBrandBrandThreadInTx(tx, {
          actorBrandId: actorBrand.id,
          actorOwnerUserId: actorBrand.ownerId,
          targetBrandId: targetBrand.id,
          targetOwnerUserId: targetBrand.ownerId,
        }),
      );
      return this.sendMessageToThread(actorId, thread.id, dto, idempotencyKey);
    }

    if (targetBrand.ownerId === actorId) {
      throw new BadRequestException('Cannot message your own brand');
    }

    const thread = await withMessagingTransaction(this.prisma, (tx) =>
      this.getOrCreateBuyerBrandThreadInTx(tx, {
        brandId: targetBrand.id,
        buyerId: actorId,
        brandOwnerUserId: targetBrand.ownerId,
        contextType: MessageContextType.INQUIRY,
        subjectSnapshotJson: {
          type: 'DIRECT_BRAND_ENTRY',
          brandName: targetBrand.name,
        } as Prisma.InputJsonValue,
      }),
    );

    return this.sendMessageToThread(actorId, thread.id, dto, idempotencyKey);
  }

  async sendMessageToThread(
    actorId: string,
    threadId: string,
    dto: SendMessageDto,
    idempotencyKey?: string,
  ) {
    if (!idempotencyKey || !idempotencyKey.trim()) {
      throw new BadRequestException('Idempotency-Key header is required');
    }

    await this.access.assertCanSendMessage(actorId, threadId);
    let thread = await this.prisma.messageThread.findFirst({
      where: {
        id: threadId,
      },
      include: { participants: true },
    });
    if (!thread) {
      throw new ForbiddenException('Thread access denied');
    }

    thread = await this.syncThreadStatusIfNeeded(thread);
    this.policy.assertCanSend(thread.status);
    const existingActorParticipant = thread.participants.find(
      (participant) => participant.userId === actorId,
    );
    const actorRole =
      existingActorParticipant?.role ??
      (await this.access.resolveActorThreadRole(actorId, thread.id));
    const actorParticipant = existingActorParticipant ?? {
      userId: actorId,
      role: actorRole,
    };

    const bodyText = (dto.bodyText ?? '').trim();
    const attachments = await this.attachments.resolveValidatedAttachments(
      actorId,
      dto.attachmentFileIds,
    );
    if (!bodyText && attachments.length === 0) {
      throw new BadRequestException(
        'bodyText is required when no attachments are provided',
      );
    }

    const result = await withMessagingTransaction(this.prisma, async (tx) => {
      thread = await lockMessageThread(tx, threadId);
      if (actorParticipant.role === MessageParticipantRole.BRAND_OWNER) {
        const candidates = [...new Set([thread.brandId, thread.brandAId, thread.brandBId].filter(Boolean))] as string[];
        if (!candidates.length) {
          const id = await this.access.resolveThreadBrandId(thread.id);
          if (id) candidates.push(id);
        }
        let allowed = false;
        for (const brandId of candidates) {
          try { await assertBrandPermissionInTransaction(tx, actorId, brandId, BRAND_PERMISSIONS.MESSAGES_REPLY); allowed = true; break; }
          catch (error) { if (!(error instanceof ForbiddenException)) throw error; }
        }
        if (!allowed) throw new ForbiddenException('Thread reply permission changed');
      }

      this.policy.assertCanSend(thread.status);
      const existing = await tx.message.findFirst({
        where: {
          threadId: thread.id,
          senderUserId: actorId,
          clientMessageId: dto.clientMessageId,
        },
        include: {
          attachments: {
            include: {
              file: {
                select: {
                  id: true,
                  s3Url: true,
                  originalName: true,
                  mimeType: true,
                  size: true,
                },
              },
            },
          },
          sender: {
            select: MESSAGE_USER_DISPLAY_SELECT,
          },
        },
      });

      if (existing) {
        return { replay: true, thread, message: existing };
      }

      const contentContextMeta = buildContentContextMeta(dto);

      const safeReplyToMessageId = dto.replyToMessageId
        ? await tx.message
            .findFirst({
              where: { id: dto.replyToMessageId, threadId: thread.id },
            })
            .then((m) => m?.id ?? null)
        : null;

      const message = await tx.message.create({
        data: {
          threadId: thread.id,
          contextType: thread.contextType,
          orderId: thread.orderId,
          customOrderId: thread.customOrderId,
          senderUserId: actorId,
          senderRole: actorParticipant.role,
          kind: MessageKind.USER,
          clientMessageId: dto.clientMessageId,
          createdAt: await nextMessageTimestamp(tx, thread.lastMessageAt),
          bodyText: bodyText || null,
          ...(contentContextMeta ? { metadataJson: contentContextMeta } : {}),
          ...(safeReplyToMessageId
            ? { replyToMessageId: safeReplyToMessageId }
            : {}),
          attachments: {
            create: attachments,
          },
        },
        include: {
          attachments: {
            include: {
              file: {
                select: {
                  id: true,
                  s3Url: true,
                  originalName: true,
                  mimeType: true,
                  size: true,
                },
              },
            },
          },
          sender: {
            select: MESSAGE_USER_DISPLAY_SELECT,
          },
        },
      });

      await tx.messageThread.update({
        where: { id: thread.id },
        data: {
          lastMessageId: message.id,
          lastMessageAt: message.createdAt,
          lastVisibleMessageAt: message.createdAt,
          lastMessagePreview: bodyText ? bodyText.slice(0, 200) : '[Attachment]',
          lastSenderUserId: actorId,
        },
      });

      await advanceMessageReadState(tx, thread.id, actorId, actorParticipant.role, message);

      const recipients = thread.participants
        .filter((entry) => entry.userId !== actorId)
        .map((entry) => ({ id: entry.userId, role: entry.role }));

      if (recipients.length > 0) {
        await tx.messageNotificationOutbox.createMany({
          data: recipients.map((recipient) => ({
            threadId: thread.id,
            messageId: message.id,
            recipientId: recipient.id,
            notificationType: NotificationType.MESSAGE_RECEIVED,
            payloadJson: this.buildMessageNotificationPayload({
              thread,
              messageId: message.id,
              actorUserId: actorId,
              recipientRole: recipient.role,
              message: messageNotificationCopy(message.sender, actorParticipant.role),
            }),
          })),
        });
      }

      return { replay: false, thread, message };
    });
    thread = result.thread;
    const message = result.message;

    const recipientIds = thread.participants.map((entry) => entry.userId);
    void this.sideEffects.dispatchMessageOutboxForMessage(message.id).catch((error) => {
      this.logger.warn(`Message outbox dispatch deferred messageId=${message.id}: ${String(error)}`);
    });
    if (!result.replay) {
    this.sideEffects.emitMessageCreated(thread, recipientIds, {
      id: message.id,
      senderRole: message.senderRole,
      createdAt: message.createdAt,
    });
    this.sideEffects.emitThreadInvalidation(thread, recipientIds);
    void this.markDeliveredToConnectedRecipients(
      thread,
      message,
      recipientIds,
    ).catch(() => undefined);

    }

    return {
      statusCode: result.replay ? 200 : 201,
      replay: result.replay,
      thread,
      message: {
        ...message,
        sender: this.mapUserDisplay(message.sender, message.senderRole),
      },
    };
  }

  async requestOrderExtensionForBrand(
    actorId: string,
    brandId: string,
    orderId: string,
    dto: RequestOrderExtensionDto,
  ) {
    await this.assertOrderMessageBrandReply(actorId, brandId, orderId);
    const resolved = await this.resolveStandardOrderContext(
      orderId,
      actorId,
      'BRAND_OWNER',
      brandId,
    );
    if (!resolved.buyerId) {
      throw new BadRequestException(
        'Order has no linked buyer account for message-based extension requests',
      );
    }

    const existingThread = await this.getThreadByContext(
      MessageContextType.STANDARD_ORDER,
      orderId,
    );
    if (existingThread) {
      const existingRequests = await this.prisma.message.findMany({
        where: {
          threadId: existingThread.id,
          senderRole: MessageParticipantRole.SYSTEM,
        },
        select: { metadataJson: true },
      });

      const alreadyRequested = existingRequests.some((entry) => {
        const metadata =
          (entry.metadataJson as Record<string, unknown> | null) ?? null;
        return (
          String(metadata?.eventType || '') ===
          'STANDARD_ORDER_EXTENSION_REQUESTED'
        );
      });
      if (alreadyRequested) {
        throw new BadRequestException(
          'Brand can only request one extension per order',
        );
      }
    }

    const message = await this.createActionMessageForContext({
      contextType: MessageContextType.STANDARD_ORDER,
      contextId: orderId,
      actorId,
      actorRole: MessageParticipantRole.BRAND_OWNER,
      threadStatus: this.policy.resolveThreadStatusForOrder(resolved.status),
      brandId: resolved.brandId,
      buyerId: resolved.buyerId,
      brandOwnerUserId: resolved.brandOwnerUserId,
      bodyText: `Brand requested an extension of ${dto.requestedExtraDays} day(s).`,
      metadata: {
        eventType: 'STANDARD_ORDER_EXTENSION_REQUESTED',
        requestedExtraDays: dto.requestedExtraDays,
        reason: dto.reason.trim(),
      },
      origin: 'BRAND',
    });

    return {
      statusCode: 201,
      message: 'Order extension request posted to thread',
      requestMessageId: message.id,
    };
  }

  private async resolveInboxLastMessages(
    threads: ReadonlyArray<{
      id: string;
      lastMessageId: string | null;
      participants: ReadonlyArray<{ userId: string }>;
    }>,
    actorId: string,
  ): Promise<Map<string, InboxLastMessageState>> {
    const result = new Map<string, InboxLastMessageState>();
    const lastMessageIds = Array.from(
      new Set(
        threads
          .map((thread) => thread.lastMessageId)
          .filter((id): id is string => Boolean(id)),
      ),
    );
    if (lastMessageIds.length === 0) return result;

    const messages = await this.prisma.message.findMany({
      where: { id: { in: lastMessageIds } },
      select: {
        id: true,
        threadId: true,
        senderUserId: true,
        kind: true,
        visibilityState: true,
        deliveryReceipts: {
          select: { recipientId: true, deliveredAt: true, readAt: true },
        },
      },
    });
    const messageById = new Map(messages.map((message) => [message.id, message]));
    const isOwnVisibleUserMessage = (
      message: (typeof messages)[number] | undefined,
    ) =>
      Boolean(
        message &&
          message.senderUserId === actorId &&
          message.kind === MessageKind.USER &&
          message.visibilityState === MessageVisibilityState.VISIBLE,
      );

    const privacyUserIds = new Set<string>();
    for (const thread of threads) {
      const message = thread.lastMessageId
        ? messageById.get(thread.lastMessageId)
        : undefined;
      if (message?.threadId !== thread.id || !isOwnVisibleUserMessage(message)) {
        continue;
      }
      for (const participant of thread.participants) {
        privacyUserIds.add(participant.userId);
      }
    }
    const privacy =
      privacyUserIds.size > 0
        ? await this.query.getMessagingPrivacy(Array.from(privacyUserIds))
        : new Map<string, { readReceipts: boolean; deliveryReceipts: boolean }>();

    for (const thread of threads) {
      const message = thread.lastMessageId
        ? messageById.get(thread.lastMessageId)
        : undefined;
      if (!message || message.threadId !== thread.id) continue;
      const visibleUserMessage =
        message.kind === MessageKind.USER &&
        message.visibilityState === MessageVisibilityState.VISIBLE;
      const isMine = isOwnVisibleUserMessage(message);
      result.set(thread.id, {
        id: message.id,
        senderUserId: visibleUserMessage ? message.senderUserId : null,
        isMine,
        deliveryStatus: isMine
          ? resolveOutgoingDeliveryStatus({
              actorId,
              senderUserId: message.senderUserId,
              participantIds: thread.participants.map((p) => p.userId),
              receipts: message.deliveryReceipts,
              privacy,
            })
          : null,
      });
    }
    return result;
  }

  async getInboxForActor(actorId: string, queryDto: QueryInboxDto) {
    const limit = Math.min(Math.max(queryDto.limit ?? 20, 1), 100);
    const filter = queryDto.filter ?? 'all';
    const contextTypeFilter = queryDto.contextType ?? 'all';
    const q = String(queryDto.q ?? '').trim();
    const cursorDate = queryDto.cursorLastMessageAt
      ? new Date(queryDto.cursorLastMessageAt)
      : null;
    const readableBrandIds = await this.access.getBrandIdsWithPermission(
      actorId,
      BRAND_PERMISSIONS.MESSAGES_READ,
    );

    const accessFilter: Prisma.MessageThreadWhereInput = {
      OR: [
        {
          participants: {
            some: {
              userId: actorId,
              OR: [{ role: 'BUYER' }, { role: 'ADMIN', user: { status: 'ACTIVE', OR: [{ role: 'SuperAdmin' }, { role: 'Admin', adminPermissionGrants: { some: { permissionCode: 'messaging.read' } } }] } }],
              ...(filter === 'archived'
                ? { archivedAt: { not: null } }
                : { archivedAt: null }),
            },
          },
        },
        ...(readableBrandIds.length === 0
          ? []
          : [{ AND: [
              { OR: [{ brandId: { in: readableBrandIds } }, { brandAId: { in: readableBrandIds } }, { brandBId: { in: readableBrandIds } }] },
              filter === 'archived'
                ? { participants: { some: { userId: actorId, archivedAt: { not: null } } } }
                : { NOT: { participants: { some: { userId: actorId, archivedAt: { not: null } } } } },
            ] }]),
      ],
    };
    const searchFilter: Prisma.MessageThreadWhereInput | null = q
      ? {
          OR: [
            { lastMessagePreview: { contains: q, mode: 'insensitive' } },
            {
              messages: {
                some: {
                  bodyText: { contains: q, mode: 'insensitive' },
                },
              },
            },
            {
              participants: {
                some: {
                  user: {
                    OR: [
                      { username: { contains: q, mode: 'insensitive' } },
                      {
                        userProfile: {
                          is: {
                            OR: [
                              {
                                firstName: { contains: q, mode: 'insensitive' },
                              },
                              {
                                lastName: { contains: q, mode: 'insensitive' },
                              },
                            ],
                          },
                        },
                      },
                    ],
                  },
                },
              },
            },
          ],
        }
      : null;
    const cursorFilter: Prisma.MessageThreadWhereInput | null = cursorDate
      ? {
          OR: [
            { lastMessageAt: { lt: cursorDate } },
            {
              AND: [
                { lastMessageAt: cursorDate },
                { id: { lt: queryDto.cursorThreadId ?? '' } },
              ],
            },
          ],
        }
      : null;

    const threadWhere: Prisma.MessageThreadWhereInput = {
      AND: [
        accessFilter,
        ...(contextTypeFilter !== 'all'
          ? [{ contextType: contextTypeFilter as MessageContextType }]
          : []),
        ...(searchFilter ? [searchFilter] : []),
        ...(cursorFilter ? [cursorFilter] : []),
      ],
    };

    const threads = await this.prisma.messageThread.findMany({
      where: threadWhere,
      orderBy: [{ lastMessageAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      include: {
        participants: {
          select: {
            userId: true,
            role: true,
            mutedUntil: true,
            archivedAt: true,
            user: {
              select: MESSAGE_USER_DISPLAY_SELECT,
            },
          },
        },
      },
    });

    const hasNextPage = threads.length > limit;
    const sliced = hasNextPage ? threads.slice(0, -1) : threads;
    const threadIds = sliced.map((thread) => thread.id);
    const [summaries, meRole, lastMessageByThread] = await Promise.all([
      threadIds.length > 0
        ? this.query.getSummariesForActor(threadIds, actorId, true)
        : Promise.resolve({}),
      this.prisma.messageThreadParticipant.findMany({
        where: { threadId: { in: threadIds }, userId: actorId },
        select: { threadId: true, role: true },
      }),
      this.resolveInboxLastMessages(sliced, actorId),
    ]);
    const roleByThread = new Map(meRole.map((r) => [r.threadId, r.role]));

    const items = sliced
      .map((thread) => {
        const summary = summaries[thread.id];
        const counterpart = thread.participants.find(
          (p) => p.userId !== actorId,
        );
        const actorRole =
          roleByThread.get(thread.id) ??
          (thread.brandId && readableBrandIds.includes(thread.brandId)
            ? MessageParticipantRole.BRAND_OWNER
            : (counterpart?.role ?? MessageParticipantRole.BUYER));

        const isInquiry =
          thread.contextType === MessageContextType.INQUIRY ||
          (thread.contextType === MessageContextType.CUSTOM_ORDER &&
            !thread.customOrderId &&
            !thread.orderId &&
            String(
              (thread.subjectSnapshotJson as any)?.type || '',
            ).toUpperCase() === 'CUSTOM_FIT_INQUIRY');
        const isDirect = thread.contextType === MessageContextType.DIRECT;
        const counterpartName = counterpart?.user
          ? publicMessagingName(counterpart.user, '', counterpart.role) || null
          : null;

        const targetUrl = this.resolveThreadTargetUrl(
          thread.contextType,
          thread.orderId,
          thread.customOrderId,
          thread.brandId,
          actorRole,
          thread.id,
          null,
        );

        const orderDetailUrl = this.resolveOrderDetailUrl(
          thread.contextType,
          thread.orderId,
          thread.customOrderId,
          actorRole,
        );

        return {
          threadId: thread.id,
          contextType: isInquiry ? 'INQUIRY' : thread.contextType,
          orderId: thread.orderId,
          customOrderId: thread.customOrderId,
          inquiryId: isInquiry
            ? ((thread.subjectSnapshotJson as any)?.inquiryId ?? null)
            : null,
          title: isInquiry
            ? counterpartName
              ? `Inquiry with ${counterpartName}`
              : `Inquiry #${String(
                  (thread.subjectSnapshotJson as any)?.inquiryId || thread.id,
                )
                  .slice(0, 8)
                  .toUpperCase()}`
            : isDirect
              ? counterpartName
                ? `Conversation with ${counterpartName}`
                : `Conversation #${String(thread.id).slice(0, 8).toUpperCase()}`
              : thread.contextType === MessageContextType.STANDARD_ORDER
                ? `Order #${String(thread.orderId || thread.id)
                    .slice(0, 8)
                    .toUpperCase()}`
                : `Custom #${String(thread.customOrderId || thread.id)
                    .slice(0, 8)
                    .toUpperCase()}`,
          subtitle:
            (actorRole === MessageParticipantRole.BUYER
              ? orderPlacedTextForBuyer(thread.lastMessagePreview)
              : thread.lastMessagePreview) || 'No messages yet',
          participant: counterpart?.user
            ? this.mapUserDisplay(counterpart.user, counterpart.role)
            : null,
          lastMessageAt: thread.lastMessageAt,
          lastMessage: lastMessageByThread.get(thread.id) ?? null,
          createdAt: thread.createdAt,
          unreadCount: Number(summary?.unreadCount ?? 0),
          hasUnread: Boolean(summary?.hasUnread),
          mutedUntil: summary?.mutedUntil ?? null,
          archivedAt: summary?.archivedAt ?? null,
          targetUrl,
          orderDetailUrl,
        };
      })
      .filter((item) =>
        filter === 'unread' ? item.hasUnread || item.unreadCount > 0 : true,
      );

    const endCursor =
      items.length > 0
        ? {
            cursorLastMessageAt:
              items[items.length - 1].lastMessageAt ||
              items[items.length - 1].createdAt,
            cursorThreadId: items[items.length - 1].threadId,
          }
        : null;

    return {
      items,
      hasNextPage,
      endCursor,
    };
  }

  async getUnreadMessageCountForActor(actorId: string) {
    return {
      unreadCount: await this.query.getUnreadMessageCountForActor(actorId),
    };
  }

  async resolveConversationForActor(
    actorId: string,
    queryDto: ResolveConversationQueryDto,
  ) {
    if (queryDto.designId || queryDto.productId) {
      throw new BadRequestException(
        'Design/product-specific messaging resolution is not supported yet',
      );
    }

    const threadId = queryDto.threadId ?? queryDto.conversationId;
    if (threadId) {
      return this.resolveThreadForActor(actorId, threadId);
    }

    if (queryDto.messageId) {
      const message = await this.prisma.message.findUnique({
        where: { id: queryDto.messageId },
        select: { threadId: true },
      });
      if (!message) {
        throw new NotFoundException('Message not found');
      }
      return this.resolveThreadForActor(actorId, message.threadId);
    }

    if (queryDto.orderId) {
      const thread = await this.findActorThreadByOrderId(
        actorId,
        queryDto.orderId,
      );
      if (!thread) {
        throw new NotFoundException('Conversation not found for order');
      }
      return this.resolveThreadForActor(actorId, thread.id);
    }

    if (queryDto.customOrderId) {
      const thread = await this.findActorThreadByCustomOrderId(
        actorId,
        queryDto.customOrderId,
      );
      if (!thread) {
        throw new NotFoundException('Conversation not found for custom order');
      }
      return this.resolveThreadForActor(actorId, thread.id);
    }

    if (queryDto.brandId) {
      const thread = await this.findActorThreadByBrandId(
        actorId,
        queryDto.brandId,
      );
      if (!thread) {
        throw new NotFoundException('Conversation not found for brand');
      }
      return this.resolveThreadForActor(actorId, thread.id);
    }

    if (queryDto.customerId) {
      const thread = await this.findActorThreadByCustomerId(
        actorId,
        queryDto.customerId,
      );
      if (!thread) {
        throw new NotFoundException('Conversation not found for customer');
      }
      return this.resolveThreadForActor(actorId, thread.id);
    }

    throw new BadRequestException(
      'A conversation resolution parameter is required',
    );
  }

  async findOrderConversationForActor(
    actorId: string,
    dto: OrderConversationDto,
  ) {
    const context = await this.loadOrderConversationContext(actorId, dto);
    const thread = await this.findExistingOrderConversation(actorId, context);
    return { exists: Boolean(thread), threadId: thread?.id ?? null };
  }

  async openOrderConversationForActor(
    actorId: string,
    dto: OrderConversationDto,
  ) {
    const context = await this.loadOrderConversationContext(actorId, dto);
    const existing = await this.findExistingOrderConversation(actorId, context);

    const thread = await withMessagingTransaction(this.prisma, async (tx) => {
      const pair = await this.getOrCreateBuyerBrandThreadInTx(tx, {
        brandId: context.brandId,
        buyerId: context.buyerId,
        brandOwnerUserId: context.brandOwnerUserId,
        contextType: MessageContextType.DIRECT,
      });
      if (context.linkable) {
        await this.linkContextToThreadInTx(
          tx,
          pair.id,
          context.contextType,
          context.contextId,
        );
      }
      return pair;
    });

    const route = await this.resolveThreadForActor(actorId, thread.id);
    const isCustom = context.contextType === MessageContextType.CUSTOM_ORDER;
    return {
      ...route,
      orderId: isCustom ? route.orderId : context.contextId,
      customOrderId: isCustom ? context.contextId : route.customOrderId,
      created: !existing,
    };
  }

  private async loadOrderConversationContext(
    actorId: string,
    dto: OrderConversationDto,
  ) {
    if (Boolean(dto.orderId) === Boolean(dto.customOrderId)) {
      throw new BadRequestException(
        'Provide exactly one of orderId or customOrderId',
      );
    }

    const select = {
      id: true,
      status: true,
      brandId: true,
      buyerId: true,
      brand: { select: { ownerId: true } },
    } as const;
    const order = dto.customOrderId
      ? await this.prisma.customOrder.findUnique({
          where: { id: dto.customOrderId },
          select,
        })
      : await this.prisma.order.findUnique({
          where: { id: dto.orderId },
          select,
        });
    if (!order) {
      throw new NotFoundException(
        dto.customOrderId ? 'Custom order not found' : 'Order not found',
      );
    }

    const isBuyer = Boolean(order.buyerId) && order.buyerId === actorId;
    const isBrandOwner = order.brand.ownerId === actorId;
    if (!isBuyer && !isBrandOwner) {
      this.logger.warn(
        `[THREAD_ACCESS_DENIED] type=ORDER_CONVERSATION actorId=${actorId} orderId=${dto.orderId ?? 'none'} customOrderId=${dto.customOrderId ?? 'none'}`,
      );
      throw new ForbiddenException('Not allowed to access this conversation');
    }
    if (!order.buyerId) {
      throw new BadRequestException(
        'This order was placed without an account, so there is no conversation to open',
      );
    }

    return {
      contextType: dto.customOrderId
        ? MessageContextType.CUSTOM_ORDER
        : MessageContextType.STANDARD_ORDER,
      contextId: order.id,
      brandId: order.brandId,
      buyerId: order.buyerId,
      brandOwnerUserId: order.brand.ownerId,
      linkable: !(
        dto.customOrderId && order.status === CustomOrderStatus.DRAFT
      ),
    };
  }

  private async findExistingOrderConversation(
    actorId: string,
    context: {
      contextType: MessageContextType;
      contextId: string;
      brandId: string;
      buyerId: string;
    },
  ) {
    const [linked, pair] = await Promise.all([
      context.contextType === MessageContextType.CUSTOM_ORDER
        ? this.findActorThreadByCustomOrderId(actorId, context.contextId)
        : this.findActorThreadByOrderId(actorId, context.contextId),
      this.prisma.messageThread.findFirst({
        where: {
          participants: { some: { userId: actorId } },
          OR: [
            {
              pairKey: this.buildBuyerBrandPairKey(
                context.buyerId,
                context.brandId,
              ),
            },
            {
              pairKey: null,
              brandId: context.brandId,
              buyerId: context.buyerId,
            },
          ],
        },
        orderBy: [{ lastMessageAt: 'desc' }, { createdAt: 'desc' }],
        select: { id: true },
      }),
    ]);
    return linked ?? pair;
  }

  async startConversationForActor(
    actorId: string,
    dto: StartConversationDto,
    idempotencyKey?: string,
  ) {
    if (dto.designId || dto.productId) {
      throw new BadRequestException(
        'Design/product-specific conversation start is not supported yet',
      );
    }

    if (dto.orderId && dto.customOrderId) {
      throw new BadRequestException(
        'Only one order context can be used to start a conversation',
      );
    }

    if (dto.orderId) {
      return dto.brandId
        ? this.sendOrderMessageForBrand(
            actorId,
            dto.brandId,
            dto.orderId,
            dto,
            idempotencyKey,
          )
        : this.sendOrderMessageForBuyer(
            actorId,
            dto.orderId,
            dto,
            idempotencyKey,
          );
    }

    if (dto.customOrderId) {
      return dto.brandId
        ? this.sendCustomOrderMessageForBrand(
            actorId,
            dto.brandId,
            dto.customOrderId,
            dto,
            idempotencyKey,
          )
        : this.sendCustomOrderMessageForBuyer(
            actorId,
            dto.customOrderId,
            dto,
            idempotencyKey,
          );
    }

    if (dto.customerId) {
      throw new BadRequestException(
        'Customer-specific conversation start requires a supported brand/customer contract',
      );
    }

    if (dto.brandId) {
      return this.sendBrandEntryMessage(
        actorId,
        dto.brandId,
        dto,
        idempotencyKey,
      );
    }

    throw new BadRequestException(
      'brandId, orderId, or customOrderId is required',
    );
  }

  async resolveThreadForActor(actorId: string, threadId: string) {
    await this.access.assertCanReadThread(actorId, threadId);
    const participant = await this.prisma.messageThreadParticipant.findUnique({
      where: { threadId_userId: { threadId, userId: actorId } },
      include: {
        thread: {
          select: {
            id: true,
            contextType: true,
            orderId: true,
            customOrderId: true,
            brandId: true,
            brandOwnerUserId: true,
            buyerId: true,
            buyerUserId: true,
            subjectSnapshotJson: true,
          },
        },
      },
    });

    const thread =
      participant?.thread ??
      (await this.prisma.messageThread.findUnique({
        where: { id: threadId },
        select: {
          id: true,
          contextType: true,
          orderId: true,
          customOrderId: true,
          brandId: true,
          brandOwnerUserId: true,
          buyerId: true,
          buyerUserId: true,
          subjectSnapshotJson: true,
        },
      }));
    if (!thread) {
      throw new NotFoundException('Message thread not found');
    }
    const actorRole = participant?.role ?? MessageParticipantRole.BRAND_OWNER;
    const targetUrl = this.resolveThreadTargetUrl(
      thread.contextType,
      thread.orderId,
      thread.customOrderId,
      thread.brandId,
      actorRole,
      thread.id,
      null,
    );

    const orderDetailUrl = this.resolveOrderDetailUrl(
      thread.contextType,
      thread.orderId,
      thread.customOrderId,
      actorRole,
    );

    return {
      threadId: thread.id,
      conversationId: thread.id,
      contextType: thread.contextType,
      orderId: thread.orderId,
      customOrderId: thread.customOrderId,
      brandId: thread.brandId,
      // The brand's owner, so a caller that knows the brand by its owner can confirm the match.
      brandOwnerUserId: thread.brandOwnerUserId,
      customerId: thread.buyerUserId ?? thread.buyerId,
      inquiryType: String((thread.subjectSnapshotJson as any)?.type || ''),
      targetUrl,
      orderDetailUrl,
    };
  }

  async listThreadOrdersForActor(
    actorId: string,
    threadId: string,
    queryDto: QueryThreadOrdersDto,
  ) {
    await this.access.assertCanReadThread(actorId, threadId);
    const participant = await this.prisma.messageThreadParticipant.findUnique({
      where: { threadId_userId: { threadId, userId: actorId } },
      select: {
        role: true,
        thread: { select: { id: true, orderId: true, customOrderId: true } },
      },
    });
    const threadContext =
      participant?.thread ??
      (await this.prisma.messageThread.findUnique({
        where: { id: threadId },
        select: { id: true, orderId: true, customOrderId: true },
      }));
    if (!threadContext) {
      throw new NotFoundException('Message thread not found');
    }
    const actorRole = participant?.role ?? MessageParticipantRole.BRAND_OWNER;

    const links = await this.prisma.messageThreadOrderLink.findMany({
      where: { threadId },
      orderBy: { createdAt: 'desc' },
      include: {
        order: {
          select: {
            id: true,
            status: true,
            totalAmount: true,
            currency: true,
            createdAt: true,
            brandId: true,
            customerName: true,
          },
        },
        customOrder: {
          select: {
            id: true,
            status: true,
            sourceTitleSnapshot: true,
            buyerPriceSummaryJson: true,
            currency: true,
            createdAt: true,
            brandId: true,
          },
        },
      },
    });

    const standardOrderIds = links
      .map((link) => link.orderId)
      .filter((id): id is string => Boolean(id));
    const customOrderIds = links
      .map((link) => link.customOrderId)
      .filter((id): id is string => Boolean(id));

    if (
      threadContext.orderId &&
      !standardOrderIds.includes(threadContext.orderId)
    ) {
      const legacyOrder = await this.prisma.order.findUnique({
        where: { id: threadContext.orderId },
        select: {
          id: true,
          status: true,
          totalAmount: true,
          currency: true,
          createdAt: true,
          brandId: true,
          customerName: true,
        },
      });
      if (legacyOrder) {
        links.push({
          id: `legacy-standard-${legacyOrder.id}`,
          threadId,
          orderId: legacyOrder.id,
          customOrderId: null,
          createdAt: legacyOrder.createdAt,
          updatedAt: legacyOrder.createdAt,
          order: legacyOrder,
          customOrder: null,
        } as any);
        standardOrderIds.push(legacyOrder.id);
      }
    }

    if (
      threadContext.customOrderId &&
      !customOrderIds.includes(threadContext.customOrderId)
    ) {
      const legacyCustomOrder = await this.prisma.customOrder.findUnique({
        where: { id: threadContext.customOrderId },
        select: {
          id: true,
          status: true,
          sourceTitleSnapshot: true,
          buyerPriceSummaryJson: true,
          currency: true,
          createdAt: true,
          brandId: true,
        },
      });
      if (legacyCustomOrder) {
        links.push({
          id: `legacy-custom-${legacyCustomOrder.id}`,
          threadId,
          orderId: null,
          customOrderId: legacyCustomOrder.id,
          createdAt: legacyCustomOrder.createdAt,
          updatedAt: legacyCustomOrder.createdAt,
          order: null,
          customOrder: legacyCustomOrder,
        } as any);
        customOrderIds.push(legacyCustomOrder.id);
      }
    }

    const disputes = await this.prisma.dispute.findMany({
      where: {
        OR: [
          ...(standardOrderIds.length > 0
            ? [{ targetType: 'ORDER', targetId: { in: standardOrderIds } }]
            : []),
          ...(customOrderIds.length > 0
            ? [{ targetType: 'CUSTOM_ORDER', targetId: { in: customOrderIds } }]
            : []),
        ],
      },
      select: { targetType: true, targetId: true, status: true },
    });
    const openDisputeKeys = new Set(
      disputes
        .filter((dispute) => ACTIVE_DISPUTE_STATUSES.has(dispute.status))
        .map((dispute) => `${dispute.targetType}:${dispute.targetId}`),
    );

    const items = links
      .map((link) => {
        if (link.order) {
          const disputed = openDisputeKeys.has(`ORDER:${link.order.id}`);
          return {
            id: link.order.id,
            type: 'STANDARD_ORDER' as const,
            status: link.order.status,
            state: this.classifyThreadOrderState(
              'STANDARD_ORDER',
              link.order.status,
              disputed,
            ),
            title: `Order #${link.order.id.slice(0, 8).toUpperCase()}`,
            totalAmount: Number(link.order.totalAmount ?? 0),
            currency: link.order.currency,
            createdAt: link.order.createdAt,
            orderDetailUrl: this.resolveOrderDetailUrl(
              MessageContextType.STANDARD_ORDER,
              link.order.id,
              null,
              actorRole,
            ),
            canView: true,
            canDispute:
              !disputed &&
              !['CANCELLED', 'RETURNED'].includes(String(link.order.status)),
            canCancel: false,
          };
        }

        if (link.customOrder) {
          const disputed = openDisputeKeys.has(
            `CUSTOM_ORDER:${link.customOrder.id}`,
          );
          const summary =
            (link.customOrder.buyerPriceSummaryJson as Record<
              string,
              unknown
            > | null) ?? {};
          return {
            id: link.customOrder.id,
            type: 'CUSTOM_ORDER' as const,
            status: link.customOrder.status,
            state: this.classifyThreadOrderState(
              'CUSTOM_ORDER',
              link.customOrder.status,
              disputed,
            ),
            title:
              link.customOrder.sourceTitleSnapshot ||
              `Custom #${link.customOrder.id.slice(0, 8).toUpperCase()}`,
            totalAmount: Number(summary.total ?? summary.totalAmount ?? 0),
            currency: link.customOrder.currency,
            createdAt: link.customOrder.createdAt,
            orderDetailUrl: this.resolveOrderDetailUrl(
              MessageContextType.CUSTOM_ORDER,
              null,
              link.customOrder.id,
              actorRole,
            ),
            canView: true,
            canDispute:
              !disputed &&
              ![
                'DRAFT',
                'PENDING_PAYMENT',
                'REJECTED_BY_BRAND',
                'CANCELLED_BY_BUYER_PRE_ACCEPTANCE',
                'CLOSED',
              ].includes(String(link.customOrder.status)),
            canCancel: false,
          };
        }

        return null;
      })
      .filter((item): item is NonNullable<typeof item> => Boolean(item));

    const filter = queryDto.filter ?? 'all';
    return {
      items:
        filter === 'all'
          ? items
          : items.filter((item) => item.state === filter),
    };
  }

  private async findActorThreadByOrderId(actorId: string, orderId: string) {
    return this.prisma.messageThread.findFirst({
      where: {
        participants: { some: { userId: actorId } },
        OR: [{ orderId }, { orderLinks: { some: { orderId } } }],
      },
      orderBy: [{ lastMessageAt: 'desc' }, { createdAt: 'desc' }],
      select: { id: true },
    });
  }

  private async findActorThreadByCustomOrderId(
    actorId: string,
    customOrderId: string,
  ) {
    return this.prisma.messageThread.findFirst({
      where: {
        participants: { some: { userId: actorId } },
        OR: [{ customOrderId }, { orderLinks: { some: { customOrderId } } }],
      },
      orderBy: [{ lastMessageAt: 'desc' }, { createdAt: 'desc' }],
      select: { id: true },
    });
  }

  private async findActorThreadByBrandId(actorId: string, brandId: string) {
    const [actor, targetBrand] = await Promise.all([
      this.prisma.user.findUnique({
        where: { id: actorId },
        select: { id: true, type: true },
      }),
      this.prisma.brand.findFirst({
        where: { OR: [{ id: brandId }, { ownerId: brandId }] },
        select: { id: true, ownerId: true },
      }),
    ]);

    if (!actor) {
      throw new ForbiddenException('Actor not found');
    }
    if (!targetBrand) {
      throw new NotFoundException('Brand not found');
    }

    if (actor.type === UserType.BRAND) {
      const actorBrand = await this.prisma.brand.findFirst({
        where: { ownerId: actorId },
        select: { id: true },
      });
      if (!actorBrand) {
        throw new ForbiddenException('Brand account does not own a brand');
      }
      if (actorBrand.id === targetBrand.id) {
        throw new BadRequestException(
          'Cannot resolve your own brand conversation',
        );
      }
      const { pairKey } = this.buildBrandBrandPairKey(
        actorBrand.id,
        targetBrand.id,
      );
      return this.prisma.messageThread.findFirst({
        where: {
          pairKey,
          participants: { some: { userId: actorId } },
        },
        orderBy: [{ lastMessageAt: 'desc' }, { createdAt: 'desc' }],
        select: { id: true },
      });
    }

    const pairKey = this.buildBuyerBrandPairKey(actorId, targetBrand.id);
    return this.prisma.messageThread.findFirst({
      where: {
        participants: { some: { userId: actorId } },
        OR: [
          { pairKey },
          { pairKey: null, brandId: targetBrand.id, buyerId: actorId },
          { pairKey: null, brandId: targetBrand.id, buyerUserId: actorId },
        ],
      },
      orderBy: [{ lastMessageAt: 'desc' }, { createdAt: 'desc' }],
      select: { id: true },
    });
  }

  private async findActorThreadByCustomerId(
    actorId: string,
    customerId: string,
  ) {
    return this.prisma.messageThread.findFirst({
      where: {
        participants: {
          some: { userId: actorId },
        },
        AND: [
          { participants: { some: { userId: customerId } } },
          {
            OR: [
              { conversationType: MessageConversationType.BUYER_BRAND },
              { buyerId: customerId },
              { buyerUserId: customerId },
            ],
          },
        ],
      },
      orderBy: [{ lastMessageAt: 'desc' }, { createdAt: 'desc' }],
      select: { id: true },
    });
  }

  private classifyThreadOrderState(
    type: 'STANDARD_ORDER' | 'CUSTOM_ORDER',
    status: string,
    disputed: boolean,
  ): 'active' | 'closed' | 'cancelled' | 'disputed' {
    if (disputed || status === 'DISPUTED') return 'disputed';
    if (type === 'STANDARD_ORDER') {
      if (status === 'CANCELLED') return 'cancelled';
      if (['DELIVERED', 'RETURNED'].includes(status)) return 'closed';
      return 'active';
    }
    if (status === 'CANCELLED_BY_BUYER_PRE_ACCEPTANCE') return 'cancelled';
    if (['COMPLETED', 'REJECTED_BY_BRAND', 'CLOSED'].includes(status))
      return 'closed';
    return 'active';
  }

  async markThreadReadById(actorId: string, threadId: string, dto: MarkThreadReadDto) {
    await this.access.assertCanReadThread(actorId, threadId);
    return this.advanceThreadRead(actorId, threadId, dto);
  }

  private async advanceThreadRead(actorId: string, threadId: string, dto: MarkThreadReadDto, role?: MessageParticipantRole) {
    const result = await withMessagingTransaction(this.prisma, async (tx) => {
      const thread = await lockMessageThread(tx, threadId);
      const target = await tx.message.findFirst({
        where: { threadId, ...(dto.upToMessageId ? { id: dto.upToMessageId } : {}) },
        ...(dto.upToMessageId ? {} : { orderBy: [{ createdAt: 'desc' as const }, { id: 'desc' as const }] }),
        select: { id: true, createdAt: true },
      });
      if (dto.upToMessageId && !target) throw new NotFoundException('Message not found in this thread');
      const actorRole = role ?? thread.participants.find((participant) => participant.userId === actorId)?.role ?? MessageParticipantRole.BRAND_OWNER;
      const watermark = await advanceMessageReadState(tx, threadId, actorId, actorRole, target);
      return { thread, watermark };
    });
    if (result.watermark.lastReadMessageId) {
      await this.query.markMessagesRead(threadId, actorId, result.watermark.lastReadMessageId);
    }
    const participantIds = Array.from(new Set([...result.thread.participants.map((participant) => participant.userId), actorId]));
    this.sideEffects.emitThreadInvalidation(result.thread, participantIds);
    this.sideEffects.emitMessageRead(result.thread, actorId, result.watermark.lastReadMessageId, participantIds);
    return { success: true, threadId, lastReadMessageId: result.watermark.lastReadMessageId };
  }

  async respondToOrderExtensionForBuyer(
    actorId: string,
    orderId: string,
    requestMessageId: string,
    dto: RespondOrderExtensionDto,
  ) {
    const resolved = await this.resolveStandardOrderContext(
      orderId,
      actorId,
      'BUYER',
    );
    if (dto.response === 'COUNTERED' && !dto.counterDays) {
      throw new BadRequestException('Counter response requires counterDays');
    }

    const thread = await this.getThreadByContext(
      MessageContextType.STANDARD_ORDER,
      orderId,
    );
    if (!thread) {
      throw new NotFoundException('Message thread not found for this order');
    }

    const requestMessage = await this.prisma.message.findFirst({
      where: {
        id: requestMessageId,
        threadId: thread.id,
        kind: MessageKind.SYSTEM,
      },
      select: { id: true, metadataJson: true },
    });
    if (!requestMessage) {
      throw new NotFoundException(
        'Extension request reference was not found in this order thread',
      );
    }

    const metadata =
      (requestMessage.metadataJson as Record<string, unknown> | null) ?? {};
    if (
      String(metadata.eventType || '') !== 'STANDARD_ORDER_EXTENSION_REQUESTED'
    ) {
      throw new BadRequestException(
        'Referenced message is not an order extension request',
      );
    }

    const responseLabel =
      dto.response === 'COUNTERED'
        ? `countered with ${dto.counterDays} day(s)`
        : dto.response.toLowerCase();

    const message = await this.createActionMessageForContext({
      contextType: MessageContextType.STANDARD_ORDER,
      contextId: orderId,
      actorId,
      actorRole: MessageParticipantRole.BUYER,
      threadStatus: this.policy.resolveThreadStatusForOrder(resolved.status),
      brandId: resolved.brandId,
      buyerId: resolved.buyerId,
      brandOwnerUserId: resolved.brandOwnerUserId,
      bodyText: `Buyer ${responseLabel} the extension request.`,
      metadata: {
        eventType: 'STANDARD_ORDER_EXTENSION_RESPONDED',
        response: dto.response,
        counterDays: dto.counterDays ?? null,
        note: dto.note?.trim() || null,
        requestMessageId,
      },
      origin: 'BUYER',
    });

    return {
      statusCode: 200,
      message: 'Order extension response posted to thread',
      messageId: message.id,
    };
  }

  async openOrderDisputeForBuyer(
    actorId: string,
    orderId: string,
    dto: OpenOrderDisputeDto,
  ) {
    const resolved = await this.resolveStandardOrderContext(
      orderId,
      actorId,
      'BUYER',
    );
    return this.openStandardOrderDispute(
      actorId,
      resolved,
      dto.description,
      MessageParticipantRole.BUYER,
      'BUYER',
      dto.deliveryProblem,
    );
  }

  async openOrderDisputeForBrand(
    actorId: string,
    brandId: string,
    orderId: string,
    dto: OpenOrderDisputeDto,
  ) {
    if (dto.deliveryProblem !== undefined) {
      throw new BadRequestException('Only the shopper can report a delivery problem');
    }
    await this.assertOrderMessageBrandReply(actorId, brandId, orderId);
    const resolved = await this.resolveStandardOrderContext(
      orderId,
      actorId,
      'BRAND_OWNER',
      brandId,
    );
    return this.openStandardOrderDispute(
      actorId,
      resolved,
      dto.description,
      MessageParticipantRole.BRAND_OWNER,
      'BRAND',
    );
  }

  async requestCustomOrderExtensionForBrand(
    actorId: string,
    brandId: string,
    customOrderId: string,
    dto: RequestCustomOrderExtensionDto,
  ) {
    await this.assertCustomOrderMessageBrandReply(
      actorId,
      brandId,
      customOrderId,
    );
    const resolved = await this.resolveCustomOrderContext(
      customOrderId,
      actorId,
      'BRAND_OWNER',
      brandId,
    );

    const result = await this.customOrdersService.createExtensionRequest(
      actorId,
      brandId,
      customOrderId,
      dto as CreateCustomOrderExtensionRequestDto,
    );

    const requestId =
      (result as any)?.data?.extensionRequests?.[0]?.id ||
      (result as any)?.data?.extensionRequests
        ?.slice()
        ?.sort(
          (a: any, b: any) =>
            +new Date(b?.createdAt || 0) - +new Date(a?.createdAt || 0),
        )?.[0]?.id ||
      null;

    const message = await this.createActionMessageForContext({
      contextType: MessageContextType.CUSTOM_ORDER,
      contextId: customOrderId,
      actorId,
      actorRole: MessageParticipantRole.BRAND_OWNER,
      threadStatus: this.policy.resolveThreadStatusForCustomOrder(
        resolved.status,
      ),
      brandId: resolved.brandId,
      buyerId: resolved.buyerId,
      brandOwnerUserId: resolved.brandOwnerUserId,
      bodyText: `Brand requested ${dto.requestedExtraDays} extra day(s) for ${dto.targetType.toLowerCase()}.`,
      metadata: {
        eventType: 'CUSTOM_ORDER_EXTENSION_REQUESTED',
        requestId,
        targetType: dto.targetType,
        requestedExtraDays: dto.requestedExtraDays,
        reason: dto.reason.trim(),
      },
      origin: 'BRAND',
    });

    return {
      ...result,
      messageThreadEventId: message.id,
      extensionRequestId: requestId,
    };
  }

  async respondToCustomOrderExtensionForBuyer(
    actorId: string,
    customOrderId: string,
    requestId: string,
    dto: RespondCustomOrderExtensionDto,
  ) {
    const resolved = await this.resolveCustomOrderContext(
      customOrderId,
      actorId,
      'BUYER',
    );

    const result = await this.customOrdersService.respondToExtension(
      actorId,
      customOrderId,
      requestId,
      dto as RespondToCustomOrderExtensionDto,
    );

    const responseLabel =
      dto.response === 'COUNTERED'
        ? `countered with ${dto.counterDays} day(s)`
        : dto.response.toLowerCase();

    const message = await this.createActionMessageForContext({
      contextType: MessageContextType.CUSTOM_ORDER,
      contextId: customOrderId,
      actorId,
      actorRole: MessageParticipantRole.BUYER,
      threadStatus: this.policy.resolveThreadStatusForCustomOrder(
        resolved.status,
      ),
      brandId: resolved.brandId,
      buyerId: resolved.buyerId,
      brandOwnerUserId: resolved.brandOwnerUserId,
      bodyText: `Buyer ${responseLabel} the extension request.`,
      metadata: {
        eventType: 'CUSTOM_ORDER_EXTENSION_RESPONDED',
        requestId,
        response: dto.response,
        counterDays: dto.counterDays ?? null,
      },
      origin: 'BUYER',
    });

    return {
      ...result,
      messageThreadEventId: message.id,
    };
  }

  async openCustomOrderDisputeForBuyer(
    actorId: string,
    customOrderId: string,
    dto: OpenCustomOrderDisputeDto,
  ) {
    const resolved = await this.resolveCustomOrderContext(
      customOrderId,
      actorId,
      'BUYER',
    );

    const result = await this.customOrdersService.reportIssue(
      actorId,
      customOrderId,
      dto as ReportCustomOrderIssueDto,
    );

    const message = await this.createActionMessageForContext({
      contextType: MessageContextType.CUSTOM_ORDER,
      contextId: customOrderId,
      actorId,
      actorRole: MessageParticipantRole.BUYER,
      threadStatus: this.policy.resolveThreadStatusForCustomOrder(
        resolved.status,
      ),
      brandId: resolved.brandId,
      buyerId: resolved.buyerId,
      brandOwnerUserId: resolved.brandOwnerUserId,
      bodyText: `Buyer opened a dispute (${dto.issueType.replaceAll('_', ' ').toLowerCase()}).`,
      metadata: {
        eventType: 'CUSTOM_ORDER_DISPUTE_OPENED',
        issueType: dto.issueType,
        description: dto.description.trim(),
      },
      origin: 'BUYER',
    });

    return {
      ...result,
      messageThreadEventId: message.id,
    };
  }

  async openCustomOrderDisputeForBrand(
    actorId: string,
    brandId: string,
    customOrderId: string,
    dto: OpenCustomOrderDisputeDto,
  ) {
    await this.assertCustomOrderMessageBrandReply(
      actorId,
      brandId,
      customOrderId,
    );
    const resolved = await this.resolveCustomOrderContext(
      customOrderId,
      actorId,
      'BRAND_OWNER',
      brandId,
    );

    const dispute = await this.prisma.$transaction(async tx => {
      const locked = await lockOrderCaseParticipants(tx, 'CUSTOM_ORDER', customOrderId, actorId, 'participant');
      if (!locked || locked.brandId !== resolved.brandId || locked.buyerId !== resolved.buyerId ||
          locked.brand.ownerId !== resolved.brandOwnerUserId) {
        throw new ForbiddenException('Not allowed to report this order');
      }
      await assertBrandPermissionInTransaction(tx, actorId, locked.brandId, BRAND_PERMISSIONS.MESSAGES_REPLY);
      return tx.dispute.create({
      data: {
        id: randomUUID(),
        type: DisputeType.ORDER,
        reporter: { connect: { id: actorId } },
        targetType: 'CUSTOM_ORDER',
        targetId: customOrderId,
        description: dto.description.trim(),
        status: AdminDisputeStatus.OPEN,
      },
      select: { id: true },
      });
    });

    const message = await this.createActionMessageForContext({
      contextType: MessageContextType.CUSTOM_ORDER,
      contextId: customOrderId,
      actorId,
      actorRole: MessageParticipantRole.BRAND_OWNER,
      threadStatus: this.policy.resolveThreadStatusForCustomOrder(
        resolved.status,
      ),
      brandId: resolved.brandId,
      buyerId: resolved.buyerId,
      brandOwnerUserId: resolved.brandOwnerUserId,
      bodyText: `Brand opened a dispute (${dto.issueType.replaceAll('_', ' ').toLowerCase()}).`,
      metadata: {
        eventType: 'CUSTOM_ORDER_DISPUTE_OPENED',
        disputeId: dispute.id,
        issueType: dto.issueType,
        description: dto.description.trim(),
      },
      origin: 'BRAND',
    });

    return {
      statusCode: 201,
      message: 'Custom order dispute opened and posted to thread',
      disputeId: dispute.id,
      messageId: message.id,
    };
  }

  async markThreadReadForContext(
    actorId: string,
    contextType: MessageContextType,
    contextId: string,
    role: 'BUYER' | 'BRAND_OWNER',
    dto: MarkThreadReadDto,
    brandId?: string,
  ) {
    if (contextType === MessageContextType.CUSTOM_ORDER) {
      if (role === 'BRAND_OWNER') {
        await this.assertCustomOrderMessageBrandRead(
          actorId,
          brandId,
          contextId,
        );
      }
      await this.resolveCustomOrderContext(contextId, actorId, role, brandId);
    } else {
      if (role === 'BRAND_OWNER') {
        await this.assertOrderMessageBrandRead(actorId, brandId, contextId);
      }
      await this.resolveStandardOrderContext(contextId, actorId, role, brandId);
    }

    const thread = await this.getThreadByContext(contextType, contextId);
    if (!thread) {
      return { success: true, threadId: null };
    }

    return this.advanceThreadRead(actorId, thread.id, dto, role);
  }

  async updateThreadPreferencesForContext(
    actorId: string,
    contextType: MessageContextType,
    contextId: string,
    role: 'BUYER' | 'BRAND_OWNER',
    dto: UpdateThreadPreferencesDto,
    brandId?: string,
  ) {
    if (contextType === MessageContextType.CUSTOM_ORDER) {
      if (role === 'BRAND_OWNER') {
        await this.assertCustomOrderMessageBrandRead(
          actorId,
          brandId,
          contextId,
        );
      }
      await this.resolveCustomOrderContext(contextId, actorId, role, brandId);
    } else {
      if (role === 'BRAND_OWNER') {
        await this.assertOrderMessageBrandRead(actorId, brandId, contextId);
      }
      await this.resolveStandardOrderContext(contextId, actorId, role, brandId);
    }

    const thread = await this.getThreadByContext(contextType, contextId);
    if (!thread) {
      return { success: true, threadId: null };
    }

    const participants = await this.prisma.messageThreadParticipant.findMany({
      where: { threadId: thread.id },
      select: { userId: true },
    });
    const participantIds = participants.map((entry) => entry.userId);

    const nextMutedUntil = dto.unmute
      ? null
      : dto.muteForHours
        ? new Date(Date.now() + dto.muteForHours * 60 * 60 * 1000)
        : undefined;
    const nextArchivedAt =
      dto.archived === undefined ? undefined : dto.archived ? new Date() : null;

    const upToMessage = dto.markRead
      ? await this.prisma.message.findFirst({
          where: { threadId: thread.id },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          select: { id: true, createdAt: true },
        })
      : null;

    const participant = await this.prisma.messageThreadParticipant.upsert({
      where: { threadId_userId: { threadId: thread.id, userId: actorId } },
      update: {
        role,
        ...(nextMutedUntil !== undefined ? { mutedUntil: nextMutedUntil } : {}),
        ...(nextArchivedAt !== undefined ? { archivedAt: nextArchivedAt } : {}),
        ...(upToMessage
          ? {
              lastReadMessageId: upToMessage.id,
              lastReadAt: upToMessage.createdAt,
            }
          : {}),
      },
      create: {
        threadId: thread.id,
        userId: actorId,
        role,
        mutedUntil: nextMutedUntil ?? null,
        archivedAt: nextArchivedAt ?? null,
        lastReadMessageId: upToMessage?.id ?? null,
        lastReadAt: upToMessage?.createdAt ?? new Date(),
      },
      select: {
        mutedUntil: true,
        archivedAt: true,
        lastReadMessageId: true,
      },
    });

    this.sideEffects.emitThreadInvalidation(thread, participantIds);
    if (upToMessage) {
      await this.query.markMessagesRead(thread.id, actorId, upToMessage.id);
      this.sideEffects.emitMessageRead(
        thread as any,
        actorId,
        upToMessage.id,
        participantIds,
      );
    }

    return {
      success: true,
      threadId: thread.id,
      mutedUntil: participant.mutedUntil,
      archivedAt: participant.archivedAt,
      lastReadMessageId: participant.lastReadMessageId,
    };
  }

  async getSummaryForContext(
    actorId: string,
    contextType: MessageContextType,
    contextId: string,
    role: 'BUYER' | 'BRAND_OWNER',
    queryDto: QueryThreadSummaryDto,
    brandId?: string,
  ) {
    if (contextType === MessageContextType.CUSTOM_ORDER) {
      if (role === 'BRAND_OWNER') {
        await this.assertCustomOrderMessageBrandRead(
          actorId,
          brandId,
          contextId,
        );
      }
      await this.resolveCustomOrderContext(contextId, actorId, role, brandId);
    } else {
      if (role === 'BRAND_OWNER') {
        await this.assertOrderMessageBrandRead(actorId, brandId, contextId);
      }
      await this.resolveStandardOrderContext(contextId, actorId, role, brandId);
    }

    const thread = await this.getThreadByContext(contextType, contextId);
    if (!thread) return null;

    return this.query.getSummaryForActor(
      thread.id,
      actorId,
      queryDto.includeUnreadCount === 'true',
    );
  }

  async getBulkSummariesForCustomOrdersBuyer(
    actorId: string,
    queryDto: BulkQueryThreadSummaryDto,
  ) {
    const contextIds = this.normalizeContextIds(queryDto.contextIds);
    const allowed = await this.prisma.customOrder.findMany({
      where: {
        id: { in: contextIds },
        buyerId: actorId,
      },
      select: { id: true },
    });

    return this.getBulkSummariesForContext(
      actorId,
      MessageContextType.CUSTOM_ORDER,
      contextIds,
      allowed.map((entry) => entry.id),
      queryDto.includeUnreadCount === 'true',
    );
  }

  async getBulkSummariesForCustomOrdersBrand(
    actorId: string,
    brandId: string,
    queryDto: BulkQueryThreadSummaryDto,
  ) {
    const contextIds = this.normalizeContextIds(queryDto.contextIds);
    await this.assertBrandMessagesRead(actorId, brandId);
    const brand = await this.prisma.brand.findFirst({
      where: { OR: [{ id: brandId }, { ownerId: brandId }] },
      select: { id: true },
    });
    if (!brand) {
      throw new NotFoundException('Brand not found');
    }
    const allowed = await this.prisma.customOrder.findMany({
      where: {
        id: { in: contextIds },
        brandId: brand.id,
      },
      select: { id: true },
    });

    return this.getBulkSummariesForContext(
      actorId,
      MessageContextType.CUSTOM_ORDER,
      contextIds,
      allowed.map((entry) => entry.id),
      queryDto.includeUnreadCount === 'true',
    );
  }

  async getBulkSummariesForOrdersBuyer(
    actorId: string,
    queryDto: BulkQueryThreadSummaryDto,
  ) {
    const contextIds = this.normalizeContextIds(queryDto.contextIds);
    const allowed = await this.prisma.order.findMany({
      where: {
        id: { in: contextIds },
        buyerId: actorId,
      },
      select: { id: true },
    });

    return this.getBulkSummariesForContext(
      actorId,
      MessageContextType.STANDARD_ORDER,
      contextIds,
      allowed.map((entry) => entry.id),
      queryDto.includeUnreadCount === 'true',
    );
  }

  async getBulkSummariesForOrdersBrand(
    actorId: string,
    brandId: string,
    queryDto: BulkQueryThreadSummaryDto,
  ) {
    const contextIds = this.normalizeContextIds(queryDto.contextIds);
    await this.assertBrandMessagesRead(actorId, brandId);
    const brand = await this.prisma.brand.findFirst({
      where: { OR: [{ id: brandId }, { ownerId: brandId }] },
      select: { id: true },
    });
    if (!brand) {
      throw new NotFoundException('Brand not found');
    }
    const allowed = await this.prisma.order.findMany({
      where: {
        id: { in: contextIds },
        brandId: brand.id,
      },
      select: { id: true },
    });

    return this.getBulkSummariesForContext(
      actorId,
      MessageContextType.STANDARD_ORDER,
      contextIds,
      allowed.map((entry) => entry.id),
      queryDto.includeUnreadCount === 'true',
    );
  }

  async getAdminInbox(queryDto: QueryInboxDto) {
    const limit = Math.min(Math.max(queryDto.limit ?? 20, 1), 100);
    const filter = queryDto.filter ?? 'all';
    const contextTypeFilter = queryDto.contextType ?? 'all';
    const q = String(queryDto.q ?? '').trim();
    const cursorDate = queryDto.cursorLastMessageAt
      ? new Date(queryDto.cursorLastMessageAt)
      : null;

    const threadWhere: Prisma.MessageThreadWhereInput = {
      ...(contextTypeFilter !== 'all'
        ? { contextType: contextTypeFilter as MessageContextType }
        : {}),
      ...(filter === 'archived'
        ? { status: MessageThreadStatus.ARCHIVED }
        : {}),
      ...(q
        ? {
            OR: [
              {
                lastMessagePreview: {
                  contains: q,
                  mode: 'insensitive' as const,
                },
              },
              {
                participants: {
                  some: {
                    user: {
                      OR: [
                        {
                          username: {
                            contains: q,
                            mode: 'insensitive' as const,
                          },
                        },
                        {
                          userProfile: {
                            is: {
                              OR: [
                                {
                                  firstName: {
                                    contains: q,
                                    mode: 'insensitive' as const,
                                  },
                                },
                                {
                                  lastName: {
                                    contains: q,
                                    mode: 'insensitive' as const,
                                  },
                                },
                              ],
                            },
                          },
                        },
                      ],
                    },
                  },
                },
              },
            ],
          }
        : {}),
      ...(cursorDate
        ? {
            OR: [
              { lastMessageAt: { lt: cursorDate } },
              {
                AND: [
                  { lastMessageAt: cursorDate },
                  { id: { lt: queryDto.cursorThreadId ?? '' } },
                ],
              },
            ],
          }
        : {}),
    };

    const threads = await this.prisma.messageThread.findMany({
      where: threadWhere,
      orderBy: [{ lastMessageAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      include: {
        participants: {
          select: {
            userId: true,
            role: true,
            user: {
              select: MESSAGE_USER_DISPLAY_SELECT,
            },
          },
        },
      },
    });

    const hasNextPage = threads.length > limit;
    const sliced = hasNextPage ? threads.slice(0, -1) : threads;

    const items = sliced.map((thread) => {
      const isInquiry =
        thread.contextType === MessageContextType.CUSTOM_ORDER &&
        !thread.customOrderId &&
        !thread.orderId &&
        String(
          (thread.subjectSnapshotJson as any)?.type || '',
        ).toUpperCase() === 'CUSTOM_FIT_INQUIRY';

      return {
        threadId: thread.id,
        contextType: isInquiry ? 'INQUIRY' : thread.contextType,
        orderId: thread.orderId,
        customOrderId: thread.customOrderId,
        status: thread.status,
        title: isInquiry
          ? `Inquiry #${String(
              (thread.subjectSnapshotJson as any)?.inquiryId || thread.id,
            )
              .slice(0, 8)
              .toUpperCase()}`
          : thread.contextType === MessageContextType.STANDARD_ORDER
            ? `Order #${String(thread.orderId || thread.id)
                .slice(0, 8)
                .toUpperCase()}`
            : `Custom #${String(thread.customOrderId || thread.id)
                .slice(0, 8)
                .toUpperCase()}`,
        subtitle: thread.lastMessagePreview || 'No messages yet',
        participants: thread.participants.map((p) => ({
          ...this.mapUserDisplay(p.user, p.role),
          role: p.role,
        })),
        lastMessageAt: thread.lastMessageAt,
        createdAt: thread.createdAt,
      };
    });

    const endCursor =
      items.length > 0
        ? {
            cursorLastMessageAt:
              items[items.length - 1].lastMessageAt ||
              items[items.length - 1].createdAt,
            cursorThreadId: items[items.length - 1].threadId,
          }
        : null;

    return { items, hasNextPage, endCursor };
  }

  async getAdminThread(actorId: string, threadId: string) {
    return this.getThreadOrThrow(threadId);
  }

  async getAdminThreadMessages(
    actorId: string,
    threadId: string,
    queryDto: QueryMessagesDto,
  ) {
    await this.getThreadOrThrow(threadId);
    return this.query.getMessages(threadId, queryDto, {
      includeModerated: true,
    });
  }

  async getAdminMessagesForContext(
    contextType: MessageContextType,
    contextId: string,
    queryDto: QueryMessagesDto,
  ) {
    const thread = await this.getThreadByContext(contextType, contextId);
    if (!thread) {
      return { items: [], hasNextPage: false, endCursor: null, thread: null };
    }

    return {
      ...(await this.query.getMessages(thread.id, queryDto, {
        includeModerated: true,
      })),
      thread,
    };
  }

  async hideMessage(
    actorId: string,
    messageId: string,
    reason?: string,
    req?: Request,
  ) {
    const before = await this.prisma.message.findUnique({
      where: { id: messageId },
      select: {
        id: true,
        visibilityState: true,
        bodyText: true,
        threadId: true,
      },
    });
    if (!before) {
      throw new NotFoundException('Message not found');
    }

    const message = await this.prisma.message.update({
      where: { id: messageId },
      data: {
        visibilityState: 'HIDDEN',
        moderatedById: actorId,
        moderatedAt: new Date(),
        moderationReason: reason ?? null,
      },
      include: { thread: true },
    });

    await this.adminAudit.log(
      {
        actorUserId: actorId,
        action: 'ADMIN_MESSAGING_MESSAGE_HIDE' as AdminAuditAction,
        targetType: 'MESSAGE',
        targetId: message.id,
        metadata: {
          reason: reason ?? null,
          threadId: message.threadId,
          contextType: message.thread.contextType,
          orderId: message.thread.orderId,
          customOrderId: message.thread.customOrderId,
        },
        previousState: {
          visibilityState: before.visibilityState,
          bodyText: before.bodyText,
        },
        newState: {
          visibilityState: message.visibilityState,
          bodyText: message.bodyText,
        },
      },
      req,
    );

    await this.notifyModeration(message.thread, message.id, actorId, reason);
    return { success: true, messageId: message.id };
  }

  async redactMessage(
    actorId: string,
    messageId: string,
    reason?: string,
    req?: Request,
  ) {
    const before = await this.prisma.message.findUnique({
      where: { id: messageId },
      select: {
        id: true,
        visibilityState: true,
        bodyText: true,
        threadId: true,
      },
    });
    if (!before) {
      throw new NotFoundException('Message not found');
    }

    const message = await this.prisma.message.update({
      where: { id: messageId },
      data: {
        visibilityState: 'REDACTED',
        bodyText: null,
        moderatedById: actorId,
        moderatedAt: new Date(),
        moderationReason: reason ?? null,
      },
      include: { thread: true },
    });

    await this.adminAudit.log(
      {
        actorUserId: actorId,
        action: 'ADMIN_MESSAGING_MESSAGE_REDACT' as AdminAuditAction,
        targetType: 'MESSAGE',
        targetId: message.id,
        metadata: {
          reason: reason ?? null,
          threadId: message.threadId,
          contextType: message.thread.contextType,
          orderId: message.thread.orderId,
          customOrderId: message.thread.customOrderId,
        },
        previousState: {
          visibilityState: before.visibilityState,
          bodyText: before.bodyText,
        },
        newState: {
          visibilityState: message.visibilityState,
          bodyText: message.bodyText,
        },
      },
      req,
    );

    await this.notifyModeration(message.thread, message.id, actorId, reason);
    return { success: true, messageId: message.id };
  }

  async reopenThread(actorId: string, threadId: string, req?: Request) {
    const { before, thread, reopenMessage, recipients } = await withMessagingTransaction(this.prisma, async (tx) => {
      const locked = await lockMessageThread(tx, threadId);
      const before = { id: locked.id, status: locked.status, readOnlyAt: locked.readOnlyAt, archivedAt: locked.archivedAt };
      const thread = await tx.messageThread.update({
        where: { id: threadId },
        data: { status: MessageThreadStatus.OPEN, readOnlyAt: null },
        include: { participants: true },
      });

      const reopenMessage = await tx.message.create({
        data: {
          threadId: thread.id,
          senderUserId: null,
          senderRole: MessageParticipantRole.SYSTEM,
          kind: MessageKind.SYSTEM,
          createdAt: await nextMessageTimestamp(tx, thread.lastMessageAt),
          bodyText: 'Thread reopened by admin',
          metadataJson: {
            action: 'THREAD_REOPENED',
            adminId: actorId,
          } as Prisma.InputJsonValue,
        },
      });

      await tx.messageThread.update({
        where: { id: thread.id },
        data: {
          lastMessageId: reopenMessage.id,
          lastMessageAt: reopenMessage.createdAt,
          lastVisibleMessageAt: reopenMessage.createdAt,
          lastMessagePreview: reopenMessage.bodyText?.slice(0, 200) ?? null,
          lastSenderUserId: null,
        },
      });

      const recipients = thread.participants.map((p) => ({
        userId: p.userId,
        role: p.role,
      }));
      if (recipients.length) {
        await tx.messageNotificationOutbox.createMany({
          data: recipients.map((recipient) => ({
            threadId: thread.id,
            messageId: reopenMessage.id,
            recipientId: recipient.userId,
            notificationType: NotificationType.MESSAGE_THREAD_REOPENED,
            payloadJson: this.buildMessageNotificationPayload({
              thread,
              messageId: reopenMessage.id,
              recipientRole: recipient.role,
              actorUserId: actorId,
              actionType: 'THREAD_REOPENED',
            }),
          })),
        });
      }

      return { before, thread, reopenMessage, recipients };
    });

    this.sideEffects.emitThreadInvalidation(
      thread,
      recipients.map((recipient) => recipient.userId),
    );

    await this.adminAudit.log(
      {
        actorUserId: actorId,
        action: 'ADMIN_MESSAGING_THREAD_REOPEN' as AdminAuditAction,
        targetType: 'MESSAGE_THREAD',
        targetId: thread.id,
        metadata: {
          contextType: thread.contextType,
          orderId: thread.orderId,
          customOrderId: thread.customOrderId,
        },
        previousState: {
          status: before.status,
          readOnlyAt: before.readOnlyAt,
          archivedAt: before.archivedAt,
        },
        newState: {
          status: thread.status,
          readOnlyAt: thread.readOnlyAt,
          archivedAt: thread.archivedAt,
        },
      },
      req,
    );

    return { success: true, threadId: thread.id };
  }

  async addSystemMessage(
    actorId: string,
    threadId: string,
    dto: AdminSystemMessageDto,
    req?: Request,
  ) {
    const { thread, message } = await withMessagingTransaction(this.prisma, async (tx) => {
      const thread = await lockMessageThread(tx, threadId);
      const message = await tx.message.create({
        data: {
          threadId: thread.id,
          senderUserId: null,
          senderRole: MessageParticipantRole.SYSTEM,
          kind: MessageKind.SYSTEM,
          createdAt: await nextMessageTimestamp(tx, thread.lastMessageAt),
          bodyText: dto.bodyText.trim(),
          metadataJson: {
            source: 'ADMIN',
            adminId: actorId,
          } as Prisma.InputJsonValue,
        },
      });

      await tx.messageThread.update({
        where: { id: thread.id },
        data: {
          lastMessageId: message.id,
          lastMessageAt: message.createdAt,
          lastVisibleMessageAt: message.createdAt,
          lastMessagePreview: dto.bodyText.trim().slice(0, 200),
          lastSenderUserId: null,
        },
      });

      return { thread, message };
    });

    const participants = await this.prisma.messageThreadParticipant.findMany({
      where: { threadId: thread.id },
      select: { userId: true },
    });
    this.sideEffects.emitMessageCreated(
      thread,
      participants.map((p) => p.userId),
      {
        id: message.id,
        senderRole: message.senderRole,
        createdAt: message.createdAt,
      },
    );
    void this.markDeliveredToConnectedRecipients(
      thread,
      message,
      participants.map((p) => p.userId),
    ).catch(() => undefined);

    await this.adminAudit.log(
      {
        actorUserId: actorId,
        action: 'ADMIN_MESSAGING_SYSTEM_MESSAGE' as AdminAuditAction,
        targetType: 'MESSAGE_THREAD',
        targetId: thread.id,
        metadata: {
          messageId: message.id,
          bodyText: dto.bodyText.trim(),
          contextType: thread.contextType,
          orderId: thread.orderId,
          customOrderId: thread.customOrderId,
        },
      },
      req,
    );

    return { success: true, messageId: message.id };
  }

  async publishCustomOrderProgressUpdateMessage(params: {
    actorId: string;
    brandId: string;
    customOrderId: string;
    stage: string;
    note?: string | null;
  }) {
    const resolved = await this.resolveCustomOrderContext(
      params.customOrderId,
      params.actorId,
      'BRAND_OWNER',
      params.brandId,
    );

    const stageLabel = String(params.stage ?? '')
      .trim()
      .replace(/[_-]+/g, ' ')
      .replace(/\s+/g, ' ')
      .toLowerCase()
      .replace(/\b\w/g, (character) => character.toUpperCase());
    const trimmedNote = params.note?.trim() || '';
    const bodyText = trimmedNote
      ? `Production update: ${stageLabel}. ${trimmedNote}`
      : `Production update: ${stageLabel}.`;

    const message = await this.createActionMessageForContext({
      contextType: MessageContextType.CUSTOM_ORDER,
      contextId: params.customOrderId,
      actorId: params.actorId,
      actorRole: MessageParticipantRole.BRAND_OWNER,
      threadStatus: this.policy.resolveThreadStatusForCustomOrder(
        resolved.status,
      ),
      brandId: resolved.brandId,
      buyerId: resolved.buyerId,
      brandOwnerUserId: resolved.brandOwnerUserId,
      bodyText,
      metadata: {
        eventType: 'CUSTOM_ORDER_PROGRESS_NOTE_PUBLISHED',
        stage: params.stage,
        note: trimmedNote || null,
      },
      origin: 'BRAND',
    });

    return { success: true, messageId: message.id };
  }

  private async sendMessageInContext(params: {
    contextType: MessageContextType;
    contextId: string;
    actorId: string;
    actorRole: 'BUYER' | 'BRAND_OWNER';
    threadStatus: MessageThreadStatus;
    brandId: string;
    buyerId: string | null;
    brandOwnerUserId: string;
    dto: SendMessageDto;
    idempotencyKey?: string;
  }) {
    if (!params.idempotencyKey || !params.idempotencyKey.trim()) {
      throw new BadRequestException('Idempotency-Key header is required');
    }

    const bodyText = (params.dto.bodyText ?? '').trim();
    const attachments = await this.attachments.resolveValidatedAttachments(
      params.actorId,
      params.dto.attachmentFileIds,
    );
    if (!bodyText && attachments.length === 0) {
      throw new BadRequestException(
        'bodyText is required when no attachments are provided',
      );
    }

    this.policy.assertCanSend(params.threadStatus);

    const result = await withMessagingTransaction(this.prisma, async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'wiez-message-sender-' + params.actorId}, 0))`;
      const effectiveStatus = await this.resolveCurrentThreadStatusInTx(
        tx,
        params.contextType,
        params.contextId,
      );
      this.policy.assertCanSend(effectiveStatus);

      let thread = await this.getOrCreateThreadInTx(
        tx,
        params.contextType,
        params.contextId,
        params.brandId,
        params.buyerId,
        params.brandOwnerUserId,
        effectiveStatus,
      );

      thread = await lockMessageThread(tx, thread.id);
      if (thread.status !== MessageThreadStatus.OPEN) {
        throw new ForbiddenException('Thread is read-only');
      }

      const existing = await tx.message.findFirst({
        where: {
          threadId: thread.id,
          senderUserId: params.actorId,
          clientMessageId: params.dto.clientMessageId,
        },
        include: {
          attachments: {
            include: {
              file: {
                select: {
                  id: true,
                  s3Url: true,
                  originalName: true,
                  mimeType: true,
                  size: true,
                },
              },
            },
          },
          sender: {
            select: MESSAGE_USER_DISPLAY_SELECT,
          },
        },
      });
      if (existing) {
        return {
          thread,
          message: {
            ...existing,
            sender: this.mapUserDisplay(existing.sender, existing.senderRole),
            deliveryStatus: 'SENT' as const,
          },
          replay: true,
        };
      }

      const now = Date.now();
      const perUserWindowStart = new Date(now - 60 * 1000);
      const perThreadWindowStart = new Date(now - 30 * 1000);

      const [perUserBurstCount, perThreadBurstCount] = await Promise.all([
        tx.message.count({
          where: {
            senderUserId: params.actorId,
            createdAt: { gte: perUserWindowStart },
          },
        }),
        tx.message.count({
          where: {
            threadId: thread.id,
            senderUserId: params.actorId,
            createdAt: { gte: perThreadWindowStart },
          },
        }),
      ]);

      if (perUserBurstCount >= 30) {
        throw new HttpException(
          'Too many messages sent in a short time window',
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }
      if (perThreadBurstCount >= 12) {
        throw new HttpException(
          'Too many messages sent to this thread in a short time window',
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }

      const message = await tx.message.create({
        data: {
          threadId: thread.id,
          contextType: params.contextType,
          orderId:
            params.contextType === MessageContextType.STANDARD_ORDER
              ? params.contextId
              : null,
          customOrderId:
            params.contextType === MessageContextType.CUSTOM_ORDER
              ? params.contextId
              : null,
          senderUserId: params.actorId,
          senderRole: params.actorRole,
          kind: MessageKind.USER,
          clientMessageId: params.dto.clientMessageId,
          createdAt: await nextMessageTimestamp(tx, thread.lastMessageAt),
          bodyText: bodyText || null,
          attachments: {
            create: attachments,
          },
        },
        include: {
          attachments: {
            include: {
              file: {
                select: {
                  id: true,
                  s3Url: true,
                  originalName: true,
                  mimeType: true,
                  size: true,
                },
              },
            },
          },
          sender: {
            select: MESSAGE_USER_DISPLAY_SELECT,
          },
        },
      });

      await tx.messageThread.update({
        where: { id: thread.id },
        data: {
          ...(thread.conversationType || thread.pairKey
            ? {}
            : { status: effectiveStatus }),
          lastMessageId: message.id,
          lastMessageAt: message.createdAt,
          lastVisibleMessageAt: message.createdAt,
          lastMessagePreview: bodyText
            ? bodyText.slice(0, 200)
            : '[Attachment]',
          lastSenderUserId: params.actorId,
        },
      });

      await advanceMessageReadState(tx, thread.id, params.actorId, params.actorRole, message);

      const recipients = [
        params.buyerId
          ? {
              id: params.buyerId,
              role: 'BUYER' as const,
            }
          : null,
        {
          id: params.brandOwnerUserId,
          role: 'BRAND_OWNER' as const,
        },
      ]
        .filter(
          (entry): entry is { id: string; role: 'BUYER' | 'BRAND_OWNER' } =>
            Boolean(entry),
        )
        .filter((entry) => entry.id !== params.actorId);

      if (recipients.length > 0) {
        await tx.messageNotificationOutbox.createMany({
          data: recipients.map((recipient) => ({
            threadId: thread.id,
            messageId: message.id,
            recipientId: recipient.id,
            notificationType: NotificationType.MESSAGE_RECEIVED,
            payloadJson: this.buildMessageNotificationPayload({
              thread,
              messageId: message.id,
              actorUserId: params.actorId,
              recipientRole: recipient.role,
              message: messageNotificationCopy(message.sender, params.actorRole),
            }),
          })),
        });
      }

      return {
        thread,
        message: {
          ...message,
          sender: this.mapUserDisplay(message.sender, message.senderRole),
          deliveryStatus: 'SENT' as const,
        },
        replay: false,
      };
    });

    const recipientIds = [params.buyerId, params.brandOwnerUserId].filter(
      (id): id is string => Boolean(id),
    );

    void this.sideEffects.dispatchMessageOutboxForMessage(result.message.id).catch((error) => {
      this.logger.warn(`Message outbox dispatch deferred messageId=${result.message.id}: ${String(error)}`);
    });
    if (!result.replay) {
      this.sideEffects.emitMessageCreated(result.thread, recipientIds, {
        id: result.message.id,
        senderRole: result.message.senderRole,
        createdAt: result.message.createdAt,
      });
      this.sideEffects.emitThreadInvalidation(result.thread, recipientIds);
      void this.markDeliveredToConnectedRecipients(
        result.thread,
        result.message,
        recipientIds,
      ).catch(() => undefined);
    }

    return {
      statusCode: result.replay ? 200 : 201,
      replay: result.replay,
      thread: result.thread,
      message: result.message,
    };
  }

  private async getOrCreateThreadForCustomOrder(
    context: {
      customOrderId: string;
      brandId: string;
      buyerId: string;
      brandOwnerUserId: string;
      status: CustomOrderStatus;
    },
    createWhenMissing: boolean,
  ) {
    const existing = await this.getThreadByContext(
      MessageContextType.CUSTOM_ORDER,
      context.customOrderId,
    );
    if (existing) {
      if (!existing.pairKey && !existing.conversationType) {
        return withMessagingTransaction(this.prisma, (tx) =>
          this.getOrCreateThreadInTx(
            tx,
            MessageContextType.CUSTOM_ORDER,
            context.customOrderId,
            context.brandId,
            context.buyerId,
            context.brandOwnerUserId,
            this.policy.resolveThreadStatusForCustomOrder(context.status),
          ),
        );
      }
      return existing;
    }
    if (!createWhenMissing) return existing;

    const status = this.policy.resolveThreadStatusForCustomOrder(
      context.status,
    );
    return withMessagingTransaction(this.prisma, (tx) =>
      this.getOrCreateThreadInTx(
        tx,
        MessageContextType.CUSTOM_ORDER,
        context.customOrderId,
        context.brandId,
        context.buyerId,
        context.brandOwnerUserId,
        status,
      ),
    );
  }

  private async getOrCreateThreadForOrder(
    context: {
      orderId: string;
      brandId: string;
      buyerId: string | null;
      brandOwnerUserId: string;
      status: OrderStatus;
    },
    createWhenMissing: boolean,
  ) {
    const existing = await this.getThreadByContext(
      MessageContextType.STANDARD_ORDER,
      context.orderId,
    );
    if (existing) {
      if (context.buyerId && !existing.pairKey && !existing.conversationType) {
        return withMessagingTransaction(this.prisma, (tx) =>
          this.getOrCreateThreadInTx(
            tx,
            MessageContextType.STANDARD_ORDER,
            context.orderId,
            context.brandId,
            context.buyerId,
            context.brandOwnerUserId,
            this.policy.resolveThreadStatusForOrder(context.status),
          ),
        );
      }
      return existing;
    }
    if (!createWhenMissing) return existing;

    const status = this.policy.resolveThreadStatusForOrder(context.status);
    return withMessagingTransaction(this.prisma, (tx) =>
      this.getOrCreateThreadInTx(
        tx,
        MessageContextType.STANDARD_ORDER,
        context.orderId,
        context.brandId,
        context.buyerId,
        context.brandOwnerUserId,
        status,
      ),
    );
  }

  private buildBuyerBrandPairKey(buyerId: string, brandId: string) {
    return `BUYER_BRAND:${buyerId}:${brandId}`;
  }

  private buildBrandBrandPairKey(firstBrandId: string, secondBrandId: string) {
    const [brandAId, brandBId] = [firstBrandId, secondBrandId].sort();
    return {
      brandAId,
      brandBId,
      pairKey: `BRAND_BRAND:${brandAId}:${brandBId}`,
    };
  }

  private async ensureThreadParticipantsInTx(
    tx: Prisma.TransactionClient,
    threadId: string,
    participants: Array<{ userId: string; role: MessageParticipantRole }>,
  ) {
    await tx.messageThreadParticipant.createMany({
      data: participants.map((participant) => ({
        threadId,
        userId: participant.userId,
        role: participant.role,
      })),
      skipDuplicates: true,
    });
  }

  private async linkContextToThreadInTx(
    tx: Prisma.TransactionClient,
    threadId: string,
    contextType: MessageContextType,
    contextId: string,
  ) {
    if (contextType === MessageContextType.CUSTOM_ORDER) {
      await tx.messageThreadOrderLink.upsert({
        where: { customOrderId: contextId },
        create: { threadId, customOrderId: contextId },
        update: { threadId },
      });
      return;
    }

    if (contextType === MessageContextType.STANDARD_ORDER) {
      await tx.messageThreadOrderLink.upsert({
        where: { orderId: contextId },
        create: { threadId, orderId: contextId },
        update: { threadId },
      });
    }
  }

  private async findThreadByContextInTx(
    tx: Prisma.TransactionClient,
    contextType: MessageContextType,
    contextId: string,
  ) {
    if (contextType === MessageContextType.CUSTOM_ORDER) {
      const link = await tx.messageThreadOrderLink.findUnique({
        where: { customOrderId: contextId },
        include: { thread: { include: { participants: true } } },
      });
      if (link?.thread) return link.thread;
    }

    if (contextType === MessageContextType.STANDARD_ORDER) {
      const link = await tx.messageThreadOrderLink.findUnique({
        where: { orderId: contextId },
        include: { thread: { include: { participants: true } } },
      });
      if (link?.thread) return link.thread;
    }

    return tx.messageThread.findFirst({
      where: this.policy.buildContextFilter(contextType, contextId),
      include: { participants: true },
    });
  }

  private async getOrCreateBuyerBrandThreadInTx(
    tx: Prisma.TransactionClient,
    params: {
      brandId: string;
      buyerId: string;
      brandOwnerUserId: string;
      contextType?: MessageContextType;
      subjectSnapshotJson?: Prisma.InputJsonValue;
    },
  ) {
    const pairKey = this.buildBuyerBrandPairKey(params.buyerId, params.brandId);
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'wiez-message-pair-' + pairKey}, 0))`;
    const existing = await tx.messageThread.findFirst({
      where: { pairKey },
      include: { participants: true },
    });

    if (existing) {
      await this.ensureThreadParticipantsInTx(tx, existing.id, [
        { userId: params.buyerId, role: MessageParticipantRole.BUYER },
        {
          userId: params.brandOwnerUserId,
          role: MessageParticipantRole.BRAND_OWNER,
        },
      ]);
      return tx.messageThread.findUniqueOrThrow({
        where: { id: existing.id },
        include: { participants: true },
      });
    }

    const legacyPair = await tx.messageThread.findFirst({
      where: {
        pairKey: null,
        brandId: params.brandId,
        buyerId: params.buyerId,
      },
      orderBy: [{ lastMessageAt: 'desc' }, { createdAt: 'desc' }],
      include: { participants: true },
    });

    if (legacyPair) {
      const updated = await tx.messageThread.update({
        where: { id: legacyPair.id },
        data: {
          contextType: params.contextType ?? legacyPair.contextType,
          conversationType: MessageConversationType.BUYER_BRAND,
          buyerUserId: params.buyerId,
          brandOwnerUserId: params.brandOwnerUserId,
          pairKey,
          status: MessageThreadStatus.OPEN,
          subjectSnapshotJson:
            legacyPair.subjectSnapshotJson ?? params.subjectSnapshotJson,
        },
        include: { participants: true },
      });
      await this.ensureThreadParticipantsInTx(tx, updated.id, [
        { userId: params.buyerId, role: MessageParticipantRole.BUYER },
        {
          userId: params.brandOwnerUserId,
          role: MessageParticipantRole.BRAND_OWNER,
        },
      ]);
      return updated;
    }

    return await tx.messageThread.create({
      data: {
        contextType: params.contextType ?? MessageContextType.DIRECT,
        conversationType: MessageConversationType.BUYER_BRAND,
        brandId: params.brandId,
        buyerId: params.buyerId,
        buyerUserId: params.buyerId,
        brandOwnerUserId: params.brandOwnerUserId,
        pairKey,
        status: MessageThreadStatus.OPEN,
        subjectSnapshotJson: params.subjectSnapshotJson,
        participants: {
          create: [
            { userId: params.buyerId, role: MessageParticipantRole.BUYER },
            {
              userId: params.brandOwnerUserId,
              role: MessageParticipantRole.BRAND_OWNER,
            },
          ],
        },
      },
      include: { participants: true },
    });
  }

  private async getOrCreateBrandBrandThreadInTx(
    tx: Prisma.TransactionClient,
    params: {
      actorBrandId: string;
      actorOwnerUserId: string;
      targetBrandId: string;
      targetOwnerUserId: string;
    },
  ) {
    const { brandAId, brandBId, pairKey } = this.buildBrandBrandPairKey(
      params.actorBrandId,
      params.targetBrandId,
    );

    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'wiez-message-pair-' + pairKey}, 0))`;

    const existing = await tx.messageThread.findFirst({
      where: { pairKey },
      include: { participants: true },
    });
    const participants = [
      {
        userId: params.actorOwnerUserId,
        role: MessageParticipantRole.BRAND_OWNER,
      },
      {
        userId: params.targetOwnerUserId,
        role: MessageParticipantRole.BRAND_OWNER,
      },
    ];

    if (existing) {
      await this.ensureThreadParticipantsInTx(tx, existing.id, participants);
      return tx.messageThread.findUniqueOrThrow({
        where: { id: existing.id },
        include: { participants: true },
      });
    }

    return await tx.messageThread.create({
      data: {
        contextType: MessageContextType.DIRECT,
        conversationType: MessageConversationType.BRAND_BRAND,
        brandAId,
        brandBId,
        brandId: params.targetBrandId,
        pairKey,
        status: MessageThreadStatus.OPEN,
        subjectSnapshotJson: {
          type: 'BRAND_BRAND_DIRECT',
        } as Prisma.InputJsonValue,
        participants: { create: participants },
      },
      include: { participants: true },
    });
  }

  private async getOrCreateThreadInTx(
    tx: Prisma.TransactionClient,
    contextType: MessageContextType,
    contextId: string,
    brandId: string,
    buyerId: string | null,
    brandOwnerUserId: string,
    status: MessageThreadStatus,
  ) {
    if (buyerId) {
      const thread = await this.getOrCreateBuyerBrandThreadInTx(tx, {
        brandId,
        buyerId,
        brandOwnerUserId,
        contextType: MessageContextType.DIRECT,
      });
      await this.linkContextToThreadInTx(tx, thread.id, contextType, contextId);
      return thread;
    }

    const existing = await this.findThreadByContextInTx(
      tx,
      contextType,
      contextId,
    );
    if (existing) {
      await this.linkContextToThreadInTx(
        tx,
        existing.id,
        contextType,
        contextId,
      );
      if (existing.status === status) {
        return existing;
      }

      if (existing.conversationType || existing.pairKey) {
        return existing;
      }

      return tx.messageThread.update({
        where: { id: existing.id },
        data: {
          status,
          readOnlyAt:
            status === MessageThreadStatus.OPEN
              ? null
              : (existing.readOnlyAt ?? new Date()),
        },
        include: { participants: true },
      });
    }

    return tx.messageThread.create({
      data: {
        contextType,
        ...(contextType === MessageContextType.CUSTOM_ORDER
          ? { customOrderId: contextId }
          : { orderId: contextId }),
        brandId,
        buyerId,
        status,
        participants: {
          create: [
            ...(buyerId
              ? [{ userId: buyerId, role: MessageParticipantRole.BUYER }]
              : []),
            {
              userId: brandOwnerUserId,
              role: MessageParticipantRole.BRAND_OWNER,
            },
          ],
        },
      },
      include: { participants: true },
    });
  }

  private async getThreadByContext(
    contextType: MessageContextType,
    contextId: string,
  ) {
    const thread = await withMessagingTransaction(this.prisma, (tx) =>
      this.findThreadByContextInTx(tx, contextType, contextId),
    );
    if (!thread) {
      return null;
    }

    return this.syncThreadStatusIfNeeded(thread);
  }

  private normalizeContextIds(contextIds: string[]) {
    const ids = Array.from(new Set((contextIds ?? []).filter(Boolean)));
    if (ids.length === 0) {
      throw new BadRequestException('contextIds must contain at least one id');
    }
    if (ids.length > 100) {
      throw new BadRequestException('contextIds cannot exceed 100 ids');
    }
    return ids;
  }

  private matchesBrandScope(
    providedBrandId: string,
    actualBrandId: string,
    ownerUserId?: string | null,
  ) {
    return (
      providedBrandId === actualBrandId ||
      (ownerUserId != null && providedBrandId === ownerUserId)
    );
  }

  private async assertBrandMessagesRead(
    actorId: string,
    brandId?: string,
  ): Promise<void> {
    if (!brandId) {
      throw new ForbiddenException('Not allowed to access this thread');
    }
    await this.access.assertBrandRead(actorId, brandId);
  }

  private async assertBrandMessagesReply(
    actorId: string,
    brandId?: string,
  ): Promise<void> {
    if (!brandId) {
      throw new ForbiddenException('Not allowed to access this thread');
    }
    await this.access.assertBrandReply(actorId, brandId);
  }

  private async assertCustomOrderMessageBrandRead(
    actorId: string,
    brandId: string | undefined,
    customOrderId: string,
  ): Promise<void> {
    await this.assertBrandMessagesRead(actorId, brandId);
    await this.assertCustomOrderBelongsToBrand(customOrderId, brandId);
  }

  private async assertCustomOrderMessageBrandReply(
    actorId: string,
    brandId: string | undefined,
    customOrderId: string,
  ): Promise<void> {
    await this.assertBrandMessagesReply(actorId, brandId);
    await this.assertCustomOrderBelongsToBrand(customOrderId, brandId);
  }

  private async assertOrderMessageBrandRead(
    actorId: string,
    brandId: string | undefined,
    orderId: string,
  ): Promise<void> {
    await this.assertBrandMessagesRead(actorId, brandId);
    await this.assertOrderBelongsToBrand(orderId, brandId);
  }

  private async assertOrderMessageBrandReply(
    actorId: string,
    brandId: string | undefined,
    orderId: string,
  ): Promise<void> {
    await this.assertBrandMessagesReply(actorId, brandId);
    await this.assertOrderBelongsToBrand(orderId, brandId);
  }

  private async assertCustomOrderBelongsToBrand(
    customOrderId: string,
    brandId?: string,
  ): Promise<void> {
    if (!brandId) {
      throw new ForbiddenException('Not allowed to access this thread');
    }
    const order = await this.prisma.customOrder.findUnique({
      where: { id: customOrderId },
      select: { brandId: true, brand: { select: { ownerId: true } } },
    });
    if (!order) {
      throw new NotFoundException('Custom order not found');
    }
    if (!this.matchesBrandScope(brandId, order.brandId, order.brand.ownerId)) {
      throw new ForbiddenException('Not allowed to access this thread');
    }
  }

  private async assertOrderBelongsToBrand(
    orderId: string,
    brandId?: string,
  ): Promise<void> {
    if (!brandId) {
      throw new ForbiddenException('Not allowed to access this thread');
    }
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      select: { brandId: true, brand: { select: { ownerId: true } } },
    });
    if (!order) {
      throw new NotFoundException('Order not found');
    }
    if (!this.matchesBrandScope(brandId, order.brandId, order.brand.ownerId)) {
      throw new ForbiddenException('Not allowed to access this thread');
    }
  }

  private async resolveThreadIdForCustomOrderBrandAccess(
    customOrderId: string,
    brandId: string,
  ): Promise<string> {
    await this.assertCustomOrderBelongsToBrand(customOrderId, brandId);
    const thread = await this.getThreadByContext(
      MessageContextType.CUSTOM_ORDER,
      customOrderId,
    );
    if (!thread) {
      throw new NotFoundException(
        'Message thread not found for this custom order',
      );
    }
    return thread.id;
  }

  private async resolveThreadIdForOrderBrandAccess(
    orderId: string,
    brandId: string,
  ): Promise<string> {
    await this.assertOrderBelongsToBrand(orderId, brandId);
    const thread = await this.getThreadByContext(
      MessageContextType.STANDARD_ORDER,
      orderId,
    );
    if (!thread) {
      throw new NotFoundException('Message thread not found for this order');
    }
    return thread.id;
  }

  private async getBulkSummariesForContext(
    actorId: string,
    contextType: MessageContextType,
    contextIds: string[],
    allowedContextIds: string[],
    includeUnreadCount: boolean,
  ) {
    const allowedSet = new Set(allowedContextIds);
    const forbiddenIds = contextIds.filter(
      (contextId) => !allowedSet.has(contextId),
    );
    if (forbiddenIds.length > 0) {
      throw new ForbiddenException(
        'Not allowed to access one or more requested threads',
      );
    }

    const links = await this.prisma.messageThreadOrderLink.findMany({
      where:
        contextType === MessageContextType.CUSTOM_ORDER
          ? { customOrderId: { in: contextIds } }
          : { orderId: { in: contextIds } },
      select: {
        threadId: true,
        customOrderId: true,
        orderId: true,
      },
    });

    const legacyThreads = await this.prisma.messageThread.findMany({
      where:
        contextType === MessageContextType.CUSTOM_ORDER
          ? { contextType, customOrderId: { in: contextIds } }
          : { contextType, orderId: { in: contextIds } },
      select: {
        id: true,
        customOrderId: true,
        orderId: true,
      },
    });

    const threads = [
      ...links.map((link) => ({
        id: link.threadId,
        customOrderId: link.customOrderId,
        orderId: link.orderId,
      })),
      ...legacyThreads,
    ];

    const summaryByThreadId = await this.query.getSummariesForActor(
      threads.map((thread) => thread.id),
      actorId,
      includeUnreadCount,
    );

    const threadByContextId = new Map<
      string,
      { id: string; customOrderId: string | null; orderId: string | null }
    >();
    for (const thread of threads) {
      const contextId =
        contextType === MessageContextType.CUSTOM_ORDER
          ? thread.customOrderId
          : thread.orderId;
      if (contextId) {
        threadByContextId.set(contextId, thread);
      }
    }

    return {
      items: contextIds.map((contextId) => {
        const thread = threadByContextId.get(contextId);
        return {
          contextId,
          summary: thread ? (summaryByThreadId[thread.id] ?? null) : null,
        };
      }),
    };
  }

  private async getThreadOrThrow(threadId: string) {
    const thread = await this.prisma.messageThread.findUnique({
      where: { id: threadId },
      include: { participants: true },
    });
    if (!thread) throw new NotFoundException('Thread not found');
    return thread;
  }

  private async resolveCustomOrderContext(
    customOrderId: string,
    actorId: string,
    role: 'BUYER' | 'BRAND_OWNER',
    brandId?: string,
  ) {
    const order = await this.prisma.customOrder.findUnique({
      where: { id: customOrderId },
      select: {
        id: true,
        status: true,
        brandId: true,
        buyerId: true,
        brand: { select: { ownerId: true } },
      },
    });
    if (!order) throw new NotFoundException('Custom order not found');

    if (role === 'BUYER') {
      if (order.buyerId !== actorId) {
        this.logger.warn(
          `[THREAD_ACCESS_DENIED] type=CUSTOM_ORDER role=BUYER actorId=${actorId} customOrderId=${customOrderId} expectedBuyerId=${order.buyerId}`,
        );
        throw new ForbiddenException('Not allowed to access this thread');
      }
    } else {
      if (
        brandId &&
        !this.matchesBrandScope(brandId, order.brandId, order.brand.ownerId)
      ) {
        this.logger.warn(
          `[THREAD_ACCESS_DENIED] type=CUSTOM_ORDER role=BRAND_OWNER actorId=${actorId} customOrderId=${customOrderId} providedBrandId=${brandId} expectedBrandId=${order.brandId} expectedOwnerId=${order.brand.ownerId}`,
        );
        throw new ForbiddenException('Not allowed to access this thread');
      }
    }

    return {
      customOrderId: order.id,
      status: order.status,
      brandId: order.brandId,
      buyerId: order.buyerId,
      brandOwnerUserId: order.brand.ownerId,
    };
  }

  private async resolveStandardOrderContext(
    orderId: string,
    actorId: string,
    role: 'BUYER' | 'BRAND_OWNER',
    brandId?: string,
  ) {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      select: {
        id: true,
        status: true,
        brandId: true,
        buyerId: true,
        brand: { select: { ownerId: true } },
      },
    });
    if (!order) throw new NotFoundException('Order not found');

    if (role === 'BUYER') {
      if (!order.buyerId || order.buyerId !== actorId) {
        this.logger.warn(
          `[THREAD_ACCESS_DENIED] type=STANDARD_ORDER role=BUYER actorId=${actorId} orderId=${orderId} expectedBuyerId=${order.buyerId ?? 'none'}`,
        );
        throw new ForbiddenException('Not allowed to access this thread');
      }
    } else {
      if (
        brandId &&
        !this.matchesBrandScope(brandId, order.brandId, order.brand.ownerId)
      ) {
        this.logger.warn(
          `[THREAD_ACCESS_DENIED] type=STANDARD_ORDER role=BRAND_OWNER actorId=${actorId} orderId=${orderId} providedBrandId=${brandId} expectedBrandId=${order.brandId} expectedOwnerId=${order.brand.ownerId}`,
        );
        throw new ForbiddenException('Not allowed to access this thread');
      }
    }

    return {
      orderId: order.id,
      status: order.status,
      brandId: order.brandId,
      buyerId: order.buyerId,
      brandOwnerUserId: order.brand.ownerId,
    };
  }

  private async resolveCurrentThreadStatusInTx(
    tx: Prisma.TransactionClient,
    contextType: MessageContextType,
    contextId: string,
  ) {
    if (contextType === MessageContextType.CUSTOM_ORDER) {
      const customOrder = await tx.customOrder.findUnique({
        where: { id: contextId },
        select: { status: true },
      });
      if (!customOrder) {
        throw new NotFoundException('Custom order not found');
      }

      return this.policy.resolveThreadStatusForCustomOrder(customOrder.status);
    }

    const order = await tx.order.findUnique({
      where: { id: contextId },
      select: { status: true },
    });
    if (!order) {
      throw new NotFoundException('Order not found');
    }

    return this.policy.resolveThreadStatusForOrder(order.status);
  }

  private async resolveCurrentThreadStatus(
    contextType: MessageContextType,
    contextId: string,
  ) {
    if (contextType === MessageContextType.CUSTOM_ORDER) {
      const customOrder = await this.prisma.customOrder.findUnique({
        where: { id: contextId },
        select: { status: true },
      });
      if (!customOrder) {
        throw new NotFoundException('Custom order not found');
      }

      return this.policy.resolveThreadStatusForCustomOrder(customOrder.status);
    }

    const order = await this.prisma.order.findUnique({
      where: { id: contextId },
      select: { status: true },
    });
    if (!order) {
      throw new NotFoundException('Order not found');
    }

    return this.policy.resolveThreadStatusForOrder(order.status);
  }

  private async syncThreadStatusIfNeeded<
    T extends {
      id: string;
      contextType: MessageContextType;
      orderId: string | null;
      customOrderId: string | null;
      pairKey?: string | null;
      conversationType?: MessageConversationType | null;
      status: MessageThreadStatus;
      readOnlyAt?: Date | null;
      participants: any[];
    },
  >(thread: T): Promise<T> {
    if (thread.status === MessageThreadStatus.ARCHIVED || thread.status === MessageThreadStatus.BLOCKED) return thread;
    if (thread.pairKey || thread.conversationType) {
      return thread;
    }

    const contextId =
      thread.contextType === MessageContextType.CUSTOM_ORDER
        ? thread.customOrderId
        : thread.orderId;

    if (!contextId) {
      return thread;
    }

    const nextStatus = await this.resolveCurrentThreadStatus(
      thread.contextType,
      contextId,
    );
    if (nextStatus === thread.status) {
      return thread;
    }

    return (await this.prisma.messageThread.update({
      where: { id: thread.id },
      data: {
        status: nextStatus,
        readOnlyAt:
          nextStatus === MessageThreadStatus.OPEN
            ? null
            : (thread.readOnlyAt ?? new Date()),
      },
      include: { participants: true },
    })) as unknown as T;
  }

  private async notifyModeration(
    thread: {
      id: string;
      contextType: MessageContextType;
      orderId: string | null;
      customOrderId: string | null;
      brandId: string | null;
    },
    messageId: string,
    adminId: string,
    reason?: string,
  ) {
    const participants = await this.prisma.messageThreadParticipant.findMany({
      where: { threadId: thread.id },
      select: { userId: true, role: true },
    });

    if (participants.length === 0) return;

    await this.prisma.messageNotificationOutbox.createMany({
      data: participants.map((p) => ({
        threadId: thread.id,
        messageId,
        recipientId: p.userId,
        notificationType: NotificationType.MESSAGE_MODERATED,
        payloadJson: {
          type: 'message',
          category: 'message',
          threadId: thread.id,
          conversationId: thread.id,
          messageId,
          reason: reason ?? null,
          contextType: thread.contextType,
          orderId: thread.orderId,
          customOrderId: thread.customOrderId,
          brandId: thread.brandId,
          customerId: null,
          moderatedBy: adminId,
          targetUrl: this.resolveThreadTargetUrl(
            thread.contextType,
            thread.orderId,
            thread.customOrderId,
            thread.brandId,
            p.role,
            thread.id,
            messageId,
          ),
        } as Prisma.InputJsonValue,
      })),
    });

    await this.sideEffects.dispatchMessageOutboxForMessage(messageId);
    this.sideEffects.emitThreadInvalidation(
      thread as any,
      participants.map((p) => p.userId),
    );
  }

  private async openStandardOrderDispute(
    actorId: string,
    context: {
      orderId: string;
      status: OrderStatus;
      brandId: string;
      buyerId: string | null;
      brandOwnerUserId: string;
    },
    description: string,
    actorRole: 'BUYER' | 'BRAND_OWNER',
    origin: 'BUYER' | 'BRAND',
    deliveryProblem?: 'NON_DELIVERY' | 'DAMAGE',
  ) {
    const deliveryReport = deliveryProblem !== undefined;
    if (deliveryReport && (origin !== 'BUYER' || !['NON_DELIVERY', 'DAMAGE'].includes(deliveryProblem))) {
      throw new BadRequestException('Invalid shopper delivery problem');
    }
    const detail = description.trim();
    if (deliveryReport && (detail.length < 10 || detail.length > 2000)) {
      throw new BadRequestException('Please describe the delivery problem in 10 to 2000 characters');
    }
    const persistedDescription = deliveryReport
      ? `${deliveryProblem === 'NON_DELIVERY' ? 'Non-delivery' : 'Damage'}: ${detail}`
      : detail;
    const dispute = await this.prisma.$transaction(async (tx) => {
      // Preserve escrow's order-row -> canonical dispute lock order, with
      // deletion's deterministic participant-account locks before case admission.
      const locked = await lockOrderCaseParticipants(tx, 'ORDER', context.orderId, actorId, 'participant');
      if (!locked || locked.brandId !== context.brandId || locked.buyerId !== context.buyerId ||
          locked.brand.ownerId !== context.brandOwnerUserId ||
          (origin === 'BUYER' && locked.buyerId !== actorId)) {
        throw new ForbiddenException('Not allowed to report this order');
      }
      if (origin === 'BRAND') {
        await assertBrandPermissionInTransaction(tx, actorId, locked.brandId, BRAND_PERMISSIONS.MESSAGES_REPLY);
      }
      await lockForTransaction(tx, `order-dispute-${context.orderId.toLowerCase()}`);
      if (deliveryReport) {
        const current = await tx.order.findUnique({ where: { id: context.orderId }, select: {
          buyerId: true, brandId: true, status: true, paymentStatus: true, buyerConfirmedDeliveryAt: true,
        } });
        if (!current || current.buyerId !== actorId || current.brandId !== context.brandId) {
          throw new ForbiddenException('Not allowed to report this order');
        }
        if (current.status !== OrderStatus.SHIPPED || current.paymentStatus !== PaymentStatus.PAID || current.buyerConfirmedDeliveryAt) {
          throw new BadRequestException('Delivery problems can be reported only for paid shipped orders awaiting your receipt confirmation');
        }
      }
      const existingOpen = await tx.dispute.findFirst({
        where: {
          type: DisputeType.ORDER,
          targetType: 'ORDER',
          targetId: context.orderId,
          status: {
            in: [
              AdminDisputeStatus.OPEN,
              AdminDisputeStatus.ASSIGNED,
              AdminDisputeStatus.IN_PROGRESS,
              AdminDisputeStatus.REOPENED,
            ],
          },
        },
        select: { id: true },
      });

      if (existingOpen) {
        throw new BadRequestException(
          'An active dispute already exists for this order',
        );
      }

      const release = deliveryReport
        ? await tx.escrowHold.findUnique({ where: { orderId: context.orderId }, select: { secondReleasedAt: true } })
        : null;
      const row = await tx.dispute.create({
        data: {
          id: randomUUID(),
          type: DisputeType.ORDER,
          reporter: { connect: { id: actorId } },
          targetType: 'ORDER',
          targetId: context.orderId,
          description: persistedDescription,
          status: AdminDisputeStatus.OPEN,
        },
        select: { id: true },
      });
      return { ...row, finalReleaseAlreadyRecorded: release ? release.secondReleasedAt !== null : null };
    });

    try {
      const message = await this.createActionMessageForContext({
        contextType: MessageContextType.STANDARD_ORDER,
        contextId: context.orderId,
        actorId,
        actorRole,
        threadStatus: this.policy.resolveThreadStatusForOrder(context.status),
        brandId: context.brandId,
        buyerId: context.buyerId,
        brandOwnerUserId: context.brandOwnerUserId,
        bodyText: `${origin === 'BUYER' ? 'Buyer' : 'Brand'} opened a dispute for this order.`,
        metadata: {
          eventType: 'STANDARD_ORDER_DISPUTE_OPENED',
          disputeId: dispute.id,
          description: detail,
          ...(deliveryReport ? { deliveryProblem } : {}),
        },
        origin,
        ...(deliveryReport ? { requireCurrentDeliveryReporter: true } : {}),
      });

      return {
        statusCode: 201,
        message: 'Order dispute opened and posted to thread',
        disputeId: dispute.id,
        messageId: message.id,
        ...(deliveryReport ? { reviewPending: true, messagePosted: true, finalReleaseAlreadyRecorded: dispute.finalReleaseAlreadyRecorded } : {}),
      };
    } catch (error) {
      if (!deliveryReport) throw error;
      // The authorized review case is already durable. Never misreport it as a
      // failed submission or encourage a second report because thread posting failed.
      this.logger.warn('Delivery dispute opened; thread update could not be confirmed');
      return { statusCode: 201, message: 'Delivery problem submitted for review; the thread update could not be confirmed.',
        disputeId: dispute.id, messageId: null, reviewPending: true, messagePosted: null, finalReleaseAlreadyRecorded: dispute.finalReleaseAlreadyRecorded };
    }
  }

  private async createActionMessageForContext(params: {
    contextType: MessageContextType;
    contextId: string;
    actorId: string;
    actorRole: 'BUYER' | 'BRAND_OWNER';
    threadStatus: MessageThreadStatus;
    brandId: string;
    buyerId: string | null;
    brandOwnerUserId: string;
    bodyText: string;
    metadata: Record<string, unknown>;
    origin: 'BUYER' | 'BRAND';
    requireCurrentDeliveryReporter?: boolean;
  }) {
    const { thread, actionMessage, participants } = await withMessagingTransaction(this.prisma, async (tx) => {
      let brandOwnerUserId = params.brandOwnerUserId;
      if (params.requireCurrentDeliveryReporter) {
        // Revalidate the recipient in the separate message transaction; a case is
        // already durable, so an unsafe/stale thread must not receive this report.
        await tx.$queryRaw`SELECT "_id" FROM "Order" WHERE "_id" = ${params.contextId}::uuid FOR SHARE`;
        await tx.$queryRaw`SELECT "_id" FROM "Brand" WHERE "_id" = ${params.brandId}::uuid FOR SHARE`;
        const current = await tx.order.findUnique({ where: { id: params.contextId }, select: {
          buyerId: true, brandId: true, brand: { select: { ownerId: true } },
        } });
        if (!current || current.buyerId !== params.actorId || current.brandId !== params.brandId || !current.brand?.ownerId) {
          throw new ForbiddenException('Delivery report recipient could not be verified');
        }
        brandOwnerUserId = current.brand.ownerId;
      }
      let thread = await this.getOrCreateThreadInTx(
        tx,
        params.contextType,
        params.contextId,
        params.brandId,
        params.buyerId,
        brandOwnerUserId,
        params.threadStatus,
      );

      thread = await lockMessageThread(tx, thread.id);
      if (params.requireCurrentDeliveryReporter) {
        const currentParticipants = await tx.messageThreadParticipant.findMany({
          where: { threadId: thread.id }, select: { userId: true, role: true },
        });
        const safe = currentParticipants.length === 2 &&
          currentParticipants.some(p => p.userId === params.actorId && p.role === MessageParticipantRole.BUYER) &&
          currentParticipants.some(p => p.userId === brandOwnerUserId && p.role === MessageParticipantRole.BRAND_OWNER);
        if (!safe) throw new ForbiddenException('Delivery report thread recipients could not be verified');
      }
      const actionMessage = await tx.message.create({
        data: {
          threadId: thread.id,
          contextType: params.contextType,
          orderId:
            params.contextType === MessageContextType.STANDARD_ORDER
              ? params.contextId
              : null,
          customOrderId:
            params.contextType === MessageContextType.CUSTOM_ORDER
              ? params.contextId
              : null,
          senderUserId: null,
          senderRole: MessageParticipantRole.SYSTEM,
          kind: MessageKind.SYSTEM,
          createdAt: await nextMessageTimestamp(tx, thread.lastMessageAt),
          bodyText: params.bodyText,
          metadataJson: {
            ...params.metadata,
            source: 'MESSAGING_ACTION',
            origin: params.origin,
            actorId: params.actorId,
          } as Prisma.InputJsonValue,
        },
      });

      await tx.messageThread.update({
        where: { id: thread.id },
        data: {
          lastMessageId: actionMessage.id,
          lastMessageAt: actionMessage.createdAt,
          lastVisibleMessageAt: actionMessage.createdAt,
          lastMessagePreview: (params.bodyText || '').slice(0, 200),
          lastSenderUserId: null,
        },
      });

      const participants = await tx.messageThreadParticipant.findMany({
        where: { threadId: thread.id },
        select: { userId: true, role: true },
      });

      const recipients = participants.filter(
        (participant) => participant.userId !== params.actorId,
      );
      if (recipients.length > 0) {
        await tx.messageNotificationOutbox.createMany({
          data: recipients.map((recipient) => ({
            threadId: thread.id,
            messageId: actionMessage.id,
            recipientId: recipient.userId,
            notificationType: NotificationType.MESSAGE_RECEIVED,
            payloadJson: this.buildMessageNotificationPayload({
              thread,
              messageId: actionMessage.id,
              recipientRole: recipient.role,
              actionType: params.metadata.eventType ?? null,
            }),
          })),
        });
      }

      return { thread, actionMessage, participants };
    });

    const recipientIds = participants.map((participant) => participant.userId);
    await this.sideEffects.dispatchMessageOutboxForMessage(actionMessage.id);
    this.sideEffects.emitMessageCreated(thread, recipientIds, {
      id: actionMessage.id,
      senderRole: actionMessage.senderRole,
      createdAt: actionMessage.createdAt,
    });
    this.sideEffects.emitThreadInvalidation(thread, recipientIds);
    void this.markDeliveredToConnectedRecipients(
      thread,
      actionMessage,
      recipientIds,
    ).catch(() => undefined);

    return actionMessage;
  }

  private buildMessageNotificationPayload(params: {
    thread: {
      id: string;
      contextType: MessageContextType;
      orderId: string | null;
      customOrderId: string | null;
      brandId: string | null;
      buyerId?: string | null;
      buyerUserId?: string | null;
    };
    recipientRole: MessageParticipantRole;
    messageId?: string | null;
    actorUserId?: string | null;
    actionType?: unknown;
    message?: string | null;
  }): Prisma.InputJsonValue {
    const { thread } = params;
    return {
      type: 'message',
      category: 'message',
      threadId: thread.id,
      conversationId: thread.id,
      messageId: params.messageId ?? null,
      contextType: thread.contextType,
      orderId: thread.orderId,
      customOrderId: thread.customOrderId,
      brandId: thread.brandId,
      customerId: thread.buyerUserId ?? thread.buyerId ?? null,
      actorUserId: params.actorUserId ?? null,
      actionType: params.actionType ?? null,
      message: params.message ?? null,
      targetUrl: this.resolveThreadTargetUrl(
        thread.contextType,
        thread.orderId,
        thread.customOrderId,
        thread.brandId,
        params.recipientRole,
        thread.id,
        params.messageId ?? null,
      ),
    } as Prisma.InputJsonValue;
  }

  private resolveThreadTargetUrl(
    contextType: MessageContextType,
    orderId: string | null,
    customOrderId: string | null,
    brandId: string | null,
    recipientRole: MessageParticipantRole,
    threadId?: string,
    messageId?: string,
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
      if (recipientRole === MessageParticipantRole.BRAND_OWNER && brandId) {
        qp.set('orderId', orderId);
        qp.set('openChat', '1');
        return `/studio?tab=orders&${qp.toString()}`;
      }
      qp.set('orderId', orderId);
      return `/messages?${qp.toString()}`;
    }

    if (threadId) {
      return recipientRole === MessageParticipantRole.BRAND_OWNER
        ? `/studio/messages?${qp.toString()}`
        : `/messages?${qp.toString()}`;
    }

    return recipientRole === MessageParticipantRole.BRAND_OWNER
      ? '/studio/messages'
      : '/messages';
  }

  private resolveOrderDetailUrl(
    contextType: MessageContextType,
    orderId: string | null,
    customOrderId: string | null,
    recipientRole: MessageParticipantRole,
  ): string | null {
    if (contextType === MessageContextType.CUSTOM_ORDER && customOrderId) {
      if (recipientRole === MessageParticipantRole.BRAND_OWNER) {
        return `/studio/custom-orders/${encodeURIComponent(customOrderId)}`;
      }
      if (recipientRole === MessageParticipantRole.ADMIN) {
        return `/admin/custom-orders/${encodeURIComponent(customOrderId)}`;
      }
      return `/custom-orders/${encodeURIComponent(customOrderId)}`;
    }

    if (contextType === MessageContextType.STANDARD_ORDER && orderId) {
      if (recipientRole === MessageParticipantRole.BRAND_OWNER) {
        return `/studio?tab=orders&orderId=${encodeURIComponent(orderId)}`;
      }
      if (recipientRole === MessageParticipantRole.ADMIN) {
        return `/admin/orders/${encodeURIComponent(orderId)}`;
      }
      return `/orders/${encodeURIComponent(orderId)}`;
    }

    return null;
  }
}
