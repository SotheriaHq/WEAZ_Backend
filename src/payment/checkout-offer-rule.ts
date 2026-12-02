import { CollectionStatus } from '@prisma/client';

/**
 * Add-to-bag's offer rule, applied again when checkout loads the bag: a line is
 * payable only while its product is still published and, when it belongs to
 * collections, at least one of them is published, not deleted and offered in
 * the store. Without this, an item bagged while offered stays payable after the
 * brand withdraws it.
 */
export const CHECKOUT_OFFER_SELECT = {
  publicationStatus: true,
  collections: {
    select: {
      collection: {
        select: { isAvailableInStore: true, status: true, deletedAt: true },
      },
    },
  },
} as const;

export type CheckoutOfferFacts = {
  publicationStatus: CollectionStatus | string | null;
  collections: ReadonlyArray<{
    collection: {
      isAvailableInStore: boolean;
      status: CollectionStatus | string;
      deletedAt: Date | null;
    } | null;
  }>;
};

export function isOfferedForCheckout(product: CheckoutOfferFacts): boolean {
  if (product.publicationStatus !== CollectionStatus.PUBLISHED) return false;
  if (product.collections.length === 0) return true;
  return product.collections.some(
    ({ collection }) =>
      Boolean(collection) &&
      collection!.isAvailableInStore &&
      collection!.status === CollectionStatus.PUBLISHED &&
      collection!.deletedAt === null,
  );
}
