import { toExactMinorUnits } from 'src/common/utils/money.util';
import { bindObservedIsolatedStage } from 'src/finance/isolated-commerce-stage-observations';
import { lockIsolatedCommerceStage } from 'src/finance/isolated-commerce-stage-authority';
import { getLiveSecurityContext } from 'src/auth/access/security-request-context';
import { withSecurityTransaction } from 'src/auth/access/transactional-enforcement';
import { admitExactTestRefundResolution } from 'src/finance/sit-test-fee-refund-permit';
import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import {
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
  evaluateConsent,
  MONEY_MOVING_RESOLUTIONS,
  resolutionOptionsFor,
  resolveClaimDueAt,
  resolveConsentDueAt,
  type ResolutionContext,
} from './custom-order-dispute-resolution.policy';
import { isRushOrder } from './custom-order-extension.policy';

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
  ownership?: 'unclaimed' | 'mine' | 'others' | 'overdue';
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
      case 'overdue':
        where.claimedByAdminId = null;
        where.claimDueAt = { lt: now };
        where.status = where.status ?? { in: [...ACTIVE_DISPUTE_STATUSES] };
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
          where: {
            claimedByAdminId: null,
            claimDueAt: { lt: now },
            status: { in: [...ACTIVE_DISPUTE_STATUSES] },
          },
        }),
      ]);

    return {
      statusCode: 200,
      message: 'Dispute queue retrieved',
      data: {
        items: items.map((dispute) => this.mapQueueRow(dispute, now)),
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

      proposal: dispute.proposedResolution
        ? {
            resolution: dispute.proposedResolution,
            note: dispute.proposalNote,
            extraDays: dispute.proposalExtraDays,
            refundAmount: dispute.proposalRefundAmount,
            consentBy: dispute.proposalConsentBy,
            respondByAt: dispute.proposalRespondByAt,
            buyerConsentAt: dispute.buyerConsentAt,
            buyerDeclinedAt: dispute.buyerDeclinedAt,
            brandConsentAt: dispute.brandConsentAt,
            brandDeclinedAt: dispute.brandDeclinedAt,
          }
        : null,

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
        },
      },
    };
  }

  async claim(disputeId: string, adminId: string, isolatedPilotId?:string) {
    if(isolatedPilotId){const live=getLiveSecurityContext();if(process.env.ARU_ISOLATED_COMMERCE_RUNTIME!=='exact-commerce-api-v1'||!live||live.transaction||live.operation.route!=='/admin/dispute-queue/:id/claim'||live.operation.actor.id!==adminId||live.operation.policy.scope!=='ADMIN'||!live.operation.requiredAdminPermissions.includes('disputes.claim'))throw new ForbiddenException('Dedicated claimant authority required');}
    const dispute = await this.prisma.customOrderDispute.findUnique({
      where: { id: disputeId },
    });
    if (!dispute) throw new NotFoundException('Dispute not found');

    assertClaimAllowed(dispute, adminId);

    const now = new Date();
    const write=async (tx:Prisma.TransactionClient)=>{
      if(isolatedPilotId){const {run}=await lockIsolatedCommerceStage(tx,isolatedPilotId,'DISPUTE_OPEN');if(run.disputeId!==disputeId||run.claimantId!==adminId)throw new ForbiddenException('Isolated claim mismatch');const fresh=await tx.customOrderDispute.findUniqueOrThrow({where:{id:disputeId}});assertClaimAllowed(fresh,adminId);}
      const updated=await tx.customOrderDispute.updateMany({
      where: { id: disputeId, claimedByAdminId: null },
      data: {
        claimedByAdminId: adminId,
        claimedAt: now,
        assignedAdminId: adminId,
        status:
          dispute.status === CustomOrderDisputeStatus.OPEN
            ? CustomOrderDisputeStatus.ADMIN_REVIEW
            : dispute.status,
      },
    });

    if (updated.count === 0) {
      throw new ForbiddenException('CUSTOM_ORDER_DISPUTE_CLAIMED_BY_ANOTHER_ADMIN');
    }
      if(isolatedPilotId)await bindObservedIsolatedStage(tx,isolatedPilotId,'CLAIM',disputeId);
    };
    if(isolatedPilotId)await withSecurityTransaction(this.prisma,write,{isolationLevel:Prisma.TransactionIsolationLevel.Serializable});
    else await write(this.prisma);

    const order = await this.prisma.customOrder.findUnique({
      where: { id: dispute.customOrderId },
      select: { id: true, buyerId: true, brandId: true },
    });
    if (order && !isolatedPilotId) {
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

    await this.prisma.customOrderDispute.update({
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
    if (decision.approve) {
      await this.prisma.customOrderDispute.update({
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
      await this.prisma.customOrderDispute.update({
        where: { id: disputeId },
        data: {
          handoverRejectedAt: now,
          handoverRejectReason: decision.reason ?? null,
          handoverToAdminId: null,
          handoverRequestedAt: null,
        },
      });
    }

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
    await this.prisma.customOrderDispute.update({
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
      return this.applyResolution(disputeId, adminId, dto, now);
    }

    await this.prisma.customOrderDispute.update({
      where: { id: disputeId },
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
  ) {
    const dispute = await this.prisma.customOrderDispute.findUnique({
      where: { id: disputeId },
      include: this.disputeInclude,
    });
    if (!dispute) throw new NotFoundException('Dispute not found');

    if (dispute.status !== CustomOrderDisputeStatus.AWAITING_PARTY_CONSENT) {
      throw new BadRequestException('CUSTOM_ORDER_DISPUTE_NO_OPEN_PROPOSAL');
    }

    if (party === 'BUYER' && dispute.customOrder.buyerId !== actorId) {
      throw new ForbiddenException('CUSTOM_ORDER_DISPUTE_NOT_YOUR_ORDER');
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
    const patch: Prisma.CustomOrderDisputeUpdateInput =
      party === 'BUYER'
        ? accept
          ? { buyerConsentAt: now }
          : { buyerDeclinedAt: now }
        : accept
          ? { brandConsentAt: now }
          : { brandDeclinedAt: now };

    const updated = await this.prisma.customOrderDispute.update({
      where: { id: disputeId },
      data: patch,
    });

    const verdict = evaluateConsent({
      consentBy: required!,
      buyerConsentAt: updated.buyerConsentAt,
      buyerDeclinedAt: updated.buyerDeclinedAt,
      brandConsentAt: updated.brandConsentAt,
      brandDeclinedAt: updated.brandDeclinedAt,
    });

    if (verdict === 'ACCEPTED') {
      return this.applyResolution(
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
      );
    }

    if (verdict === 'DECLINED') {
      await this.prisma.customOrderDispute.update({
        where: { id: disputeId },
        data: { status: CustomOrderDisputeStatus.ADMIN_REVIEW },
      });
    }

    return this.getDispute(disputeId);
  }

  async resolveExactTestRefund(disputeId:string, adminId:string, permitId:string, isolatedPilotId?:string) {
    const context=getLiveSecurityContext();
    if(!context || context.transaction || context.operation.actor.id!==adminId ||
       context.operation.method!=='POST' || context.operation.route!=='/admin/dispute-queue/:id/test-fee-refund-resolution' ||
       context.operation.policy.sensitivity!=='CRITICAL_CHANGE' || context.operation.policy.scope!=='ADMIN')
      throw new ForbiddenException('Exact verified action required');
    if(!isolatedPilotId||process.env.ARU_ISOLATED_COMMERCE_RUNTIME!=='exact-commerce-api-v1')throw new ForbiddenException('Dedicated isolated stage required');
    return this.applyResolution(disputeId,adminId,{resolution:CustomOrderDisputeResolution.CANCEL_AND_REFUND},new Date(),permitId,isolatedPilotId);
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
    isolatedPermitId?: string,
    isolatedPilotId?: string,
  ) {
    let resolvedOrderId = '';

    const work=async (tx:Prisma.TransactionClient) => {
      if(isolatedPilotId){const {run}=await lockIsolatedCommerceStage(tx,isolatedPilotId,'PERMIT_ISSUED');if(run.disputeId!==disputeId||run.permitId!==isolatedPermitId||run.claimantId!==adminId)throw new ForbiddenException('Isolated resolution stage mismatch');}
      let isolatedRefundId:string|undefined;
      const admission=isolatedPermitId ? await admitExactTestRefundResolution(tx,disputeId,isolatedPermitId,adminId) : null;
      const dispute = await tx.customOrderDispute.findUnique({
        where: { id: disputeId },
        select: { id: true, customOrderId: true },
      });
      if (!dispute) throw new NotFoundException('Dispute not found');
      resolvedOrderId = dispute.customOrderId;
      if(admission){
        if(admission.orderId!==resolvedOrderId||dto.resolution!==CustomOrderDisputeResolution.CANCEL_AND_REFUND) throw new ForbiddenException('Exact permit mismatch');
        const current=await tx.customOrderDispute.findUniqueOrThrow({where:{id:disputeId},include:this.disputeInclude});
        assertOwnedBy(current,adminId);
        assertResolutionAllowed({resolution:dto.resolution,context:this.resolutionContext(current.customOrder,current.reasonType)});
      }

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
          const refund = await this.refundService.initiateRefund(tx, {
            customOrderId: dispute.customOrderId,
            reason: dto.note ?? 'Dispute resolved in the buyer’s favour',
            actorType: CustomOrderActorType.ADMIN,
            actorId: adminId,
          });
          if(admission){
            if(!refund.refundId || refund.alreadyRefunded || refund.paymentAttemptId!==admission.paymentAttemptId) throw new ForbiddenException('Exact refund mismatch');
            isolatedRefundId=refund.refundId;
            const row=await tx.customOrderQueueRefund.findUniqueOrThrow({where:{id:refund.refundId}});
            if(row.customOrderId!==admission.orderId||row.paymentAttemptId!==admission.paymentAttemptId||
               row.status!=='REQUESTED'||row.attempts!==0||row.providerRefundId||row.currency!=='NGN'||
               toExactMinorUnits(row.amount,'NGN')!==admission.netMinor) throw new ForbiddenException('Exact refund mismatch');
          }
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
      if(isolatedPilotId){if(!isolatedRefundId)throw new ForbiddenException('Exact isolated refund required');await bindObservedIsolatedStage(tx,isolatedPilotId,'HANDOFF',isolatedRefundId);}
    };
    if(isolatedPermitId) await withSecurityTransaction(this.prisma,work);
    else await this.prisma.$transaction(work);

    const order = await this.prisma.customOrder.findUnique({
      where: { id: resolvedOrderId },
      select: { id: true, buyerId: true, brandId: true },
    });
    if (order && !isolatedPermitId) {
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

    return this.getDispute(disputeId);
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
