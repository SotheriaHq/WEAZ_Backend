import { loadByIds } from '../common/bulk-read.util';
import { canViewContent, viewableSavedContentIds, type SavedAudienceTarget } from '../common/content-audience';
import { rememberReadResource } from 'src/auth/access/read-resource-context';
import { eligibleProductWhere, eligibleStoreCollectionWhere, usableProductImage } from '../market/eligibility/market-eligibility';
import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
} from '@nestjs/common';
import { isUUID } from 'class-validator';
import { v4 as uuidv4 } from 'uuid';
import { PrismaService } from '../prisma/prisma.service';
import {
  CreateSavedItemDto,
  SavedItemTypeDto,
} from './dto/create-saved-item.dto';
import {
  canonicalUserProfileSelect,
  resolveProfileImage,
  resolveRequiredProfileField,
  resolveShowUsername,
} from 'src/common/user-profile-source.helper';
import {
  publicBrandProfileSelect,
  resolveRequiredBrandField,
} from 'src/common/brand-profile-source.helper';

@Injectable()
export class SavedItemsService {
  constructor(private prisma: PrismaService) {}

  private mapSavedBrand(owner: any, owningBrand?: any) {
    if (!owner) return owner;
    const brand = owningBrand ?? owner.brand;
    const isBrand = Boolean(brand) || owner.type === 'BRAND';
    const { userProfile } = owner;
    return {
      id: owner.id,
      username: (isBrand ? userProfile?.showUsername === true : resolveShowUsername({ userProfile })) ? owner.username : '',
      firstName: isBrand ? '' : resolveRequiredProfileField({ userProfile }, 'firstName'),
      lastName: isBrand ? '' : resolveRequiredProfileField({ userProfile }, 'lastName'),
      profileImage: isBrand ? brand?.logo?.trim() || null : resolveProfileImage({ userProfile }).url,
      brandFullName: isBrand ? resolveRequiredBrandField({ brand }, 'brandFullName') || 'Brand' : null,
      brandLogo: isBrand ? brand?.logo?.trim() || null : null,
      isBrand,
    };
  }

  async saveItem(userId: string, createSavedItemDto: CreateSavedItemDto) {
    const { targetType, targetId } = createSavedItemDto;
    const key = { userId, targetType, targetId };
    return this.prisma.$transaction(async (tx) => {
      const db = tx as unknown as PrismaService;
      const assertEligible = async () => {
        // COLLECTION also represents legacy design clips. Canonical store ID
        // precedence must apply even when the store item is unavailable.
        const storeCollection = targetType === SavedItemTypeDto.COLLECTION
          ? await db.storeCollection.findUnique({ where: { id: targetId }, select: { id: true, ownerId: true } })
          : null;
        if (storeCollection) {
          if (storeCollection.ownerId === userId) throw new ForbiddenException('You cannot save your own collection');
          const now = new Date();
          const eligible = await db.storeCollection.findFirst({
            where: { id: storeCollection.id, ...eligibleStoreCollectionWhere(now) },
            select: { id: true, products: {
              where: { product: eligibleProductWhere(now) },
              select: { product: { select: { thumbnail: true, images: true } } },
            } },
          });
          if (!eligible?.products.some(({ product }) => usableProductImage(product))) {
            throw new NotFoundException('COLLECTION not found');
          }
          return;
        }

        let targetOwnerId: string | undefined;
        let ownMessage = 'You cannot save your own collection';
        if (targetType === SavedItemTypeDto.COLLECTION) {
          targetOwnerId = (await db.collection.findUnique({
            where: { id: targetId }, select: { id: true, ownerId: true },
          }))?.ownerId;
        } else if (targetType === SavedItemTypeDto.COLLECTION_MEDIA) {
          ownMessage = 'You cannot save media from your own collection';
          targetOwnerId = (await db.collectionMedia.findUnique({
            where: { id: targetId }, select: { id: true, collection: { select: { ownerId: true } } },
          }))?.collection?.ownerId;
        } else if (targetType === SavedItemTypeDto.DESIGN) {
          ownMessage = 'You cannot save your own design';
          targetOwnerId = (await db.collection.findFirst({
            where: { id: targetId, domain: 'DESIGN' }, select: { id: true, ownerId: true },
          }))?.ownerId;
        } else if (targetType === SavedItemTypeDto.PRODUCT) {
          ownMessage = 'You cannot save your own product';
          targetOwnerId = (await db.product.findUnique({
            where: { id: targetId }, select: { id: true, brand: { select: { ownerId: true } } },
          }))?.brand?.ownerId;
        }
        if (!targetOwnerId) throw new NotFoundException(`${targetType} not found`);
        if (targetOwnerId === userId) throw new ForbiddenException(ownMessage);
        if (!await canViewContent(db, targetType as Exclude<SavedAudienceTarget, 'STORE_COLLECTION'>, targetId, userId)) {
          throw new NotFoundException(`${targetType} not found`);
        }
        // Canonical collision created during legacy resolution is not safe to
        // grandfather. A subsequent request can resolve that canonical item.
        if (targetType === SavedItemTypeDto.COLLECTION && await db.storeCollection.findUnique({
          where: { id: targetId }, select: { id: true },
        })) throw new NotFoundException('COLLECTION not found');
      };

      // Current audience must be checked on replay, never grandfather a
      // previously saved target. A final check rolls back a new reference if
      // authorization changed during this transaction.
      await assertEligible();
      const existing = await db.savedItem.findUnique({
        where: { userId_targetType_targetId: key },
      });
      if (existing) {
        await assertEligible();
        return existing;
      }
      await db.savedItem.createMany({
        data: [{ id: uuidv4(), ...key }],
        skipDuplicates: true,
      });
      await assertEligible();
      const saved = await db.savedItem.findUniqueOrThrow({ where: { userId_targetType_targetId: key } });
      await assertEligible();
      return saved;
    });
  }

  async unsaveItem(userId: string, createSavedItemDto: CreateSavedItemDto) {
    const deletedSavedItem = await this.prisma.savedItem.deleteMany({
      where: {
        userId,
        targetType: createSavedItemDto.targetType,
        targetId: createSavedItemDto.targetId,
      },
    });

    if (deletedSavedItem.count === 0) {
      throw new NotFoundException(`Saved item not found`);
    }

    return { message: 'Item unsaved successfully' };
  }

  async getUserSavedItems(userId: string) {
    const savedItems = await this.prisma.savedItem.findMany({
      where: {
        userId,
      },
      include: {
        user: { select: { id: true, username: true, email: true, type: true } },
      },
      orderBy: {
        createdAt: 'desc',
      },
    });

    const targetIds = (type: string) => savedItems.filter((item) => item.targetType === type).map((item) => item.targetId);
    const collectionIds = targetIds(SavedItemTypeDto.COLLECTION);
    // Resolve canonical store IDs, including currently unavailable rows, with
    // an ID-only read. Such rows must not hydrate from the legacy design table.
    const canonicalStoreIds = await loadByIds(collectionIds, (ids) =>
      this.prisma.storeCollection.findMany({
        where: { id: { in: ids } },
        select: { id: true },
      }),
    );
    const now = new Date();
    const legacyIds = collectionIds.filter(id => !canonicalStoreIds.has(id));
    const [allowedCollections, allowedMedias, allowedDesigns, allowedProducts] = await Promise.all([
      viewableSavedContentIds(this.prisma, 'COLLECTION', legacyIds, userId),
      viewableSavedContentIds(this.prisma, 'COLLECTION_MEDIA', targetIds(SavedItemTypeDto.COLLECTION_MEDIA), userId),
      viewableSavedContentIds(this.prisma, 'DESIGN', targetIds(SavedItemTypeDto.DESIGN), userId),
      viewableSavedContentIds(this.prisma, 'PRODUCT', targetIds(SavedItemTypeDto.PRODUCT), userId),
    ]);
    const [storeCollectionsById, collectionsById, mediasById, designsById, productsById] = await Promise.all([
      loadByIds([...canonicalStoreIds.keys()], (ids) => this.prisma.storeCollection.findMany({
        where: { id: { in: ids }, ...eligibleStoreCollectionWhere(now) },
        select: {
          id: true,
          title: true,
          owner: {
            select: {
              id: true,
              username: true,
              type: true,
              userProfile: { select: canonicalUserProfileSelect },
              brand: { select: publicBrandProfileSelect },
            },
          },
          products: {
            where: { product: eligibleProductWhere(now) },
            orderBy: [{ orderIndex: 'asc' }, { id: 'asc' }],
            select: {
              product: { select: { thumbnail: true, images: true, price: true, salePrice: true } },
            },
          },
        },
      })),
      loadByIds([...allowedCollections], (ids) => this.prisma.collection.findMany({
        where: { id: { in: ids } },
        include: {
              owner: {
                select: {
                  id: true,
                  username: true,
                  type: true,
                  userProfile: { select: canonicalUserProfileSelect },
                  brand: { select: publicBrandProfileSelect },
                },
              },
              medias: {
                take: 1, // Get first media as thumbnail
                include: {
                  file: true,
                },
              },
            },
      })),
      loadByIds([...allowedMedias], (ids) => this.prisma.collectionMedia.findMany({
        where: { id: { in: ids } },
        include: {
              file: true,
              collection: {
                include: {
                  owner: {
                    select: {
                      id: true,
                      username: true,
                      type: true,
                      userProfile: { select: canonicalUserProfileSelect },
                      brand: { select: publicBrandProfileSelect },
                    },
                  },
                },
              },
            },
      })),
      loadByIds([...allowedDesigns], (ids) => this.prisma.collection.findMany({
        where: { id: { in: ids }, domain: 'DESIGN' },
        include: {
              owner: {
                select: {
                  id: true,
                  username: true,
                  type: true,
                  userProfile: { select: canonicalUserProfileSelect },
                  brand: { select: publicBrandProfileSelect },
                },
              },
              medias: {
                take: 1,
                include: { file: true },
                orderBy: { orderIndex: 'asc' },
              },
            },
      })),
      loadByIds([...allowedProducts], (ids) => this.prisma.product.findMany({
        where: { id: { in: ids } },
        include: {
              brand: {
                select: {
                  ...publicBrandProfileSelect,
                  owner: {
                    select: {
                      id: true,
                      username: true,
                      type: true,
                      userProfile: { select: canonicalUserProfileSelect },
                      brand: { select: publicBrandProfileSelect },
                    },
                  },
                },
              },
            },
      })),
    ]);

    // Re-read minimal audience facts after hydration. Any newly unavailable
    // content stays an opaque removable reference, and the response fence also
    // checks the current full audience for every projected legacy target.
    const [currentCollections, currentMedias, currentDesigns, currentProducts, currentStore] = await Promise.all([
      viewableSavedContentIds(this.prisma, 'COLLECTION', [...allowedCollections], userId),
      viewableSavedContentIds(this.prisma, 'COLLECTION_MEDIA', [...allowedMedias], userId),
      viewableSavedContentIds(this.prisma, 'DESIGN', [...allowedDesigns], userId),
      viewableSavedContentIds(this.prisma, 'PRODUCT', [...allowedProducts], userId),
      viewableSavedContentIds(this.prisma, 'STORE_COLLECTION', [...storeCollectionsById.keys()], userId),
    ]);
    const projected: Array<{type: SavedAudienceTarget; id: string}> = [];
    const enhancedSavedItems = savedItems.map((item) => {
        let additionalData: any = {};
        let available = false;

        if (item.targetType === SavedItemTypeDto.COLLECTION) {
          const storeCollection = storeCollectionsById.get(item.targetId);
          const collection = collectionsById.get(item.targetId);

          if (canonicalStoreIds.has(item.targetId)) {
            // Preserve the actor's ability to remove a saved reference after
            // it becomes unavailable, without routing it as a legacy design
            // or returning any inaccessible collection metadata.
            additionalData = {
              collectionId: item.targetId,
              entityType: 'COLLECTION',
              domain: 'STORE',
              isAvailableInStore: false,
            };
          }
          if (storeCollection && currentStore.has(item.targetId)) {
            const products = storeCollection.products
              .map(({ product }) => product)
              .filter((product) => usableProductImage(product));
            const thumbnail = products.map(usableProductImage).find(Boolean);
            const prices = products
              .map((product) => Number(product.salePrice ?? product.price))
              .filter((price) => Number.isFinite(price) && price > 0);

            if (thumbnail) {
              const minPrice = prices.length ? Math.min(...prices) : null;
              const maxPrice = prices.length ? Math.max(...prices) : null;
              available = true;
              additionalData = {
                title: storeCollection.title,
                thumbnail,
                collectionId: storeCollection.id,
                entityType: 'COLLECTION',
                domain: 'STORE',
                isAvailableInStore: true,
                minPrice,
                maxPrice,
                price: minPrice,
                brand: this.mapSavedBrand(storeCollection.owner),
              };
            }
          } else if (!canonicalStoreIds.has(item.targetId) && collection && currentCollections.has(item.targetId)) {
            available = true;
            additionalData = {
              title: collection.title,
              thumbnail: collection.medias[0]?.file.s3Url,
              collectionId: collection.id,
              minPrice: collection.minPrice,
              maxPrice: collection.maxPrice,
              price: collection.minPrice,
              brand: this.mapSavedBrand(collection.owner),
              domain: collection.domain,
              isAvailableInStore: collection.isAvailableInStore,
            };
          }
        } else if (item.targetType === SavedItemTypeDto.COLLECTION_MEDIA) {
          const media = mediasById.get(item.targetId);

          if (media && currentMedias.has(item.targetId)) {
            available = true;
            additionalData = {
              title: media.collection.title ?? media.file.originalName,
              thumbnail: media.file.s3Url,
              collectionId: media.collectionId,
              mediaId: media.id,
              designId: media.collectionId,
              entityType: 'DESIGN',
              minPrice: media.collection.minPrice,
              maxPrice: media.collection.maxPrice,
              price: media.collection.minPrice,
              brand: this.mapSavedBrand(media.collection.owner),
            };
          }
        } else if (item.targetType === SavedItemTypeDto.DESIGN) {
          const design = designsById.get(item.targetId);

          if (design && currentDesigns.has(item.targetId)) {
            available = true;
            additionalData = {
              title: design.title,
              thumbnail: design.medias[0]?.file.s3Url,
              designId: design.id,
              legacyCollectionId: null,
              collectionId: design.id,
              entityType: 'DESIGN',
              minPrice: design.minPrice,
              maxPrice: design.maxPrice,
              price: design.minPrice,
              brand: this.mapSavedBrand(design.owner),
            };
          }
        } else if (item.targetType === SavedItemTypeDto.PRODUCT) {
          const product = productsById.get(item.targetId);

          if (product && currentProducts.has(item.targetId)) {
            available = true;
            additionalData = {
              title: product.name,
              thumbnail: product.thumbnail ?? product.images[0] ?? null,
              productId: product.id,
              entityType: 'PRODUCT',
              price: Number(product.salePrice ?? product.price),
              brand: this.mapSavedBrand(product.brand?.owner, product.brand),
            };
          }
        }

        if (!available) {
          return {
            id: item.id, userId: item.userId, targetType: item.targetType,
            targetId: item.targetId, createdAt: item.createdAt,
            ...additionalData, // only static canonical StoreCollection identity when unavailable
            isContentAvailable: false,
          };
        }
        if (canonicalStoreIds.has(item.targetId) && item.targetType === SavedItemTypeDto.COLLECTION) {
          projected.push({ type: 'STORE_COLLECTION', id: item.targetId });
        } else {
          projected.push({ type: item.targetType as SavedAudienceTarget, id: item.targetId });
        }
        return { ...item, ...additionalData, isContentAvailable: true };
      });

    if (projected.length) rememberReadResource({ type: 'SAVED_CLIPS', id: userId, viewer: userId, targets: projected });
    return enhancedSavedItems;
  }

  async checkSavedStatus(
    userId: string,
    targetType: SavedItemTypeDto,
    targetId: string,
  ) {
    if (!Object.values(SavedItemTypeDto).includes(targetType)) {
      throw new BadRequestException('targetType cannot be saved');
    }
    if (!isUUID(targetId)) {
      throw new BadRequestException('targetId must be a UUID');
    }

    const savedItem = await this.prisma.savedItem.findUnique({
      where: {
        userId_targetType_targetId: {
          userId,
          targetType,
          targetId,
        },
      },
    });

    return { isSaved: !!savedItem };
  }

  async checkSavedBatch(
    userId: string,
    targetType: SavedItemTypeDto,
    targetIds: string[],
  ) {
    if (!targetIds?.length) {
      throw new BadRequestException('targetIds is required');
    }

    const uniqueIds = Array.from(new Set(targetIds));
    const saved = await this.prisma.savedItem.findMany({
      where: {
        userId,
        targetType,
        targetId: { in: uniqueIds },
      },
      select: { targetId: true },
    });

    const savedSet = new Set(saved.map((item) => item.targetId));
    return {
      items: targetIds.map((id) => ({
        targetId: id,
        isSaved: savedSet.has(id),
      })),
    };
  }
}
