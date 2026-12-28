import { formatMoneyText } from 'src/common/money-text';
import { orderPlacedTextForBuyer } from 'src/messaging/order-placed-wording';

/**
 * Stored notices keep the words they were sent with. These helpers give
 * notices that were stored with internal or brand-side words their plain
 * wording when they are shown, so old rows read like new ones.
 */

const LEGACY_FULL_REFUND =
  /^An order-scoped refund of ([A-Z]{3}) (\d+(?:\.\d+)?) has been reserved\. Provider confirmation is pending\.$/;
const LEGACY_ACTIVE =
  'Your custom order is now Active. Production dates start today; the brand acceptance portion is available under the settlement policy.';

const isStudioTarget = (payload: any) =>
  String(payload?.targetUrl ?? '').startsWith('/studio');

/** A sentence that ends in two full stops ends in one; "..." is kept. */
export function tidyNoticeEnding(text: string): string {
  return text.replace(/([^.])\.\.$/, '$1.');
}

export function customOrderProgressNoticeText(
  message: string,
  payload: any,
): string {
  const forBrand = isStudioTarget(payload);
  const refund = LEGACY_FULL_REFUND.exec(message);
  if (refund) {
    const amount = formatMoneyText(Number(refund[2]), refund[1]);
    return forBrand
      ? `${amount} is being refunded to the shopper. We'll tell you when it's done.`
      : `${amount} is being refunded to you. We'll tell you when it's done.`;
  }
  if (message === LEGACY_ACTIVE) {
    return forBrand
      ? 'This custom order is now Active. Production dates start today, and your acceptance share of the payment is released to your balance under the payment terms.'
      : 'Your custom order is now Active. Production dates start today.';
  }
  return message;
}

const ORDER_PLACED_ACTIONS = new Set([
  'STANDARD_ORDER_PLACED',
  'CUSTOM_ORDER_PLACED',
]);

/** The shopper's copy of an "order placed" message notice. */
export function messageNoticeText(
  message: string,
  notification: { recipientId?: string | null; payload?: any },
): string {
  const payload = notification.payload ?? {};
  if (!ORDER_PLACED_ACTIONS.has(String(payload.actionType ?? ''))) {
    return message;
  }
  const forBuyer =
    (payload.customerId && payload.customerId === notification.recipientId) ||
    (!isStudioTarget(payload) &&
      String(payload.targetUrl ?? '').startsWith('/messages'));
  return forBuyer ? orderPlacedTextForBuyer(message) : message;
}
