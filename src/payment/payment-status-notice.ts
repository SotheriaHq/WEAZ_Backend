import { NotificationType } from '@prisma/client';
import type { NotificationEvent } from '../notifications/notification-batch-query';

export type BuyerPaymentNoticeState = 'PAID' | 'FAILED' | 'CANCELLED' | 'EXPIRED' | 'REVIEW';

export const BUYER_PAYMENT_REVIEW_MESSAGE = 'We’re confirming your payment. You don’t need to do anything right now. We’ll notify you when the status changes. Please don’t pay again.';

export const BUYER_PAYMENT_REVIEW_REMINDER = 'We’re still reviewing your payment. You don’t need to do anything right now. We’ll notify you when the status changes. Please don’t pay again.';

export const BUYER_PAYMENT_NOTICE_MESSAGES: Record<BuyerPaymentNoticeState, string> = {
  PAID: 'Your payment has been confirmed. Open payment status for order readiness; do not pay again.',
  FAILED: 'Your payment attempt was unsuccessful. Check its status before paying again.',
  CANCELLED: 'Your payment attempt was cancelled. Check its status before paying again.',
  EXPIRED: 'Your payment attempt expired. Check its status before paying again.',
  REVIEW: BUYER_PAYMENT_REVIEW_MESSAGE,
};

export function buyerPaymentStatusNotice(
  attempt: { id: string; buyerId: string | null; reference: string; provider?: string | null },
  state: BuyerPaymentNoticeState,
  reviewReminder = false,
): NotificationEvent | null {
  const gateway = attempt.provider?.toUpperCase() ?? '';
  if (!attempt.buyerId || !/^[A-Za-z0-9._:-]{1,128}$/.test(attempt.reference) || !['PAYSTACK', 'FLUTTERWAVE', 'BANK_TRANSFER'].includes(gateway)) return null;
  const params = new URLSearchParams({ reference: attempt.reference, gateway, statusOnly: '1' });
  return {
    recipientId: attempt.buyerId,
    type: NotificationType.PAYMENT_STATUS_UPDATED,
    opts: {
      actorId: null,
      target: { type: 'SYSTEM', id: attempt.id },
      payload: {
        reference: attempt.reference, gateway, status: state,
        ...(state === 'REVIEW' && reviewReminder ? { reviewReminder: true } : {}),
        targetUrl: '/bag/payment-return?' + params.toString(),
      },
    },
  };
}
export function shouldStageBuyerReviewNotice(snapshot: Record<string, unknown>) {
  return snapshot.buyerPaymentReviewNoticeStaged !== true || snapshot.buyerPaymentReviewNoticeActive === false;
}
