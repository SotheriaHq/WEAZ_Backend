import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import {
  AdminAuditAction,
  CustomOrderActorType,
  CustomOrderDisputeResolution,
  CustomOrderDisputeStatus,
  CustomOrderStatus,
  DisputeConsentParty,
  NotificationType,
  Prisma,
  Role,
  UserStatus,
} from '@prisma/client';

import { PrismaService } from '../prisma/prisma.service';
import { CustomOrderRefundService } from './custom-order-refund.service';
import { CustomOrderSideEffectsService } from './custom-order-side-effects.service';
import {
  ACTIVE_DISPUTE_STATUSES,
  assertClaimAllowed,
  assertHandoverDecisionAllowed,
  assertHandoverRequestAllowed,
  assertOwnedBy,
  assertResolutionAllowed,
  statusAfterPartialRefund,
  consentPartyFor,
  DISPUTE_CLAIM_POLICY,
  DISPUTE_DECISION_POLICY,
  disputeDecisionDeadline,
  disputeOverdueWhere,
  evaluateConsent,
  MONEY_MOVING_RESOLUTIONS,
  resolutionOptionsFor,
  resolveClaimDueAt,
  resolveConsentDueAt,
  resolveDecisionDueAt,
  type ResolutionContext,
} from './custom-order-dispute-resolution.policy';
import { isRushOrder } from './custom-order-extension.policy';
import { toDisputeProposal } from './custom-order-party-view';
import { v4 as uuidv4 } from 'uuid';

type AuditClient = Pick<Prisma.TransactionClient, 'adminAuditLog'>;

type DisputeWithOrder = Prisma.CustomOrderDisputeGetPayload<object> & {
  customOrder: {
    id: string;
    brandId: string;
    buyerId: string;
    status: CustomOrderStatus;
    currency: string;
    sourceTitleSnapshot: string | null;
    sourceBrandNameSnapshot: string | null;
    contactInfoJson: Prisma.JsonValue | null;
    buyerPriceSummaryJson: Prisma.JsonValue | null;
    rushSelected: boolean;
    rushFeeSnapshot: Prisma.Decimal | null;
    approvedExtensionCount: number;
    totalExtensionDaysGranted: number;
    promisedProductionAt: Date | null;
    promisedDeliveryAt: Date | null;
    deliveredAt: Date | null;
    acceptedAt: Date | null;
    createdAt: Date;
  };
};

export interface DisputeQueueQuery {
  page?: number;
  limit?: number;
  status?: CustomOrderDisputeStatus;
  activeOnly?: boolean;
  ownership?: 'unclaimed' | 'mine' | 'others' | 'assigned' | 'overdue';
  reasonType?: string;
  search?: string;
}

@Injectable()
export class CustomOrderDisputeService {
  private readonly logger = new Logger(CustomOrderDisputeService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly refundService: CustomOrderRefundService,
    private readonly sideEffects: CustomOrderSideEffectsService,
  ) {}

  /** Admin audit row for a staff action on a custom-order dispute. */
  private async audit(
    tx: AuditClient,
    entry: {
      actorUserId: string;
      action: AdminAuditAction;
      disputeId: string;
      customOrderId: string;
      step: string;
      previousState?: Prisma.InputJsonValue;
      newState?: Prisma.InputJsonValue;
      metadata?: Record<string, unknown>;
    },
  ) {
    await tx.adminAuditLog.create({
      data: {
        id: uuidv4(),
        actorUserId: entry.actorUserId,
        action: entry.action,
        targetType: 'CustomOrderDispute',
        targetId: entry.disputeId,
        metadata: {
          customOrderId: entry.customOrderId,
          step: entry.step,
          ...(entry.metadata ?? {}),
        } as Prisma.InputJsonValue,
        previousState: entry.previousState ?? Prisma.JsonNull,
        newState: entry.newState ?? Prisma.JsonNull,
      },
    });
  }

  private async notify(params: {
    customOrderId: string;
    recipientIds: string[];
    notificationType: NotificationType;
    payload: Record<string, unknown>;
    audience?: 'PARTIES' | 'ADMIN';
  }): Promise<void> {
    try {
      const adminAudience = params.audience === 'ADMIN';
      await this.sideEffects.enqueueNotification({
        customOrderId: params.customOrderId,
        recipientIds: params.recipientIds.filter(Boolean),
        notificationType: params.notificationType,
        target: {
          type: 'SYSTEM' as const,
          id: `${adminAudience ? 'admin-custom-order' : 'custom-order'}:${params.customOrderId}`,
          preview: adminAudience
            ? `/admin/custom-orders/${params.customOrderId}`
            : `/custom-orders/${params.customOrderId}`,
        },
        payload: params.payload,
      });
    } catch (error) {
      this.logger.warn(
        `Dispute notification ${params.notificationType} failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  private async brandOwnerId(brandId: string): Promise<string | null> {
    const brand = await this.prisma.brand.findUnique({
      where: { id: brandId },
      select: { ownerId: true },
    });
    return brand?.ownerId ?? null;
  }

  private get disputeInclude() {
    return {
      customOrder: {
        select: {
          id: true,
          brandId: true,
          buyerId: true,
          status: true,
          currency: true,
          sourceTitleSnapshot: true,
          sourceBrandNameSnapshot: true,
          contactInfoJson: true,
          buyerPriceSummaryJson: true,
          rushSelected: true,
          rushFeeSnapshot: true,
          approvedExtensionCount: true,
          totalExtensionDaysGranted: true,
          promisedProductionAt: true,
          promisedDeliveryAt: true,
          deliveredAt: true,
          acceptedAt: true,
          createdAt: true,
        },
      },
    } satisfies Prisma.CustomOrderDisputeInclude;
  }

  private resolutionContext(order: {
    rushSelected: boolean;
    rushFeeSnapshot: Prisma.Decimal | null;
    approvedExtensionCount: number;
    totalExtensionDaysGranted: number;
    deliveredAt: Date | null;
    status: CustomOrderStatus;
  }, reasonType: ResolutionContext['reasonType']): ResolutionContext {
    return {
      reasonType,
      approvedExtensionCount: order.approvedExtensionCount ?? 0,
      totalExtensionDaysGranted: order.totalExtensionDaysGranted ?? 0,
      isRushOrder: isRushOrder(order),
      hasBeenDelivered:
        Boolean(order.deliveredAt) ||
        order.status === CustomOrderStatus.DELIVERED_PENDING_BUYER_CONFIRMATION ||
        order.status === CustomOrderStatus.COMPLETED,
    };
  }

  async listQueue(query: DisputeQueueQuery, adminId: string) {
    const page = Math.max(1, query.page ?? 1);
    const take = Math.min(100, Math.max(1, query.limit ?? 20));
    const now = new Date();

    const where: Prisma.CustomOrderDisputeWhereInput = {
      ...(query.activeOnly === true
        ? { status: { in: [...ACTIVE_DISPUTE_STATUSES].filter(status => !query.status || query.status === status) } }
        : query.status ? { status: query.status } : {}),
      ...(query.reasonType ? { reasonType: query.reasonType as never } : {}),
    };

    switch (query.ownership) {
      case 'unclaimed':
        where.claimedByAdminId = null;
        where.status = where.status ?? { in: [...ACTIVE_DISPUTE_STATUSES] };
        break;
      case 'mine':
        where.claimedByAdminId = adminId;
        break;
      case 'others':
        where.claimedByAdminId = { not: null, notIn: [adminId] };
        break;
      case 'assigned':
        where.claimedByAdminId = { not: null };
        break;
      case 'overdue':
        where.AND = [disputeOverdueWhere(now)];
        break;
      default:
        break;
    }

    if (query.search?.trim()) {
      const term = query.search.trim();
      where.customOrder = {
        OR: [
          { sourceTitleSnapshot: { contains: term, mode: 'insensitive' } },
          { sourceBrandNameSnapshot: { contains: term, mode: 'insensitive' } },
        ],
      };
    }

    const [items, total, unclaimedCount, mineCount, overdueCount] =
      await this.prisma.$transaction([
        this.prisma.customOrderDispute.findMany({
          where,
          include: this.disputeInclude,
          orderBy: query.activeOnly === true
            ? [{ claimDueAt: 'asc' }, { openedAt: 'asc' }, { id: 'asc' }]
            : [{ claimDueAt: 'asc' }, { openedAt: 'asc' }],
          skip: (page - 1) * take,
          take,
        }),
        this.prisma.customOrderDispute.count({ where }),
        this.prisma.customOrderDispute.count({
          where: {
            claimedByAdminId: null,
            status: { in: [...ACTIVE_DISPUTE_STATUSES] },
          },
        }),
        this.prisma.customOrderDispute.count({
          where: {
            claimedByAdminId: adminId,
            status: { in: [...ACTIVE_DISPUTE_STATUSES] },
          },
        }),
        this.prisma.customOrderDispute.count({
          where: disputeOverdueWhere(now),
        }),
      ]);

    // Name the admin who holds each dispute so the queue shows an owner,
    // not just that someone claimed it.
    const claimerIds = Array.from(
      new Set(
        items
          .map((dispute) => dispute.claimedByAdminId)
          .filter((id): id is string => Boolean(id)),
      ),
    );
    const claimers = claimerIds.length
      ? await this.prisma.user.findMany({
          where: { id: { in: claimerIds } },
          select: {
            id: true,
            username: true,
            userProfile: { select: { firstName: true, lastName: true } },
          },
        })
      : [];
    const claimerNames = new Map(
      claimers.map((user) => [
        user.id,
        [user.userProfile?.firstName, user.userProfile?.lastName]
          .filter(Boolean)
          .join(' ')
          .trim() ||
          user.username ||
          null,
      ]),
    );

    return {
      statusCode: 200,
      message: 'Dispute queue retrieved',
      data: {
        items: items.map((dispute) => ({
          ...this.mapQueueRow(dispute, now),
          claimedByAdminName: dispute.claimedByAdminId
            ? (claimerNames.get(dispute.claimedByAdminId) ?? null)
            : null,
        })),
        page,
        limit: take,
        total,
        counts: {
          unclaimed: unclaimedCount,
          mine: mineCount,
          overdue: overdueCount,
        },
      },
    };
  }

  private mapQueueRow(dispute: DisputeWithOrder, now: Date) {
    const order = dispute.customOrder;
    const contact = (order?.contactInfoJson ?? {}) as Record<string, unknown>;
    const claimOverdue =
      ACTIVE_DISPUTE_STATUSES.has(dispute.status) &&
      !dispute.claimedByAdminId &&
      dispute.claimDueAt != null &&
      dispute.claimDueAt.getTime() < now.getTime();

    return {
      id: dispute.id,
      status: dispute.status,
      reasonType: dispute.reasonType,
      buyerStatement: dispute.buyerStatement,
      brandResponse: dispute.brandResponse,
      openedAt: dispute.openedAt,
      resolvedAt: dispute.resolvedAt,
      resolution: dispute.resolution,

      claimedByAdminId: dispute.claimedByAdminId,
      claimedAt: dispute.claimedAt,
      claimDueAt: dispute.claimDueAt,
      claimOverdue,
      ...disputeDecisionDeadline(dispute, now),
      escalatedAt: dispute.escalatedAt,
      escalationCount: dispute.escalationCount,

      handover: dispute.handoverRequestedAt
        ? {
            toAdminId: dispute.handoverToAdminId,
            requestedAt: dispute.handoverRequestedAt,
            reason: dispute.handoverReason,
            approvedAt: dispute.handoverApprovedAt,
            rejectedAt: dispute.handoverRejectedAt,
            pending: Boolean(
              dispute.handoverRequestedAt &&
                !dispute.handoverApprovedAt &&
                !dispute.handoverRejectedAt,
            ),
          }
        : null,

      proposal: toDisputeProposal(dispute),

      order: order
        ? {
            id: order.id,
            brandId: order.brandId,
            buyerId: order.buyerId,
            status: order.status,
            title: order.sourceTitleSnapshot ?? 'Custom order',
            brandName: order.sourceBrandNameSnapshot ?? 'Brand',
            buyerName:
              typeof contact.customerName === 'string' ? contact.customerName : null,
            buyerEmail: typeof contact.email === 'string' ? contact.email : null,
            currency: order.currency,
            amount:
              (order.buyerPriceSummaryJson as Record<string, unknown> | null)
                ?.grandTotal ?? null,
          }
        : null,
    };
  }

  async getDispute(disputeId: string) {
    const dispute = await this.prisma.customOrderDispute.findUnique({
      where: { id: disputeId },
      include: this.disputeInclude,
    });
    if (!dispute) throw new NotFoundException('Dispute not found');

    const context = this.resolutionContext(
      dispute.customOrder,
      dispute.reasonType,
    );

    return {
      statusCode: 200,
      message: 'Dispute retrieved',
      data: {
        ...this.mapQueueRow(dispute, new Date()),
        adminNotes: dispute.adminNotes,
        resolutionOptions: resolutionOptionsFor(context),
        policy: {
          claimWithinHours: DISPUTE_CLAIM_POLICY.claimWithinHours,
          consentWithinHours: DISPUTE_CLAIM_POLICY.consentWithinHours,
          decideWithinBusinessDays:
            DISPUTE_DECISION_POLICY.decideWithinBusinessDays,
        },
      },
    };
  }

  async claim(disputeId: string, adminId: string) {
    const dispute = await this.prisma.customOrderDispute.findUnique({
      where: { id: disputeId },
    });
    if (!dispute) throw new NotFoundException('Dispute not found');

    assertClaimAllowed(dispute, adminId);

    const now = new Date();
    const nextStatus =
      dispute.status === CustomOrderDisputeStatus.OPEN
        ? CustomOrderDisputeStatus.ADMIN_REVIEW
        : dispute.status;
    const updated = await this.prisma.$transaction(async (tx) => {
      const result = await tx.customOrderDispute.updateMany({
        where: { id: disputeId, claimedByAdminId: null },
        data: {
          claimedByAdminId: adminId,
          claimedAt: now,
          decisionDueAt: dispute.decisionDueAt ?? resolveDecisionDueAt(now),
          assignedAdminId: adminId,
          status: nextStatus,
        },
      });
      if (result.count > 0) {
        await this.audit(tx, {
          actorUserId: adminId,
          action: AdminAuditAction.ADMIN_DISPUTE_CLAIM,
          disputeId,
          customOrderId: dispute.customOrderId,
          step: 'CLAIMED',
          previousState: { claimedByAdminId: null, status: dispute.status },
          newState: { claimedByAdminId: adminId, status: nextStatus },
        });
      }
      return result;
    });

    if (updated.count === 0) {
      throw new ForbiddenException('CUSTOM_ORDER_DISPUTE_CLAIMED_BY_ANOTHER_ADMIN');
    }

    const order = await this.prisma.customOrder.findUnique({
      where: { id: dispute.customOrderId },
      select: { id: true, buyerId: true, brandId: true },
    });
    if (order) {
      const brandOwner = await this.brandOwnerId(order.brandId);
      await this.notify({
        customOrderId: order.id,
        recipientIds: [order.buyerId, brandOwner].filter(
          (id): id is string => Boolean(id),
        ),
        notificationType: NotificationType.CUSTOM_ORDER_DISPUTE_CLAIMED,
        payload: { customOrderId: order.id, disputeId },
      });
    }

    return this.getDispute(disputeId);
  }

  async requestHandover(
    disputeId: string,
    adminId: string,
    successorAdminId: string,
    reason: string,
  ) {
    const dispute = await this.prisma.customOrderDispute.findUnique({
      where: { id: disputeId },
    });
    if (!dispute) throw new NotFoundException('Dispute not found');

    assertHandoverRequestAllowed(dispute, adminId, successorAdminId);

    const successor = await this.prisma.user.findUnique({
      where: { id: successorAdminId },
      select: { id: true, role: true },
    });
    if (!successor || !String(successor.role).toUpperCase().includes('ADMIN')) {
      throw new BadRequestException('CUSTOM_ORDER_DISPUTE_HANDOVER_INVALID_SUCCESSOR');
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.customOrderDispute.update({
        where: { id: disputeId },
        data: {
          handoverToAdminId: successorAdminId,
          handoverRequestedAt: new Date(),
          handoverReason: reason,
          handoverApprovedAt: null,
          handoverApprovedById: null,
          handoverRejectedAt: null,
          handoverRejectReason: null,
        },
      });
      await this.audit(tx, {
        actorUserId: adminId,
        action: AdminAuditAction.ADMIN_DISPUTE_ASSIGN,
        disputeId,
        customOrderId: dispute.customOrderId,
        step: 'HANDOVER_REQUESTED',
        previousState: { claimedByAdminId: dispute.claimedByAdminId },
        newState: { handoverToAdminId: successorAdminId },
        metadata: { reason },
      });
    });

    const superAdmins = await this.prisma.user.findMany({
      where: { role: Role.SuperAdmin, status: UserStatus.ACTIVE },
      select: { id: true },
    });
    await this.notify({
      customOrderId: dispute.customOrderId,
      recipientIds: superAdmins.map((admin) => admin.id),
      notificationType: NotificationType.CUSTOM_ORDER_DISPUTE_HANDOVER_REQUESTED,
      payload: {
        customOrderId: dispute.customOrderId,
        disputeId,
        successorAdminId,
        reason,
      },
      audience: 'ADMIN',
    });

    return this.getDispute(disputeId);
  }

  /** Persist a legacy first-claim SLA before the existing owner-change timestamp changes.
   * Conditional write preserves an already-stored date, including concurrent writers.
   */
  private async preserveDecisionDueBeforeOwnerChange(
    tx: Pick<Prisma.TransactionClient, 'customOrderDispute'>,
    dispute: Parameters<typeof disputeDecisionDeadline>[0] & { id: string },
    now: Date,
  ) {
    if (dispute.decisionDueAt != null) return;
    const decisionDueAt =
      disputeDecisionDeadline(dispute, now).decisionDueAt ?? resolveDecisionDueAt(now);
    await tx.customOrderDispute.updateMany({
      where: { id: dispute.id, decisionDueAt: null },
      data: { decisionDueAt },
    });
  }

  async decideHandover(
    disputeId: string,
    approverAdminId: string,
    decision: { approve: boolean; reason?: string },
  ) {
    const dispute = await this.prisma.customOrderDispute.findUnique({
      where: { id: disputeId },
    });
    if (!dispute) throw new NotFoundException('Dispute not found');

    assertHandoverDecisionAllowed(dispute, approverAdminId);

    const now = new Date();
    await this.prisma.$transaction(async (tx) => {
      if (decision.approve) {
        await this.preserveDecisionDueBeforeOwnerChange(tx, dispute, now);
        await tx.customOrderDispute.update({
          where: { id: disputeId },
          data: {
            claimedByAdminId: dispute.handoverToAdminId,
            assignedAdminId: dispute.handoverToAdminId,
            claimedAt: now,
            handoverApprovedById: approverAdminId,
            handoverApprovedAt: now,
            handoverToAdminId: null,
            handoverRequestedAt: null,
          },
        });
      } else {
        await tx.customOrderDispute.update({
          where: { id: disputeId },
          data: {
            handoverRejectedAt: now,
            handoverRejectReason: decision.reason ?? null,
            handoverToAdminId: null,
            handoverRequestedAt: null,
          },
        });
      }
      await this.audit(tx, {
        actorUserId: approverAdminId,
        action: AdminAuditAction.ADMIN_DISPUTE_ASSIGN,
        disputeId,
        customOrderId: dispute.customOrderId,
        step: decision.approve ? 'HANDOVER_APPROVED' : 'HANDOVER_REJECTED',
        previousState: {
          claimedByAdminId: dispute.claimedByAdminId,
          handoverToAdminId: dispute.handoverToAdminId,
        },
        newState: {
          claimedByAdminId: decision.approve
            ? dispute.handoverToAdminId
            : dispute.claimedByAdminId,
        },
        ...(decision.reason ? { metadata: { reason: decision.reason } } : {}),
      });
    });

    return this.getDispute(disputeId);
  }

  async reassign(
    disputeId: string,
    actingAdminId: string,
    successorAdminId: string,
    reason: string,
  ) {
    const dispute = await this.prisma.customOrderDispute.findUnique({
      where: { id: disputeId },
    });
    if (!dispute) throw new NotFoundException('Dispute not found');

    if (!ACTIVE_DISPUTE_STATUSES.has(dispute.status)) {
      throw new BadRequestException('CUSTOM_ORDER_DISPUTE_NOT_ACTIVE');
    }
    if (dispute.claimedByAdminId === successorAdminId) {
      throw new BadRequestException('CUSTOM_ORDER_DISPUTE_ALREADY_THEIRS');
    }

    const successor = await this.prisma.user.findUnique({
      where: { id: successorAdminId },
      select: { id: true, role: true },
    });
    if (!successor || !String(successor.role).toUpperCase().includes('ADMIN')) {
      throw new BadRequestException(
        'CUSTOM_ORDER_DISPUTE_HANDOVER_INVALID_SUCCESSOR',
      );
    }

    const now = new Date();
    await this.prisma.$transaction(async (tx) => {
      await this.preserveDecisionDueBeforeOwnerChange(tx, dispute, now);
      await tx.customOrderDispute.update({
        where: { id: disputeId },
        data: {
          claimedByAdminId: successorAdminId,
          assignedAdminId: successorAdminId,
          claimedAt: now,
          handoverApprovedById: actingAdminId,
          handoverApprovedAt: now,
          handoverReason: reason,
          handoverToAdminId: null,
          handoverRequestedAt: null,
          escalatedAt: null,
        },
      });
      await this.audit(tx, {
        actorUserId: actingAdminId,
        action: AdminAuditAction.ADMIN_DISPUTE_ASSIGN,
        disputeId,
        customOrderId: dispute.customOrderId,
        step: 'REASSIGNED',
        previousState: { claimedByAdminId: dispute.claimedByAdminId },
        newState: { claimedByAdminId: successorAdminId },
        metadata: { reason },
      });
    });

    const order = await this.prisma.customOrder.findUnique({
      where: { id: dispute.customOrderId },
      select: { id: true, buyerId: true, brandId: true },
    });
    if (order) {
      const brandOwner = await this.brandOwnerId(order.brandId);
      await this.notify({
        customOrderId: order.id,
        recipientIds: [order.buyerId, brandOwner].filter(
          (id): id is string => Boolean(id),
        ),
        notificationType: NotificationType.CUSTOM_ORDER_DISPUTE_CLAIMED,
        payload: { customOrderId: order.id, disputeId },
      });
    }

    return this.getDispute(disputeId);
  }

  async proposeResolution(
    disputeId: string,
    adminId: string,
    dto: {
      resolution: CustomOrderDisputeResolution;
      note?: string;
      extraDays?: number;
      refundAmount?: number;
    },
    permissions: { canRefund: boolean },
  ) {
    const dispute = await this.prisma.customOrderDispute.findUnique({
      where: { id: disputeId },
      include: this.disputeInclude,
    });
    if (!dispute) throw new NotFoundException('Dispute not found');

    assertOwnedBy(dispute, adminId);
    if (!ACTIVE_DISPUTE_STATUSES.has(dispute.status)) {
      throw new BadRequestException('CUSTOM_ORDER_DISPUTE_NOT_ACTIVE');
    }

    if (MONEY_MOVING_RESOLUTIONS.has(dto.resolution) && !permissions.canRefund) {
      throw new ForbiddenException('MISSING_PERMISSION_DISPUTES_REFUND');
    }

    const context = this.resolutionContext(dispute.customOrder, dispute.reasonType);
    assertResolutionAllowed({
      resolution: dto.resolution,
      context,
      extraDays: dto.extraDays,
      refundAmount: dto.refundAmount,
    });

    const consentBy = consentPartyFor(dto.resolution);
    const now = new Date();

    if (!consentBy) {
      await this.applyResolution(disputeId, adminId, dto, now);
      return this.getDispute(disputeId);
    }

    const proposed = await this.prisma.$transaction(async (tx) => {
      const result = await tx.customOrderDispute.updateMany({
        where: {
          id: disputeId,
          claimedByAdminId: adminId,
          status: { in: [...ACTIVE_DISPUTE_STATUSES] },
        },
        data: {
          status: CustomOrderDisputeStatus.AWAITING_PARTY_CONSENT,
          proposedResolution: dto.resolution,
          proposedByAdminId: adminId,
          proposedAt: now,
          proposalNote: dto.note ?? null,
          proposalExtraDays: dto.extraDays ?? null,
          proposalRefundAmount:
            dto.refundAmount != null ? new Prisma.Decimal(dto.refundAmount) : null,
          proposalConsentBy: consentBy,
          proposalRespondByAt: resolveConsentDueAt(now),
          buyerConsentAt: null,
          buyerDeclinedAt: null,
          brandConsentAt: null,
          brandDeclinedAt: null,
        },
      });
      if (result.count > 0) {
        await this.audit(tx, {
          actorUserId: adminId,
          action: AdminAuditAction.ADMIN_DISPUTE_RESOLVE,
          disputeId,
          customOrderId: dispute.customOrderId,
          step: 'RESOLUTION_PROPOSED',
          previousState: { status: dispute.status },
          newState: {
            status: CustomOrderDisputeStatus.AWAITING_PARTY_CONSENT,
            proposedResolution: dto.resolution,
            proposalConsentBy: consentBy,
          },
          metadata: {
            ...(dto.extraDays != null ? { extraDays: dto.extraDays } : {}),
            ...(dto.refundAmount != null
              ? { refundAmount: dto.refundAmount }
              : {}),
          },
        });
      }
      return result;
    });
    if (proposed.count === 0) {
      throw new BadRequestException('CUSTOM_ORDER_DISPUTE_NOT_ACTIVE');
    }

    const brandOwner = await this.brandOwnerId(dispute.customOrder.brandId);
    const recipients: string[] = [];
    if (
      consentBy === DisputeConsentParty.BUYER ||
      consentBy === DisputeConsentParty.BOTH
    ) {
      recipients.push(dispute.customOrder.buyerId);
    }
    if (
      (consentBy === DisputeConsentParty.BRAND ||
        consentBy === DisputeConsentParty.BOTH) &&
      brandOwner
    ) {
      recipients.push(brandOwner);
    }

    await this.notify({
      customOrderId: dispute.customOrderId,
      recipientIds: recipients,
      notificationType: NotificationType.CUSTOM_ORDER_DISPUTE_PROPOSAL,
      payload: {
        customOrderId: dispute.customOrderId,
        disputeId,
        resolution: dto.resolution,
        ...(dto.extraDays != null ? { extraDays: dto.extraDays } : {}),
        respondByAt: resolveConsentDueAt(now).toISOString(),
      },
    });

    return this.getDispute(disputeId);
  }

  async recordConsent(
    disputeId: string,
    party: 'BUYER' | 'BRAND',
    accept: boolean,
    actorId: string,
    expectedOrderId: string,
  ): Promise<void> {
    const dispute = await this.prisma.customOrderDispute.findUnique({
      where: { id: disputeId },
      include: this.disputeInclude,
    });
    if (!dispute || dispute.customOrderId !== expectedOrderId) {
      throw new NotFoundException('Dispute not found');
    }

    if (party === 'BUYER' && dispute.customOrder.buyerId !== actorId) {
      throw new ForbiddenException('CUSTOM_ORDER_DISPUTE_NOT_YOUR_ORDER');
    }

    if (dispute.status !== CustomOrderDisputeStatus.AWAITING_PARTY_CONSENT) {
      throw new BadRequestException('CUSTOM_ORDER_DISPUTE_NO_OPEN_PROPOSAL');
    }

    const required = dispute.proposalConsentBy;
    const partyIsRequired =
      required === DisputeConsentParty.BOTH ||
      (party === 'BUYER' && required === DisputeConsentParty.BUYER) ||
      (party === 'BRAND' && required === DisputeConsentParty.BRAND);
    if (!partyIsRequired) {
      throw new BadRequestException('CUSTOM_ORDER_DISPUTE_CONSENT_NOT_REQUIRED');
    }

    if (dispute.proposalRespondByAt && dispute.proposalRespondByAt < new Date()) {
      throw new BadRequestException('CUSTOM_ORDER_DISPUTE_PROPOSAL_EXPIRED');
    }

    const now = new Date();
    const patch: Prisma.CustomOrderDisputeUpdateManyMutationInput =
      party === 'BUYER'
        ? accept
          ? { buyerConsentAt: now }
          : { buyerDeclinedAt: now }
        : accept
          ? { brandConsentAt: now }
          : { brandDeclinedAt: now };

    const openProposal = {
      id: disputeId,
      customOrderId: expectedOrderId,
      status: CustomOrderDisputeStatus.AWAITING_PARTY_CONSENT,
      proposedAt: dispute.proposedAt,
    };
    const recorded = await this.prisma.customOrderDispute.updateMany({
      where: openProposal,
      data: patch,
    });
    if (recorded.count === 0) {
      throw new BadRequestException('CUSTOM_ORDER_DISPUTE_NO_OPEN_PROPOSAL');
    }
    const updated = await this.prisma.customOrderDispute.findUniqueOrThrow({
      where: { id: disputeId },
    });

    const verdict = evaluateConsent({
      consentBy: required!,
      buyerConsentAt: updated.buyerConsentAt,
      buyerDeclinedAt: updated.buyerDeclinedAt,
      brandConsentAt: updated.brandConsentAt,
      brandDeclinedAt: updated.brandDeclinedAt,
    });

    if (verdict === 'ACCEPTED') {
      await this.applyResolution(
        disputeId,
        dispute.proposedByAdminId ?? dispute.claimedByAdminId ?? actorId,
        {
          resolution: updated.proposedResolution!,
          note: updated.proposalNote ?? undefined,
          extraDays: updated.proposalExtraDays ?? undefined,
          refundAmount: updated.proposalRefundAmount
            ? Number(updated.proposalRefundAmount)
            : undefined,
        },
        now,
        dispute.proposedAt,
      );
      return;
    }

    if (verdict === 'DECLINED') {
      await this.prisma.customOrderDispute.updateMany({
        where: openProposal,
        data: { status: CustomOrderDisputeStatus.ADMIN_REVIEW },
      });
    }

  }

  private async applyResolution(
    disputeId: string,
    adminId: string,
    dto: {
      resolution: CustomOrderDisputeResolution;
      note?: string;
      extraDays?: number;
      refundAmount?: number;
    },
    now: Date,
    consentedProposalAt?: Date | null,
  ) {
    let resolvedOrderId = '';

    await this.prisma.$transaction(async (tx) => {
      const dispute = await tx.customOrderDispute.findUnique({
        where: { id: disputeId },
        select: {
          id: true,
          customOrderId: true,
          customOrder: { select: { brandId: true } },
        },
      });
      if (!dispute) throw new NotFoundException('Dispute not found');
      await tx.$queryRaw`SELECT "_id" FROM "Brand" WHERE "_id" = ${dispute.customOrder.brandId}::uuid FOR UPDATE`;
      await tx.$queryRaw`SELECT "id" FROM "CustomOrder" WHERE "id" = ${dispute.customOrderId}::uuid FOR UPDATE`;
      await tx.$queryRaw`SELECT "id" FROM "CustomOrderDispute" WHERE "id" = ${disputeId}::uuid FOR UPDATE`;
      const locked = await tx.customOrderDispute.findUniqueOrThrow({
        where: { id: disputeId },
        select: { status: true, proposedAt: true },
      });
      const stillApplies =
        consentedProposalAt === undefined
          ? ACTIVE_DISPUTE_STATUSES.has(locked.status)
          : locked.status === CustomOrderDisputeStatus.AWAITING_PARTY_CONSENT &&
            locked.proposedAt?.getTime() === consentedProposalAt?.getTime();
      if (!stillApplies) {
        throw new BadRequestException('CUSTOM_ORDER_DISPUTE_NOT_ACTIVE');
      }
      resolvedOrderId = dispute.customOrderId;

      switch (dto.resolution) {
        case CustomOrderDisputeResolution.MEDIATED_EXTENSION:
          await this.applyMediatedExtension(
            tx,
            dispute.customOrderId,
            dto.extraDays ?? 0,
            now,
          );
          break;

        case CustomOrderDisputeResolution.CANCEL_AND_REFUND:
        case CustomOrderDisputeResolution.FULL_REFUND:
          await this.refundService.initiateRefund(tx, {
            customOrderId: dispute.customOrderId,
            reason: dto.note ?? 'Dispute resolved in the buyer’s favour',
            actorType: CustomOrderActorType.ADMIN,
            actorId: adminId,
          });
          if (dto.resolution === CustomOrderDisputeResolution.CANCEL_AND_REFUND) {
            await tx.customOrder.update({
              where: { id: dispute.customOrderId },
              data: { status: CustomOrderStatus.REFUND_IN_PROGRESS },
            });
          }
          break;

        case CustomOrderDisputeResolution.PARTIAL_REFUND:
          if (!Number.isFinite(dto.refundAmount) || Number(dto.refundAmount) <= 0) throw new BadRequestException('CUSTOM_ORDER_DISPUTE_REFUND_AMOUNT_REQUIRED');
          await this.refundService.initiateRefund(tx, {
            customOrderId: dispute.customOrderId,
            refundAmount: dto.refundAmount,
            disputeId,
            reason:
              dto.note ??
              `Partial refund agreed in dispute resolution (${dto.refundAmount})`,
            actorType: CustomOrderActorType.ADMIN,
            actorId: adminId,
          });
          break;

        case CustomOrderDisputeResolution.UPHOLD_BRAND:
        case CustomOrderDisputeResolution.NO_ACTION:
        case CustomOrderDisputeResolution.REMAKE:
        default:
          break;
      }

      await tx.customOrderDispute.update({
        where: { id: disputeId },
        data: {
          status: CustomOrderDisputeStatus.RESOLVED,
          resolution: dto.resolution,
          resolvedAt: now,
          resolvedByAdminId: adminId,
          adminNotes: dto.note ?? undefined,
        },
      });
      // A proposal applied on party consent is still the proposing admin's
      // decision; the step says how it took effect.
      await this.audit(tx, {
        actorUserId: adminId,
        action: AdminAuditAction.ADMIN_DISPUTE_RESOLVE,
        disputeId,
        customOrderId: dispute.customOrderId,
        step:
          consentedProposalAt === undefined
            ? 'RESOLVED'
            : 'RESOLVED_ON_PARTY_CONSENT',
        previousState: { status: locked.status },
        newState: {
          status: CustomOrderDisputeStatus.RESOLVED,
          resolution: dto.resolution,
        },
        metadata: {
          ...(dto.extraDays != null ? { extraDays: dto.extraDays } : {}),
          ...(dto.refundAmount != null
            ? { refundAmount: dto.refundAmount }
            : {}),
        },
      });

      let resumedStatus: CustomOrderStatus | undefined;
      const anotherDisputeOpen = dto.resolution === CustomOrderDisputeResolution.PARTIAL_REFUND && await tx.customOrderDispute.count({ where: { customOrderId: dispute.customOrderId, status: { in: [...ACTIVE_DISPUTE_STATUSES] } } }) > 0;
      if (dto.resolution === CustomOrderDisputeResolution.PARTIAL_REFUND && !anotherDisputeOpen) {
        resumedStatus = statusAfterPartialRefund(await tx.customOrder.findUniqueOrThrow({ where: { id: dispute.customOrderId } }));
      }
      await tx.customOrder.update({
        where: { id: dispute.customOrderId },
        data: {
          ...(!anotherDisputeOpen ? { adminInterventionResolvedAt: now, adminInterventionResolvedById: adminId } : {}),
          ...(resumedStatus ? { status: resumedStatus } : {}),
        },
      });
    });

    const order = await this.prisma.customOrder.findUnique({
      where: { id: resolvedOrderId },
      select: { id: true, buyerId: true, brandId: true },
    });
    if (order) {
      const brandOwner = await this.brandOwnerId(order.brandId);
      await this.notify({
        customOrderId: order.id,
        recipientIds: [order.buyerId, brandOwner].filter(
          (id): id is string => Boolean(id),
        ),
        notificationType: NotificationType.CUSTOM_ORDER_DISPUTE_RESOLVED,
        payload: {
          customOrderId: order.id,
          disputeId,
          resolution: dto.resolution,
        },
      });
    }

  }

  private async applyMediatedExtension(
    tx: Prisma.TransactionClient,
    customOrderId: string,
    extraDays: number,
    now: Date,
  ) {
    const order = await tx.customOrder.findUnique({ where: { id: customOrderId } });
    if (!order) throw new NotFoundException('Custom order not found');

    const shiftMs = extraDays * 24 * 60 * 60 * 1000;
    const shift = (value: Date | null) =>
      value ? new Date(value.getTime() + shiftMs) : value;

    await tx.customOrder.update({
      where: { id: customOrderId },
      data: {
        originalPromisedProductionAt:
          order.originalPromisedProductionAt ?? order.promisedProductionAt,
        originalPromisedDispatchAt:
          order.originalPromisedDispatchAt ?? order.promisedDispatchAt,
        originalPromisedDeliveryAt:
          order.originalPromisedDeliveryAt ?? order.promisedDeliveryAt,
        promisedProductionAt: shift(order.promisedProductionAt),
        promisedDispatchAt: shift(order.promisedDispatchAt),
        promisedDeliveryAt: shift(order.promisedDeliveryAt),
        buyerAcceptanceWindowEndsAt: shift(order.buyerAcceptanceWindowEndsAt),
        measurementRetentionUntil: shift(order.measurementRetentionUntil),
        totalExtensionDaysGranted:
          (order.totalExtensionDaysGranted ?? 0) + extraDays,
        approvedExtensionCount: (order.approvedExtensionCount ?? 0) + 1,
        status:
          order.status === CustomOrderStatus.DISPUTED
            ? CustomOrderStatus.IN_PRODUCTION
            : order.status,
        timelineEvents: {
          create: {
            actorType: CustomOrderActorType.ADMIN,
            eventType: 'EXTENSION_RESOLVED',
            payloadJson: {
              source: 'DISPUTE_MEDIATION',
              extraDays,
              appliedAt: now.toISOString(),
            },
          },
        },
      },
    });
  }

  static claimDeadlineFor(openedAt: Date): Date {
    return resolveClaimDueAt(openedAt);
  }
}
