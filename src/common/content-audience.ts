import type { PrismaService } from 'src/prisma/prisma.service';
import { rememberReadResource } from 'src/auth/access/read-resource-context';
import { approvedPrivateCollectionOwners } from './private-collection-owners';
import {
  eligibleStoreCollectionWhere,
  eligibleProductWhere,
  isEligibleProduct,
  usableProductImage,
  PRODUCT_ELIGIBILITY_FIELDS,
  PRODUCT_ELIGIBILITY_BRAND_FIELDS,
} from 'src/market/eligibility/market-eligibility';

export type ContentTarget =
  | 'POST'
  | 'COLLECTION'
  | 'COLLECTION_MEDIA'
  | 'DESIGN'
  | 'PRODUCT'
  | 'COMMENT';
export const resourceUuid =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const anonymous = 'anonymous';

export async function contentAudience(
  prisma: PrismaService,
  type: ContentTarget,
  id: string,
  viewers: readonly string[],
): Promise<Set<string>> {
  if (viewers.length > 100)
    throw new RangeError('Content audience must be queried in batches');
  const none = () => new Set<string>();
  if (!resourceUuid.test(id) || !viewers.length) return none();
  if (type === 'COMMENT') {
    const comment = await prisma.commentV2.findUnique({
      where: { id },
      select: { targetType: true, targetId: true },
    });
    return comment
      ? contentAudience(prisma, comment.targetType, comment.targetId, viewers)
      : none();
  }
  if (type === 'COLLECTION_MEDIA') {
    const media = await prisma.collectionMedia.findUnique({
      where: { id },
      select: { collectionId: true },
    });
    return media
      ? contentAudience(prisma, 'COLLECTION', media.collectionId, viewers)
      : none();
  }
  if (type === 'POST') {
    return (await prisma.post.findUnique({
      where: { id },
      select: { id: true },
    }))
      ? new Set(viewers)
      : none();
  }
  if (type === 'PRODUCT') {
    const product = await prisma.product.findUnique({
      where: { id },
      select: {
        ...PRODUCT_ELIGIBILITY_FIELDS,
        brand: {
          select: { ...PRODUCT_ELIGIBILITY_BRAND_FIELDS, ownerId: true },
        },
      },
    });
    if (!product) return none();
    if (isEligibleProduct(product) && usableProductImage(product))
      return new Set(viewers);
    return new Set(
      viewers.filter((viewer) => viewer === product.brand.ownerId),
    );
  }
  if (type !== 'COLLECTION' && type !== 'DESIGN') return none();
  const collection = await prisma.collection.findUnique({
    where: { id },
    select: { ownerId: true, status: true, visibility: true, deletedAt: true },
  });
  if (!collection || collection.deletedAt) return none();
  if (collection.status === 'PUBLISHED' && collection.visibility === 'PUBLIC')
    return new Set(viewers);
  const allowed = new Set(
    viewers.filter((viewer) => viewer === collection.ownerId),
  );
  const candidates = viewers.filter(
    (viewer) => viewer !== collection.ownerId && resourceUuid.test(viewer),
  );
  if (collection.status !== 'PUBLISHED' || !candidates.length) return allowed;
  const approvals = await approvedPrivateCollectionOwners(prisma, candidates, [
    collection.ownerId,
  ]);
  for (const viewer of candidates)
    if (approvals.has(`${viewer}:${collection.ownerId}`)) allowed.add(viewer);
  return allowed;
}

export async function canViewContent(
  prisma: PrismaService,
  type: ContentTarget,
  id: string,
  viewer?: string,
): Promise<boolean> {
  const key = viewer ?? anonymous;
  const allowed = (await contentAudience(prisma, type, id, [key])).has(key);
  if (allowed) rememberReadResource({ type, id, viewer });
  return allowed;
}


// Bounded one-viewer counterpart to contentAudience for saved Clip projection.
// The same product, published/private-owner and approval rules govern admission.
export type SavedAudienceTarget = Extract<ContentTarget, 'COLLECTION' | 'DESIGN' | 'COLLECTION_MEDIA' | 'PRODUCT'> | 'STORE_COLLECTION';
export async function viewableSavedContentIds(
  prisma: PrismaService,
  type: SavedAudienceTarget,
  ids: readonly string[],
  viewer: string,
  mediaParent = false,
): Promise<Set<string>> {
  const unique = [...new Set(ids.filter(id => resourceUuid.test(id)))];
  const result = new Set<string>();
  const now = new Date();
  for (let offset = 0; offset < unique.length; offset += 100) {
    const chunk = unique.slice(offset, offset + 100);
    if (type === 'COLLECTION_MEDIA') {
      const media = await prisma.collectionMedia.findMany({
        where: { id: { in: chunk } },
        select: { id: true, collectionId: true },
      });
      const parents = await viewableSavedContentIds(prisma, 'COLLECTION', media.map(row => row.collectionId), viewer, true);
      for (const row of media) if (parents.has(row.collectionId)) result.add(row.id);
    } else if (type === 'STORE_COLLECTION') {
      const rows = await prisma.storeCollection.findMany({
        where: { id: { in: chunk }, ...eligibleStoreCollectionWhere(now) },
        select: { id: true, products: {
          where: { product: eligibleProductWhere(now) },
          select: { product: { select: { thumbnail: true, images: true } } },
        } },
      });
      for (const row of rows) if (row.products.some(({ product }) => usableProductImage(product))) result.add(row.id);
    } else if (type === 'PRODUCT') {
      const products = await prisma.product.findMany({
        where: { id: { in: chunk } },
        select: {
          id: true, ...PRODUCT_ELIGIBILITY_FIELDS,
          brand: { select: { ...PRODUCT_ELIGIBILITY_BRAND_FIELDS, ownerId: true } },
        },
      });
      for (const row of products) {
        // Direct owner visibility does not bypass the separate not-own save rule.
        if (row.brand.ownerId === viewer || (isEligibleProduct(row, now) && usableProductImage(row))) result.add(row.id);
      }
    } else {
      // Legacy COLLECTION clips must never project a colliding canonical ID.
      // Media parent access is still the actual design parent, not a store clip.
      const canonical = type === 'COLLECTION' && !mediaParent
        ? new Set((await prisma.storeCollection.findMany({ where: { id: { in: chunk } }, select: { id: true } })).map(row => row.id))
        : new Set<string>();
      const legacy = chunk.filter(id => !canonical.has(id));
      if (!legacy.length) continue;
      const rows = await prisma.collection.findMany({
        where: { id: { in: legacy }, ...(type === 'DESIGN' ? { domain: 'DESIGN' as const } : {}) },
        select: { id: true, ownerId: true, status: true, visibility: true, deletedAt: true },
      });
      const privateRows = rows.filter(row => !row.deletedAt && row.ownerId !== viewer &&
        row.status === 'PUBLISHED' && row.visibility !== 'PUBLIC' && resourceUuid.test(viewer));
      const owners = [...new Set(privateRows.map(row => row.ownerId))];
      const approved = owners.length ? await approvedPrivateCollectionOwners(prisma, [viewer], owners) : new Set<string>();
      for (const row of rows) {
        if (!row.deletedAt && (row.ownerId === viewer ||
          (row.status === 'PUBLISHED' && (row.visibility === 'PUBLIC' || approved.has(`${viewer}:${row.ownerId}`))))) {
          result.add(row.id);
        }
      }
    }
  }
  return result;
}

export async function canViewStoreContent(
  prisma: PrismaService,
  id: string,
  viewer?: string,
): Promise<boolean> {
  if (!resourceUuid.test(id)) return false;
  const collection = await prisma.storeCollection.findUnique({
    where: {
      id,
      OR: [
        ...(viewer ? [{ ownerId: viewer, deletedAt: null }] : []),
        eligibleStoreCollectionWhere(),
      ],
    },
    select: { ownerId: true, status: true, visibility: true, deletedAt: true },
  });
  const allowed = Boolean(
    collection &&
      !collection.deletedAt &&
      (viewer === collection.ownerId ||
        (collection.status === 'PUBLISHED' &&
          collection.visibility === 'PUBLIC')),
  );
  if (allowed) rememberReadResource({ type: 'STORE_COLLECTION', id, viewer });
  return allowed;
}
