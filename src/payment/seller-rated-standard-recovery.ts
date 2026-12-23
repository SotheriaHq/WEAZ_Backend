import { rateSellerDelivery } from 'src/store/standard-delivery-terms';
import { bindStandardCheckoutDeliveryPromises, type StandardCheckoutQuoteForRecovery } from './standard-capture-recovery-delivery';

type RatedSelection = Readonly<{
  sellerId: string; addressSnapshotId: string; methodId: string;
  countryCode: string; subdivisionCode: string;
}>;

export function bindSellerRatedStandardRecovery(
  quote: StandardCheckoutQuoteForRecovery,
  destinations: readonly RatedSelection[],
  policyForSeller: ReadonlyMap<string, unknown>,
  checkoutAt: Date,
) {
  if (destinations.length !== quote.selections.length ||
      new Set(destinations.map(row => row.sellerId)).size !== destinations.length) return null;
  const promises = [];
  const windows = [];
  let shippingMinor = 0;
  for (const row of destinations) {
    const selected = quote.selections.find(r => r.sellerId === row.sellerId &&
      r.methodId === row.methodId && r.addressSnapshotId === row.addressSnapshotId);
    if (!selected) return null;
    const rated = rateSellerDelivery(policyForSeller.get(row.sellerId), {
      countryCode: row.countryCode, subdivisionCode: row.subdivisionCode, methodId: row.methodId,
      currency: quote.terms.currency,
    }, checkoutAt);
    if (!rated) return null;
    shippingMinor += rated.rateMinor;
    windows.push({ sellerId: row.sellerId, methodId: row.methodId, currency: quote.terms.currency, ...rated });
    promises.push({
      version: 1 as const, checkoutQuoteId: quote.quoteId, buyerId: quote.terms.buyerId,
      currency: quote.terms.currency, validUntil: quote.expiresAt,
      delivery: {
        sellerId: row.sellerId, addressSnapshotId: row.addressSnapshotId, methodId: row.methodId,
        rateMinor: rated.rateMinor, earliestDate: rated.earliestDate, latestDate: rated.latestDate,
        termsVersion: rated.termsVersion,
      },
    });
  }
  if (!Number.isSafeInteger(shippingMinor) || shippingMinor !== quote.terms.shippingMinor ||
      windows.length === 0) return null;
  const earliestLocalCheckoutDate = windows.map(row => row.checkoutDate).sort()[0];
  const offer = bindStandardCheckoutDeliveryPromises(quote, promises, earliestLocalCheckoutDate);
  return offer ? { offer, windows } : null;
}
