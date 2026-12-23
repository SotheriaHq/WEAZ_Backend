import {
  preserveAcceptedStandardRecovery,
  type AcceptedStandardRecoveryV2,
  type StandardRecoveryDeliveryV2,
  type StandardRecoveryTermsV2,
} from './standard-capture-recovery-v2';

export type StandardCheckoutDeliverySelection = Readonly<{
  sellerId: string;
  methodId: string;
  addressSnapshotId: string;
}>;

export type StandardDeliveryPromise = Readonly<{
  version: 1;
  checkoutQuoteId: string;
  buyerId: string;
  currency: string;
  delivery: StandardRecoveryDeliveryV2;
  validUntil: string;
}>;

export type StandardCheckoutQuoteForRecovery = Readonly<{
  quoteId: string;
  issuedAt: string;
  expiresAt: string;
  terms: Omit<StandardRecoveryTermsV2, 'delivery'>;
  selections: readonly StandardCheckoutDeliverySelection[];
}>;

const validId = (value: string) => typeof value === 'string' && value.trim().length > 0;
const dateOnly = (value: string) =>
  typeof value === 'string' &&
  /^\d{4}-\d{2}-\d{2}$/.test(value) &&
  Number.isFinite(Date.parse(value)) &&
  new Date(value).toISOString().slice(0, 10) === value;

export function bindStandardCheckoutDeliveryPromises(
  quote: StandardCheckoutQuoteForRecovery,
  promises: readonly StandardDeliveryPromise[],
  checkoutDate: string,
): { quoteId: string; issuedAt: string; expiresAt: string; terms: StandardRecoveryTermsV2 } | null {
  const issued = Date.parse(quote.issuedAt);
  const checkoutExpiry = Date.parse(quote.expiresAt);
  if (!validId(quote.quoteId) || !dateOnly(checkoutDate) ||
      !Number.isFinite(issued) || !Number.isFinite(checkoutExpiry) ||
      checkoutExpiry <= issued) return null;

  const sellers = new Set(quote.terms.lines.map((line) => line.sellerId));
  if (!sellers.size || quote.selections.length !== sellers.size || promises.length !== sellers.size) return null;
  const uniqueSelections = new Map(quote.selections.map((row) => [row.sellerId, row]));
  const uniquePromises = new Map(promises.map((row) => [row.delivery.sellerId, row]));
  if (uniqueSelections.size !== sellers.size || uniquePromises.size !== sellers.size) return null;

  const delivery: StandardRecoveryDeliveryV2[] = [];
  let expiry = checkoutExpiry;
  for (const sellerId of sellers) {
    const selection = uniqueSelections.get(sellerId);
    const promise = uniquePromises.get(sellerId);
    if (!selection || !promise || promise.version !== 1 ||
        promise.checkoutQuoteId !== quote.quoteId ||
        promise.buyerId !== quote.terms.buyerId || promise.currency !== quote.terms.currency) return null;
    const row = promise.delivery;
    const validUntil = Date.parse(promise.validUntil);
    if (!Number.isFinite(validUntil) || validUntil <= issued ||
        ![sellerId, row.methodId, row.addressSnapshotId, row.termsVersion].every(validId) ||
        row.methodId !== selection.methodId || row.addressSnapshotId !== selection.addressSnapshotId ||
        !dateOnly(row.earliestDate) || !dateOnly(row.latestDate) ||
        row.earliestDate < checkoutDate || row.earliestDate > row.latestDate ||
        !Number.isSafeInteger(row.rateMinor) || row.rateMinor < 0) return null;
    expiry = Math.min(expiry, validUntil);
    delivery.push({
      sellerId, methodId: row.methodId, addressSnapshotId: row.addressSnapshotId,
      rateMinor: row.rateMinor, earliestDate: row.earliestDate, latestDate: row.latestDate,
      termsVersion: row.termsVersion,
    });
  }

  const terms = { ...quote.terms, delivery };
  const offer = { quoteId: quote.quoteId, issuedAt: new Date(issued).toISOString(), expiresAt: new Date(expiry).toISOString(), terms };
  const validated = preserveAcceptedStandardRecovery(offer, {
    buyerId: quote.terms.buyerId, quoteId: quote.quoteId, acceptedAt: new Date(issued), terms,
  });
  return validated ? { ...offer, terms: validated.terms } : null;
}

export function acceptStandardCheckoutRecoveryQuote(
  offer: ReturnType<typeof bindStandardCheckoutDeliveryPromises>,
  input: { buyerId: string; quoteId: string; acceptedAt: Date; presentedTerms: StandardRecoveryTermsV2 },
): AcceptedStandardRecoveryV2 | null {
  return offer ? preserveAcceptedStandardRecovery(offer, {
    buyerId: input.buyerId,
    quoteId: input.quoteId,
    acceptedAt: input.acceptedAt,
    terms: input.presentedTerms,
  }) : null;
}
