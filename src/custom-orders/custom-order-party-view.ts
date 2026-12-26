/**
 * What the buyer and the brand may see of a custom order's internal records.
 *
 * The admin console reads disputes and the internal price breakdown through
 * its own service. The buyer and brand order detail must not carry staff user
 * ids, staff-only notes or checkout plumbing, so those are shaped here.
 */

export type CustomOrderDetailAudience = 'BUYER' | 'BRAND';

/**
 * Dispute columns a party to the order may see: what was raised, the brand's
 * reply, deadlines, the outcome and any settlement put to the parties.
 * Ownership, escalation, handover and staff notes are left out.
 */
const PARTY_DISPUTE_FIELDS = [
  'id',
  'customOrderId',
  'openedById',
  'status',
  'reasonType',
  'buyerStatement',
  'brandResponse',
  'resolution',
  'openedAt',
  'brandRespondByAt',
  'resolvedAt',
  'createdAt',
  'updatedAt',
  'proposedResolution',
  'proposedAt',
  'proposalNote',
  'proposalExtraDays',
  'proposalRefundAmount',
  'proposalConsentBy',
  'proposalRespondByAt',
  'buyerConsentAt',
  'buyerDeclinedAt',
  'brandConsentAt',
  'brandDeclinedAt',
] as const;

/** Keys in the internal price breakdown that link to checkout internals. */
const CHECKOUT_INTERNAL_KEYS = ['checkoutSessionId', 'checkoutSessionLineId'];

/** Staff user ids written into the exception review records. */
const STAFF_ID_KEYS = ['updatedById', 'decidedById'];

/** Exception review records kept in the breakdown that carry a staff id. */
const EXCEPTION_RECORD_KEYS = ['exceptionReview', 'exceptionDecision'];

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function withoutKeys(
  record: Record<string, unknown>,
  keys: readonly string[],
): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...record };
  for (const key of keys) {
    delete copy[key];
  }
  return copy;
}

export function toPartyDispute(dispute: unknown): unknown {
  if (!isRecord(dispute)) {
    return dispute;
  }
  const view: Record<string, unknown> = {};
  for (const key of PARTY_DISPUTE_FIELDS) {
    if (key in dispute) {
      view[key] = dispute[key];
    }
  }
  return view;
}

export function toPartyDisputes(disputes: unknown): unknown {
  return Array.isArray(disputes) ? disputes.map(toPartyDispute) : disputes;
}

/**
 * The exception decision without the id of the admin who made it.
 */
export function toPartyExceptionDecision(
  decision: unknown,
): Record<string, unknown> | null {
  return isRecord(decision) ? withoutKeys(decision, STAFF_ID_KEYS) : null;
}

/**
 * The brand studio shows the internal price breakdown as a whole, so keep its
 * pricing keys and remove only checkout ids and staff ids. The buyer detail
 * does not carry the breakdown at all.
 */
export function toBrandPriceBreakdown(breakdown: unknown): unknown {
  if (!isRecord(breakdown)) {
    return breakdown;
  }
  const view = withoutKeys(breakdown, CHECKOUT_INTERNAL_KEYS);
  for (const key of EXCEPTION_RECORD_KEYS) {
    const record = view[key];
    if (isRecord(record)) {
      view[key] = withoutKeys(record, STAFF_ID_KEYS);
    }
  }
  return view;
}
