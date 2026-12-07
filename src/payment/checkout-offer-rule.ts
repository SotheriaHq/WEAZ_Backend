import { CollectionStatus } from '@prisma/client';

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
