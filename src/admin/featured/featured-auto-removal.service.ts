import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from 'src/prisma/prisma.service';
import { NotificationsService } from 'src/notifications/notifications.service';
import { NotificationType } from '@prisma/client';
import { isHomePlacement } from './featured-placements';

const PENALTY_MONTHS = 2;

/**
 * Provides auto-removal hooks for the featured system.
 * These methods should be called from relevant services when
 * products/designs are deactivated, deleted, archived, or when
 * brand owners are suspended.
 */
@Injectable()
export class FeaturedAutoRemovalService {
  private readonly logger = new Logger(FeaturedAutoRemovalService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
  ) {}

  /**
   * Call when a product is deactivated, deleted, or archived.
   * Applies a 2-month penalty to the brand.
   */
  async onProductDeactivated(productId: string, reason: string) {
    await this.removeAndPenalize('PRODUCT', productId, reason);
  }

  /**
   * Call when a design (Collection) is unpublished, deleted, or archived.
   * Applies a 2-month penalty to the brand.
   */
  async onDesignDeactivated(collectionId: string, reason: string) {
    await this.removeAndPenalize('DESIGN', collectionId, reason);
  }

  /**
   * Call when a brand owner is suspended or deactivated.
   * Removes ALL featured items for that brand with penalty.
   */
  async onBrandOwnerSuspended(brandId: string) {
    const activeItems = await this.prisma.featuredItem.findMany({
      where: { brandId, isActive: true },
    });
    if (!activeItems.length) return;

    const penaltyUntil = new Date();
    penaltyUntil.setMonth(penaltyUntil.getMonth() + PENALTY_MONTHS);

    await this.prisma.$transaction(async (tx) => {
      await tx.featuredItem.updateMany({
        where: {
          id: { in: activeItems.map((item) => item.id) },
          isActive: true,
        },
        data: {
          isActive: false,
          removedAt: new Date(),
          removeReason: 'BRAND_SUSPENDED',
        },
      });

      await tx.brand.update({
        where: { id: brandId },
        data: { featuredPenaltyUntil: penaltyUntil },
      });
    });

    this.logger.warn(
      `Auto-removed ${activeItems.length} featured item(s) for brand ${brandId}: BRAND_SUSPENDED. Penalty until ${penaltyUntil.toISOString()}`,
    );

    // Notify brand owner
    const brand = await this.prisma.brand.findUnique({
      where: { id: brandId },
      select: { ownerId: true },
    });
    if (brand?.ownerId) {
      const results = await this.notifications.createEvents(
        activeItems
          .filter((item) => isHomePlacement(item.placementKey))
          .map((item) => ({
            recipientId: brand.ownerId,
            type: NotificationType.FEATURED_AUTO_REMOVED,
            opts: {
              payload: {
                entityType: item.entityType,
                entityId: item.entityId,
                reason: 'BRAND_SUSPENDED',
              },
              target: {
                type:
                  item.entityType === 'DESIGN'
                    ? ('COLLECTION' as const)
                    : ('PRODUCT' as const),
                id: item.entityId,
              },
            },
          })),
      );
      for (const result of results)
        if (result.status === 'rejected')
          this.logger.warn(
            `Failed to send auto-removal notification: ${String(result.reason)}`,
          );
    }
  }

  // ── Private ──

  private async removeAndPenalize(
    entityType: string,
    entityId: string,
    reason: string,
  ) {
    const rows = await this.prisma.featuredItem.findMany({
      where: { entityType, entityId, isActive: true },
      select: { id: true, brandId: true, placementKey: true },
    });
    if (!rows.length) return;
    // The penalty and notice answer a pulled home promotion, not an editorial pick.
    const active = rows.find((row) => isHomePlacement(row.placementKey));

    const penaltyUntil = new Date();
    penaltyUntil.setMonth(penaltyUntil.getMonth() + PENALTY_MONTHS);

    await this.prisma.$transaction(async (tx) => {
      await tx.featuredItem.updateMany({
        where: { id: { in: rows.map((row) => row.id) }, isActive: true },
        data: {
          isActive: false,
          removedAt: new Date(),
          removeReason: reason,
        },
      });

      if (active)
        await tx.brand.update({
          where: { id: active.brandId },
          data: { featuredPenaltyUntil: penaltyUntil },
        });
    });

    if (!active) {
      this.logger.warn(
        `Auto-removed ${rows.length} curated placement(s) for ${entityType} ${entityId}: ${reason}`,
      );
      return;
    }
    this.logger.warn(
      `Auto-removed featured ${entityType} ${entityId}: ${reason}. Brand ${active.brandId} penalized until ${penaltyUntil.toISOString()}`,
    );

    // Notify brand owner
    this.notifyBrandOwner(active.brandId, entityType, entityId, reason).catch(
      (err) =>
        this.logger.warn(
          `Failed to send auto-removal notification: ${err?.message}`,
        ),
    );
  }

  private async notifyBrandOwner(
    brandId: string,
    entityType: string,
    entityId: string,
    reason: string,
  ) {
    const brand = await this.prisma.brand.findUnique({
      where: { id: brandId },
      select: { ownerId: true },
    });
    if (!brand?.ownerId) return;

    await this.notifications.create(
      brand.ownerId,
      NotificationType.FEATURED_AUTO_REMOVED,
      {
        payload: { entityType, entityId, reason },
        target: {
          type: entityType === 'DESIGN' ? 'COLLECTION' : 'PRODUCT',
          id: entityId,
        },
      },
    );
  }
}
