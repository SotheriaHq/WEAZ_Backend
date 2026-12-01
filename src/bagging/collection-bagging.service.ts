import type { Prisma } from '@prisma/client';
import { normalizeCartQuantity, requireCartQuantity } from './cart-quantity';
import { withCartTransaction } from './cart-transaction.util';
import {
  BadRequestException,
  Injectable,
  Logger,
  Optional,
} from '@nestjs/common';
import { NotificationType, SizingMode } from '@prisma/client';
import { v4 as uuidv4 } from 'uuid';
import { PrismaService } from 'src/prisma/prisma.service';
import { resolveDiscoveryAttribution } from 'src/common/discovery-attribution';
import { NotificationsService } from 'src/notifications/notifications.service';
import { BagCountPresenter } from './bag-count.presenter';
import { BagEligibilityService } from './bag-eligibility.service';
import { BagValidationService } from './bag-validation.service';
import type {
  CollectionBagMutationResult,
  CollectionBagProductStatus,
  CollectionBagStatusContract,
} from './bagging.types';
import type {
  BagCollectionAllDto,
  BagCollectionSelectedDto,
  CollectionBagSelectionDto,
} from './dto/collection-bagging.dto';

const NT_BAG_ITEM_ADDED = 'BAG_ITEM_ADDED' as NotificationType;
const BAG_NOTIFICATION_TARGET_ID = 'buyer-bag';

type PreparedAdd = {
  productId: string;
  quantity: number;
  selectedSize: string | null;
  selectedColor: string | null;
  sizingMode: SizingMode;
  requiredMeasurementKeys: string[];
  sizeFitData: Record<string, unknown> | null;
  existingItem: { id: string; quantity: number } | null;
};

@Injectable()
export class CollectionBaggingService {
  private readonly logger = new Logger(CollectionBaggingService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly eligibilityService: BagEligibilityService,
    private readonly validationService: BagValidationService,
    private readonly countPresenter: BagCountPresenter,
    @Optional()
    private readonly notifications?: NotificationsService,
  ) {}

  private validateSelections(selections: BagCollectionAllDto['selections']) {
    if (selections === undefined) return;
    if (!selections || typeof selections !== 'object' || Array.isArray(selections)) {
      throw new BadRequestException('Invalid collection selections');
    }
    for (const item of Object.values(selections)) {
      if (!item || typeof item !== 'object' || Array.isArray(item) ||
          Object.keys(item).some((key) => !['selectedSize', 'selectedColor', 'quantity'].includes(key))) {
        throw new BadRequestException('Invalid collection selection');
      }
      if ((item.selectedSize != null && typeof item.selectedSize !== 'string') ||
          (item.selectedColor != null && typeof item.selectedColor !== 'string')) {
        throw new BadRequestException('Invalid size or color selection');
      }
      if (item.quantity !== undefined) requireCartQuantity(normalizeCartQuantity(item.quantity));
    }
  }

  private async assertBuyerAccount(userId: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { type: true },
    });
    if (user?.type === 'BRAND') {
      throw new BadRequestException(
        'Brand accounts cannot bag items. Use a buyer account to shop.',
      );
    }
  }

  async bagAll(
    collectionId: string,
    userId: string,
    dto: BagCollectionAllDto = {},
  ): Promise<CollectionBagMutationResult> {
    const startedAt = Date.now();
    try {
      this.validateSelections(dto.selections);
      await this.assertBuyerAccount(userId);
      const status = await this.eligibilityService.getCollectionBagStatus(
        collectionId,
        userId,
      );
      return this.mutateCollection(
        status,
        userId,
        status.products.map((product) => product.productId),
        dto,
      );
    } finally {
      this.debugTiming('collection_bag_all', startedAt, {
        collectionId,
        userId,
      });
    }
  }

  async bagSelected(
    collectionId: string,
    userId: string,
    dto: BagCollectionSelectedDto,
  ): Promise<CollectionBagMutationResult> {
    const startedAt = Date.now();
    try {
      this.validateSelections(dto?.selections);
      await this.assertBuyerAccount(userId);
      const productIds = this.uniqueIds(dto?.productIds);
      if (productIds.length === 0) {
        throw new BadRequestException(
          'Select at least one collection product to bag.',
        );
      }

      const status = await this.eligibilityService.getCollectionBagStatus(
        collectionId,
        userId,
      );
      return this.mutateCollection(status, userId, productIds, dto);
    } finally {
      this.debugTiming('collection_bag_selected', startedAt, {
        collectionId,
        userId,
      });
    }
  }

  private async mutateCollection(
    status: CollectionBagStatusContract,
    userId: string,
    requestedProductIds: string[],
    dto: BagCollectionAllDto,
  ): Promise<CollectionBagMutationResult> {
    const requestedSet = new Set(this.uniqueIds(requestedProductIds));
    const selectedStatuses = status.products.filter((product) =>
      requestedSet.has(product.productId),
    );
    if (selectedStatuses.length === 0) {
      throw new BadRequestException(
        'No selected products belong to this collection.',
      );
    }

    const skipped = selectedStatuses
      .filter(
        (product) =>
          product.inBag || product.defaultAction === 'ALREADY_IN_BAG',
      )
      .map((product) => ({
        productId: product.productId,
        reason: 'ALREADY_IN_BAG',
      }));

    const candidates = selectedStatuses.filter(
      (product) => !product.inBag && product.defaultAction !== 'ALREADY_IN_BAG',
    );
    const productRows = await this.fetchProducts(
      candidates.map((product) => product.productId),
    );
    const productById = new Map(
      productRows.map((product) => [product.id, product] as const),
    );
    const sizeFitProfile = await this.prisma.userSizeFitProfile.findUnique({
      where: { userId },
      select: {
        measurements: true,
        lastUpdatedAt: true,
        updatedAt: true,
        requireUpdateEveryDays: true,
      },
    });

    const selectionKey = (item: { productId: string; selectedSize: string | null; selectedColor: string | null }) => JSON.stringify([item.productId, item.selectedSize, item.selectedColor]);
    const existingRows = candidates.length ? await this.prisma.cartItem.findMany({
      where: { userId, productId: { in: candidates.map((item) => item.productId) } },
    }) : [];
    const existingBySelection = new Map(existingRows.map((item) => [selectionKey(item), item]));
    const prepared: PreparedAdd[] = [];
    const blocked: CollectionBagMutationResult['blocked'] = [];

    for (const item of candidates) {
      const product = productById.get(item.productId);
      if (!product) {
        blocked.push({
          productId: item.productId,
          reason: 'PRODUCT_UNAVAILABLE',
        });
        continue;
      }

      const selection = this.selectionFor(dto, item.productId);
      const quantity = requireCartQuantity(selection?.quantity === undefined ? 1 : normalizeCartQuantity(selection.quantity));
      const selectedSize = this.normalizeString(selection?.selectedSize);
      const selectedColor = this.normalizeString(selection?.selectedColor);
      const standardFittingRequired = this.isStandardFittingRequired(product);
      const staleAcknowledged = dto.acknowledgements?.staleFittingsAccepted === true;

      if (!item.sourceStatus.modes.standard) {
        blocked.push(this.blockedItem(item, item.reason ?? item.defaultAction));
        continue;
      }

      if (item.defaultAction === 'OPEN_FITTINGS') {
        blocked.push(this.blockedItem(item, 'MISSING_FITTINGS'));
        continue;
      }

      if (
        item.defaultAction === 'CONFIRM_STALE_FITTINGS' &&
        !staleAcknowledged
      ) {
        blocked.push(this.blockedItem(item, 'STALE_FITTINGS_ACK_REQUIRED'));
        continue;
      }

      if (item.defaultAction === 'OPEN_SELECTOR') {
        const missingSize = item.requiresSize && !selectedSize;
        const missingColor = item.requiresColor && !selectedColor;
        if (missingSize || missingColor) {
          blocked.push({
            productId: item.productId,
            reason:
              missingSize && missingColor
                ? 'SIZE_COLOR_SELECTION_REQUIRED'
                : missingSize
                  ? 'SIZE_SELECTION_REQUIRED'
                  : 'COLOR_SELECTION_REQUIRED',
          });
          continue;
        }
      }

      if (
        !['ADD_STANDARD', 'OPEN_SELECTOR', 'CONFIRM_STALE_FITTINGS'].includes(
          item.defaultAction,
        )
      ) {
        blocked.push(this.blockedItem(item, item.reason ?? item.defaultAction));
        continue;
      }

      const existingItem = existingBySelection.get(selectionKey({ productId: item.productId, selectedSize, selectedColor })) ?? null;
      const requiredMeasurementKeys = standardFittingRequired
        ? this.normalizeKeys(product.customMeasurementKeys)
        : [];
      const sizeFitData =
        standardFittingRequired && sizeFitProfile?.measurements
          ? { measurements: sizeFitProfile.measurements }
          : null;

      try {
        this.validationService.validateStandardBagInput({
          product,
          selectedSize,
          selectedColor,
          resultingQuantity: (existingItem?.quantity ?? 0) + quantity,
          sizingMode: product.sizingMode,
          requiredMeasurementKeys,
          sizeFitData,
        });
      } catch (error: any) {
        blocked.push({
          productId: item.productId,
          reason:
            error?.response?.message ??
            error?.message ??
            'PRODUCT_VALIDATION_FAILED',
          missingMeasurementKeys: item.missingMeasurementKeys,
          requiredMeasurementKeys: item.requiredMeasurementKeys,
        });
        continue;
      }

      prepared.push({
        productId: item.productId,
        quantity,
        selectedSize,
        selectedColor,
        sizingMode: standardFittingRequired
          ? SizingMode.RTW_PLUS_FITTINGS
          : SizingMode.NONE,
        requiredMeasurementKeys,
        sizeFitData,
        existingItem,
      });
    }

    if (blocked.length > 0) {
      const count = await this.countPresenter.getCount(userId);
      return this.emptyResult(
        status.sourceId,
        skipped,
        blocked,
        count.combinedCount,
      );
    }

    // First touch: lines this bag creates record the source; existing lines keep theirs.
    const attribution = resolveDiscoveryAttribution(dto);
    const added = await withCartTransaction(this.prisma, userId, async (tx) => {
      const currentRows = prepared.length ? await tx.cartItem.findMany({
        where: { userId, productId: { in: prepared.map((item) => item.productId) } },
      }) : [];
      const currentBySelection = new Map(currentRows.map((item) => [selectionKey(item), item]));
      const rows: Array<{
        productId: string;
        bagItemId: string;
        quantity: number;
      }> = [];
      const newItems: Prisma.CartItemCreateManyInput[] = [];
      for (const item of prepared) {
        const existingItem = currentBySelection.get(selectionKey(item));
        this.validationService.validateStandardBagInput({
          product: productById.get(item.productId), selectedSize: item.selectedSize, selectedColor: item.selectedColor,
          resultingQuantity: (existingItem?.quantity ?? 0) + item.quantity,
          sizingMode: item.sizingMode, requiredMeasurementKeys: item.requiredMeasurementKeys, sizeFitData: item.sizeFitData,
        });
        if (existingItem) {
          const updated = await tx.cartItem.update({
            where: { id: existingItem.id },
            data: {
              quantity: existingItem.quantity + item.quantity,
              sizingMode: item.sizingMode,
              requiredMeasurementKeys: item.requiredMeasurementKeys,
              sizeFitData: item.sizeFitData as any,
            },
            select: { id: true, quantity: true },
          });
          rows.push({
            productId: item.productId,
            bagItemId: updated.id,
            quantity: updated.quantity,
          });
          continue;
        }

        const bagItemId = uuidv4();
        newItems.push({
          id: bagItemId,
          userId,
          productId: item.productId,
          quantity: item.quantity,
          selectedSize: item.selectedSize,
          selectedColor: item.selectedColor,
          sizingMode: item.sizingMode,
          requiredMeasurementKeys: item.requiredMeasurementKeys,
          sizeFitData: item.sizeFitData as any,
          ...attribution,
        });
        rows.push({
          productId: item.productId,
          bagItemId,
          quantity: item.quantity,
        });
      }
      if (newItems.length > 0) {
        await tx.cartItem.createMany({ data: newItems });
      }
      return rows;
    });

    const count = await this.countPresenter.getCount(userId);
    await this.notifyCollectionBagged(userId, status, added);
    return {
      collectionId: status.sourceId,
      added,
      skipped,
      blocked,
      summary: {
        addedCount: added.length,
        skippedCount: skipped.length,
        blockedCount: blocked.length,
        combinedBagCount: count.combinedCount,
      },
    };
  }

  private async notifyCollectionBagged(
    userId: string,
    status: CollectionBagStatusContract,
    added: Array<{ productId: string; bagItemId: string; quantity: number }>,
  ): Promise<void> {
    if (!this.notifications || added.length === 0) return;

    const addedIds = new Set(added.map((item) => item.productId));
    const addedStatuses = status.products.filter((product) =>
      addedIds.has(product.productId),
    );
    const productNames = addedStatuses
      .map((product) => String(product.name ?? '').trim())
      .filter(Boolean)
      .slice(0, 5);
    const itemCount = added.reduce(
      (sum, item) => sum + Math.max(1, Number(item.quantity ?? 1)),
      0,
    );
    const collectionName =
      String(status.collection?.title ?? '').trim() || 'this collection';
    const firstProduct = productNames[0] || 'Your item';
    const message =
      added.length > 1
        ? `You've successfully bagged ${added.length} items from ${collectionName}. Check out soon before sizes sell out or prices change.`
        : `You've successfully bagged ${firstProduct} from ${collectionName}. Check out soon before it sells out or the price changes.`;

    try {
      await this.notifications.create(userId, NT_BAG_ITEM_ADDED, {
        payload: {
          action: 'BAG_ITEM_ADDED',
          collectionId: status.collection.id,
          collectionName,
          brandId: status.collection.brandId ?? undefined,
          productIds: added.map((item) => item.productId),
          productNames,
          itemCount,
          targetUrl: '/bag',
          message,
        },
        target: {
          type: 'SYSTEM',
          id: BAG_NOTIFICATION_TARGET_ID,
          // No `preview` — see the note in `store.service.notifyBuyerBagItemAdded`.
          // It is a content title, not a section name, and "Bag" rendered as a
          // stray word on the end of the row.
        },
        dedupeMs: 60_000,
      });
    } catch (error) {
      this.logger.warn(
        `Failed to create collection bag notification for user=${userId} collection=${status.sourceId}: ${String(error)}`,
      );
    }
  }

  private emptyResult(
    collectionId: string,
    skipped: CollectionBagMutationResult['skipped'],
    blocked: CollectionBagMutationResult['blocked'],
    combinedBagCount: number,
  ): CollectionBagMutationResult {
    return {
      collectionId,
      added: [],
      skipped,
      blocked,
      summary: {
        addedCount: 0,
        skippedCount: skipped.length,
        blockedCount: blocked.length,
        combinedBagCount,
      },
    };
  }

  private async fetchProducts(productIds: string[]) {
    if (productIds.length === 0) return [];
    return this.prisma.product.findMany({
      where: {
        id: { in: this.uniqueIds(productIds) },
        deletedAt: null,
        isActive: true,
      },
      include: { variants: true },
    });
  }

  private selectionFor(
    dto: BagCollectionAllDto,
    productId: string,
  ): CollectionBagSelectionDto | null {
    const selections = dto.selections ?? {};
    const selection = selections[productId];
    return selection && typeof selection === 'object' ? selection : null;
  }

  private blockedItem(product: CollectionBagProductStatus, reason: string) {
    return {
      productId: product.productId,
      reason,
      missingMeasurementKeys: product.missingMeasurementKeys,
      requiredMeasurementKeys: product.requiredMeasurementKeys,
    };
  }

  private uniqueIds(values: unknown): string[] {
    if (!Array.isArray(values)) return [];
    return Array.from(
      new Set(
        values
          .map((entry) => (typeof entry === 'string' ? entry.trim() : ''))
          .filter(Boolean),
      ),
    );
  }

  private normalizeString(value: unknown): string | null {
    return typeof value === 'string' && value.trim() ? value.trim() : null;
  }

  private isStandardFittingRequired(product: any): boolean {
    return (
      String(product?.sizingMode ?? 'NONE') === SizingMode.RTW_PLUS_FITTINGS &&
      this.normalizeKeys(product?.customMeasurementKeys).length > 0
    );
  }

  private normalizeKeys(raw?: unknown): string[] {
    if (!Array.isArray(raw)) return [];
    return Array.from(
      new Set(
        raw
          .map((entry) => (typeof entry === 'string' ? entry.trim() : ''))
          .filter(Boolean),
      ),
    );
  }

  private debugTiming(
    label: string,
    startedAt: number,
    context: Record<string, unknown>,
  ): void {
    if (!this.shouldLogTiming()) return;
    this.logger.debug({
      event: `bagging.${label}.duration`,
      durationMs: Date.now() - startedAt,
      ...context,
    });
  }

  private shouldLogTiming(): boolean {
    const explicitFlag = String(
      process.env.BAGGING_OBSERVABILITY || '',
    ).toLowerCase();
    return (
      explicitFlag === 'true' ||
      explicitFlag === '1' ||
      process.env.NODE_ENV !== 'production'
    );
  }
}
