import { NotificationType } from '@prisma/client';
import { BUYER_PAYMENT_NOTICE_MESSAGES, BUYER_PAYMENT_REVIEW_REMINDER, type BuyerPaymentNoticeState } from '../payment/payment-status-notice';
import * as Joi from 'joi';
import {
  contentReviewInboxMessage,
  contentReviewPushBody,
  type ContentReviewCopyInput,
} from 'src/content-integrity/content-review-copy';
import { wiezGreeting } from './wiez-voice';
import {
  customOrderProgressNoticeText,
  messageNoticeText,
} from './notice-wording';
import {
  formatVisitWindow,
  parseStoredWindows,
} from 'src/brand-verification/visit-windows';

const visitNoun = (mode: unknown) =>
  mode === 'VIDEO_CALL' ? 'verification video call' : 'verification visit';

const visitWhen = (payload: any): string | null =>
  formatVisitWindow(payload?.selectedSlot, payload?.selectedSlotEnd);

const visitWindowSchema = Joi.object({
  startAt: Joi.string().required(),
  endAt: Joi.string().allow(null).optional(),
});

function contentReviewCopyInput(n: any): ContentReviewCopyInput {
  const payload = (n?.payload ?? {}) as Record<string, unknown>;
  const text = (value: unknown) =>
    typeof value === 'string' && value.trim() ? value.trim() : null;
  return {
    title: text(payload.title) ?? text(payload.contentTitle),
    entityType: text(payload.entityType),
    recipientName: text(payload.recipientName),
    isPrivate: payload.isPrivate === true,
    reasonLabel: text(payload.reasonLabel),
    reasonNote: text(payload.reasonNote),
  };
}

const NT_SIZE_FIT_UPDATE_REMINDER =
  'SIZE_FIT_UPDATE_REMINDER' as NotificationType;
const NT_SIZE_FIT_SHARED = 'SIZE_FIT_SHARED' as NotificationType;
const NT_SIZE_FIT_SHARE_REQUEST = 'SIZE_FIT_SHARE_REQUEST' as NotificationType;
const NT_SIZE_FIT_SHARE_APPROVED =
  'SIZE_FIT_SHARE_APPROVED' as NotificationType;
const NT_SIZE_FIT_SHARE_REJECTED =
  'SIZE_FIT_SHARE_REJECTED' as NotificationType;
const NT_SIZE_FIT_RESHARED = 'SIZE_FIT_RESHARED' as NotificationType;
const NT_WISHLIST_PRODUCT_UNAVAILABLE =
  'WISHLIST_PRODUCT_UNAVAILABLE' as NotificationType;
const NT_WISHLIST_PRODUCT_AVAILABLE =
  'WISHLIST_PRODUCT_AVAILABLE' as NotificationType;
const NT_TAG_MENTION = 'TAG_MENTION' as NotificationType;
const NT_ITEM_FEATURED = 'ITEM_FEATURED' as NotificationType;
const NT_FEATURED_AUTO_REMOVED = 'FEATURED_AUTO_REMOVED' as NotificationType;
const NT_VERIFICATION_SUBMITTED = 'VERIFICATION_SUBMITTED' as NotificationType;
const NT_VERIFICATION_IN_REVIEW = 'VERIFICATION_IN_REVIEW' as NotificationType;
const NT_VERIFICATION_INFO_REQUESTED =
  'VERIFICATION_INFO_REQUESTED' as NotificationType;
const NT_VERIFICATION_INFO_RESUBMITTED =
  'VERIFICATION_INFO_RESUBMITTED' as NotificationType;
const NT_VERIFICATION_APPROVED = 'VERIFICATION_APPROVED' as NotificationType;
const NT_VERIFICATION_PHYSICAL_REQUIRED =
  'VERIFICATION_PHYSICAL_REQUIRED' as NotificationType;
const NT_VERIFICATION_VISIT_PROPOSED =
  'VERIFICATION_VISIT_PROPOSED' as NotificationType;
const NT_VERIFICATION_VISIT_CONFIRMED =
  'VERIFICATION_VISIT_CONFIRMED' as NotificationType;
const NT_VERIFICATION_VISIT_RESCHEDULE_REQUESTED =
  'VERIFICATION_VISIT_RESCHEDULE_REQUESTED' as NotificationType;
const NT_VERIFICATION_VISIT_DECLINED =
  'VERIFICATION_VISIT_DECLINED' as NotificationType;
const NT_VERIFICATION_VISIT_RESCHEDULE_ACCEPTED =
  'VERIFICATION_VISIT_RESCHEDULE_ACCEPTED' as NotificationType;
const NT_VERIFICATION_VISIT_RESCHEDULE_DECLINED =
  'VERIFICATION_VISIT_RESCHEDULE_DECLINED' as NotificationType;
const NT_VERIFICATION_VISIT_REMINDER =
  'VERIFICATION_VISIT_REMINDER' as NotificationType;
const NT_VERIFICATION_VISIT_RESPONSE_DUE =
  'VERIFICATION_VISIT_RESPONSE_DUE' as NotificationType;
const NT_VERIFICATION_VISIT_OVERDUE =
  'VERIFICATION_VISIT_OVERDUE' as NotificationType;
const NT_VERIFICATION_PHYSICAL_PASSED =
  'VERIFICATION_PHYSICAL_PASSED' as NotificationType;
const NT_VERIFICATION_PHYSICAL_FAILED =
  'VERIFICATION_PHYSICAL_FAILED' as NotificationType;
const NT_VERIFICATION_VISIT_ASSIGNED =
  'VERIFICATION_VISIT_ASSIGNED' as NotificationType;
const NT_VERIFICATION_VISIT_UNASSIGNED =
  'VERIFICATION_VISIT_UNASSIGNED' as NotificationType;
const NT_VERIFICATION_VISIT_WITHDRAWN =
  'VERIFICATION_VISIT_WITHDRAWN' as NotificationType;
const NT_VERIFICATION_VIDEO_CALL_REQUESTED =
  'VERIFICATION_VIDEO_CALL_REQUESTED' as NotificationType;
const NT_VERIFICATION_REJECTED = 'VERIFICATION_REJECTED' as NotificationType;
const NT_VERIFICATION_CANCELLED = 'VERIFICATION_CANCELLED' as NotificationType;
const NT_VERIFICATION_CANCELLED_ADMIN =
  'VERIFICATION_CANCELLED_ADMIN' as NotificationType;
const NT_VERIFICATION_COOLDOWN_EXPIRED =
  'VERIFICATION_COOLDOWN_EXPIRED' as NotificationType;
const NT_VERIFICATION_NUDGE = 'VERIFICATION_NUDGE' as NotificationType;
const NT_VERIFICATION_SLA_WARNING =
  'VERIFICATION_SLA_WARNING' as NotificationType;
const NT_VERIFICATION_SLA_BREACH =
  'VERIFICATION_SLA_BREACH' as NotificationType;
const NT_VERIFICATION_REVIEW_DELAYED =
  'VERIFICATION_REVIEW_DELAYED' as NotificationType;
const NT_REVIEW_REMINDER = 'REVIEW_REMINDER' as NotificationType;
const NT_REVIEW_REPLY_RECEIVED = 'REVIEW_REPLY_RECEIVED' as NotificationType;
const NT_REVIEW_HIDDEN_BY_ADMIN = 'REVIEW_HIDDEN_BY_ADMIN' as NotificationType;
const NT_CUSTOM_ORDER_PAYMENT_RECEIVED =
  'CUSTOM_ORDER_PAYMENT_RECEIVED' as NotificationType;
const NT_CUSTOM_ORDER_REVIEW_REQUIRED =
  'CUSTOM_ORDER_REVIEW_REQUIRED' as NotificationType;
const NT_CUSTOM_ORDER_BRAND_ACCEPTED =
  'CUSTOM_ORDER_BRAND_ACCEPTED' as NotificationType;
const NT_CUSTOM_ORDER_BRAND_REJECTED =
  'CUSTOM_ORDER_BRAND_REJECTED' as NotificationType;
const NT_CUSTOM_ORDER_PROGRESS_UPDATED =
  'CUSTOM_ORDER_PROGRESS_UPDATED' as NotificationType;
const NT_CUSTOM_ORDER_EXTENSION_REQUESTED =
  'CUSTOM_ORDER_EXTENSION_REQUESTED' as NotificationType;
const NT_CUSTOM_ORDER_EXTENSION_RESOLVED =
  'CUSTOM_ORDER_EXTENSION_RESOLVED' as NotificationType;
const NT_CUSTOM_ORDER_BUYER_COUNTERED =
  'CUSTOM_ORDER_BUYER_COUNTERED' as NotificationType;
const NT_CUSTOM_ORDER_BUYER_REJECTED_EXTENSION =
  'CUSTOM_ORDER_BUYER_REJECTED_EXTENSION' as NotificationType;
const NT_CUSTOM_ORDER_DELIVERED = 'CUSTOM_ORDER_DELIVERED' as NotificationType;
const NT_CUSTOM_ORDER_ACCEPTANCE_WINDOW_REMINDER =
  'CUSTOM_ORDER_ACCEPTANCE_WINDOW_REMINDER' as NotificationType;
const NT_CUSTOM_ORDER_ISSUE_REPORTED =
  'CUSTOM_ORDER_ISSUE_REPORTED' as NotificationType;
const NT_CUSTOM_ORDER_DISPUTE_CREATED =
  'CUSTOM_ORDER_DISPUTE_CREATED' as NotificationType;
const NT_CUSTOM_ORDER_DISPUTE_UNCLAIMED =
  'CUSTOM_ORDER_DISPUTE_UNCLAIMED' as NotificationType;
const NT_CUSTOM_ORDER_DISPUTE_CLAIMED =
  'CUSTOM_ORDER_DISPUTE_CLAIMED' as NotificationType;
const NT_CUSTOM_ORDER_DISPUTE_PROPOSAL =
  'CUSTOM_ORDER_DISPUTE_PROPOSAL' as NotificationType;
const NT_CUSTOM_ORDER_DISPUTE_RESOLVED =
  'CUSTOM_ORDER_DISPUTE_RESOLVED' as NotificationType;
const NT_CUSTOM_ORDER_DISPUTE_HANDOVER_REQUESTED =
  'CUSTOM_ORDER_DISPUTE_HANDOVER_REQUESTED' as NotificationType;
const NT_CUSTOM_ORDER_DISPUTE_STALE_CLAIM =
  'CUSTOM_ORDER_DISPUTE_STALE_CLAIM' as NotificationType;
const NT_CUSTOM_ORDER_STALE_STAGE_WARNING =
  'CUSTOM_ORDER_STALE_STAGE_WARNING' as NotificationType;
const NT_CUSTOM_ORDER_ADMIN_REVIEW_TRIGGERED =
  'CUSTOM_ORDER_ADMIN_REVIEW_TRIGGERED' as NotificationType;
const NT_CUSTOM_ORDER_ACCEPTANCE_SLA_RISK =
  'CUSTOM_ORDER_ACCEPTANCE_SLA_RISK' as NotificationType;
const NT_MESSAGE_RECEIVED = 'MESSAGE_RECEIVED' as NotificationType;
const NT_MESSAGE_UNREAD_REMINDER =
  'MESSAGE_UNREAD_REMINDER' as NotificationType;
const NT_MESSAGE_THREAD_REOPENED =
  'MESSAGE_THREAD_REOPENED' as NotificationType;
const NT_MESSAGE_MODERATED = 'MESSAGE_MODERATED' as NotificationType;
const NT_BAG_ITEM_ADDED = 'BAG_ITEM_ADDED' as NotificationType;
const NT_BAG_CHECKOUT_REMINDER = 'BAG_CHECKOUT_REMINDER' as NotificationType;

const optionalMessageRoutingString = Joi.string().allow(null).optional();

const messageRoutingPayloadShape = {
  type: optionalMessageRoutingString,
  category: optionalMessageRoutingString,
  conversationId: optionalMessageRoutingString,
  orderId: optionalMessageRoutingString,
  customOrderId: optionalMessageRoutingString,
  brandId: optionalMessageRoutingString,
  customerId: optionalMessageRoutingString,
  actorUserId: optionalMessageRoutingString,
  targetUrl: optionalMessageRoutingString,
  message: optionalMessageRoutingString,
};

const formatOrderCode = (orderId: unknown) => {
  if (typeof orderId !== 'string' || orderId.trim().length === 0) {
    return 'order';
  }

  return `#${orderId.slice(0, 8).toUpperCase()}`;
};

const humanizeOrderStatus = (status: unknown) => {
  const normalized =
    typeof status === 'string' ? status.trim().toUpperCase() : '';
  switch (normalized) {
    case 'PENDING':
      return 'pending';
    case 'PROCESSING':
      return 'processing';
    case 'SHIPPED':
      return 'shipped';
    case 'DELIVERED':
      return 'delivered';
    case 'CANCELLED':
      return 'cancelled';
    case 'RETURNED':
      return 'returned';
    default:
      return normalized ? normalized.toLowerCase() : 'updated';
  }
};

const formatCustomOrderCode = (customOrderId: unknown) => {
  if (typeof customOrderId !== 'string' || customOrderId.trim().length === 0) {
    return 'custom order';
  }

  return `#CO-${customOrderId.slice(0, 8).toUpperCase()}`;
};

const describeAdminReviewReason = (reason: unknown): string | null => {
  switch (String(reason || '').toUpperCase()) {
    case 'STALE_OPERATIONAL_STATUS':
      return "it's been sitting without an update";
    case 'BRAND_ACCEPTANCE_TIMEOUT':
      return "the brand hasn't accepted it in time";
    case 'STALE_STAGE':
      return "it's been stuck at the same stage for a while";
    case 'PAYOUT_RELEASE_ELIGIBLE':
      return "it's ready for a manual payout release";
    case 'DISPUTE_OPENED':
      return 'a dispute was opened';
    case 'DISPUTE_BRAND_RESPONDED':
      return 'the brand responded to a dispute';
    case 'ISSUE_REPORTED':
      return 'the buyer reported an issue';
    case 'FLAG_RISK':
      return 'a risk flag was raised';
    default:
      return null;
  }
};

const formatActorDisplayName = (
  actor:
    | {
        username?: string | null;
        userProfile?: {
          firstName?: string | null;
          lastName?: string | null;
        } | null;
      }
    | null
    | undefined,
  fallback: string | null,
) => {
  if (!actor) return fallback;
  return (
    actor.username ||
    [actor.userProfile?.firstName, actor.userProfile?.lastName]
      .map((value) => String(value ?? '').trim())
      .filter(Boolean)
      .join(' ') ||
    fallback
  );
};

const formatActorBrandName = (
  actor:
    | {
        username?: string | null;
        brand?: { name?: string | null } | null;
      }
    | null
    | undefined,
  fallback: string,
) => {
  if (!actor) return fallback;
  return actor.username || actor.brand?.name || fallback;
};

const toContentLabel = (targetType: unknown): string => {
  const normalizedType = String(targetType ?? 'content').toUpperCase();
  if (normalizedType === 'COLLECTION_MEDIA') return 'design';
  if (normalizedType === 'COLLECTION') return 'design';
  if (normalizedType === 'POST') return 'post';
  if (normalizedType === 'PRODUCT') return 'product';
  if (normalizedType === 'USER') return 'profile';
  return String(targetType ?? 'content').toLowerCase();
};

export interface NotificationConfig {
  type: NotificationType;
  schema: Joi.ObjectSchema;
  formatter: (notification: any) => string;
  pushFormatter?: (notification: any) => string;
}

export class NotificationRegistry {
  private configs: Map<NotificationType, NotificationConfig> = new Map();

  register(config: NotificationConfig) {
    this.configs.set(config.type, config);
  }

  getConfig(type: NotificationType): NotificationConfig | undefined {
    return this.configs.get(type);
  }

  getAllTypes(): NotificationType[] {
    return Array.from(this.configs.keys());
  }

  static createDefault(): NotificationRegistry {
    const registry = new NotificationRegistry();

    registry.register({
      type: NotificationType.LOGIN,
      schema: Joi.object({
        newDevice: Joi.boolean().optional(),
        highRisk: Joi.boolean().optional(),
        method: Joi.string().max(64).optional(),
        ip: Joi.string().optional(),
        userAgent: Joi.string().optional(),
        location: Joi.object({
          city: Joi.string().optional(),
          region: Joi.string().optional(),
          country: Joi.string().optional(),
        }).optional(),
      }),
      formatter: (n: any) => {
        const ip = n.payload?.ip ?? 'unknown IP';
        const ua = n.payload?.userAgent
          ? String(n.payload.userAgent).split('(')[0].trim()
          : 'your device';
        const loc = n.payload?.location;
        const where =
          loc?.city || loc?.region || loc?.country
            ? [loc?.city, loc?.region, loc?.country].filter(Boolean).join(', ')
            : null;
        return where
          ? `New sign-in in ${where} on ${ua}`
          : `New sign-in from ${ip} on ${ua}`;
      },
    });

    registry.register({
      type: NotificationType.LOGOUT,
      schema: Joi.object({}),
      formatter: () => 'You logged out',
    });

    registry.register({
      type: NotificationType.LOGOUT_ALL,
      schema: Joi.object({}),
      formatter: () => 'You logged out from all devices',
    });

    registry.register({
      type: NotificationType.SIGNUP,
      schema: Joi.object({
        action: Joi.string()
          .valid('SIGNUP', 'VERIFY_EMAIL', 'EMAIL_VERIFIED')
          .optional(),
        email: Joi.string().email().optional(),
        displayName: Joi.string().optional(),
        username: Joi.string().optional(),
        createdAtIso: Joi.string().isoDate().optional(),
        device: Joi.string().optional(),
        location: Joi.string().optional(),
        method: Joi.string().optional(),
        targetUrl: Joi.string().optional(),
      }),
      formatter: (n: any) => {
        if (n.payload?.action === 'EMAIL_VERIFIED') {
          return 'Your email is verified. Your account is now secured and ready.';
        }
        if (n.payload?.action === 'VERIFY_EMAIL') {
          return 'Verify your email to enjoy ARU. Your code is in your inbox.';
        }
        return 'Welcome! Your account was created';
      },
    });

    registry.register({
      type: NotificationType.ORDER_PLACED,
      schema: Joi.object({
        orderId: Joi.string().required(),
        brandId: Joi.string().optional(),
        brandName: Joi.string().optional(),
        customerName: Joi.string().optional(),
        totalAmount: Joi.number().optional(),
        isBuyerCopy: Joi.boolean().optional(),
        targetUrl: Joi.string().optional(),
        message: Joi.string().optional(),
      }),
      formatter: (n: any) => {
        if (n.payload?.message) return n.payload.message;

        const orderCode = formatOrderCode(n.payload?.orderId);
        const brandName = n.payload?.brandName;
        const actorName = formatActorDisplayName(n.actor, null);

        if (n.payload?.isBuyerCopy) {
          return brandName
            ? `Your order ${orderCode} with ${brandName} was placed successfully`
            : `Your order ${orderCode} was placed successfully`;
        }

        const customerName =
          actorName || n.payload?.customerName || 'A customer';
        return `${customerName} placed ${orderCode}`;
      },
    });

    registry.register({
      type: NotificationType.PAYMENT_STATUS_UPDATED,
      schema: Joi.object({
        reference: Joi.string().pattern(/^[A-Za-z0-9._:-]{1,128}$/).required(),
        gateway: Joi.string().valid('PAYSTACK', 'FLUTTERWAVE', 'BANK_TRANSFER').required(),
        status: Joi.string().valid('PAID', 'FAILED', 'CANCELLED', 'EXPIRED', 'REVIEW').required(),
        reviewReminder: Joi.when('status', { is: 'REVIEW', then: Joi.boolean().optional(), otherwise: Joi.forbidden() }),
        targetUrl: Joi.string().required(),
      }),
      formatter: (n: any) => n.payload?.status === 'REVIEW' && n.payload?.reviewReminder === true
        ? BUYER_PAYMENT_REVIEW_REMINDER
        : BUYER_PAYMENT_NOTICE_MESSAGES[n.payload?.status as BuyerPaymentNoticeState] ?? 'Your payment status has changed.',
    });

    registry.register({
      type: NotificationType.ORDER_STATUS_UPDATED,
      schema: Joi.object({
        orderId: Joi.string().required(),
        orderTitle: Joi.string().optional(),
        status: Joi.string().required(),
        previousStatus: Joi.string().optional(),
        brandName: Joi.string().optional(),
        reason: Joi.string().optional(),
        refundStatus: Joi.string().optional(),
        targetUrl: Joi.string().optional(),
        message: Joi.string().optional(),
      }),
      formatter: (n: any) => {
        if (n.payload?.message) return n.payload.message;

        const orderCode = formatOrderCode(n.payload?.orderId);
        const statusLabel = humanizeOrderStatus(n.payload?.status);
        const orderTitle =
          typeof n.payload?.orderTitle === 'string'
            ? n.payload.orderTitle.trim()
            : '';
        const brandName = n.payload?.brandName;
        const reason =
          typeof n.payload?.reason === 'string' ? n.payload.reason.trim() : '';
        const refundStatus =
          typeof n.payload?.refundStatus === 'string'
            ? n.payload.refundStatus.trim().toLowerCase()
            : '';

        let message = '';
        const orderReference = orderTitle || orderCode;

        if (n.payload?.status === 'SHIPPED') {
          message = brandName
            ? `Your order ${orderReference} from ${brandName} has been shipped`
            : `Your order ${orderReference} has been shipped`;
        } else if (n.payload?.status === 'DELIVERED') {
          message = brandName
            ? `Your order ${orderReference} from ${brandName} has been delivered`
            : `Your order ${orderReference} has been delivered`;
        } else {
          message = brandName
            ? `Your order ${orderReference} from ${brandName} is now ${statusLabel}`
            : `Your order ${orderReference} is now ${statusLabel}`;
        }

        if (reason) {
          message += `. Reason: ${reason}`;
        }

        if (refundStatus) {
          message += `. Refund status: ${refundStatus}`;
        }

        return message;
      },
    });

    registry.register({
      type: NotificationType.ORDER_FULFILLMENT_REMINDER,
      schema: Joi.object({
        orderId: Joi.string().required(),
        tier: Joi.string().valid('GENTLE', 'FIRM', 'FINAL').optional(),
        status: Joi.string().optional(),
        hoursElapsed: Joi.number().optional(),
        targetUrl: Joi.string().optional(),
        message: Joi.string().optional(),
      }),
      formatter: (n: any) => {
        if (n.payload?.message) return n.payload.message;
        const orderCode = formatOrderCode(n.payload?.orderId);
        switch (n.payload?.tier) {
          case 'FIRM':
            return `⏳ Your customer is still waiting on ${orderCode}. A quick status update keeps them excited — tap to move it forward.`;
          case 'FINAL':
            return `⏰ Last call on ${orderCode}! It's due to ship now. Dispatch it to delight your customer and stay ahead of escalation.`;
          default:
            return `🎉 You've got an order to make someone's day! ${orderCode} is ready for you to start — tap to kick it off.`;
        }
      },
    });

    registry.register({
      type: NotificationType.ORDER_FULFILLMENT_OVERDUE,
      schema: Joi.object({
        orderId: Joi.string().required(),
        reason: Joi.string().optional(),
        hoursElapsed: Joi.number().optional(),
        autoCancelled: Joi.boolean().optional(),
        refundStatus: Joi.string().optional(),
        targetUrl: Joi.string().optional(),
        message: Joi.string().optional(),
      }),
      formatter: (n: any) => {
        if (n.payload?.message) return n.payload.message;
        const orderCode = formatOrderCode(n.payload?.orderId);
        if (n.payload?.autoCancelled) {
          return `Order ${orderCode} passed its fulfilment window and was cancelled. Your refund is being processed with the payment provider. Tap for the details.`;
        }
        return `👀 Order ${orderCode} is overdue and needs a look — no dispatch within the fulfilment window yet. Tap to review.`;
      },
    });

    registry.register({
      type: NT_BAG_ITEM_ADDED,
      schema: Joi.object({
        action: Joi.string().valid('BAG_ITEM_ADDED').optional(),
        productId: Joi.string().optional(),
        productIds: Joi.array().items(Joi.string()).optional(),
        productName: Joi.string().optional(),
        productNames: Joi.array().items(Joi.string()).optional(),
        brandName: Joi.string().optional(),
        brandId: Joi.string().optional(),
        collectionId: Joi.string().optional(),
        collectionName: Joi.string().optional(),
        checkoutSessionId: Joi.string().optional(),
        checkoutIntentId: Joi.string().optional(),
        configurationId: Joi.string().optional(),
        sourceType: Joi.string().optional(),
        sourceId: Joi.string().optional(),
        itemCount: Joi.number().integer().min(1).optional(),
        quantity: Joi.number().integer().min(1).optional(),
        selectedSize: Joi.string().allow(null).optional(),
        selectedColor: Joi.string().allow(null).optional(),
        currency: Joi.string().optional(),
        price: Joi.number().optional(),
        targetUrl: Joi.string().optional(),
        message: Joi.string().optional(),
      }),
      formatter: (n: any) => {
        if (n.payload?.message) return n.payload.message;

        const itemCount = Number(n.payload?.itemCount ?? 1);
        const productName =
          typeof n.payload?.productName === 'string' &&
          n.payload.productName.trim()
            ? n.payload.productName.trim()
            : 'your item';
        const brandName =
          typeof n.payload?.brandName === 'string' && n.payload.brandName.trim()
            ? ` by ${n.payload.brandName.trim()}`
            : '';
        const variant = [n.payload?.selectedSize, n.payload?.selectedColor]
          .filter((value) => typeof value === 'string' && value.trim())
          .join(', ');
        const variantText = variant ? ` (${variant})` : '';

        if (itemCount > 1) {
          const collectionName =
            typeof n.payload?.collectionName === 'string' &&
            n.payload.collectionName.trim()
              ? ` from ${n.payload.collectionName.trim()}`
              : '';
          return `You've successfully bagged ${itemCount} items${collectionName}. Check out soon before sizes sell out or prices change.`;
        }

        return `You've successfully bagged ${productName}${brandName}${variantText}. Check out soon before it sells out or the price changes.`;
      },
    });

    registry.register({
      type: NT_BAG_CHECKOUT_REMINDER,
      schema: Joi.object({
        action: Joi.string().valid('BAG_CHECKOUT_REMINDER').optional(),
        itemCount: Joi.number().integer().min(1).required(),
        topItemTitle: Joi.string().optional(),
        otherItemCount: Joi.number().integer().min(0).optional(),
        targetUrl: Joi.string().optional(),
        message: Joi.string().optional(),
      }),
      formatter: (n: any) => {
        if (n.payload?.message) return n.payload.message;

        const itemCount = Number(n.payload?.itemCount ?? 1);
        const topItemTitle =
          typeof n.payload?.topItemTitle === 'string' &&
          n.payload.topItemTitle.trim()
            ? n.payload.topItemTitle.trim()
            : '';

        if (topItemTitle && itemCount > 1) {
          return `${topItemTitle} and ${itemCount - 1} more item${itemCount - 1 === 1 ? '' : 's'} are still in your bag. Check out soon before sizes sell out or prices change.`;
        }

        if (topItemTitle) {
          return `${topItemTitle} is still in your bag. Check out soon before it sells out or the price changes.`;
        }

        return `You still have ${itemCount} item${itemCount === 1 ? '' : 's'} in your bag. Check out soon before they sell out or prices change.`;
      },
    });

    registry.register({
      type: NotificationType.FOLLOW,
      schema: Joi.object({
        targetUrl: Joi.string().optional(),
      }),
      formatter: (n: any) => {
        const actorName = formatActorDisplayName(n.actor, null);
        return actorName
          ? `${actorName} patched on your profile`
          : 'You have a new patch';
      },
    });

    registry.register({
      type: NotificationType.COMMENT,
      schema: Joi.object({
        target: Joi.object({
          type: Joi.string().optional(),
          id: Joi.string().optional(),
        }).optional(),
        targetType: Joi.string().optional(),
        contentTitle: Joi.string().optional(),
        targetUrl: Joi.string().optional(),
        message: Joi.string().optional(),
      }),
      formatter: (n: any) => {
        const message = n.payload?.message;
        if (typeof message === 'string' && message.trim().length > 0) {
          return message;
        }
        const actorName = formatActorDisplayName(n.actor, null);
        const contentTitle =
          typeof n.payload?.contentTitle === 'string' &&
          n.payload.contentTitle.trim().length > 0
            ? n.payload.contentTitle.trim()
            : null;
        const tt =
          n.payload?.target?.type || n.payload?.targetType || 'content';
        const contentLabel = toContentLabel(tt);
        return actorName
          ? contentTitle
            ? `${actorName} commented on ${contentLabel} "${contentTitle}"`
            : `${actorName} commented on ${contentLabel}`
          : 'New comment received';
      },
    });

    registry.register({
      type: NotificationType.THREAD,
      schema: Joi.object({
        target: Joi.object({
          type: Joi.string().optional(),
          id: Joi.string().optional(),
        }).optional(),
        contentTitle: Joi.string().optional(),
        postId: Joi.string().optional(),
        collectionId: Joi.string().optional(),
        targetUrl: Joi.string().optional(),
        message: Joi.string().optional(),
      }),
      formatter: (n: any) => {
        const message = n.payload?.message;
        if (typeof message === 'string' && message.trim().length > 0) {
          return message;
        }
        const actorName = formatActorDisplayName(n.actor, null);
        const contentTitle =
          typeof n.payload?.contentTitle === 'string' &&
          n.payload.contentTitle.trim().length > 0
            ? n.payload.contentTitle.trim()
            : null;
        const tt = n.payload?.target?.type
          ? n.payload.target.type
          : n.payload?.postId
            ? 'POST'
            : n.payload?.collectionId
              ? 'COLLECTION'
              : 'content';
        const contentLabel = toContentLabel(tt);

        return actorName
          ? contentTitle
            ? `${actorName} threaded ${contentLabel} "${contentTitle}"`
            : `${actorName} threaded ${contentLabel}`
          : 'New thread received';
      },
    });

    registry.register({
      type: NotificationType.PATCH,
      schema: Joi.object({
        target: Joi.object({
          type: Joi.string().optional(),
          id: Joi.string().optional(),
        }).optional(),
        action: Joi.string().optional(),
        brandName: Joi.string().optional(),
        targetUrl: Joi.string().optional(),
      }),
      formatter: (n: any) => {
        const actorName = formatActorDisplayName(n.actor, null);
        const action = n.payload?.action;
        if (action === 'USER_PATCH_CONFIRMED') {
          const brandName =
            (typeof n.payload?.brandName === 'string' && n.payload.brandName) ||
            actorName ||
            'this brand';
          return `You have successfully patched on ${brandName}. Keep shopping and patching.`;
        }
        if (action === 'PROFILE_PATCHED') {
          return actorName
            ? `${actorName} patched on your profile`
            : 'Your profile received a patch';
        }
        if (action === 'PROFILE_UNPATCHED') {
          return actorName
            ? `${actorName} unpatched from your profile`
            : 'A user unpatched your profile';
        }
        if (action === 'COLLECTION_COLLAB') {
          return actorName
            ? `${actorName} collabed your collection`
            : 'Your collection received a collab';
        }
        const targetType = n.payload?.target?.type;
        const patchLabel = targetType === 'USER' ? 'profile' : 'collection';
        return actorName
          ? `${actorName} patched on your ${patchLabel}`
          : `Your ${patchLabel} received a patch`;
      },
    });

    registry.register({
      type: NotificationType.PRIVATE_ACCESS_REQUESTED,
      schema: Joi.object({
        collectionId: Joi.string().required(),
        requesterId: Joi.string().required(),
        brandName: Joi.string().allow(null).optional(),
        targetUrl: Joi.string().optional(),
      }),
      formatter: (n: any) => {
        const actorName = formatActorDisplayName(n.actor, 'Someone');
        return `${actorName} requested access to view your private collections`;
      },
    });

    registry.register({
      type: NotificationType.PRIVATE_ACCESS_APPROVED,
      schema: Joi.object({
        collectionId: Joi.string().required(),
        brandName: Joi.string().allow(null).optional(),
        username: Joi.string().allow(null).optional(),
        targetUrl: Joi.string().optional(),
      }),
      formatter: (n: any) => {
        const actorName = formatActorDisplayName(n.actor, null);
        const brandName = n.payload?.brandName || actorName || 'the brand';
        const username = n.payload?.username || 'there';
        return `Congratulations ${username}, ${brandName} approved your request`;
      },
    });

    registry.register({
      type: NotificationType.PRIVATE_ACCESS_REJECTED,
      schema: Joi.object({
        collectionId: Joi.string().required(),
        brandName: Joi.string().allow(null).optional(),
        username: Joi.string().allow(null).optional(),
        note: Joi.string().optional(),
        targetUrl: Joi.string().optional(),
      }),
      formatter: (n: any) => {
        const actorName = formatActorDisplayName(n.actor, null);
        const brandName = n.payload?.brandName || actorName || 'the brand';
        const username = n.payload?.username || 'there';
        return `Sorry ${username}, ${brandName} rejected your request`;
      },
    });

    registry.register({
      type: NotificationType.PRIVATE_ACCESS_REVOKED,
      schema: Joi.object({
        collectionId: Joi.string().required(),
        targetUrl: Joi.string().optional(),
      }),
      formatter: () => 'Your access to a private collection was revoked',
    });

    registry.register({
      type: NotificationType.COLLECTION_UPLOAD,
      schema: Joi.object({
        collectionId: Joi.string().optional(),
        title: Joi.string().allow(null).optional(),
        pendingCategoryName: Joi.string().optional(),
        rejectionReason: Joi.string().allow(null).optional(),
        collectionName: Joi.string().optional(),
        collectionTitle: Joi.string().optional(),
        targetUrl: Joi.string().optional(),
        message: Joi.string().optional(),
      }),
      formatter: (n: any) => {
        const message = n.payload?.message;
        if (typeof message === 'string' && message.trim().length > 0) {
          return message;
        }
        const name =
          n.payload?.collectionName ||
          n.payload?.collectionTitle ||
          'Your collection';
        return `${name} was successfully uploaded`;
      },
    });

    registry.register({
      type: NotificationType.PRODUCT_UPLOAD,
      schema: Joi.object({
        productId: Joi.string().optional(),
        productName: Joi.string().optional(),
        targetUrl: Joi.string().optional(),
        message: Joi.string().optional(),
      }),
      formatter: (n: any) => {
        const message = n.payload?.message;
        if (typeof message === 'string' && message.trim().length > 0) {
          return message;
        }
        const name = n.payload?.productName || 'A new product';
        return `${name} is now available`;
      },
    });

    registry.register({
      type: NT_WISHLIST_PRODUCT_UNAVAILABLE,
      schema: Joi.object({
        productId: Joi.string().required(),
        productName: Joi.string().required(),
        brandName: Joi.string().optional(),
        targetUrl: Joi.string().optional(),
        message: Joi.string().optional(),
      }),
      formatter: (n: any) => {
        const message =
          typeof n.payload?.message === 'string'
            ? n.payload.message.trim()
            : '';
        if (message) return message;
        const productName =
          n.payload?.productName || 'A product in your wishlist';
        const brandName = n.payload?.brandName;
        return brandName
          ? `${productName} from ${brandName} is no longer available from your wishlist`
          : `${productName} is no longer available from your wishlist`;
      },
    });

    registry.register({
      type: NT_WISHLIST_PRODUCT_AVAILABLE,
      schema: Joi.object({
        productId: Joi.string().required(),
        productName: Joi.string().required(),
        brandName: Joi.string().optional(),
        targetUrl: Joi.string().optional(),
        message: Joi.string().optional(),
      }),
      formatter: (n: any) => {
        const message =
          typeof n.payload?.message === 'string'
            ? n.payload.message.trim()
            : '';
        if (message) return message;
        const productName =
          n.payload?.productName || 'A product in your wishlist';
        const brandName = n.payload?.brandName;
        return brandName
          ? `${productName} from ${brandName} is available again from your wishlist`
          : `${productName} is available again from your wishlist`;
      },
    });

    registry.register({
      type: NotificationType.COLLECTION_DELETED,
      schema: Joi.object({
        collectionName: Joi.string().optional(),
        message: Joi.string().optional(),
      }),
      formatter: (n: any) => {
        if (n.payload?.message) return n.payload.message;
        const name = n.payload?.collectionName || 'Collection';
        return `${name} has been successfully deleted`;
      },
    });

    registry.register({
      type: NotificationType.BRAND_PATCH_REQUEST,
      schema: Joi.object({
        targetUrl: Joi.string().optional(),
      }),
      formatter: (n: any) => {
        const actorName = formatActorBrandName(n.actor, 'A brand');
        return `${actorName} sent you a patch request`;
      },
    });

    registry.register({
      type: NotificationType.BRAND_PATCH_ACCEPTED,
      schema: Joi.object({
        targetUrl: Joi.string().optional(),
      }),
      formatter: (n: any) => {
        const actorName = formatActorBrandName(n.actor, 'A brand');
        return `${actorName} accepted your patch request`;
      },
    });

    registry.register({
      type: NotificationType.BRAND_PATCH_REJECTED,
      schema: Joi.object({
        targetUrl: Joi.string().optional(),
      }),
      formatter: (n: any) => {
        const actorName = formatActorBrandName(n.actor, 'A brand');
        return `${actorName} rejected your patch request`;
      },
    });

    registry.register({
      type: NotificationType.BRAND_BALANCE_ADJUSTED,
      schema: Joi.object({
        direction: Joi.string().valid('DEBIT', 'RECOVERY').required(),
        amount: Joi.number().required(),
        currency: Joi.string().optional(),
        outstanding: Joi.number().optional(),
        reason: Joi.string().optional(),
        customOrderId: Joi.string().optional(),
        orderId: Joi.string().optional(),
        targetUrl: Joi.string().optional(),
        message: Joi.string().optional(),
      }),
      formatter: (n: any) => {
        if (n.payload?.message) return n.payload.message;
        const currency = n.payload?.currency || 'NGN';
        const amount = Number(n.payload?.amount ?? 0).toLocaleString();
        const outstanding = Number(
          n.payload?.outstanding ?? 0,
        ).toLocaleString();
        if (n.payload?.direction === 'RECOVERY') {
          return `${currency} ${amount} of your earnings was applied to your outstanding balance. ${currency} ${outstanding} remains.`;
        }
        return `A refund of ${currency} ${amount} was issued to a shopper on your behalf. It will be recovered from your upcoming earnings — ${currency} ${outstanding} outstanding.`;
      },
    });

    registry.register({
      type: NotificationType.CONTRIBUTION_REQUEST,
      schema: Joi.object({
        collectionId: Joi.string().required(),
        targetUrl: Joi.string().optional(),
      }),
      formatter: (n: any) => {
        const actorName = formatActorBrandName(n.actor, 'A brand');
        return `${actorName} requested to contribute to your collection`;
      },
    });

    registry.register({
      type: NotificationType.CONTRIBUTION_ACCEPTED,
      schema: Joi.object({
        collectionId: Joi.string().required(),
        targetUrl: Joi.string().optional(),
      }),
      formatter: (n: any) => {
        const actorName = formatActorBrandName(n.actor, 'A brand');
        return `${actorName} accepted your contribution request`;
      },
    });

    registry.register({
      type: NotificationType.CONTRIBUTION_REJECTED,
      schema: Joi.object({
        collectionId: Joi.string().required(),
        targetUrl: Joi.string().optional(),
      }),
      formatter: (n: any) => {
        const actorName = formatActorBrandName(n.actor, 'A brand');
        return `${actorName} rejected your contribution request`;
      },
    });

    registry.register({
      type: NotificationType.FOLLOWED_BRAND_LAUNCH,
      schema: Joi.object({
        kind: Joi.string().valid('PRODUCT', 'DESIGN').required(),
        entityId: Joi.string().guid().required(),
        targetUrl: Joi.string().required(),
        message: Joi.string().required(),
      }),
      formatter: (n: any) => n.payload?.message || 'A brand you follow launched something new',
    });

    registry.register({
      type: NT_SIZE_FIT_UPDATE_REMINDER,
      schema: Joi.object({
        message: Joi.string().optional(),
        targetUrl: Joi.string().optional(),
      }),
      formatter: (n: any) =>
        n.payload?.message ||
        'Time to update your custom size/fits profile.(recommended every 2 weeks)',
    });

    registry.register({
      type: NT_SIZE_FIT_SHARED,
      schema: Joi.object({
        ownerId: Joi.string().optional(),
        message: Joi.string().optional(),
        targetUrl: Joi.string().optional(),
      }),
      formatter: (n: any) =>
        n.payload?.message || 'A size fitting profile was shared with you',
    });

    registry.register({
      type: NT_SIZE_FIT_SHARE_REQUEST,
      schema: Joi.object({
        requestedViewerId: Joi.string().optional(),
        message: Joi.string().optional(),
        targetUrl: Joi.string().optional(),
      }),
      formatter: (n: any) => {
        if (n.payload?.message) return n.payload.message;
        const actorName = formatActorDisplayName(n.actor, 'A user');
        return `${actorName} requested permission to share your size fittings`;
      },
    });

    registry.register({
      type: NT_SIZE_FIT_SHARE_APPROVED,
      schema: Joi.object({
        message: Joi.string().optional(),
        targetUrl: Joi.string().optional(),
      }),
      formatter: (n: any) =>
        n.payload?.message || 'Your size fit share request was approved',
    });

    registry.register({
      type: NT_SIZE_FIT_SHARE_REJECTED,
      schema: Joi.object({
        message: Joi.string().optional(),
        targetUrl: Joi.string().optional(),
      }),
      formatter: (n: any) =>
        n.payload?.message || 'Your size fit share request was rejected',
    });

    registry.register({
      type: NT_SIZE_FIT_RESHARED,
      schema: Joi.object({
        targetUserId: Joi.string().optional(),
        message: Joi.string().optional(),
        targetUrl: Joi.string().optional(),
      }),
      formatter: (n: any) =>
        n.payload?.message || 'Your size fitting profile was shared again',
    });

    registry.register({
      type: NT_TAG_MENTION,
      schema: Joi.object({
        tag: Joi.string().optional(),
        tags: Joi.array().items(Joi.string()).optional(),
        entityType: Joi.string().optional(),
        entityId: Joi.string().optional(),
        entityTitle: Joi.string().optional(),
        targetUrl: Joi.string().optional(),
        message: Joi.string().optional(),
      }),
      formatter: (n: any) => {
        if (n.payload?.message) return n.payload.message;
        const tags = Array.isArray(n.payload?.tags)
          ? n.payload.tags.filter(Boolean)
          : [];
        const primaryTag =
          typeof n.payload?.tag === 'string' ? n.payload.tag : tags[0];
        const tagText = primaryTag ? `#${primaryTag}` : 'one of your tags';
        const title = n.payload?.entityTitle || 'A post';
        return `${title} matched ${tagText}`;
      },
    });

    registry.register({
      type: NT_ITEM_FEATURED,
      schema: Joi.object({
        entityType: Joi.string().valid('PRODUCT', 'DESIGN').required(),
        entityId: Joi.string().required(),
        entityName: Joi.string().optional(),
        expiresAt: Joi.string().optional(),
        targetUrl: Joi.string().optional(),
        message: Joi.string().optional(),
      }),
      formatter: (n: any) => {
        if (n.payload?.message) return n.payload.message;
        const name = n.payload?.entityName || 'Your item';
        const type = n.payload?.entityType === 'DESIGN' ? 'design' : 'product';
        return `${name} has been featured! Your ${type} will be featured for 7 days.`;
      },
    });

    registry.register({
      type: NT_FEATURED_AUTO_REMOVED,
      schema: Joi.object({
        entityType: Joi.string().valid('PRODUCT', 'DESIGN').required(),
        entityId: Joi.string().required(),
        entityName: Joi.string().optional(),
        reason: Joi.string().optional(),
        targetUrl: Joi.string().optional(),
        message: Joi.string().optional(),
      }),
      formatter: (n: any) => {
        if (n.payload?.message) return n.payload.message;
        const name = n.payload?.entityName || 'Your item';
        const reason = n.payload?.reason;
        if (reason === 'EXPIRED')
          return `${name} is no longer featured — the 7-day period has ended.`;
        if (reason === 'BRAND_SUSPENDED')
          return `${name} was removed from featured due to account suspension.`;
        return `${name} has been removed from featured.`;
      },
    });

    registry.register({
      type: NT_VERIFICATION_SUBMITTED,
      schema: Joi.object({
        brandId: Joi.string().required(),
        attemptNumber: Joi.number().optional(),
        submittedAt: Joi.string().optional(),
        targetUrl: Joi.string().optional(),
      }),
      formatter: () => 'Your verification request was submitted',
    });

    registry.register({
      type: NT_VERIFICATION_IN_REVIEW,
      schema: Joi.object({
        brandId: Joi.string().required(),
        reviewStartedAt: Joi.string().optional(),
        targetUrl: Joi.string().optional(),
      }),
      formatter: () => 'Your verification request is now under review',
    });

    registry.register({
      type: NT_VERIFICATION_INFO_REQUESTED,
      schema: Joi.object({
        brandId: Joi.string().required(),
        items: Joi.array().items(Joi.object()).optional(),
        message: Joi.string().allow(null).optional(),
        targetUrl: Joi.string().optional(),
      }),
      formatter: () =>
        'More information is needed to continue your verification review',
    });

    registry.register({
      type: NT_VERIFICATION_INFO_RESUBMITTED,
      schema: Joi.object({
        brandId: Joi.string().required(),
        brandName: Joi.string().optional(),
        targetUrl: Joi.string().optional(),
      }),
      formatter: (n: any) =>
        n.payload?.brandName
          ? `${n.payload.brandName} submitted the requested verification updates`
          : 'Requested verification updates were submitted',
    });

    registry.register({
      type: NT_VERIFICATION_APPROVED,
      schema: Joi.object({
        brandId: Joi.string().required(),
        approvedAt: Joi.string().optional(),
        targetUrl: Joi.string().optional(),
      }),
      formatter: () => 'Your brand verification was approved',
    });

    registry.register({
      type: NT_VERIFICATION_PHYSICAL_REQUIRED,
      schema: Joi.object({
        brandId: Joi.string().required(),
        brandName: Joi.string().allow(null, '').optional(),
        videoCallAllowed: Joi.boolean().optional(),
        documentsApprovedAt: Joi.string().optional(),
        targetUrl: Joi.string().optional(),
      }),
      formatter: (n: any) =>
        n?.payload?.videoCallAllowed === true
          ? 'Your documents are approved. Last step: a short verification visit or a live video call. Times to choose from will appear on your Verification page.'
          : 'Your documents are approved. Last step: a short verification visit. Times to choose from will appear on your Verification page.',
      pushFormatter: (n: any) =>
        n?.payload?.videoCallAllowed === true
          ? `${wiezGreeting(n?.payload?.brandName, '🎉')} Your brand documents are approved. Last step: a short verification visit or a live video call — we’ll send you times to choose from.`
          : `${wiezGreeting(n?.payload?.brandName, '🎉')} Your brand documents are approved. Last step: a short verification visit — we’ll send you times to choose from.`,
    });

    registry.register({
      type: NT_VERIFICATION_VISIT_PROPOSED,
      schema: Joi.object({
        physicalVerificationId: Joi.string().required(),
        brandId: Joi.string().required(),
        brandName: Joi.string().allow(null, '').optional(),
        slots: Joi.array().items(Joi.string()).optional(),
        windows: Joi.array().items(visitWindowSchema).optional(),
        note: Joi.string().allow(null, '').optional(),
        mode: Joi.string().valid('IN_PERSON', 'VIDEO_CALL').optional(),
        meetingUrl: Joi.string().allow(null, '').optional(),
        rescheduled: Joi.boolean().optional(),
        targetUrl: Joi.string().optional(),
      }),
      formatter: (n: any) => {
        const count = Array.isArray(n.payload?.windows)
          ? n.payload.windows.length
          : Array.isArray(n.payload?.slots)
            ? n.payload.slots.length
            : 0;
        const what = `your ${visitNoun(n.payload?.mode)}`;
        const lead = n.payload?.rescheduled
          ? `New times were offered for ${what}`
          : `Choose a time for ${what}`;
        return count > 0
          ? `${lead} (${count} options). Open Verification to accept one, suggest another time or decline.`
          : `${lead}. Open Verification to respond.`;
      },
    });

    registry.register({
      type: NT_VERIFICATION_VISIT_CONFIRMED,
      schema: Joi.object({
        physicalVerificationId: Joi.string().required(),
        brandId: Joi.string().required(),
        brandName: Joi.string().allow(null, '').optional(),
        audience: Joi.string().valid('BRAND', 'AGENT').optional(),
        selectedSlot: Joi.string().optional(),
        selectedSlotEnd: Joi.string().allow(null).optional(),
        mode: Joi.string().valid('IN_PERSON', 'VIDEO_CALL').optional(),
        meetingUrl: Joi.string().allow(null, '').optional(),
        targetUrl: Joi.string().optional(),
      }),
      formatter: (n: any) => {
        const when = visitWhen(n.payload);
        const noun = visitNoun(n.payload?.mode);
        if (n.payload?.audience === 'BRAND') {
          return when
            ? `Your ${noun} is booked for ${when}.`
            : `Your ${noun} is booked.`;
        }
        const who = n.payload?.brandName || 'The brand';
        return when
          ? `${who} accepted the ${noun} time: ${when}`
          : `${who} accepted a ${noun} time`;
      },
    });

    registry.register({
      type: NT_VERIFICATION_VISIT_RESCHEDULE_REQUESTED,
      schema: Joi.object({
        physicalVerificationId: Joi.string().required(),
        brandId: Joi.string().required(),
        brandName: Joi.string().allow(null, '').optional(),
        selectedSlot: Joi.string().optional(),
        alternatives: Joi.array().items(visitWindowSchema).optional(),
        changingConfirmed: Joi.boolean().optional(),
        note: Joi.string().allow(null, '').optional(),
        mode: Joi.string().valid('IN_PERSON', 'VIDEO_CALL').optional(),
        targetUrl: Joi.string().optional(),
      }),
      formatter: (n: any) => {
        const who = n.payload?.brandName || 'The brand';
        const noun = visitNoun(n.payload?.mode);
        const count = parseStoredWindows(n.payload?.alternatives).length;
        if (count > 0) {
          return `${who} suggested ${count === 1 ? 'another time' : `${count} other times`} for the ${noun}`;
        }
        return n.payload?.changingConfirmed
          ? `${who} needs to move the booked ${noun}`
          : `${who} could not make the offered ${noun} times`;
      },
    });

    registry.register({
      type: NT_VERIFICATION_VISIT_RESCHEDULE_ACCEPTED,
      schema: Joi.object({
        physicalVerificationId: Joi.string().required(),
        brandId: Joi.string().required(),
        selectedSlot: Joi.string().allow(null).optional(),
        selectedSlotEnd: Joi.string().allow(null).optional(),
        mode: Joi.string().valid('IN_PERSON', 'VIDEO_CALL').optional(),
        meetingUrl: Joi.string().allow(null, '').optional(),
        note: Joi.string().allow(null, '').optional(),
        targetUrl: Joi.string().optional(),
      }),
      formatter: (n: any) => {
        const when = visitWhen(n.payload);
        const noun = visitNoun(n.payload?.mode);
        return when
          ? `Your suggested time was accepted. Your ${noun} is booked for ${when}.`
          : `Your suggested time was accepted. Your ${noun} is booked.`;
      },
    });

    registry.register({
      type: NT_VERIFICATION_VISIT_RESCHEDULE_DECLINED,
      schema: Joi.object({
        physicalVerificationId: Joi.string().required(),
        brandId: Joi.string().required(),
        selectedSlot: Joi.string().allow(null).optional(),
        selectedSlotEnd: Joi.string().allow(null).optional(),
        mode: Joi.string().valid('IN_PERSON', 'VIDEO_CALL').optional(),
        meetingUrl: Joi.string().allow(null, '').optional(),
        note: Joi.string().allow(null, '').optional(),
        targetUrl: Joi.string().optional(),
      }),
      formatter: (n: any) => {
        const noun = visitNoun(n.payload?.mode);
        return n.payload?.note
          ? `Your ${noun} is postponed: ${n.payload.note}. New times will be offered on your Verification page.`
          : `Your ${noun} is postponed. New times will be offered on your Verification page.`;
      },
    });

    registry.register({
      type: NT_VERIFICATION_VISIT_REMINDER,
      schema: Joi.object({
        physicalVerificationId: Joi.string().required(),
        brandId: Joi.string().required(),
        brandName: Joi.string().allow(null, '').optional(),
        scheduledFor: Joi.string().allow(null).optional(),
        scheduledUntil: Joi.string().allow(null).optional(),
        when: Joi.string().allow(null, '').optional(),
        mode: Joi.string().valid('IN_PERSON', 'VIDEO_CALL').optional(),
        meetingUrl: Joi.string().allow(null, '').optional(),
        targetUrl: Joi.string().optional(),
      }),
      formatter: (n: any) => {
        const video = n.payload?.mode === 'VIDEO_CALL';
        const at = formatVisitWindow(n.payload?.scheduledFor, n.payload?.scheduledUntil);
        if (n.payload?.when && at) {
          return `${video ? 'Verification video call' : 'Verification visit'} ${n.payload.when}: ${at}`;
        }
        if (n.payload?.when) {
          return `${video ? 'Verification video call' : 'Verification visit'} ${n.payload.when}`;
        }
        return video
          ? 'Your verification video call is coming up'
          : 'Your verification visit is coming up';
      },
    });

    registry.register({
      type: NT_VERIFICATION_VISIT_RESPONSE_DUE,
      schema: Joi.object({
        physicalVerificationId: Joi.string().required(),
        brandId: Joi.string().required(),
        brandName: Joi.string().allow(null, '').optional(),
        owes: Joi.string().valid('BRAND', 'AGENT').optional(),
        targetUrl: Joi.string().optional(),
      }),
      formatter: (n: any) =>
        n.payload?.owes === 'AGENT'
          ? `${n.payload?.brandName ?? 'A brand'} is waiting on your answer about a visit time`
          : 'Your verification visit is waiting on your answer',
    });

    registry.register({
      type: NT_VERIFICATION_VISIT_OVERDUE,
      schema: Joi.object({
        physicalVerificationId: Joi.string().required(),
        brandId: Joi.string().required(),
        brandName: Joi.string().allow(null, '').optional(),
        scheduledFor: Joi.string().allow(null).optional(),
        targetUrl: Joi.string().optional(),
      }),
      formatter: (n: any) =>
        `The visit for ${n.payload?.brandName ?? 'a brand'} has passed with no outcome recorded`,
    });

    registry.register({
      type: NT_VERIFICATION_VISIT_DECLINED,
      schema: Joi.object({
        physicalVerificationId: Joi.string().required(),
        brandId: Joi.string().required(),
        brandName: Joi.string().allow(null, '').optional(),
        audience: Joi.string().valid('BRAND', 'AGENT').optional(),
        note: Joi.string().allow(null, '').optional(),
        targetUrl: Joi.string().optional(),
      }),
      formatter: (n: any) =>
        n.payload?.audience === 'AGENT'
          ? `${n.payload?.brandName || 'A brand'} declined verification${n.payload?.note ? `: ${n.payload.note}` : ''}`
          : 'You declined verification, so this attempt has ended. You can start a new application from your Verification page.',
    });

    registry.register({
      type: NT_VERIFICATION_PHYSICAL_PASSED,
      schema: Joi.object({
        physicalVerificationId: Joi.string().required(),
        brandId: Joi.string().required(),
        decidedAt: Joi.string().optional(),
        reason: Joi.string().allow(null, '').optional(),
        targetUrl: Joi.string().optional(),
      }),
      formatter: () => 'Your brand is verified',
    });

    registry.register({
      type: NT_VERIFICATION_PHYSICAL_FAILED,
      schema: Joi.object({
        physicalVerificationId: Joi.string().required(),
        brandId: Joi.string().required(),
        decidedAt: Joi.string().optional(),
        reason: Joi.string().allow(null, '').optional(),
        targetUrl: Joi.string().optional(),
      }),
      formatter: (n: any) =>
        n.payload?.reason
          ? `Verification visit did not pass: ${n.payload.reason}`
          : 'Your verification visit did not pass',
    });

    registry.register({
      type: NT_VERIFICATION_VISIT_ASSIGNED,
      schema: Joi.object({
        physicalVerificationId: Joi.string().required(),
        brandId: Joi.string().required(),
        brandName: Joi.string().allow(null, '').optional(),
        reassigned: Joi.boolean().optional(),
        targetUrl: Joi.string().optional(),
      }),
      formatter: (n: any) =>
        n.payload?.brandName
          ? `A verification visit for ${n.payload.brandName} is now yours`
          : 'A verification visit was assigned to you',
    });

    registry.register({
      type: NT_VERIFICATION_VISIT_UNASSIGNED,
      schema: Joi.object({
        physicalVerificationId: Joi.string().required(),
        brandId: Joi.string().required(),
        brandName: Joi.string().allow(null, '').optional(),
        targetUrl: Joi.string().optional(),
      }),
      formatter: (n: any) =>
        n.payload?.brandName
          ? `The verification visit for ${n.payload.brandName} is no longer assigned to you`
          : 'A verification visit is no longer assigned to you',
    });

    registry.register({
      type: NT_VERIFICATION_VISIT_WITHDRAWN,
      schema: Joi.object({
        physicalVerificationId: Joi.string().required(),
        brandId: Joi.string().required(),
        mode: Joi.string().valid('IN_PERSON', 'VIDEO_CALL').optional(),
        wasConfirmed: Joi.boolean().optional(),
        note: Joi.string().allow(null, '').optional(),
        targetUrl: Joi.string().optional(),
      }),
      formatter: (n: any) => {
        const noun = visitNoun(n.payload?.mode);
        const lead = n.payload?.wasConfirmed
          ? `Your booked ${noun} time was cancelled`
          : `The offered ${noun} times were withdrawn`;
        const reason = n.payload?.note ? `: ${n.payload.note}` : '';
        return `${lead}${reason}. New times will be offered on your Verification page.`;
      },
    });

    registry.register({
      type: NT_VERIFICATION_VIDEO_CALL_REQUESTED,
      schema: Joi.object({
        physicalVerificationId: Joi.string().required(),
        brandId: Joi.string().required(),
        brandName: Joi.string().allow(null, '').optional(),
        note: Joi.string().allow(null, '').optional(),
        targetUrl: Joi.string().optional(),
      }),
      formatter: (n: any) =>
        n.payload?.brandName
          ? `${n.payload.brandName} asked for a video call instead of a visit. Send call times with a link.`
          : 'A brand asked for a video call instead of a visit. Send call times with a link.',
    });

    registry.register({
      type: NT_VERIFICATION_REJECTED,
      schema: Joi.object({
        brandId: Joi.string().required(),
        rejectedAt: Joi.string().optional(),
        reasons: Joi.array().items(Joi.object()).optional(),
        cooldownExpiresAt: Joi.string().allow(null).optional(),
        targetUrl: Joi.string().optional(),
      }),
      formatter: () => 'Your brand verification was rejected',
    });

    registry.register({
      type: NT_VERIFICATION_CANCELLED,
      schema: Joi.object({
        brandId: Joi.string().required(),
        cancelledAt: Joi.string().optional(),
        targetUrl: Joi.string().optional(),
      }),
      formatter: () => 'Your verification request was cancelled',
    });

    registry.register({
      type: NT_VERIFICATION_CANCELLED_ADMIN,
      schema: Joi.object({
        brandId: Joi.string().required(),
        brandName: Joi.string().optional(),
        cancelledAt: Joi.string().optional(),
        targetUrl: Joi.string().optional(),
      }),
      formatter: (n: any) =>
        n.payload?.brandName
          ? `${n.payload.brandName} cancelled its verification request`
          : 'A brand cancelled its verification request',
    });

    registry.register({
      type: NT_VERIFICATION_COOLDOWN_EXPIRED,
      schema: Joi.object({
        brandId: Joi.string().required(),
        targetUrl: Joi.string().optional(),
      }),
      formatter: () => 'You can submit verification again',
    });

    registry.register({
      type: NT_VERIFICATION_NUDGE,
      schema: Joi.object({
        brandId: Joi.string().required(),
        brandName: Joi.string().optional(),
        message: Joi.string().optional(),
        targetUrl: Joi.string().optional(),
      }),
      formatter: (n: any) => {
        const message =
          typeof n.payload?.message === 'string'
            ? n.payload.message.trim()
            : '';
        if (message) return message;
        return 'Complete verification to add a stronger trust signal to your store';
      },
    });

    registry.register({
      type: NT_VERIFICATION_SLA_WARNING,
      schema: Joi.object({
        brandId: Joi.string().required(),
        brandName: Joi.string().optional(),
        dueAt: Joi.string().optional(),
        slaDeadlineAt: Joi.string().optional(),
        targetUrl: Joi.string().optional(),
        message: Joi.string().optional(),
      }),
      formatter: (n: any) =>
        n.payload?.message ||
        'Your verification review is approaching its service deadline',
    });

    registry.register({
      type: NT_VERIFICATION_SLA_BREACH,
      schema: Joi.object({
        brandId: Joi.string().required(),
        brandName: Joi.string().optional(),
        breachedAt: Joi.string().optional(),
        slaDeadlineAt: Joi.string().optional(),
        targetUrl: Joi.string().optional(),
        message: Joi.string().optional(),
      }),
      formatter: (n: any) =>
        n.payload?.message ||
        'Your verification review has passed its service deadline',
    });

    registry.register({
      type: NT_VERIFICATION_REVIEW_DELAYED,
      schema: Joi.object({
        brandId: Joi.string().required(),
        brandName: Joi.string().optional(),
        reviewStartedAt: Joi.string().optional(),
        delayedAt: Joi.string().optional(),
        targetUrl: Joi.string().optional(),
        message: Joi.string().optional(),
      }),
      formatter: (n: any) =>
        n.payload?.message ||
        'Your verification review is taking longer than expected',
    });

    registry.register({
      type: NT_REVIEW_REMINDER,
      schema: Joi.object({
        orderId: Joi.string().optional(),
        orderItemId: Joi.string().optional(),
        productId: Joi.string().optional(),
        productName: Joi.string().optional(),
        targetUrl: Joi.string().optional(),
      }),
      formatter: (n: any) => {
        const productName = n.payload?.productName || 'your recent purchase';
        return `Share a review for ${productName}`;
      },
    });

    registry.register({
      type: NT_REVIEW_REPLY_RECEIVED,
      schema: Joi.object({
        reviewId: Joi.string().optional(),
        productId: Joi.string().optional(),
        productName: Joi.string().optional(),
        brandName: Joi.string().optional(),
        targetUrl: Joi.string().optional(),
      }),
      formatter: (n: any) => {
        const brandName = n.payload?.brandName || 'A brand';
        const productName = n.payload?.productName || 'your review';
        return `${brandName} replied to your review on ${productName}`;
      },
    });

    registry.register({
      type: NT_REVIEW_HIDDEN_BY_ADMIN,
      schema: Joi.object({
        reviewId: Joi.string().optional(),
        productId: Joi.string().optional(),
        productName: Joi.string().optional(),
        reason: Joi.string().allow(null).optional(),
        targetUrl: Joi.string().optional(),
      }),
      formatter: (n: any) => {
        const productName = n.payload?.productName || 'a product';
        return `Your review for ${productName} was hidden by an admin`;
      },
    });

    registry.register({
      type: NT_CUSTOM_ORDER_PAYMENT_RECEIVED,
      schema: Joi.object({
        customOrderId: Joi.string().required(),
        sourceTitle: Joi.string().optional(),
        sourceBrandName: Joi.string().optional(),
        orderAmount: Joi.number().optional(),
        currency: Joi.string().optional(),
        buyerUsername: Joi.string().optional(),
        buyerFirstName: Joi.string().optional(),
        buyerLastName: Joi.string().optional(),
        buyerDisplayName: Joi.string().optional(),
        buyerEmail: Joi.string().email().optional(),
        targetUrl: Joi.string().optional(),
        message: Joi.string().optional(),
      }),
      formatter: (n: any) =>
        n.payload?.message ||
        `Payment received for ${formatCustomOrderCode(n.payload?.customOrderId)}`,
    });

    registry.register({
      type: NT_CUSTOM_ORDER_REVIEW_REQUIRED,
      schema: Joi.object({
        customOrderId: Joi.string().required(),
        buyerName: Joi.string().optional(),
        buyerUsername: Joi.string().optional(),
        buyerFirstName: Joi.string().optional(),
        buyerLastName: Joi.string().optional(),
        buyerDisplayName: Joi.string().optional(),
        sourceTitle: Joi.string().optional(),
        sourceBrandName: Joi.string().optional(),
        orderAmount: Joi.number().optional(),
        currency: Joi.string().optional(),
        targetUrl: Joi.string().optional(),
        message: Joi.string().optional(),
      }),
      formatter: (n: any) =>
        n.payload?.message ||
        `${n.payload?.buyerName || 'A buyer'} paid for ${formatCustomOrderCode(n.payload?.customOrderId)} and it is awaiting your review`,
    });

    registry.register({
      type: NT_CUSTOM_ORDER_BRAND_ACCEPTED,
      schema: Joi.object({
        customOrderId: Joi.string().required(),
        brandName: Joi.string().optional(),
        targetUrl: Joi.string().optional(),
        message: Joi.string().optional(),
      }),
      formatter: (n: any) =>
        n.payload?.message ||
        `${n.payload?.brandName || 'The brand'} accepted ${formatCustomOrderCode(n.payload?.customOrderId)}`,
    });

    registry.register({
      type: NT_CUSTOM_ORDER_BRAND_REJECTED,
      schema: Joi.object({
        customOrderId: Joi.string().required(),
        reason: Joi.string().optional(),
        targetUrl: Joi.string().optional(),
        message: Joi.string().optional(),
      }),
      formatter: (n: any) =>
        n.payload?.message ||
        `${formatCustomOrderCode(n.payload?.customOrderId)} was rejected by the brand`,
    });

    registry.register({
      type: NT_CUSTOM_ORDER_PROGRESS_UPDATED,
      schema: Joi.object({
        customOrderId: Joi.string().required(),
        stage: Joi.string().optional(),
        note: Joi.string().allow(null).optional(),
        targetUrl: Joi.string().optional(),
        message: Joi.string().optional(),
      }),
      formatter: (n: any) =>
        (n.payload?.message
          ? customOrderProgressNoticeText(n.payload.message, n.payload)
          : null) ||
        `${formatCustomOrderCode(n.payload?.customOrderId)} moved to ${String(
          n.payload?.stage || 'a new stage',
        )
          .toLowerCase()
          .replace(/_/g, ' ')}`,
    });

    registry.register({
      type: NT_CUSTOM_ORDER_EXTENSION_REQUESTED,
      schema: Joi.object({
        customOrderId: Joi.string().required(),
        requestId: Joi.string().optional(),
        requestedExtraDays: Joi.number().optional(),
        targetType: Joi.string().optional(),
        respondByAt: Joi.string().optional(),
        sequence: Joi.number().optional(),
        targetUrl: Joi.string().optional(),
        message: Joi.string().optional(),
      }),
      formatter: (n: any) => {
        if (n.payload?.message) return n.payload.message;
        const code = formatCustomOrderCode(n.payload?.customOrderId);
        const days = Number(n.payload?.requestedExtraDays ?? 0);
        return days > 0
          ? `Your maker needs ${days} more day${days === 1 ? '' : 's'} on ${code}. Tap to accept or decline.`
          : `Your maker asked for more time on ${code}. Tap to accept or decline.`;
      },
    });

    registry.register({
      type: NT_CUSTOM_ORDER_EXTENSION_RESOLVED,
      schema: Joi.object({
        customOrderId: Joi.string().required(),
        requestId: Joi.string().optional(),
        response: Joi.string().optional(),
        grantedDays: Joi.number().optional(),
        newDeadlineAt: Joi.string().optional(),
        targetUrl: Joi.string().optional(),
        message: Joi.string().optional(),
      }),
      formatter: (n: any) => {
        if (n.payload?.message) return n.payload.message;
        const code = formatCustomOrderCode(n.payload?.customOrderId);
        const response = String(n.payload?.response || '').toUpperCase();
        const days = Number(n.payload?.grantedDays ?? 0);
        if (response === 'ACCEPTED') {
          return days > 0
            ? `${code}: ${days} extra day${days === 1 ? '' : 's'} granted. The new deadline is live.`
            : `${code}: the extension was granted.`;
        }
        if (response === 'REJECTED') {
          return `${code}: the extension was declined and ARU is now reviewing the order.`;
        }
        return `The extension request for ${code} was ${response.toLowerCase() || 'resolved'}`;
      },
    });

    registry.register({
      type: NT_CUSTOM_ORDER_BUYER_COUNTERED,
      schema: Joi.object({
        customOrderId: Joi.string().required(),
        requestId: Joi.string().optional(),
        counterDays: Joi.number().optional(),
        buyerNote: Joi.string().allow('').optional(),
        targetUrl: Joi.string().optional(),
        message: Joi.string().optional(),
      }),
      formatter: (n: any) =>
        n.payload?.message ||
        `The buyer countered the extension request for ${formatCustomOrderCode(n.payload?.customOrderId)}`,
    });

    registry.register({
      type: NT_CUSTOM_ORDER_BUYER_REJECTED_EXTENSION,
      schema: Joi.object({
        customOrderId: Joi.string().required(),
        requestId: Joi.string().optional(),
        buyerNote: Joi.string().allow('').optional(),
        targetUrl: Joi.string().optional(),
        message: Joi.string().optional(),
      }),
      formatter: (n: any) =>
        n.payload?.message ||
        `The shopper declined more time on ${formatCustomOrderCode(n.payload?.customOrderId)}. ARU is reviewing the order — keep producing unless told otherwise.`,
    });

    registry.register({
      type: NT_CUSTOM_ORDER_DELIVERED,
      schema: Joi.object({
        customOrderId: Joi.string().required(),
        targetUrl: Joi.string().optional(),
        message: Joi.string().optional(),
      }),
      formatter: (n: any) =>
        n.payload?.message ||
        `${formatCustomOrderCode(n.payload?.customOrderId)} was marked as delivered`,
    });

    registry.register({
      type: NT_CUSTOM_ORDER_ACCEPTANCE_WINDOW_REMINDER,
      schema: Joi.object({
        customOrderId: Joi.string().required(),
        targetUrl: Joi.string().optional(),
        message: Joi.string().optional(),
      }),
      formatter: (n: any) =>
        n.payload?.message ||
        `Almost there — confirm delivery or report an issue for ${formatCustomOrderCode(n.payload?.customOrderId)}.`,
    });

    registry.register({
      type: NT_CUSTOM_ORDER_ISSUE_REPORTED,
      schema: Joi.object({
        customOrderId: Joi.string().required(),
        issueType: Joi.string().optional(),
        targetUrl: Joi.string().optional(),
        message: Joi.string().optional(),
      }),
      formatter: (n: any) =>
        n.payload?.message ||
        `Heads up — an issue was reported on ${formatCustomOrderCode(n.payload?.customOrderId)}. Take a look when you can.`,
    });

    registry.register({
      type: NT_CUSTOM_ORDER_DISPUTE_CREATED,
      schema: Joi.object({
        customOrderId: Joi.string().required(),
        reasonType: Joi.string().optional(),
        targetUrl: Joi.string().optional(),
        message: Joi.string().optional(),
      }),
      formatter: (n: any) =>
        n.payload?.message ||
        `A dispute was opened on ${formatCustomOrderCode(n.payload?.customOrderId)} — let's get it sorted.`,
    });

    registry.register({
      type: NT_CUSTOM_ORDER_DISPUTE_UNCLAIMED,
      schema: Joi.object({
        customOrderId: Joi.string().required(),
        disputeId: Joi.string().optional(),
        reasonType: Joi.string().optional(),
        hoursWaiting: Joi.number().optional(),
        escalationCount: Joi.number().optional(),
        targetUrl: Joi.string().optional(),
        message: Joi.string().optional(),
      }),
      formatter: (n: any) => {
        if (n.payload?.message) return n.payload.message;
        const code = formatCustomOrderCode(n.payload?.customOrderId);
        const hours = Number(n.payload?.hoursWaiting ?? 0);
        const repeat = Number(n.payload?.escalationCount ?? 1);
        const again = repeat > 1 ? ' (still unassigned)' : '';
        return `No one has claimed the dispute on ${code}${again} — ${hours}h since it was opened. Assign someone.`;
      },
    });

    registry.register({
      type: NT_CUSTOM_ORDER_DISPUTE_CLAIMED,
      schema: Joi.object({
        customOrderId: Joi.string().required(),
        disputeId: Joi.string().optional(),
        targetUrl: Joi.string().optional(),
        message: Joi.string().optional(),
      }),
      formatter: (n: any) =>
        n.payload?.message ||
        `Someone at ARU has taken on the dispute for ${formatCustomOrderCode(n.payload?.customOrderId)}. You'll hear from us here.`,
    });

    registry.register({
      type: NT_CUSTOM_ORDER_DISPUTE_PROPOSAL,
      schema: Joi.object({
        customOrderId: Joi.string().required(),
        disputeId: Joi.string().optional(),
        resolution: Joi.string().optional(),
        extraDays: Joi.number().optional(),
        respondByAt: Joi.string().optional(),
        targetUrl: Joi.string().optional(),
        message: Joi.string().optional(),
      }),
      formatter: (n: any) =>
        n.payload?.message ||
        `ARU has suggested a way to settle ${formatCustomOrderCode(n.payload?.customOrderId)}. Have a look and tell us if you agree.`,
    });

    registry.register({
      type: NT_CUSTOM_ORDER_DISPUTE_RESOLVED,
      schema: Joi.object({
        customOrderId: Joi.string().required(),
        disputeId: Joi.string().optional(),
        resolution: Joi.string().optional(),
        targetUrl: Joi.string().optional(),
        message: Joi.string().optional(),
      }),
      formatter: (n: any) =>
        n.payload?.message ||
        `The dispute on ${formatCustomOrderCode(n.payload?.customOrderId)} has been settled. Tap to see what was decided.`,
    });

    registry.register({
      type: NT_CUSTOM_ORDER_DISPUTE_HANDOVER_REQUESTED,
      schema: Joi.object({
        customOrderId: Joi.string().required(),
        disputeId: Joi.string().optional(),
        successorAdminId: Joi.string().optional(),
        reason: Joi.string().optional(),
        targetUrl: Joi.string().optional(),
        message: Joi.string().optional(),
      }),
      formatter: (n: any) =>
        n.payload?.message ||
        `An admin wants to hand over the dispute on ${formatCustomOrderCode(n.payload?.customOrderId)}. Your approval is needed.`,
    });

    registry.register({
      type: NT_CUSTOM_ORDER_DISPUTE_STALE_CLAIM,
      schema: Joi.object({
        customOrderId: Joi.string().required(),
        disputeId: Joi.string().optional(),
        claimedByAdminId: Joi.string().optional(),
        hoursSilent: Joi.number().optional(),
        targetUrl: Joi.string().optional(),
        message: Joi.string().optional(),
      }),
      formatter: (n: any) => {
        if (n.payload?.message) return n.payload.message;
        const code = formatCustomOrderCode(n.payload?.customOrderId);
        const hours = Number(n.payload?.hoursSilent ?? 0);
        const days = Math.max(1, Math.round(hours / 24));
        return `The dispute on ${code} is claimed but hasn't moved in ${days} day${days === 1 ? '' : 's'}. Check in or reassign it.`;
      },
    });

    registry.register({
      type: NT_CUSTOM_ORDER_STALE_STAGE_WARNING,
      schema: Joi.object({
        customOrderId: Joi.string().required(),
        stage: Joi.string().optional(),
        targetUrl: Joi.string().optional(),
        message: Joi.string().optional(),
      }),
      formatter: (n: any) =>
        n.payload?.message ||
        `${formatCustomOrderCode(n.payload?.customOrderId)} hasn't moved in a while — a gentle nudge might help.`,
    });

    registry.register({
      type: NT_CUSTOM_ORDER_ADMIN_REVIEW_TRIGGERED,
      schema: Joi.object({
        customOrderId: Joi.string().required(),
        reason: Joi.string().optional(),
        requestId: Joi.string().optional(),
        targetUrl: Joi.string().optional(),
        message: Joi.string().optional(),
      }),
      formatter: (n: any) => {
        if (n.payload?.message) return n.payload.message;
        const code = formatCustomOrderCode(n.payload?.customOrderId);
        const detail = describeAdminReviewReason(n.payload?.reason);
        return detail
          ? `${code} needs a quick review — ${detail}. Tap to take a look and act.`
          : `${code} needs a quick review. Tap to open it and take action.`;
      },
    });

    registry.register({
      type: NT_CUSTOM_ORDER_ACCEPTANCE_SLA_RISK,
      schema: Joi.object({
        customOrderId: Joi.string().required(),
        targetUrl: Joi.string().optional(),
        message: Joi.string().optional(),
      }),
      formatter: (n: any) =>
        n.payload?.message ||
        `${formatCustomOrderCode(n.payload?.customOrderId)} is approaching an acceptance SLA breach`,
    });

    registry.register({
      type: NT_MESSAGE_RECEIVED,
      schema: Joi.object({
        ...messageRoutingPayloadShape,
        threadId: Joi.string().required(),
        messageId: Joi.string().required(),
      }),
      formatter: (n: any) =>
        (n.payload?.message ? messageNoticeText(n.payload.message, n) : null) ||
        'You received a new message on an order thread',
    });

    registry.register({
      type: NT_MESSAGE_UNREAD_REMINDER,
      schema: Joi.object({
        ...messageRoutingPayloadShape,
        threadId: Joi.string().required(),
        messageId: optionalMessageRoutingString,
      }),
      formatter: (n: any) =>
        n.payload?.message || 'You have unread order messages waiting',
    });

    registry.register({
      type: NT_MESSAGE_THREAD_REOPENED,
      schema: Joi.object({
        ...messageRoutingPayloadShape,
        threadId: Joi.string().required(),
        messageId: optionalMessageRoutingString,
      }),
      formatter: (n: any) =>
        n.payload?.message || 'A thread has been reopened by support',
    });

    registry.register({
      type: NT_MESSAGE_MODERATED,
      schema: Joi.object({
        ...messageRoutingPayloadShape,
        threadId: Joi.string().required(),
        messageId: Joi.string().required(),
      }),
      formatter: (n: any) =>
        n.payload?.message || 'A message in your order thread was moderated',
    });

    [
      NotificationType.CONTENT_SUBMITTED_FOR_REVIEW,
      NotificationType.CONTENT_REVIEW_APPROVED,
      NotificationType.CONTENT_REVIEW_REJECTED,
      NotificationType.CONTENT_CHANGES_REQUESTED,
      NotificationType.CONTENT_RESUBMITTED,
      NotificationType.CONTENT_PUBLISHED,
      NotificationType.CONTENT_REVIEW_FAILED,
      NotificationType.CONTENT_PUBLISH_FAILED,
    ].forEach((type) => {
      registry.register({
        type,
        schema: Joi.object({
          submissionId: Joi.string().optional(),
          entityType: Joi.string().optional(),
          productId: Joi.string().optional(),
          collectionId: Joi.string().optional(),
          designId: Joi.string().optional(),
          reasonCode: Joi.string().optional().allow(null),
          message: Joi.string().optional(),
          title: Joi.string().optional().allow(null, ''),
          contentTitle: Joi.string().optional().allow(null, ''),
          targetUrl: Joi.string().optional(),
        }).unknown(true),
        formatter: (n: any) => {
          const detailed =
            typeof n.payload?.message === 'string' && n.payload.message.trim()
              ? n.payload.message.trim()
              : '';
          if (detailed) return detailed;
          return contentReviewInboxMessage(type, contentReviewCopyInput(n));
        },
        pushFormatter: (n: any) =>
          contentReviewPushBody(type, contentReviewCopyInput(n)),
      });
    });

    registry.register({
      type: NotificationType.ADMIN_ACTION,
      schema: Joi.object({
        action: Joi.string().optional(),
        message: Joi.string().optional(),
        targetUrl: Joi.string().optional(),
        actorUserId: Joi.string().optional(),
        brandId: Joi.string().optional(),
        categoryId: Joi.string().optional(),
        subCategoryId: Joi.string().optional(),
        pointId: Joi.string().optional(),
        submittedByUserId: Joi.string().optional(),
        operationalAlertId: Joi.string().optional(),
        alertSeverity: Joi.string().optional(),
        alertCategory: Joi.string().optional(),
        alertEvent: Joi.string().optional(),
        alertStatus: Joi.string().optional(),
        correlationId: Joi.string().optional(),
        entityType: Joi.string().optional(),
        entityId: Joi.string().optional(),
      }),
      formatter: (n: any) => {
        const message = n.payload?.message;
        if (typeof message === 'string' && message.trim().length > 0) {
          return message;
        }

        const action =
          typeof n.payload?.action === 'string'
            ? n.payload.action.trim().toUpperCase()
            : '';
        if (!action) {
          return 'Admin action recorded';
        }

        return `Admin action: ${action.replace(/_/g, ' ').toLowerCase()}`;
      },
    });

    const NT_EMAIL_CHANGE_REQUESTED =
      'ADMIN_EMAIL_CHANGE_REQUESTED' as NotificationType;
    registry.register({
      type: NT_EMAIL_CHANGE_REQUESTED,
      schema: Joi.object({
        requestId: Joi.string().required(),
        newEmail: Joi.string().required(),
      }),
      formatter: (n: any) =>
        `An admin has requested an email address change to ${n.payload?.newEmail ?? 'a new address'}`,
    });

    const NT_EMAIL_CHANGE_APPROVED =
      'ADMIN_EMAIL_CHANGE_APPROVED' as NotificationType;
    registry.register({
      type: NT_EMAIL_CHANGE_APPROVED,
      schema: Joi.object({
        newEmail: Joi.string().required(),
      }),
      formatter: (n: any) =>
        `Your email change request has been approved. Your new email is ${n.payload?.newEmail ?? 'updated'}.`,
    });

    const NT_EMAIL_CHANGE_REJECTED =
      'ADMIN_EMAIL_CHANGE_REJECTED' as NotificationType;
    registry.register({
      type: NT_EMAIL_CHANGE_REJECTED,
      schema: Joi.object({
        newEmail: Joi.string().required(),
        reason: Joi.string().optional().allow(''),
      }),
      formatter: (n: any) => {
        const base = `Your email change request to ${n.payload?.newEmail ?? 'the new address'} was not approved.`;
        return n.payload?.reason ? `${base} Reason: ${n.payload.reason}` : base;
      },
    });

    return registry;
  }
}
