import { trimSql } from '../../common/utils/sql-text-normalization';
import {
  CollectionStatus,
  CollectionVisibility,
  Prisma,
} from '@prisma/client';
import {
  OWNER_STANDING_SELECT,
  ownerInGoodStanding,
  ownerInGoodStandingSqlFor,
  ownerInGoodStandingWhere,
} from '../../brands/permissions/owner-standing';

export const PRODUCT_ELIGIBILITY_FIELDS = {
  isActive: true,
  publicationStatus: true,
  deletedAt: true,
  archivedAt: true,
  publishAt: true,
  price: true,
  thumbnail: true,
  images: true,
  totalStock: true,
  customOrderEnabled: true,
  collections: {
    select: {
      collectionId: true,
      collection: {
        select: {
          status: true,
          visibility: true,
          isAvailableInStore: true,
          deletedAt: true,
        },
      },
    },
  },
} satisfies Prisma.ProductSelect;

export const PRODUCT_ELIGIBILITY_BRAND_FIELDS = {
  isStoreOpen: true,
  owner: { select: OWNER_STANDING_SELECT },
} satisfies Prisma.BrandSelect;

export interface ProductEligibilityRow {
  isActive?: boolean | null;
  publicationStatus?: string | null;
  deletedAt?: Date | null;
  archivedAt?: Date | null;
  publishAt?: Date | string | null;
  price?: unknown;
  thumbnail?: string | null;
  images?: readonly string[] | null;
  totalStock?: number | null;
  customOrderEnabled?: boolean | null;
  brand?: {
    isStoreOpen?: boolean | null;
    owner?: {
      status?: string | null;
      adminSuspendedReason?: string | null;
    } | null;
  } | null;
  collections?: ReadonlyArray<{
    collectionId?: string;
    collection?: {
      status?: string | null;
      visibility?: string | null;
      isAvailableInStore?: boolean | null;
      deletedAt?: Date | null;
    } | null;
  }> | null;
}

export function usableProductImage(
  row: Pick<ProductEligibilityRow, 'thumbnail' | 'images'> | null | undefined,
): string | null {
  const values = [
    row?.thumbnail,
    ...(Array.isArray(row?.images) ? row.images : []),
  ];
  return (
    values
      .find(
        (value): value is string =>
          typeof value === 'string' && value.trim().length > 0,
      )
      ?.trim() ?? null
  );
}

function isEligibleStoreCollectionMembership(
  collection:
    | {
        status?: string | null;
        visibility?: string | null;
        isAvailableInStore?: boolean | null;
        deletedAt?: Date | null;
      }
    | null
    | undefined,
): boolean {
  return (
    collection?.status === CollectionStatus.PUBLISHED &&
    collection.isAvailableInStore === true &&
    collection.deletedAt === null
  );
}

export function isPublicStoreCollectionMembership(
  collection: Parameters<typeof isEligibleStoreCollectionMembership>[0],
): boolean {
  return (
    isEligibleStoreCollectionMembership(collection) &&
    collection?.visibility === CollectionVisibility.PUBLIC
  );
}

export function eligibleProductWhere(
  now = new Date(),
  extraAnd: Prisma.ProductWhereInput[] = [],
): Prisma.ProductWhereInput {
  return {
    isActive: true,
    publicationStatus: CollectionStatus.PUBLISHED,
    deletedAt: null,
    archivedAt: null,
    price: { gt: 0 },
    brand: { isStoreOpen: true, owner: ownerInGoodStandingWhere() },
    AND: [
      { OR: [{ publishAt: null }, { publishAt: { lte: now } }] },
      { OR: [{ totalStock: { gt: 0 } }, { customOrderEnabled: true }] },
      { OR: [{ thumbnail: { not: null } }, { images: { isEmpty: false } }] },
      {
        OR: [
          { collections: { none: {} } },
          {
            collections: {
              some: {
                collection: {
                  status: CollectionStatus.PUBLISHED,
                  isAvailableInStore: true,
                  deletedAt: null,
                },
              },
            },
          },
        ],
      },
      ...extraAnd,
    ],
  };
}

export const STORE_COLLECTION_BLOCKING_PRODUCT_WHERE = {
  deletedAt: null,
  OR: [
    { publicationStatus: { not: CollectionStatus.PUBLISHED } },
    { isActive: false },
    { archivedAt: { not: null } },
  ],
} satisfies Prisma.ProductWhereInput;

export type StoreCollectionPublicationProduct = {
  publicationStatus?: string | null;
  isActive?: boolean | null;
  archivedAt?: Date | null;
  deletedAt?: Date | null;
};

export function blocksStoreCollectionPublication(
  product: StoreCollectionPublicationProduct | null | undefined,
) {
  return (
    product?.publicationStatus !== CollectionStatus.PUBLISHED ||
    product.isActive !== true ||
    product.archivedAt !== null
  );
}

export function storeCollectionPublicationProjection(
  storedStatus: CollectionStatus,
  links: ReadonlyArray<{ product?: StoreCollectionPublicationProduct | null }>,
) {
  const members = links.filter(({ product }) => !product?.deletedAt);
  const hasProductsInReview = members.some(
    ({ product }) => product?.publicationStatus === CollectionStatus.IN_REVIEW,
  );
  const hasUnpublishedProducts = members.some(({ product }) =>
    blocksStoreCollectionPublication(product),
  );
  const normalLifecycle = storedStatus === CollectionStatus.DRAFT ||
    storedStatus === CollectionStatus.PUBLISHED ||
    storedStatus === CollectionStatus.IN_REVIEW;
  const publicationBlockedReason = hasProductsInReview
    ? 'PRODUCTS_IN_REVIEW'
    : hasUnpublishedProducts ? 'PRODUCTS_NOT_PUBLISHED'
      : members.length === 0 ? 'NO_PRODUCTS' : null;

  return {
    status: normalLifecycle && publicationBlockedReason
      ? hasProductsInReview ? CollectionStatus.IN_REVIEW : CollectionStatus.DRAFT
      : storedStatus,
    storedStatus,
    hasProductsInReview,
    hasUnpublishedProducts,
    publicationBlockedReason,
  };
}

export function eligibleStoreCollectionWhere(
  now = new Date(),
): Prisma.StoreCollectionWhereInput {
  return {
    status: CollectionStatus.PUBLISHED,
    visibility: CollectionVisibility.PUBLIC,
    isAvailableInStore: true,
    deletedAt: null,
    owner: { ...ownerInGoodStandingWhere(), brand: { isStoreOpen: true } },
    products: {
      none: { product: STORE_COLLECTION_BLOCKING_PRODUCT_WHERE },
      some: { product: eligibleProductWhere(now) },
    },
  };
}

export function isProductReadyForDraftCollection(
  product: ProductEligibilityRow | null | undefined,
  collectionId: string,
  now = new Date(),
) {
  if (!product || !Array.isArray(product.collections)) return false;

  const memberships = product.collections.map((membership) => {
    const collection = membership.collection;
    if (membership.collectionId !== collectionId ||
        collection?.status !== CollectionStatus.DRAFT ||
        collection.isAvailableInStore !== true ||
        collection.deletedAt !== null) return membership;

    return {
      ...membership,
      collection: { ...collection, status: CollectionStatus.PUBLISHED },
    };
  });
  return isEligibleProduct({ ...product, collections: memberships }, now);
}

export function eligibleBrandWhere(): Prisma.BrandWhereInput {
  return { isStoreOpen: true, owner: ownerInGoodStandingWhere() };
}

export function eligibleDesignWhere(): Prisma.CollectionWhereInput {
  const file = {
    processingStatus: 'READY' as const,
    originalDeletedAt: null,
    s3Url: { not: '' },
  };
  return {
    domain: 'DESIGN',
    status: CollectionStatus.PUBLISHED,
    visibility: CollectionVisibility.PUBLIC,
    deletedAt: null,
    owner: { ...ownerInGoodStandingWhere(), brand: { isStoreOpen: true } },
    OR: [{ coverMedia: { file } }, { medias: { some: { file } } }],
  };
}

// Shared SQL counterpart for design discovery queries using collection alias c.
export function eligibleDesignSql(): Prisma.Sql {
  return Prisma.sql`c.domain = 'DESIGN' AND c.status = 'PUBLISHED'
    AND c.visibility = 'PUBLIC' AND c."deletedAt" IS NULL
    AND EXISTS (
      SELECT 1 FROM "User" eligibility_owner
      JOIN "Brand" eligibility_brand ON eligibility_brand."ownerId" = eligibility_owner."_id"
      WHERE eligibility_owner."_id" = c."ownerId"
        AND eligibility_brand."isStoreOpen" = true
        AND ${ownerInGoodStandingSqlFor('eligibility_owner')}
    )
    AND EXISTS (
      SELECT 1 FROM "CollectionMedia" eligibility_media
      JOIN "FileUpload" eligibility_file ON eligibility_file."_id" = eligibility_media."fileUploadId"
      WHERE (eligibility_media."collectionId" = c."_id" OR eligibility_media."_id" = c."coverMediaId")
        AND eligibility_file."processingStatus" = 'READY'
        AND eligibility_file."originalDeletedAt" IS NULL
        AND eligibility_file."s3Url" <> ''
    )`;
}

export function eligibleBrandSql(): Prisma.Sql {
  return Prisma.sql`b."isStoreOpen" = true AND EXISTS (
    SELECT 1 FROM "User" eligibility_owner
    WHERE eligibility_owner."_id" = b."ownerId"
      AND ${ownerInGoodStandingSqlFor('eligibility_owner')}
  )`;
}

export function eligibleStoreCollectionSql(now = new Date()): Prisma.Sql {
  const product = eligibleProductSql(now, 'mp');
  return Prisma.sql`
    sc.status = 'PUBLISHED' AND sc.visibility = 'PUBLIC'
    AND sc."isAvailableInStore" = true AND sc."deletedAt" IS NULL
    AND EXISTS (
      SELECT 1 FROM "User" eligibility_owner
      JOIN "Brand" eligibility_brand ON eligibility_brand."ownerId" = eligibility_owner."_id"
      WHERE eligibility_owner."_id" = sc."ownerId"
        AND ${ownerInGoodStandingSqlFor('eligibility_owner')}
        AND eligibility_brand."isStoreOpen" = true
    )
    AND EXISTS (
      SELECT 1 FROM "StoreCollectionProduct" eligibility_outer_link
      JOIN "Product" mp ON mp."_id" = eligibility_outer_link."productId"
      WHERE eligibility_outer_link."collectionId" = sc."_id" AND ${product}
    )`;
}

const PRODUCT_ALIASES = { p: Prisma.sql`p`, mp: Prisma.sql`mp` } as const;
type ProductAlias = keyof typeof PRODUCT_ALIASES;

export function usableProductImageSql(alias: ProductAlias = 'p'): Prisma.Sql {
  if (!Object.prototype.hasOwnProperty.call(PRODUCT_ALIASES, alias))
    throw new RangeError('Unsupported product image SQL alias');
  const p = PRODUCT_ALIASES[alias];
  return Prisma.sql`(length(${trimSql(Prisma.sql`${p}.thumbnail`)}) > 0 OR EXISTS (
    SELECT 1 FROM unnest(${p}.images) image_value
    WHERE length(${trimSql(Prisma.sql`image_value`)}) > 0
  ))`;
}

export function eligibleProductSql(
  now = new Date(),
  alias: ProductAlias = 'p',
): Prisma.Sql {
  if (!Object.prototype.hasOwnProperty.call(PRODUCT_ALIASES, alias)) {
    throw new Error('Unsupported product eligibility SQL alias');
  }
  const p = PRODUCT_ALIASES[alias];
  return Prisma.sql`
    ${p}."isActive" = true
    AND ${p}."publicationStatus" = 'PUBLISHED'
    AND ${p}."deletedAt" IS NULL AND ${p}."archivedAt" IS NULL
    AND ${p}."marketEligibleBase" = true
    AND (${p}."publishAt" IS NULL OR ${p}."publishAt" <= ${now})
    AND NOT EXISTS (
      SELECT 1 FROM market_product_flag_holds flag_hold
      WHERE flag_hold."productId" = ${p}."_id"
    )`;
}

export function isEligibleProduct(
  row: ProductEligibilityRow | null | undefined,
  now = new Date(),
): boolean {
  if (
    !row ||
    row.isActive !== true ||
    row.publicationStatus !== CollectionStatus.PUBLISHED ||
    row.deletedAt !== null ||
    row.archivedAt !== null ||
    row.brand?.isStoreOpen !== true ||
    !ownerInGoodStanding({
      status: row.brand.owner?.status ?? '',
      adminSuspendedReason: row.brand.owner?.adminSuspendedReason ?? null,
    }) ||
    !Array.isArray(row.collections) ||
    !Number.isFinite(now.getTime())
  )
    return false;

  if (row.publishAt !== null) {
    const published =
      row.publishAt == null ? NaN : new Date(row.publishAt).getTime();
    if (!Number.isFinite(published) || published > now.getTime()) return false;
  }
  let price: number;
  try {
    price = Number(row.price);
  } catch {
    return false;
  }
  if (!Number.isFinite(price) || price <= 0) return false;
  if (!(Number(row.totalStock) > 0 || row.customOrderEnabled === true))
    return false;
  if (
    !(
      typeof row.thumbnail === 'string' ||
      (Array.isArray(row.images) && row.images.length > 0)
    )
  )
    return false;
  return (
    row.collections.length === 0 ||
    row.collections.some(({ collection }) =>
      isEligibleStoreCollectionMembership(collection),
    )
  );
}
