import { Prisma, ReviewTargetType } from '@prisma/client';

/** What a waiting review is about, read with the prompt itself. */
export const reviewPromptTargetInclude = {
  orderItem: { select: { nameAtPurchase: true, thumbnailAtPurchase: true } },
  customOrder: {
    select: { sourceTitleSnapshot: true, sourcePrimaryMediaUrlSnapshot: true },
  },
  product: { select: { name: true, thumbnail: true } },
  collection: { select: { title: true } },
  legacyCollection: { select: { title: true } },
  brand: { select: { name: true, logo: true } },
} satisfies Prisma.ReviewPromptInclude;

type PromptWithTarget = Prisma.ReviewPromptGetPayload<{
  include: typeof reviewPromptTargetInclude;
}>;

const text = (value?: string | null) => value?.trim() || null;

/**
 * Adds the name and picture of what is being reviewed. The order's own copy
 * comes first, so a piece renamed or taken down since still reads as it was
 * when the shopper bought it.
 */
export function withReviewPromptTarget({
  orderItem,
  customOrder,
  product,
  collection,
  legacyCollection,
  brand,
  ...prompt
}: PromptWithTarget) {
  switch (prompt.targetType) {
    case ReviewTargetType.BRAND:
      return { ...prompt, targetName: text(brand?.name), targetImage: text(brand?.logo) };
    case ReviewTargetType.COLLECTION:
      return {
        ...prompt,
        targetName: text(collection?.title) ?? text(legacyCollection?.title),
        targetImage: null,
      };
    case ReviewTargetType.PRODUCT:
      return {
        ...prompt,
        targetName: text(orderItem?.nameAtPurchase) ?? text(product?.name),
        targetImage: text(orderItem?.thumbnailAtPurchase) ?? text(product?.thumbnail),
      };
    default:
      return {
        ...prompt,
        targetName: text(customOrder?.sourceTitleSnapshot) ?? text(product?.name),
        targetImage: text(customOrder?.sourcePrimaryMediaUrlSnapshot),
      };
  }
}
