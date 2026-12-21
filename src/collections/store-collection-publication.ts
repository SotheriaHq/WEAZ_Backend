import { ConflictException } from '@nestjs/common';
import { CollectionStatus, Prisma } from '@prisma/client';
import {
  STORE_COLLECTION_BLOCKING_PRODUCT_WHERE,
} from '../market/eligibility/market-eligibility';
import { lockMembershipProducts } from './collection-membership-query';

export function storeCollectionPublicationConflict(hasProductsInReview: boolean) {
  return new ConflictException({
    code: 'STORE_COLLECTION_PRODUCTS_NOT_PUBLISHED',
    message: 'Every linked product must be published before the collection can go live. Publish or remove the remaining products, then try again.',
    hasProductsInReview,
  });
}

export async function assertStoreCollectionProductsPublished(
  tx: Prisma.TransactionClient,
  collectionId: string,
) {
  const links = await tx.storeCollectionProduct.findMany({
    where: { collectionId },
    select: { productId: true },
  });
  await lockMembershipProducts(tx, links.map(({ productId }) => productId));
  const blockers = await tx.storeCollectionProduct.findMany({
    where: { collectionId, product: STORE_COLLECTION_BLOCKING_PRODUCT_WHERE },
    select: { product: { select: { publicationStatus: true } } },
  });
  if (blockers.length) {
    throw storeCollectionPublicationConflict(blockers.some(
      ({ product }) => product.publicationStatus === CollectionStatus.IN_REVIEW,
    ));
  }
}
