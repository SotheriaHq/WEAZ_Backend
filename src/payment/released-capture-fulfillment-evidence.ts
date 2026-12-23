export const RELEASED_CAPTURE_FULFILLMENT_REASONS = {
  REVIEW_ALREADY_REQUESTED: 'Your refund review is already requested.',
  ITEM_NOT_ORDERABLE: 'The original item is no longer available to order.',
  SELLER_UNAVAILABLE: 'The seller cannot currently accept this order.',
  SHOPPER_UNAVAILABLE: 'The order cannot currently be placed for this account.',
  ORIGINAL_SELECTION_UNCONFIRMED: 'The original size, color, or reserved quantity cannot be confirmed.',
  DELIVERY_UNCONFIRMED: 'The original delivery address or delivery charge cannot be confirmed.',
  ORIGINAL_BAG_ITEM_UNCONFIRMED: 'The original checkout selection cannot be matched to an available item. Do not add it again or pay again.',
  PRODUCT_DETAILS_CHANGED: 'The item details differ from the original checkout.',
  SELECTION_CHANGED: 'The size, color, or quantity differs from the original checkout.',
  FITTING_TERMS_UNCONFIRMED: 'The original inventory or fitting requirements cannot be confirmed.',
  PRICE_CHANGED: 'The current item price differs from the original checkout.',
  TOTAL_UNCONFIRMED: 'The original order total or discount cannot be confirmed.',
} as const;
export type ReleasedCaptureFulfillmentReason = keyof typeof RELEASED_CAPTURE_FULFILLMENT_REASONS;

export function firstReleasedCaptureMismatch(checks: ReadonlyArray<readonly [ReleasedCaptureFulfillmentReason, () => boolean]>): ReleasedCaptureFulfillmentReason | null {
  return checks.find(([, matches]) => !matches())?.[0] ?? null;
}

export function captureStandardCheckoutSelectionV1(input: { variantId: string | null; reserveInventory: boolean; sourceProduct: { trackInventory: boolean; allowBackorders: boolean } }) {
  return {
    version: 1 as const,
    variantId: input.variantId,
    reserveInventory: input.reserveInventory,
    trackInventory: input.sourceProduct.trackInventory,
    allowBackorders: input.sourceProduct.allowBackorders,
  };
}
