import { presentPaymentBreakdown } from 'src/payment/payment-breakdown';
import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  CustomOrderCheckoutStatus,
  CustomOrderProgressStage,
  CustomOrderStatus,
  CustomOrderTimelineEventType,
  NotificationType,
  PaymentStatus,
  PaymentSubjectType,
  PaymentAttempt,
  Prisma,
  Role,
} from '@prisma/client';
import { ADMIN_PERMISSIONS } from 'src/admin/constants/permissions';
import { PrismaService } from 'src/prisma/prisma.service';
import { PaymentService } from 'src/payment/payment.service';
import { lockPaymentAttempt } from 'src/payment/payment-attempt-query';
import { CustomOrderSideEffectsService } from './custom-order-side-effects.service';
import { CustomOrdersService } from './custom-orders.service';
import { FinancialDocumentsService } from 'src/finance/financial-documents.service';
import { CustomOrderFinanceSyncService } from 'src/finance/custom-order-finance-sync.service';
import { resolveLateCaptureCustomerNotice } from 'src/finance/late-capture-recovery.service';
import { CustomOrderThreadBootstrapService } from 'src/messaging/custom-order-thread-bootstrap.service';
import { VerifyCustomOrderPaymentDto } from './dto/custom-orders.dto';
import { CustomOrderQueueService } from './queue/custom-order-queue.service';
import { loadCustomPaymentOrder } from './custom-payment-order-query';
import { buyerRefundFeeDisclosure } from 'src/payment/paystack-customer-fee';
import { isPaymentReviewActive } from 'src/payment/payment-review-state';
import { minorUnitsEqual } from 'src/common/utils/money.util';

const ACTIVE_PAYMENT_ATTEMPT_STATUSES = new Set([
  'PENDING',
  'REQUIRES_ACTION',
  'PROCESSING',
]);

const CLOSED_CUSTOM_ORDER_STATUSES = new Set<CustomOrderStatus>([
  CustomOrderStatus.REJECTED_BY_BRAND,
  CustomOrderStatus.CANCELLED_BY_BUYER_PRE_ACCEPTANCE,
  CustomOrderStatus.REFUND_IN_PROGRESS,
]);

@Injectable()
export class CustomOrdersPaymentsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly paymentService: PaymentService,
    private readonly sideEffects: CustomOrderSideEffectsService,
    private readonly ordersService: CustomOrdersService,
    private readonly financialDocumentsService: FinancialDocumentsService,
    private readonly customOrderThreadBootstrap: CustomOrderThreadBootstrapService,
    private readonly customOrderFinanceSyncService: CustomOrderFinanceSyncService,
    private readonly queue: CustomOrderQueueService,
  ) {}

  private buyerDisplayName(buyer: any): string {
    return [buyer?.userProfile?.firstName, buyer?.userProfile?.lastName]
      .map((value) => String(value || '').trim())
      .filter(Boolean)
      .join(' ');
  }

  async verifyPayment(
    userId: string,
    customOrderId: string,
    dto: VerifyCustomOrderPaymentDto,
  ) {
    return this.verifyPaymentForOrder(userId, customOrderId, dto);
  }

  private async verifyPaymentForOrder(
    userId: string,
    customOrderId: string,
    dto: VerifyCustomOrderPaymentDto,
    knownAttempt?: PaymentAttempt,
  ) {
    const order = await loadCustomPaymentOrder(
      this.prisma,
      customOrderId,
      userId,
    );

    if (!order) {
      throw new NotFoundException('Custom order not found');
    }

    const attempt =
      knownAttempt ??
      (await this.prisma.paymentAttempt.findUnique({
        where: { reference: dto.reference },
      }));
    if (
      !attempt ||
      attempt.customOrderId !== customOrderId ||
      attempt.buyerId !== userId
    ) {
      throw new BadRequestException(
        'No custom-order payment attempt found for this reference',
      );
    }
    const requestedGateway = this.normalizeGateway(dto.gateway);
    const attemptGateway = this.normalizeGateway(attempt.provider);
    if (requestedGateway !== attemptGateway) {
      throw new BadRequestException(
        'Payment verification gateway does not match the initialized payment attempt',
      );
    }

    const lockedAmount = Number(
      (order.buyerPriceSummaryJson as Record<string, unknown>)?.grandTotal ?? 0,
    );
    const normalizedAttemptCurrency = String(attempt.currency || '')
      .trim()
      .toUpperCase();
    const normalizedOrderCurrency = String(order.currency || '')
      .trim()
      .toUpperCase();
    if (
      !Number.isFinite(lockedAmount) ||
      lockedAmount <= 0 ||
      !normalizedAttemptCurrency ||
      normalizedAttemptCurrency !== normalizedOrderCurrency ||
      !minorUnitsEqual(attempt.amount, lockedAmount, normalizedOrderCurrency)
    ) {
      throw new BadRequestException(
        'Custom-order payment attempt no longer matches the locked order total',
      );
    }

    if (attempt.status === 'PAID') {
      await this.ensurePaidCustomOrderSettlement(attempt.reference);
      return this.toVerifyResult(attempt, order);
    }

    if (this.paymentService.isAttemptTerminalStatus(attempt.status as any)) {
      return this.toVerifyResult(attempt, order);
    }

    const resolvedVerification =
      await this.paymentService.resolveAttemptVerification(attempt as any, dto);
    const nextStatus = resolvedVerification.nextStatus;
    const now = new Date();
    const failureState = this.getFailureState(
      nextStatus,
      this.getProviderFailureMessage(
        this.asObject(attempt.responseSnapshot),
        resolvedVerification.responseSnapshotPatch,
        resolvedVerification.eventPayload,
      ),
    );
    const brand =
      nextStatus === 'PAID' ? { ownerId: order.brandOwnerId } : null;

    const transitionResult = await this.prisma.$transaction(async (tx) => {
      const lockedAttempt = await lockPaymentAttempt(tx, dto.reference);
      const [currentOrder] = await tx.$queryRaw<
        Array<{
          status: CustomOrderStatus;
          paymentStatus: PaymentStatus;
          currency: string;
          buyerPriceSummaryJson: Prisma.JsonValue;
          cancelledAt: Date | null;
        }>
      >`SELECT status, "paymentStatus", currency, "buyerPriceSummaryJson", "cancelledAt" FROM "CustomOrder" WHERE id = ${customOrderId}::uuid AND "buyerId" = ${userId}::uuid FOR UPDATE`;
      if (!currentOrder) {
        throw new NotFoundException('Custom order not found');
      }

      if (
        !lockedAttempt ||
        lockedAttempt.customOrderId !== customOrderId ||
        lockedAttempt.buyerId !== userId
      ) {
        throw new BadRequestException(
          'No custom-order payment attempt found for this reference',
        );
      }

      if (
        this.paymentService.isAttemptTerminalStatus(lockedAttempt.status as any)
      ) {
        return {
          attempt: lockedAttempt,
          transitionedToPaid: false,
          capturedWithoutObligation: false,
        };
      }

      if (!this.isCustomOrderStillPayable(currentOrder, attempt)) {
        const capturedWithoutObligation = nextStatus === 'PAID';
        const conflictStatus = capturedWithoutObligation ? 'CANCELLED' : nextStatus;
        const conflictTerminal = ['FAILED', 'CANCELLED', 'EXPIRED'].includes(conflictStatus);
        const updated = await tx.paymentAttempt.update({
          where: { reference: dto.reference },
          data: {
            status: conflictStatus,
            finalizedAt: conflictTerminal ? now : lockedAttempt.finalizedAt,
            lastVerifiedAt: now,
            providerReference:
              resolvedVerification.providerReference ??
              lockedAttempt.providerReference,
            providerChannel:
              resolvedVerification.providerChannel ??
              lockedAttempt.providerChannel ??
              lockedAttempt.channel,
            responseSnapshot: {
              ...(this.asObject(lockedAttempt.responseSnapshot) ?? {}),
              ...(resolvedVerification.responseSnapshotPatch ?? {}),
              customOrderStateChangedAt: now.toISOString(),
              customOrderStatusAtVerification: currentOrder.status,
            } as Prisma.InputJsonValue,
            failureCode: capturedWithoutObligation
              ? 'CUSTOM_ORDER_STATE_CHANGED'
              : failureState.failureCode,
            failureMessage: capturedWithoutObligation
              ? 'The custom order changed before this payment was confirmed. Finance will review and refund or reconcile it.'
              : failureState.failureMessage,
          },
        });
        await tx.paymentEvent.create({
          data: {
            paymentAttemptId: updated.id,
            type: 'CUSTOM_ORDER_STATE_CHANGED_BEFORE_SETTLEMENT',
            source: 'verify',
            payload: {
              providerStatus: nextStatus,
              orderStatus: currentOrder.status,
              orderPaymentStatus: currentOrder.paymentStatus,
              customOrderId,
              subjectType: PaymentSubjectType.CUSTOM_ORDER,
            },
          },
        });
        return {
          attempt: updated,
          transitionedToPaid: false,
          capturedWithoutObligation,
        };
      }

      const promisedProductionAt =
        nextStatus === 'PAID'
          ? new Date(
              now.getTime() +
                order.productionLeadDaysSnapshot * 24 * 60 * 60 * 1000,
            )
          : null;
      const promisedDispatchAt = promisedProductionAt;
      const promisedDeliveryAt =
        nextStatus === 'PAID' && promisedDispatchAt
          ? new Date(
              promisedDispatchAt.getTime() +
                order.deliveryMaxDaysSnapshot * 24 * 60 * 60 * 1000,
            )
          : null;

      const updated = await tx.paymentAttempt.update({
        where: { reference: dto.reference },
        data: {
          status: nextStatus,
          confirmedAt: nextStatus === 'PAID' ? now : lockedAttempt.confirmedAt,
          finalizedAt: ['PAID', 'FAILED', 'CANCELLED', 'EXPIRED'].includes(
            nextStatus,
          )
            ? now
            : lockedAttempt.finalizedAt,
          lastVerifiedAt: now,
          providerReference:
            resolvedVerification.providerReference ??
            lockedAttempt.providerReference,
          providerTransactionId:
            resolvedVerification.providerTransactionId ??
            lockedAttempt.providerTransactionId,
          providerAccessCode:
            resolvedVerification.providerAccessCode ??
            lockedAttempt.providerAccessCode,
          providerChannel:
            resolvedVerification.providerChannel ??
            lockedAttempt.providerChannel ??
            lockedAttempt.channel,
          channel:
            resolvedVerification.providerChannel ?? lockedAttempt.channel,
          responseSnapshot: resolvedVerification.responseSnapshotPatch
            ? ({
                ...(this.asObject(lockedAttempt.responseSnapshot) ?? {}),
                ...resolvedVerification.responseSnapshotPatch,
              } as Prisma.InputJsonValue)
            : lockedAttempt.responseSnapshot,
          failureCode: failureState.failureCode,
          failureMessage: failureState.failureMessage,
        },
      });

      await tx.customOrder.update({
        where: { id: customOrderId },
        data: {
          paymentStatus: this.mapAttemptStatusToPaymentStatus(nextStatus),
          status:
            nextStatus === 'PAID'
              ? CustomOrderStatus.ACCEPTED
              : CustomOrderStatus.PENDING_PAYMENT,
          acceptedAt: nextStatus === 'PAID' ? now : undefined,
          promisedProductionAt:
            nextStatus === 'PAID' ? promisedProductionAt : undefined,
          promisedDispatchAt:
            nextStatus === 'PAID' ? promisedDispatchAt : undefined,
          promisedDeliveryAt:
            nextStatus === 'PAID' ? promisedDeliveryAt : undefined,
          currentProgressStage:
            nextStatus === 'PAID'
              ? CustomOrderProgressStage.ORDER_RECEIVED
              : undefined,
          currentProgressStageEnteredAt:
            nextStatus === 'PAID' ? now : undefined,
          lastBrandProgressUpdateAt: nextStatus === 'PAID' ? now : undefined,
          progressEvents:
            nextStatus === 'PAID' && brand?.ownerId
              ? {
                  create: {
                    stage: CustomOrderProgressStage.ORDER_RECEIVED,
                    note: 'Order auto-accepted after payment confirmation.',
                    changedById: brand.ownerId,
                    staleThresholdAt: new Date(
                      now.getTime() + 24 * 60 * 60 * 1000,
                    ),
                  },
                }
              : undefined,
        },
      });

      await tx.paymentEvent.create({
        data: {
          paymentAttemptId: updated.id,
          type: resolvedVerification.awaitingProviderConfirmation
            ? 'VERIFICATION_PENDING_PROVIDER_CONFIRMATION'
            : `STATUS_${nextStatus}`,
          source: 'verify',
          payload: {
            ...(resolvedVerification.eventPayload ?? {}),
            gateway: dto.gateway,
            providerStatus: nextStatus,
            verifiedAt: now.toISOString(),
            subjectType: PaymentSubjectType.CUSTOM_ORDER,
            customOrderId,
            awaitingProviderConfirmation:
              resolvedVerification.awaitingProviderConfirmation,
          },
        },
      });

      await tx.customOrderTimelineEvent.create({
        data: {
          customOrderId,
          actorType: 'SYSTEM',
          eventType:
            nextStatus === 'PAID' ? 'PAYMENT_CONFIRMED' : 'PAYMENT_INITIALIZED',
          payloadJson: {
            reference: updated.reference,
            status: nextStatus,
            awaitingProviderConfirmation:
              resolvedVerification.awaitingProviderConfirmation,
            autoAccepted: nextStatus === 'PAID',
          },
        },
      });

      if (nextStatus === 'PAID') {
        await this.applyPaidCustomOrderSettlement(tx, {
          customOrderId,
          brandId: order.brandId,
          grossAmount: lockedAmount,
          currency: order.currency,
          effectiveAt: order.createdAt,
          releaseEligibleAt: now,
        });
        await this.financialDocumentsService.issueBuyerReceipt(tx, {
          paymentAttemptId: updated.id,
          customOrderId,
          currency: order.currency,
          grossAmount: lockedAmount,
          settlementCurrency:
            lockedAttempt.settlementCurrency ?? order.currency,
          settlementAmount: Number(
            lockedAttempt.settlementAmount ?? lockedAmount,
          ),
          lineItems: [
            {
              label: `Custom order ${customOrderId.slice(0, 8)}`,
              amount: lockedAmount,
            },
          ],
        });
      }

      return {
        attempt: updated,
        transitionedToPaid: nextStatus === 'PAID',
        capturedWithoutObligation: false,
      };
    });

    const updatedAttempt = transitionResult.attempt;

    if (transitionResult.capturedWithoutObligation) {
      await this.paymentService.recordCaptureWithoutObligation(
        updatedAttempt as any,
        resolvedVerification,
        'custom-order-verify',
      );
    }

    if (transitionResult.transitionedToPaid) {
      await this.paymentService.rememberVerifiedCheckoutCard(
        updatedAttempt,
        resolvedVerification.providerAuthorization,
      );
      const buyerDisplayName = this.buyerDisplayName(order.buyer);
      const buyerFirstName = order.buyer.userProfile?.firstName ?? '';
      const buyerLastName = order.buyer.userProfile?.lastName ?? '';
      const buyerName =
        buyerDisplayName || String(order.buyer?.username || 'Buyer');

      await this.sideEffects.enqueueNotification({
        customOrderId,
        recipientIds: [order.buyerId],
        notificationType: 'CUSTOM_ORDER_PAYMENT_RECEIVED' as NotificationType,
        payload: {
          customOrderId,
          sourceTitle: order.sourceTitleSnapshot || 'Untitled custom order',
          sourceBrandName: order.sourceBrandNameSnapshot || 'the brand',
          orderAmount: lockedAmount,
          currency: order.currency,
          buyerDisplayName: buyerDisplayName || undefined,
          buyerFirstName: buyerFirstName || undefined,
          buyerLastName: buyerLastName || undefined,
          buyerUsername: order.buyer?.username || undefined,
          buyerEmail: order.buyer?.email || undefined,
          targetUrl: `/custom-orders/${customOrderId}`,
          message: `Payment received and ${order.sourceBrandNameSnapshot || 'the brand'} has been auto-confirmed for your custom order.`,
        },
        dedupeMs: 5 * 60 * 1000,
      });

      if (brand?.ownerId) {
        await this.customOrderThreadBootstrap.ensureOrderPlacedThread({
          customOrderId,
          status: CustomOrderStatus.ACCEPTED,
          brandId: order.brandId,
          buyerId: order.buyerId,
          brandOwnerUserId: brand.ownerId,
          actorId: order.buyerId,
          buyerDisplayName: buyerName,
          sourceTitle: order.sourceTitleSnapshot || 'Untitled custom order',
        });
        await this.sideEffects.enqueueNotification({
          customOrderId,
          recipientIds: [brand.ownerId],
          notificationType: 'CUSTOM_ORDER_REVIEW_REQUIRED' as NotificationType,
          payload: {
            customOrderId,
            sourceTitle: order.sourceTitleSnapshot || 'Untitled custom order',
            brandName: order.sourceBrandNameSnapshot,
            sourceBrandName: order.sourceBrandNameSnapshot || 'the brand',
            buyerName,
            buyerDisplayName: buyerDisplayName || undefined,
            buyerFirstName: buyerFirstName || undefined,
            buyerLastName: buyerLastName || undefined,
            buyerUsername: order.buyer?.username || undefined,
            buyerEmail: order.buyer?.email || undefined,
            orderAmount: lockedAmount,
            currency: order.currency,
            targetUrl: `/studio/custom-orders/${customOrderId}`,
            message: `Payment confirmed for ${customOrderId.slice(0, 8)}. The order was auto-accepted and is ready for production updates.`,
          },
          dedupeMs: 5 * 60 * 1000,
        });
      }

      await this.notifyFinanceAdminsOfCustomOrderPayment({
        customOrderId,
        buyerId: order.buyerId,
        reference: updatedAttempt.reference,
        amount: lockedAmount,
        currency: order.currency,
        sourceTitle: order.sourceTitleSnapshot || 'Untitled custom order',
      });
    }

    return this.toVerifyResult(updatedAttempt, order);
  }

  async verifyPaymentByReference(
    userId: string,
    dto: VerifyCustomOrderPaymentDto,
  ) {
    const attempt = await this.prisma.paymentAttempt.findUnique({
      where: { reference: dto.reference },
    });

    if (
      !attempt ||
      attempt.subjectType !== PaymentSubjectType.CUSTOM_ORDER ||
      attempt.buyerId !== userId
    ) {
      throw new BadRequestException(
        'No custom-order payment attempt found for this reference',
      );
    }

    if (attempt.customOrderId) {
      return this.verifyPaymentForOrder(
        userId,
        attempt.customOrderId,
        dto,
        attempt,
      );
    }

    if (!attempt.checkoutIntentId) {
      throw new BadRequestException(
        'Custom-order payment attempt is missing its checkout intent reference',
      );
    }

    const requestedGateway = this.normalizeGateway(dto.gateway);
    const attemptGateway = this.normalizeGateway(attempt.provider);
    if (requestedGateway !== attemptGateway) {
      throw new BadRequestException(
        'Payment verification gateway does not match the initialized payment attempt',
      );
    }

    const intent = await this.prisma.customOrderCheckoutIntent.findFirst({
      where: { id: attempt.checkoutIntentId, buyerId: userId },
      select: {
        id: true,
        buyerPriceSummaryJson: true,
        currency: true,
      },
    });

    if (!intent) {
      throw new NotFoundException('Custom order checkout intent not found');
    }

    const lockedAmount = Number(
      (intent.buyerPriceSummaryJson as Record<string, unknown>)?.grandTotal ??
        0,
    );
    const normalizedAttemptCurrency = String(attempt.currency || '')
      .trim()
      .toUpperCase();
    const normalizedIntentCurrency = String(intent.currency || '')
      .trim()
      .toUpperCase();
    if (
      !Number.isFinite(lockedAmount) ||
      lockedAmount <= 0 ||
      !normalizedAttemptCurrency ||
      normalizedAttemptCurrency !== normalizedIntentCurrency ||
      !minorUnitsEqual(attempt.amount, lockedAmount, normalizedIntentCurrency)
    ) {
      throw new BadRequestException(
        'Custom-order payment attempt no longer matches the locked order total',
      );
    }

    if (attempt.status === 'PAID') {
      await this.ensurePaidCustomOrderSettlement(attempt.reference);
      const refreshedAttempt = await this.prisma.paymentAttempt.findUnique({
        where: { reference: dto.reference },
      });
      const customOrderId = refreshedAttempt?.customOrderId ?? undefined;
      if (customOrderId) {
        const order = await this.prisma.customOrder.findUnique({
          where: { id: customOrderId },
          select: { id: true, currency: true, buyerPriceSummaryJson: true },
        });
        if (order) {
          return this.toVerifyResult(refreshedAttempt ?? attempt, order);
        }
      }
      return this.toVerifyResultWithSummary(refreshedAttempt ?? attempt, {
        amount: lockedAmount,
        currency: intent.currency,
        customOrderId,
      });
    }

    if (this.paymentService.isAttemptTerminalStatus(attempt.status as any)) {
      await this.markCheckoutSessionAbandoned(
        attempt.checkoutIntentId,
        attempt,
      );
      return this.toVerifyResultWithSummary(attempt, {
        amount: lockedAmount,
        currency: intent.currency,
        customOrderId: undefined,
      });
    }

    const resolvedVerification =
      await this.paymentService.resolveAttemptVerification(attempt as any, dto);
    const nextStatus = resolvedVerification.nextStatus;
    const now = new Date();
    const failureState = this.getFailureState(
      nextStatus,
      this.getProviderFailureMessage(
        this.asObject(attempt.responseSnapshot),
        resolvedVerification.responseSnapshotPatch,
        resolvedVerification.eventPayload,
      ),
    );

    const transitionResult = await this.prisma.$transaction(async (tx) => {
      const lockedAttempt = await lockPaymentAttempt(tx, dto.reference);

      if (
        !lockedAttempt ||
        lockedAttempt.subjectType !== PaymentSubjectType.CUSTOM_ORDER ||
        lockedAttempt.buyerId !== userId
      ) {
        throw new BadRequestException(
          'No custom-order payment attempt found for this reference',
        );
      }

      if (
        this.paymentService.isAttemptTerminalStatus(lockedAttempt.status as any)
      ) {
        return {
          attempt: lockedAttempt,
          transitionedToPaid: false,
        };
      }

      const updated = await tx.paymentAttempt.update({
        where: { reference: dto.reference },
        data: {
          status: nextStatus,
          confirmedAt: nextStatus === 'PAID' ? now : lockedAttempt.confirmedAt,
          finalizedAt: ['PAID', 'FAILED', 'CANCELLED', 'EXPIRED'].includes(
            nextStatus,
          )
            ? now
            : lockedAttempt.finalizedAt,
          lastVerifiedAt: now,
          providerReference:
            resolvedVerification.providerReference ??
            lockedAttempt.providerReference,
          providerTransactionId:
            resolvedVerification.providerTransactionId ??
            lockedAttempt.providerTransactionId,
          providerAccessCode:
            resolvedVerification.providerAccessCode ??
            lockedAttempt.providerAccessCode,
          providerChannel:
            resolvedVerification.providerChannel ??
            lockedAttempt.providerChannel ??
            lockedAttempt.channel,
          channel:
            resolvedVerification.providerChannel ?? lockedAttempt.channel,
          responseSnapshot: resolvedVerification.responseSnapshotPatch
            ? ({
                ...(this.asObject(lockedAttempt.responseSnapshot) ?? {}),
                ...resolvedVerification.responseSnapshotPatch,
              } as Prisma.InputJsonValue)
            : lockedAttempt.responseSnapshot,
          failureCode: failureState.failureCode,
          failureMessage: failureState.failureMessage,
        },
      });

      await tx.paymentEvent.create({
        data: {
          paymentAttemptId: updated.id,
          type: resolvedVerification.awaitingProviderConfirmation
            ? 'VERIFICATION_PENDING_PROVIDER_CONFIRMATION'
            : `STATUS_${nextStatus}`,
          source: 'verify',
          payload: {
            ...(resolvedVerification.eventPayload ?? {}),
            gateway: dto.gateway,
            providerStatus: nextStatus,
            verifiedAt: now.toISOString(),
            subjectType: PaymentSubjectType.CUSTOM_ORDER,
            checkoutIntentId: lockedAttempt.checkoutIntentId,
            awaitingProviderConfirmation:
              resolvedVerification.awaitingProviderConfirmation,
          },
        },
      });

      return {
        attempt: updated,
        transitionedToPaid: nextStatus === 'PAID',
      };
    });

    const updatedAttempt = transitionResult.attempt;

    if (transitionResult.transitionedToPaid) {
      await this.paymentService.rememberVerifiedCheckoutCard(
        updatedAttempt,
        resolvedVerification.providerAuthorization,
      );
      await this.ensurePaidCustomOrderSettlement(updatedAttempt.reference);
      const refreshedAttempt = await this.prisma.paymentAttempt.findUnique({
        where: { reference: dto.reference },
      });
      const customOrderId = refreshedAttempt?.customOrderId ?? undefined;
      if (customOrderId) {
        const order = await this.prisma.customOrder.findUnique({
          where: { id: customOrderId },
          select: { id: true, currency: true, buyerPriceSummaryJson: true },
        });
        if (order) {
          return this.toVerifyResult(refreshedAttempt ?? updatedAttempt, order);
        }
      }
      return this.toVerifyResultWithSummary(
        refreshedAttempt ?? updatedAttempt,
        {
          amount: lockedAmount,
          currency: intent.currency,
          customOrderId,
        },
      );
    }

    if (['FAILED', 'CANCELLED', 'EXPIRED'].includes(updatedAttempt.status)) {
      await this.markCheckoutSessionAbandoned(
        attempt.checkoutIntentId,
        updatedAttempt,
      );
    }

    return this.toVerifyResultWithSummary(updatedAttempt, {
      amount: lockedAmount,
      currency: intent.currency,
      customOrderId: undefined,
    });
  }

  async reconcilePaidAttemptByReference(reference: string) {
    const attempt = await this.prisma.paymentAttempt.findUnique({
      where: { reference },
      select: {
        reference: true,
        customOrderId: true,
        subjectType: true,
        status: true,
      },
    });

    if (
      !attempt ||
      attempt.subjectType !== PaymentSubjectType.CUSTOM_ORDER ||
      attempt.status !== 'PAID'
    ) {
      return { reconciled: false };
    }

    const reconciliation = await this.ensurePaidCustomOrderSettlement(
      attempt.reference,
    );
    return {
      reconciled: Boolean(reconciliation),
      customOrderId:
        reconciliation?.customOrderId ?? attempt.customOrderId ?? null,
    };
  }

  private async ensurePaidCustomOrderSettlement(reference: string) {
    let unclaimedCapture: PaymentAttempt | null = null;
    const reconciliation = await this.prisma.$transaction(async (tx) => {
      const attempt = await lockPaymentAttempt(tx, reference);

      if (!attempt || attempt.status !== 'PAID') {
        return null;
      }
      if (!attempt.buyerId) {
        return null;
      }

      let resolvedCustomOrderId = attempt.customOrderId ?? null;

      if (!resolvedCustomOrderId && attempt.checkoutIntentId) {
        const existingByIntent = await tx.customOrder.findUnique({
          where: { checkoutIntentId: attempt.checkoutIntentId },
          select: { id: true },
        });
        if (existingByIntent) {
          resolvedCustomOrderId = existingByIntent.id;
        } else {
          const intent = await tx.customOrderCheckoutIntent.findUnique({
            where: { id: attempt.checkoutIntentId },
          });

          if (!intent) {
            return null;
          }

          const consumedAt = new Date();
          const intentClaim = await tx.customOrderCheckoutIntent.updateMany({
            where: {
              id: intent.id,
              buyerId: attempt.buyerId,
              consumedAt: null,
            },
            data: { consumedAt },
          });

          let shouldCreate = true;
          if (intentClaim.count === 0) {
            const existingAfterClaim = await tx.customOrder.findUnique({
              where: { checkoutIntentId: intent.id },
              select: { id: true },
            });
            if (existingAfterClaim) {
              resolvedCustomOrderId = existingAfterClaim.id;
              shouldCreate = false;
            }
          }

          if (shouldCreate) {
            const createInput =
              await this.ordersService.buildPaidOrderCreateInput({
                intent,
                buyerId: attempt.buyerId,
                paymentReference: attempt.reference,
                paymentMethod: attempt.paymentMethod,
                confirmedAt: attempt.confirmedAt,
              });
            try {
              const created = await tx.customOrder.create({
                data: createInput,
                select: { id: true },
              });
              resolvedCustomOrderId = created.id;
            } catch (error) {
              if (
                error instanceof Prisma.PrismaClientKnownRequestError &&
                error.code === 'P2002'
              ) {
                const existingDuplicate = await tx.customOrder.findUnique({
                  where: { checkoutIntentId: intent.id },
                  select: { id: true },
                });
                resolvedCustomOrderId = existingDuplicate?.id ?? null;
              } else {
                throw error;
              }
            }
          }
        }

        if (
          resolvedCustomOrderId &&
          resolvedCustomOrderId !== attempt.customOrderId
        ) {
          await tx.paymentAttempt.update({
            where: { id: attempt.id },
            data: { customOrderId: resolvedCustomOrderId },
          });
        }
      }

      if (!resolvedCustomOrderId) {
        return null;
      }

      const queueBrand = await tx.customOrder.findUnique({
        where: { id: resolvedCustomOrderId },
        select: { brandId: true },
      });
      if (queueBrand) await this.queue.lockBrand(tx, queueBrand.brandId);

      const claim = await this.claimCustomOrderCapture(
        tx,
        attempt,
        resolvedCustomOrderId,
      );
      if (claim === 'CLOSED') {
        return null;
      }
      if (claim === 'NO_OBLIGATION') {
        const unclaimedAt = new Date();
        unclaimedCapture = await tx.paymentAttempt.update({
          where: { id: attempt.id },
          data: {
            status: 'CANCELLED',
            finalizedAt: attempt.finalizedAt ?? unclaimedAt,
            failureCode: 'CUSTOM_ORDER_STATE_CHANGED',
            failureMessage:
              'The custom order changed before this payment was confirmed. Finance will review and refund or reconcile it.',
            responseSnapshot: {
              ...(this.asObject(attempt.responseSnapshot) ?? {}),
              customOrderStateChangedAt: unclaimedAt.toISOString(),
              customOrderCaptureUnclaimed: true,
            } as Prisma.InputJsonValue,
          },
        });
        await tx.paymentEvent.create({
          data: {
            paymentAttemptId: attempt.id,
            type: 'CUSTOM_ORDER_STATE_CHANGED_BEFORE_SETTLEMENT',
            source: 'settlement',
            payload: {
              customOrderId: resolvedCustomOrderId,
              subjectType: PaymentSubjectType.CUSTOM_ORDER,
              previousStatus: 'PAID',
            },
          },
        });
        return null;
      }

      await tx.customOrder.updateMany({
        where: { id: resolvedCustomOrderId, paymentReference: null },
        data: { paymentReference: attempt.reference },
      });

      const order = await loadCustomPaymentOrder(
        tx,
        resolvedCustomOrderId,
        attempt.buyerId,
      );

      if (!order) {
        return null;
      }

      if (order.queuePolicyVersion) {
        if (!order.cancelledAt)
          await this.applyPaidCustomOrderSettlement(tx, {
            customOrderId: order.id,
            brandId: order.brandId,
            grossAmount: Number(
              (order.buyerPriceSummaryJson as Record<string, unknown>)
                ?.grandTotal ?? 0,
            ),
            currency: order.currency,
            effectiveAt: order.createdAt,
            releaseEligibleAt: order.activatedAt ?? order.createdAt,
          });
        return null;
      }

      const now = new Date();
      const acceptedAt = order.acceptedAt ?? attempt.confirmedAt ?? now;
      const promisedProductionAt =
        order.promisedProductionAt ??
        new Date(
          acceptedAt.getTime() +
            order.productionLeadDaysSnapshot * 24 * 60 * 60 * 1000,
        );
      const promisedDispatchAt =
        order.promisedDispatchAt ?? promisedProductionAt;
      const promisedDeliveryAt =
        order.promisedDeliveryAt ??
        new Date(
          promisedDispatchAt.getTime() +
            order.deliveryMaxDaysSnapshot * 24 * 60 * 60 * 1000,
        );

      const brand = { ownerId: order.brandOwnerId };

      const existingTimeline = await tx.customOrderTimelineEvent.findFirst({
        where: {
          customOrderId: order.id,
          eventType: CustomOrderTimelineEventType.PAYMENT_CONFIRMED,
        },
        select: { id: true },
      });

      const existingOrderReceivedProgress =
        await tx.customOrderProgressEvent.findFirst({
          where: {
            customOrderId: order.id,
            stage: CustomOrderProgressStage.ORDER_RECEIVED,
          },
          select: { id: true },
        });

      await tx.customOrder.update({
        where: { id: order.id },
        data: {
          paymentStatus: PaymentStatus.PAID,
          status:
            order.status === CustomOrderStatus.PENDING_PAYMENT
              ? CustomOrderStatus.ACCEPTED
              : order.status,
          acceptedAt,
          promisedProductionAt,
          promisedDispatchAt,
          promisedDeliveryAt,
          currentProgressStage:
            order.currentProgressStage === CustomOrderProgressStage.ORDER_PLACED
              ? CustomOrderProgressStage.ORDER_RECEIVED
              : order.currentProgressStage,
          currentProgressStageEnteredAt:
            order.currentProgressStage === CustomOrderProgressStage.ORDER_PLACED
              ? acceptedAt
              : (order.currentProgressStageEnteredAt ?? acceptedAt),
          lastBrandProgressUpdateAt:
            order.lastBrandProgressUpdateAt ?? acceptedAt,
        },
      });

      if (attempt.checkoutIntentId) {
        await tx.customOrderCheckoutSession.updateMany({
          where: { checkoutIntentId: attempt.checkoutIntentId },
          data: {
            status: CustomOrderCheckoutStatus.PAID_CONFIRMED,
            paidConfirmedAt: acceptedAt,
            customOrderId: order.id,
            lastAttemptId: attempt.id,
            lastAttemptReference: attempt.reference,
            lastAttemptStatus: attempt.status,
            resumePath: `/custom-orders/${order.id}`,
            abandonedAt: null,
          },
        });
      }

      if (!existingOrderReceivedProgress && brand?.ownerId) {
        await tx.customOrderProgressEvent.create({
          data: {
            customOrderId: order.id,
            stage: CustomOrderProgressStage.ORDER_RECEIVED,
            note: 'Order auto-accepted after payment confirmation.',
            changedById: brand.ownerId,
            staleThresholdAt: new Date(
              acceptedAt.getTime() + 24 * 60 * 60 * 1000,
            ),
          },
        });
      }

      if (!existingTimeline) {
        await tx.customOrderTimelineEvent.create({
          data: {
            customOrderId: order.id,
            actorType: 'SYSTEM',
            eventType: CustomOrderTimelineEventType.PAYMENT_CONFIRMED,
            payloadJson: {
              reference: attempt.reference,
              status: 'PAID',
              awaitingProviderConfirmation: false,
              autoAccepted: true,
            },
          },
        });
      }

      const grandTotal = Number(
        (order.buyerPriceSummaryJson as Record<string, unknown>)?.grandTotal ??
          0,
      );

      await this.applyPaidCustomOrderSettlement(tx, {
        customOrderId: order.id,
        brandId: order.brandId,
        grossAmount: grandTotal,
        currency: order.currency,
        effectiveAt: order.createdAt,
        releaseEligibleAt: acceptedAt,
      });
      await this.financialDocumentsService.issueBuyerReceipt(tx, {
        paymentAttemptId: attempt.id,
        customOrderId: order.id,
        currency: order.currency,
        grossAmount: grandTotal,
        settlementCurrency: attempt.settlementCurrency ?? order.currency,
        settlementAmount: Number(attempt.settlementAmount ?? grandTotal),
        lineItems: [
          {
            label: `Custom order ${order.id.slice(0, 8)}`,
            amount: grandTotal,
          },
        ],
      });

      return {
        customOrderId: order.id,
        buyerId: order.buyerId,
        brandId: order.brandId,
        brandOwnerId: brand?.ownerId ?? null,
        reference: attempt.reference,
        currency: order.currency,
        amount: grandTotal,
        sourceTitle: order.sourceTitleSnapshot || 'Untitled custom order',
        sourceBrandName: order.sourceBrandNameSnapshot || 'the brand',
        buyer: order.buyer,
        shouldNotify: !existingTimeline,
      };
    });

    const unclaimed = unclaimedCapture as PaymentAttempt | null;
    if (unclaimed) {
      await this.paymentService.recordCaptureWithoutObligation(
        unclaimed,
        {
          eventPayload: { reason: 'CUSTOM_ORDER_CAPTURE_UNCLAIMED' },
          responseSnapshotPatch: this.asObject(unclaimed.responseSnapshot),
          providerTransactionId: unclaimed.providerTransactionId,
        },
        'custom-order-settlement',
      );
    }

    if (!reconciliation) {
      return null;
    }
    if (!reconciliation.shouldNotify) {
      return reconciliation;
    }

    const buyerDisplayName = this.buyerDisplayName(reconciliation.buyer);
    const buyerFirstName = reconciliation.buyer.userProfile?.firstName ?? '';
    const buyerLastName = reconciliation.buyer.userProfile?.lastName ?? '';

    await this.sideEffects.enqueueNotification({
      customOrderId: reconciliation.customOrderId,
      recipientIds: [reconciliation.buyerId],
      notificationType: 'CUSTOM_ORDER_PAYMENT_RECEIVED' as NotificationType,
      payload: {
        customOrderId: reconciliation.customOrderId,
        sourceTitle: reconciliation.sourceTitle,
        sourceBrandName: reconciliation.sourceBrandName,
        orderAmount: reconciliation.amount,
        currency: reconciliation.currency,
        buyerDisplayName: buyerDisplayName || undefined,
        buyerFirstName: buyerFirstName || undefined,
        buyerLastName: buyerLastName || undefined,
        buyerUsername: reconciliation.buyer?.username || undefined,
        buyerEmail: reconciliation.buyer?.email || undefined,
        targetUrl: `/custom-orders/${reconciliation.customOrderId}`,
        message: `Payment received and ${reconciliation.sourceBrandName} has been auto-confirmed for your custom order.`,
      },
      dedupeMs: 5 * 60 * 1000,
    });

    if (reconciliation.brandOwnerId) {
      await this.customOrderThreadBootstrap.ensureOrderPlacedThread({
        customOrderId: reconciliation.customOrderId,
        status: CustomOrderStatus.ACCEPTED,
        brandId: reconciliation.brandId,
        buyerId: reconciliation.buyerId,
        brandOwnerUserId: reconciliation.brandOwnerId,
        actorId: reconciliation.buyerId,
        buyerDisplayName:
          buyerDisplayName || String(reconciliation.buyer?.username || 'Buyer'),
        sourceTitle: reconciliation.sourceTitle,
      });
      await this.sideEffects.enqueueNotification({
        customOrderId: reconciliation.customOrderId,
        recipientIds: [reconciliation.brandOwnerId],
        notificationType: 'CUSTOM_ORDER_REVIEW_REQUIRED' as NotificationType,
        payload: {
          customOrderId: reconciliation.customOrderId,
          brandName: reconciliation.sourceBrandName,
          sourceTitle: reconciliation.sourceTitle,
          sourceBrandName: reconciliation.sourceBrandName,
          buyerName:
            buyerDisplayName ||
            String(reconciliation.buyer?.username || 'Buyer'),
          buyerDisplayName: buyerDisplayName || undefined,
          buyerFirstName: buyerFirstName || undefined,
          buyerLastName: buyerLastName || undefined,
          buyerUsername: reconciliation.buyer?.username || undefined,
          buyerEmail: reconciliation.buyer?.email || undefined,
          orderAmount: reconciliation.amount,
          currency: reconciliation.currency,
          targetUrl: `/studio/custom-orders/${reconciliation.customOrderId}`,
          message: `Payment confirmed for ${reconciliation.customOrderId.slice(0, 8)}. The order was auto-accepted and is ready for production updates.`,
        },
        dedupeMs: 5 * 60 * 1000,
      });
    }

    await this.notifyFinanceAdminsOfCustomOrderPayment({
      customOrderId: reconciliation.customOrderId,
      buyerId: reconciliation.buyerId,
      reference: reconciliation.reference,
      amount: reconciliation.amount,
      currency: reconciliation.currency,
      sourceTitle: reconciliation.sourceTitle,
    });

    return reconciliation;
  }

  private async applyPaidCustomOrderSettlement(
    tx: Prisma.TransactionClient,
    params: {
      customOrderId: string;
      brandId: string;
      grossAmount: number;
      currency: string;
      effectiveAt: Date;
      releaseEligibleAt: Date;
    },
  ) {
    await this.queue.admitPaid(tx, params.customOrderId);
    return this.customOrderFinanceSyncService.applyPaidSettlement(tx, params);
  }

  async listBuyerPaymentAttempts(userId: string, customOrderId: string) {
    const order = await this.prisma.customOrder.findFirst({
      where: { id: customOrderId, buyerId: userId },
      select: { id: true, checkoutIntentId: true, unifiedCheckoutSessionId: true },
    });
    if (!order) {
      throw new NotFoundException('Custom order not found');
    }

    const attempts = await this.prisma.paymentAttempt.findMany({
      where: {
        buyerId: userId,
        OR: [
          { customOrderId: order.id },
          ...(order.unifiedCheckoutSessionId
            ? [{ subjectType: PaymentSubjectType.UNIFIED_CHECKOUT, checkoutSessionId: order.unifiedCheckoutSessionId }]
            : []),
          ...(order.checkoutIntentId
            ? [
                { checkoutIntentId: order.checkoutIntentId },
                {
                  checkoutIntentLinks: {
                    some: { checkoutIntentId: order.checkoutIntentId },
                  },
                },
              ]
            : []),
        ],
      },
      orderBy: { createdAt: 'desc' },
    });

    return {
      statusCode: 200,
      message: 'Custom order payment attempts retrieved',
      data: attempts.map((attempt) => {
        const fee = buyerRefundFeeDisclosure(attempt, true);
        const amount = Number(attempt.amount);
        const snapshot = attempt.responseSnapshot && typeof attempt.responseSnapshot === 'object' && !Array.isArray(attempt.responseSnapshot)
          ? attempt.responseSnapshot : {};
        const underReview = isPaymentReviewActive(snapshot);
        return {
          id: attempt.id,
          reference: attempt.reference,
          status: attempt.status,
          provider: attempt.provider,
          paymentMethod: attempt.paymentMethod,
          channel: attempt.channel ?? attempt.providerChannel ?? null,
          amount,
          paymentBreakdown: presentPaymentBreakdown(attempt),
          currency: attempt.currency,
          scope: attempt.subjectType === PaymentSubjectType.UNIFIED_CHECKOUT ? 'CHECKOUT' : 'ORDER',
          underReview,
          ...(fee ? { processingFee: fee.feeMinor / 100, totalCharged: (Math.round(amount * 100) + fee.feeMinor) / 100 } : {}),
          createdAt: attempt.createdAt.toISOString(),
          confirmedAt: attempt.confirmedAt?.toISOString() ?? null,
          finalizedAt: attempt.finalizedAt?.toISOString() ?? null,
          lastVerifiedAt: attempt.lastVerifiedAt?.toISOString() ?? null,
        };
      }),
    };
  }

  private buildPaymentReturnPath(reference: string, gateway: string) {
    const safeGateway = String(gateway || 'PAYSTACK').trim() || 'PAYSTACK';
    return `/bag/payment-return?reference=${encodeURIComponent(reference)}&gateway=${encodeURIComponent(safeGateway)}`;
  }

  private async markCheckoutSessionAbandoned(
    checkoutIntentId: string,
    attempt: {
      id: string;
      reference: string;
      status: string;
      provider?: string | null;
    },
  ) {
    const activeAttempt = await this.prisma.paymentAttempt.findFirst({
      where: {
        subjectType: PaymentSubjectType.CUSTOM_ORDER,
        checkoutIntentId,
        status: { in: [...ACTIVE_PAYMENT_ATTEMPT_STATUSES] },
      },
      orderBy: { createdAt: 'desc' },
    });
    if (activeAttempt && activeAttempt.reference !== attempt.reference) {
      return;
    }

    await this.prisma.customOrderCheckoutSession.updateMany({
      where: { checkoutIntentId },
      data: {
        status: CustomOrderCheckoutStatus.ABANDONED,
        abandonedAt: new Date(),
        lastAttemptId: attempt.id,
        lastAttemptReference: attempt.reference,
        lastAttemptStatus: attempt.status,
        resumePath: this.buildPaymentReturnPath(
          attempt.reference,
          attempt.provider ?? 'PAYSTACK',
        ),
      },
    });
  }

  private toVerifyResult(
    attempt: {
      id: string;
      reference: string;
      status: string;
      confirmedAt: Date | null;
      channel: string | null;
      failureMessage: string | null;
      provider?: string;
      providerMode?: string;
      providerTransactionId?: string | null;
      amount?: Prisma.Decimal | number | string;
      currency?: string;
      requestSnapshot?: Prisma.JsonValue;
      responseSnapshot?: Prisma.JsonValue;
    },
    order: {
      id: string;
      currency: string;
      buyerPriceSummaryJson: Prisma.JsonValue;
    },
  ) {
    const responseSnapshot = this.asObject(
      (attempt as { responseSnapshot?: Prisma.JsonValue | null })
        .responseSnapshot ?? null,
    );
    const awaitingProviderConfirmation =
      Boolean(responseSnapshot?.awaitingProviderConfirmation) &&
      attempt.status !== 'PAID';
    const lateNotice =
      attempt.status !== 'PAID'
        ? resolveLateCaptureCustomerNotice(responseSnapshot, null, 'custom order')
        : null;

    return {
      success: attempt.status === 'PAID',
      status: attempt.status,
      paymentAttemptId: attempt.id,
      paymentBreakdown: presentPaymentBreakdown(attempt),
      reference: attempt.reference,
      amount: Number(
        (order.buyerPriceSummaryJson as Record<string, unknown>)?.grandTotal ??
          0,
      ),
      currency: order.currency,
      paidAt: attempt.confirmedAt?.toISOString(),
      channel: attempt.channel ?? undefined,
      failureMessage:
        lateNotice?.failureMessage || attempt.failureMessage || undefined,
      customOrderId: order.id,
      ...(lateNotice
        ? {
            lateRecoveryStatus: lateNotice.recoveryState,
            recoveryMessage: lateNotice.gatewayResponse,
          }
        : {}),
      ...(awaitingProviderConfirmation
        ? {
            awaitingProviderConfirmation: true,
            recoveryAction: responseSnapshot?.recoveryAction ?? undefined,
            recoveryMessage: responseSnapshot?.recoveryMessage ?? undefined,
          }
        : {}),
    };
  }

  private toVerifyResultWithSummary(
    attempt: {
      id: string;
      reference: string;
      status: string;
      confirmedAt: Date | null;
      channel: string | null;
      failureMessage: string | null;
      provider?: string;
      providerMode?: string;
      providerTransactionId?: string | null;
      amount?: Prisma.Decimal | number | string;
      currency?: string;
      requestSnapshot?: Prisma.JsonValue;
      responseSnapshot?: Prisma.JsonValue;
    },
    summary: {
      amount: number;
      currency: string;
      customOrderId?: string | null;
    },
  ) {
    const responseSnapshot = this.asObject(
      (attempt as { responseSnapshot?: Prisma.JsonValue | null })
        .responseSnapshot ?? null,
    );
    const awaitingProviderConfirmation =
      Boolean(responseSnapshot?.awaitingProviderConfirmation) &&
      attempt.status !== 'PAID';
    const lateNotice =
      attempt.status !== 'PAID'
        ? resolveLateCaptureCustomerNotice(responseSnapshot, null, 'custom order')
        : null;

    return {
      success: attempt.status === 'PAID',
      status: attempt.status,
      paymentAttemptId: attempt.id,
      paymentBreakdown: presentPaymentBreakdown(attempt),
      reference: attempt.reference,
      amount: summary.amount,
      currency: summary.currency,
      paidAt: attempt.confirmedAt?.toISOString(),
      channel: attempt.channel ?? undefined,
      failureMessage:
        lateNotice?.failureMessage || attempt.failureMessage || undefined,
      customOrderId: summary.customOrderId ?? undefined,
      ...(lateNotice
        ? {
            lateRecoveryStatus: lateNotice.recoveryState,
            recoveryMessage: lateNotice.gatewayResponse,
          }
        : {}),
      ...(awaitingProviderConfirmation
        ? {
            awaitingProviderConfirmation: true,
            recoveryAction: responseSnapshot?.recoveryAction ?? undefined,
            recoveryMessage: responseSnapshot?.recoveryMessage ?? undefined,
          }
        : {}),
    };
  }

  private async claimCustomOrderCapture(
    tx: Prisma.TransactionClient,
    attempt: {
      reference: string;
      amount: Prisma.Decimal | number | string;
      currency: string;
    },
    customOrderId: string,
  ): Promise<'SETTLE' | 'CLOSED' | 'NO_OBLIGATION'> {
    const [state] = await tx.$queryRaw<
      Array<{
        status: CustomOrderStatus;
        paymentStatus: PaymentStatus;
        paymentReference: string | null;
        currency: string;
        buyerPriceSummaryJson: Prisma.JsonValue;
        cancelledAt: Date | null;
      }>
    >`SELECT status, "paymentStatus", "paymentReference", currency, "buyerPriceSummaryJson", "cancelledAt" FROM "CustomOrder" WHERE id = ${customOrderId}::uuid FOR UPDATE`;
    if (!state) {
      return 'CLOSED';
    }
    const winner = state.paymentReference
      ? state.paymentReference
      : (
          await tx.$queryRaw<Array<{ reference: string }>>`SELECT reference FROM "PaymentAttempt" WHERE "customOrderId" = ${customOrderId}::uuid AND status = 'PAID' ORDER BY COALESCE("confirmedAt", "updatedAt") ASC, id ASC LIMIT 1`
        )[0]?.reference;
    if (winner && winner !== attempt.reference) {
      return 'NO_OBLIGATION';
    }
    const alreadyPaid =
      state.paymentStatus === PaymentStatus.PAID ||
      state.paymentStatus === PaymentStatus.REFUNDED;
    if (alreadyPaid) {
      const closed =
        Boolean(state.cancelledAt) ||
        state.paymentStatus === PaymentStatus.REFUNDED ||
        CLOSED_CUSTOM_ORDER_STATUSES.has(state.status);
      return closed ? 'CLOSED' : 'SETTLE';
    }
    return this.isCustomOrderStillPayable(state, attempt)
      ? 'SETTLE'
      : 'NO_OBLIGATION';
  }

  private isCustomOrderStillPayable(
    order: {
      status: CustomOrderStatus;
      paymentStatus: PaymentStatus;
      currency: string;
      buyerPriceSummaryJson: Prisma.JsonValue;
      cancelledAt: Date | null;
    },
    attempt: { amount: Prisma.Decimal | number | string; currency: string },
  ) {
    if (
      order.status !== CustomOrderStatus.PENDING_PAYMENT ||
      order.cancelledAt ||
      order.paymentStatus === PaymentStatus.PAID
    ) {
      return false;
    }
    const currency = String(order.currency || '').trim().toUpperCase();
    const total = Number(
      (order.buyerPriceSummaryJson as Record<string, unknown> | null)?.grandTotal ?? 0,
    );
    return (
      Number.isFinite(total) &&
      total > 0 &&
      currency === String(attempt.currency || '').trim().toUpperCase() &&
      minorUnitsEqual(attempt.amount, total, currency)
    );
  }

  private mapAttemptStatusToPaymentStatus(status: string) {
    if (status === 'PAID') {
      return PaymentStatus.PAID;
    }
    if (status === 'FAILED' || status === 'CANCELLED' || status === 'EXPIRED') {
      return PaymentStatus.FAILED;
    }
    return PaymentStatus.PENDING;
  }

  private normalizeGateway(value: string | null | undefined) {
    const normalized = String(value ?? '')
      .trim()
      .toUpperCase();
    if (!normalized) {
      throw new BadRequestException('Payment verification gateway is required');
    }
    return normalized;
  }

  private async notifyFinanceAdminsOfCustomOrderPayment(params: {
    customOrderId: string;
    buyerId: string;
    reference: string;
    amount: number;
    currency: string;
    sourceTitle: string;
  }) {
    const recipients = await this.prisma.user.findMany({
      where: {
        role: { in: [Role.SuperAdmin, Role.Admin] },
        OR: [
          { role: Role.SuperAdmin },
          {
            adminPermissionGrants: {
              some: { permissionCode: ADMIN_PERMISSIONS.PAYOUTS_READ },
            },
          },
        ],
      },
      select: { id: true },
    });

    const recipientIds = Array.from(
      new Set(recipients.map((recipient) => recipient.id).filter(Boolean)),
    );
    if (recipientIds.length === 0) {
      return;
    }

    await this.sideEffects.enqueueNotification({
      customOrderId: params.customOrderId,
      recipientIds,
      actorId: params.buyerId,
      notificationType: NotificationType.ADMIN_ACTION,
      dedupeMs: 5 * 60 * 1000,
      payload: {
        action: 'FINANCE_PAYMENT_RECEIVED',
        reference: params.reference,
        customOrderId: params.customOrderId,
        amount: params.amount,
        currency: params.currency,
        message: `Payment received: ${params.reference} for custom order ${params.sourceTitle} worth ${params.currency} ${this.roundMoney(params.amount).toFixed(2)}.`,
        targetUrl: '/admin/finance',
      },
    });
  }

  private roundMoney(value: number) {
    return Math.round((value + Number.EPSILON) * 100) / 100;
  }

  private getFailureState(status: string, providerMessage?: string | null) {
    const normalizedProviderMessage =
      typeof providerMessage === 'string' && providerMessage.trim().length > 0
        ? providerMessage.trim()
        : null;
    switch (status) {
      case 'FAILED':
        return {
          failureCode: 'PAYMENT_FAILED',
          failureMessage:
            normalizedProviderMessage ??
            'Payment provider reported the payment as failed.',
        };
      case 'CANCELLED':
        return {
          failureCode: 'CANCELLED',
          failureMessage:
            normalizedProviderMessage ??
            'Payment provider reported the payment as cancelled.',
        };
      case 'EXPIRED':
        return {
          failureCode: 'EXPIRED',
          failureMessage:
            normalizedProviderMessage ??
            'Payment provider reported that the payment expired before completion.',
        };
      default:
        return {
          failureCode: null,
          failureMessage: null,
        };
    }
  }

  private getProviderFailureMessage(
    ...snapshots: Array<Record<string, unknown> | null | undefined>
  ) {
    for (const snapshot of snapshots) {
      if (!snapshot) {
        continue;
      }

      const candidateKeys = [
        'providerVerificationMessage',
        'providerWebhookMessage',
        'providerMessage',
        'gatewayResponse',
        'message',
        'errorMessage',
      ] as const;

      for (const key of candidateKeys) {
        const value = snapshot[key];
        if (typeof value === 'string' && value.trim().length > 0) {
          return value.trim();
        }
      }
    }

    return null;
  }

  private asObject(value: Prisma.JsonValue | null) {
    return value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  }
}
