/**
 * Decides whether a save on an already published product has to go back
 * through content review.
 *
 * The edit screen sends isActive: true on every save of a live product, so
 * without this check a stock-only change re-runs pre-review and takes the
 * product off the Market until an admin approves it again. Only fields that
 * shoppers read as content (text, media, taxonomy, variant labels) need a new
 * review; stock, price and inventory settings do not.
 */

type VariantLike = {
  size?: string | null;
  color?: string | null;
};

export type ReviewScopeProduct = {
  name: string;
  description?: string | null;
  materials?: string | null;
  careInstructions?: string | null;
  tags?: string[] | null;
  images?: string[] | null;
  thumbnail?: string | null;
  categoryId?: string | null;
  categoryTypeId?: string | null;
  gender?: string | null;
  variants?: VariantLike[] | null;
};

export type ReviewScopeUpdate = {
  name?: string;
  description?: string;
  materials?: string;
  careInstructions?: string;
  tags?: string[];
  images?: string[];
  thumbnail?: string;
  categoryId?: string;
  categoryTypeId?: string;
  gender?: string;
  variants?: VariantLike[];
  colors?: string[];
  colorImages?: Record<string, string>;
  filterValueIds?: string[];
};

const norm = (value: string | null | undefined) => (value ?? '').trim();

const sameText = (
  next: string | undefined,
  current: string | null | undefined,
) => next === undefined || norm(next) === norm(current);

const sameOptionalId = (
  next: string | undefined,
  current: string | null | undefined,
) => next === undefined || (norm(next) || null) === (norm(current) || null);

const sameSet = (
  next: string[] | undefined,
  current: string[] | null | undefined,
) => {
  if (next === undefined) return true;
  const a = new Set(
    next.map((entry) => norm(entry).toLowerCase()).filter(Boolean),
  );
  const b = new Set(
    (current ?? []).map((entry) => norm(entry).toLowerCase()).filter(Boolean),
  );
  if (a.size !== b.size) return false;
  for (const entry of a) if (!b.has(entry)) return false;
  return true;
};

const sameList = (
  next: string[] | undefined | null,
  current: string[] | null | undefined,
) => {
  if (next === undefined || next === null) return true;
  const a = next.filter(Boolean);
  const b = (current ?? []).filter(Boolean);
  return a.length === b.length && a.every((entry, index) => entry === b[index]);
};

const variantLabels = (variants: VariantLike[] | null | undefined) =>
  (variants ?? []).map(
    (variant) =>
      `${norm(variant.color).toLowerCase()}|${norm(variant.size).toLowerCase()}`,
  );

/**
 * @param nextMediaUrls the ordered media URLs the update would store, when the
 *   update carries media; null when it carries none.
 * @param currentFilterValueIds the product's current filter values, needed
 *   only when the update carries filterValueIds.
 */
export function publishedProductUpdateNeedsReview(args: {
  product: ReviewScopeProduct;
  dto: ReviewScopeUpdate;
  nextMediaUrls: string[] | null;
  currentFilterValueIds?: string[] | null;
}): boolean {
  const { product, dto, nextMediaUrls } = args;
  if (!sameText(dto.name, product.name)) return true;
  if (!sameText(dto.description, product.description)) return true;
  if (!sameText(dto.materials, product.materials)) return true;
  if (!sameText(dto.careInstructions, product.careInstructions)) return true;
  if (!sameSet(dto.tags, product.tags)) return true;
  if (!sameOptionalId(dto.categoryId, product.categoryId)) return true;
  if (!sameOptionalId(dto.categoryTypeId, product.categoryTypeId)) return true;
  if (dto.gender !== undefined && dto.gender !== product.gender) return true;
  if (!sameList(nextMediaUrls ?? dto.images, product.images)) return true;
  if (
    nextMediaUrls === null &&
    dto.images === undefined &&
    !sameText(dto.thumbnail, product.thumbnail)
  ) {
    return true;
  }
  if (dto.colorImages !== undefined) return true;
  if (dto.variants !== undefined) {
    const next = new Set(variantLabels(dto.variants));
    const current = new Set(variantLabels(product.variants));
    for (const label of next) if (!current.has(label)) return true;
  }
  if (dto.filterValueIds !== undefined) {
    if (!args.currentFilterValueIds) return true;
    if (!sameSet(dto.filterValueIds, args.currentFilterValueIds)) return true;
  }
  return false;
}

/**
 * How a save on a product meets review. A save on a live product that changes
 * what shoppers read goes back through review, whether it sends
 * isActive: true (the edit screen) or leaves isActive out (any other client).
 * Stock, price and inventory saves keep a live product live.
 */
export function productSavePublishDecision(args: {
  wasPublished: boolean;
  isActive: boolean | undefined;
  contentNeedsReview: boolean;
}): {
  requestsPublish: boolean;
  keepsLiveWithoutReview: boolean;
  wantsPublish: boolean;
} {
  const explicitPublish = args.isActive === true;
  const needsReview =
    args.wasPublished &&
    (explicitPublish || args.isActive === undefined) &&
    args.contentNeedsReview;
  const requestsPublish =
    explicitPublish || (args.isActive === undefined && needsReview);
  const keepsLiveWithoutReview =
    requestsPublish && args.wasPublished && !needsReview;
  return {
    requestsPublish,
    keepsLiveWithoutReview,
    wantsPublish: requestsPublish && !keepsLiveWithoutReview,
  };
}
