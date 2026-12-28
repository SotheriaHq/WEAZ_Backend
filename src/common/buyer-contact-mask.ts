import { CustomOrderStatus, OrderStatus } from '@prisma/client';

/**
 * A brand sees the shopper's email address and phone number only once the
 * order has been dispatched. On a custom order the phone number shows earlier,
 * from READY_FOR_DISPATCH, so the brand can arrange delivery. Until then the
 * same fields carry a masked value, so the brand can still tell that contact
 * details exist, and the response says when each one will be shown. Admin
 * views do not use this.
 */

const MASK = '\u2022\u2022\u2022';
const PHONE_MASK = '\u2022\u2022\u2022\u2022';

/** Why the contact details are hidden, for the client to explain it. */
export const BUYER_CONTACT_MASKED_UNTIL = 'DISPATCH' as const;

export type BuyerContactVisibility = {
  contactMasked: boolean;
  contactMaskedUntil: typeof BUYER_CONTACT_MASKED_UNTIL | null;
};

const EMAIL_KEY = /email/i;
const PHONE_KEY = /phone|mobile|whatsapp/i;

/** `dami@gmail.com` becomes `d•••@gmail.com`. */
export function maskEmail(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  if (!text) return null;
  const at = text.lastIndexOf('@');
  if (at <= 0 || at === text.length - 1) return MASK;
  return `${text[0]}${MASK}${text.slice(at)}`;
}

/** `+2348012345678` becomes `•••• 5678`. */
export function maskPhone(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const digits = String(value).replace(/\D/g, '');
  if (!digits) return null;
  if (digits.length <= 4) return PHONE_MASK;
  return `${PHONE_MASK} ${digits.slice(-4)}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Masks every email and phone field of a contact or address record and keeps
 * every other field, such as the name, street and city, as it is.
 */
export function maskContactRecord<T>(record: T): T {
  return maskContactFields(record, { email: true, phone: true });
}

/**
 * Masks the email fields, the phone fields, or both, of a contact or address
 * record, and keeps every other field as it is.
 */
export function maskContactFields<T>(
  record: T,
  fields: { email: boolean; phone: boolean },
): T {
  if (!isRecord(record) || (!fields.email && !fields.phone)) return record;
  const copy: Record<string, unknown> = { ...record };
  for (const [key, value] of Object.entries(copy)) {
    if (EMAIL_KEY.test(key)) {
      if (fields.email) {
        copy[key] =
          isRecord(value) || Array.isArray(value) ? null : maskEmail(value);
      }
    } else if (PHONE_KEY.test(key)) {
      if (fields.phone) {
        copy[key] =
          isRecord(value) || Array.isArray(value) ? null : maskPhone(value);
      }
    }
  }
  return copy as T;
}

/**
 * Custom order statuses at which the brand has handed the piece to delivery.
 * READY_FOR_DISPATCH is not one: the piece is still with the brand.
 */
const CUSTOM_ORDER_DISPATCHED_STATUSES: ReadonlySet<CustomOrderStatus> =
  new Set([
    CustomOrderStatus.IN_TRANSIT,
    CustomOrderStatus.DELIVERED_PENDING_BUYER_CONFIRMATION,
    CustomOrderStatus.COMPLETED,
  ]);

/**
 * A custom order counts as dispatched once the brand moved it to IN_TRANSIT
 * (or straight to delivered). A dispute, delivery issue or refund opened after
 * that keeps the order in the IN_DELIVERY lane, and a delivered or completed
 * order keeps its timestamps, so those stay dispatched too. Orders that were
 * rejected, cancelled, refunded or closed before dispatch stay masked.
 */
export function isCustomOrderDispatched(order: {
  status?: CustomOrderStatus | string | null;
  lane?: string | null;
  deliveredAt?: Date | string | null;
  completedAt?: Date | string | null;
}): boolean {
  if (
    order.status &&
    CUSTOM_ORDER_DISPATCHED_STATUSES.has(order.status as CustomOrderStatus)
  ) {
    return true;
  }
  return (
    order.lane === 'IN_DELIVERY' ||
    Boolean(order.deliveredAt) ||
    Boolean(order.completedAt)
  );
}

/**
 * A custom order has reached READY_FOR_DISPATCH once the brand marked the
 * piece ready (the READY_FOR_DELIVERY stage sets that status) or the order
 * was dispatched. A dispute, issue or refund opened after that keeps the
 * stage, so it still counts. One opened earlier does not.
 */
export function hasCustomOrderReachedReadyForDispatch(order: {
  status?: CustomOrderStatus | string | null;
  lane?: string | null;
  currentProgressStage?: string | null;
  deliveredAt?: Date | string | null;
  completedAt?: Date | string | null;
}): boolean {
  return (
    order.status === CustomOrderStatus.READY_FOR_DISPATCH ||
    order.currentProgressStage === 'READY_FOR_DELIVERY' ||
    isCustomOrderDispatched(order)
  );
}

/** When the brand will see each field of the shopper's contact. */
export const CUSTOM_ORDER_PHONE_VISIBLE_FROM = 'READY_FOR_DISPATCH' as const;
export const CUSTOM_ORDER_EMAIL_VISIBLE_FROM = 'DISPATCH' as const;

export const CUSTOM_ORDER_CONTACT_NOTES = {
  beforeReady:
    'Phone shown once the order is ready for dispatch. Email shown once you dispatch it.',
  readyNotDispatched: 'Email shown once you dispatch the order.',
  heldBeforeReady:
    'Phone and email stay hidden while a dispute, issue or refund is open on this order.',
  endedBeforeReady:
    'Phone and email stay hidden because this order ended before it was ready for dispatch.',
  endedBeforeDispatch:
    'Email stays hidden because this order ended before dispatch.',
} as const;

export type CustomOrderBuyerContactView = BuyerContactVisibility & {
  emailMasked: boolean;
  phoneMasked: boolean;
  emailVisibleFrom: typeof CUSTOM_ORDER_EMAIL_VISIBLE_FROM | null;
  phoneVisibleFrom: typeof CUSTOM_ORDER_PHONE_VISIBLE_FROM | null;
  contactVisibilityNote: string | null;
};

const CUSTOM_ORDER_HELD_STATUSES: ReadonlySet<string> = new Set([
  CustomOrderStatus.DISPUTED,
  CustomOrderStatus.DELIVERY_ISSUE_REPORTED,
  CustomOrderStatus.REFUND_IN_PROGRESS,
]);

const CUSTOM_ORDER_ENDED_STATUSES: ReadonlySet<string> = new Set([
  CustomOrderStatus.REJECTED_BY_BRAND,
  CustomOrderStatus.CANCELLED_BY_BUYER_PRE_ACCEPTANCE,
  CustomOrderStatus.CLOSED,
]);

/**
 * The brand's view of the shopper's contact on a custom order. The phone is
 * shown from READY_FOR_DISPATCH and the email from dispatch. A dispute, issue,
 * cancellation or refund that starts before READY_FOR_DISPATCH keeps both
 * masked. `contactMasked` is true while either field is masked, and
 * `contactMaskedUntil` keeps describing the email.
 */
export function customOrderBuyerContactView(order: {
  status?: CustomOrderStatus | string | null;
  lane?: string | null;
  currentProgressStage?: string | null;
  deliveredAt?: Date | string | null;
  completedAt?: Date | string | null;
}): CustomOrderBuyerContactView {
  const dispatched = isCustomOrderDispatched(order);
  const ready = dispatched || hasCustomOrderReachedReadyForDispatch(order);
  const status = String(order.status ?? '');
  const ended = CUSTOM_ORDER_ENDED_STATUSES.has(status);
  const held = CUSTOM_ORDER_HELD_STATUSES.has(status);

  let phoneVisibleFrom: CustomOrderBuyerContactView['phoneVisibleFrom'] = null;
  let emailVisibleFrom: CustomOrderBuyerContactView['emailVisibleFrom'] = null;
  let contactVisibilityNote: string | null = null;
  if (!ready) {
    if (ended) {
      contactVisibilityNote = CUSTOM_ORDER_CONTACT_NOTES.endedBeforeReady;
    } else if (held) {
      contactVisibilityNote = CUSTOM_ORDER_CONTACT_NOTES.heldBeforeReady;
    } else {
      phoneVisibleFrom = CUSTOM_ORDER_PHONE_VISIBLE_FROM;
      emailVisibleFrom = CUSTOM_ORDER_EMAIL_VISIBLE_FROM;
      contactVisibilityNote = CUSTOM_ORDER_CONTACT_NOTES.beforeReady;
    }
  } else if (!dispatched) {
    if (ended) {
      contactVisibilityNote = CUSTOM_ORDER_CONTACT_NOTES.endedBeforeDispatch;
    } else {
      emailVisibleFrom = CUSTOM_ORDER_EMAIL_VISIBLE_FROM;
      contactVisibilityNote = CUSTOM_ORDER_CONTACT_NOTES.readyNotDispatched;
    }
  }

  const emailMasked = !dispatched;
  const phoneMasked = !ready;
  return {
    contactMasked: emailMasked || phoneMasked,
    contactMaskedUntil: emailVisibleFrom ? BUYER_CONTACT_MASKED_UNTIL : null,
    emailMasked,
    phoneMasked,
    emailVisibleFrom,
    phoneVisibleFrom,
    contactVisibilityNote,
  };
}

/** Standard order statuses at or after the brand ships the parcel. */
export const STANDARD_ORDER_DISPATCHED_STATUSES: readonly OrderStatus[] = [
  OrderStatus.SHIPPED,
  OrderStatus.DELIVERED,
  OrderStatus.RETURNED,
];

/**
 * A standard order counts as dispatched once the brand marks it SHIPPED.
 * RETURNED only follows DELIVERED. PENDING, PROCESSING and CANCELLED stay
 * masked unless the order was already delivered.
 */
export function isStandardOrderDispatched(order: {
  status?: OrderStatus | string | null;
  deliveredAt?: Date | string | null;
}): boolean {
  return (
    (STANDARD_ORDER_DISPATCHED_STATUSES as readonly string[]).includes(
      String(order.status ?? ''),
    ) || Boolean(order.deliveredAt)
  );
}

export function buyerContactVisibility(
  dispatched: boolean,
): BuyerContactVisibility {
  return dispatched
    ? { contactMasked: false, contactMaskedUntil: null }
    : { contactMasked: true, contactMaskedUntil: BUYER_CONTACT_MASKED_UNTIL };
}

/**
 * The brand's view of a standard order: `contactInfo`, the phone inside
 * `shippingAddress` and the flat `customerEmail` / `customerPhone` fields are
 * masked before dispatch. Fields the order does not carry are not added.
 */
export function toBrandStandardOrder<
  T extends {
    status?: OrderStatus | string | null;
    deliveredAt?: Date | string | null;
  },
>(order: T): T & BuyerContactVisibility {
  if (!order || typeof order !== 'object') {
    return order as T & BuyerContactVisibility;
  }
  const dispatched = isStandardOrderDispatched(order);
  const visibility = buyerContactVisibility(dispatched);
  if (dispatched) {
    return { ...order, ...visibility };
  }
  const view: Record<string, unknown> = { ...order, ...visibility };
  if ('contactInfo' in view)
    view.contactInfo = maskContactRecord(view.contactInfo);
  if ('shippingAddress' in view) {
    view.shippingAddress = maskContactRecord(view.shippingAddress);
  }
  if ('customerEmail' in view)
    view.customerEmail = maskEmail(view.customerEmail);
  if ('customerPhone' in view)
    view.customerPhone = maskPhone(view.customerPhone);
  return view as T & BuyerContactVisibility;
}
