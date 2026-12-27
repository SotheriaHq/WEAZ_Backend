import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import {
  AdminAuditAction,
  CollectionStatus,
  NotificationType,
} from '@prisma/client';
import { Request } from 'express';
import { v4 as uuidv4 } from 'uuid';
import { PrismaService } from 'src/prisma/prisma.service';
import { NotificationsService } from 'src/notifications/notifications.service';
import { ContentIntegrityService } from 'src/content-integrity/content-integrity.service';
import { lockContentReviewTarget } from 'src/content-integrity/content-review-lock';
import {
  adminUserDisplaySelect,
  mapAdminUserDisplay,
} from '../admin-user-display.helper';
import {
  emptyAdminCatalogFilterMetadata,
  loadAdminCatalogFilters,
} from '../catalog-metadata.helper';

@Injectable()
export class AdminDesignsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly contentIntegrity: ContentIntegrityService,
    private readonly notifications?: NotificationsService,
  ) {}

  async list(params: {
    cursor?: string;
    limit?: number;
    search?: string;
    ownerId?: string;
    status?: CollectionStatus;
    visibility?: 'PUBLIC' | 'PRIVATE';
    sortBy?: 'recent' | 'oldest' | 'views' | 'orders';
  }) {
    return this.listFromLegacyDesignCollections(params);
  }

  private async listFromLegacyDesignCollections(params: {
    cursor?: string;
    limit?: number;
    search?: string;
    ownerId?: string;
    status?: CollectionStatus;
    visibility?: 'PUBLIC' | 'PRIVATE';
    sortBy?: 'recent' | 'oldest' | 'views' | 'orders';
  }) {
    const take = Math.min(params.limit ?? 50, 100);
    const where: Record<string, unknown> = {
      domain: 'DESIGN',
      deletedAt: null,
    };

    if (params.search) {
      where.OR = [
        { title: { contains: params.search, mode: 'insensitive' } },
        { description: { contains: params.search, mode: 'insensitive' } },
      ];
    }
    if (params.ownerId) where.ownerId = params.ownerId;
    if (params.status) where.status = params.status;
    if (params.visibility) where.visibility = params.visibility;

    let orderBy: Record<string, string> = { createdAt: 'desc' };
    if (params.sortBy === 'oldest') orderBy = { createdAt: 'asc' };
    else if (params.sortBy === 'views') orderBy = { viewsCount: 'desc' };

    const items = await this.prisma.collection.findMany({
      where: where as any,
      select: {
        id: true,
        title: true,
        description: true,
        status: true,
        archivedFromStatus: true,
        visibility: true,
        categoryId: true,
        categoryTypeId: true,
        tags: true,
        viewsCount: true,
        ownerId: true,
        createdAt: true,
        updatedAt: true,
        coverMedia: {
          select: {
            fileUploadId: true,
            file: { select: { s3Url: true } },
          },
        },
        medias: {
          orderBy: { orderIndex: 'asc' },
          take: 1,
          select: {
            fileUploadId: true,
            file: { select: { s3Url: true } },
          },
        },
        owner: { select: adminUserDisplaySelect },
        category: { select: { id: true, slug: true, name: true } },
        categoryType: {
          select: { id: true, categoryId: true, slug: true, name: true },
        },
      },
      orderBy,
      take: take + 1,
      ...(params.cursor ? { cursor: { id: params.cursor }, skip: 1 } : {}),
    });

    const hasMore = items.length > take;
    const results = hasMore ? items.slice(0, take) : items;
    const nextCursor = hasMore ? results[results.length - 1]?.id : undefined;
    const filterMetadata = await loadAdminCatalogFilters(
      this.prisma,
      'COLLECTION',
      results.map((item) => item.id),
    );
    const designIds = results.map((item) => item.id);
    const groupedOrders =
      designIds.length > 0
        ? await this.prisma.customOrder.groupBy({
            by: ['sourceId'],
            where: {
              sourceType: 'DESIGN',
              sourceId: { in: designIds },
            },
            _count: { _all: true },
          })
        : [];
    const orderCountByDesignId = new Map(
      groupedOrders.map((entry) => [entry.sourceId, entry._count._all]),
    );

    let sortedResults = results;
    if (params.sortBy === 'orders') {
      sortedResults = [...results].sort(
        (a, b) =>
          (orderCountByDesignId.get(b.id) ?? 0) -
          (orderCountByDesignId.get(a.id) ?? 0),
      );
    }

    return {
      items: sortedResults.map((item: any) => ({
        ...item,
        entityType: 'DESIGN',
        owner: mapAdminUserDisplay(item.owner),
        taxonomy: {
          garmentCategory: item.category ?? null,
          garmentSubcategory: item.categoryType ?? null,
          audience: null,
          hashtags: item.tags ?? [],
          discoveryMetadata:
            filterMetadata.get(item.id) ?? emptyAdminCatalogFilterMetadata(),
        },
        coverImage:
          item.coverMedia?.file?.s3Url ?? item.medias?.[0]?.file?.s3Url ?? null,
        coverImageFileId:
          item.coverMedia?.fileUploadId ??
          item.medias?.[0]?.fileUploadId ??
          null,
        orderCount: orderCountByDesignId.get(item.id) ?? 0,
        viewCount: item.viewsCount ?? 0,
      })),
      nextCursor,
    };
  }

  async moderate(
    designId: string,
    dto: {
      status?: CollectionStatus;
      action?: 'UNPUBLISH' | 'REPUBLISH' | 'HARD_DELETE';
      reason?: string;
    },
    actorId: string,
    req: Request,
  ) {
    const legacyAction =
      dto.status === CollectionStatus.ARCHIVED ? 'UNPUBLISH'
        : dto.status === CollectionStatus.PUBLISHED ? 'REPUBLISH' : undefined;
    const action = dto.action ?? legacyAction;
    if (!action || (dto.status !== undefined && legacyAction !== action)) {
      throw new BadRequestException(
        'Choose unpublish, republish or delete. First publication uses content review.',
      );
    }

    const { existing, updated } = await this.prisma.$transaction(async (tx) => {
      // Serialize transition with ordinary submission, review and media writes.
      await lockContentReviewTarget(tx, { legacyCollectionId: designId });
      const existing = await tx.collection.findFirst({
        where: { id: designId, domain: 'DESIGN', deletedAt: null },
        select: { id: true, title: true, ownerId: true, status: true, archivedFromStatus: true, draftVersion: true },
      });
      if (!existing) throw new NotFoundException('Design not found');

      // The database default now() is transaction-start time, not lock
      // acquisition time. Keep this target's new audit events strictly
      // chronological in the serialized moderation order.
      const previousModeration = await tx.adminAuditLog.findFirst({
        where: {
          action: AdminAuditAction.ADMIN_COLLECTION_MODERATE,
          targetType: { in: ['Design', 'Collection'] },
          targetId: designId,
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        select: { newState: true, previousState: true, createdAt: true },
      });
      const moderationAt = new Date(Math.max(
        Date.now(),
        (previousModeration?.createdAt?.getTime() ?? -1) + 1,
      ));

      const updateData: Record<string, unknown> = {};
      if (action === 'UNPUBLISH') {
        if (existing.status !== CollectionStatus.PUBLISHED) {
          throw new ConflictException('Only a published design can be unpublished.');
        }
        updateData.status = CollectionStatus.ARCHIVED;
        updateData.archivedFromStatus = existing.status;
      }
      if (action === 'REPUBLISH') {
        if (existing.status !== CollectionStatus.ARCHIVED ||
            existing.archivedFromStatus !== CollectionStatus.PUBLISHED) {
          throw new ConflictException('Only a previously published archived design can be republished.');
        }
        // New moderation archives retain a version fence in their audit row.
        // Older archives still require independent review fingerprint proof.
        const recorded = previousModeration?.previousState;
        const archiveAction = previousModeration?.newState;
        if (archiveAction && typeof archiveAction === 'object' && !Array.isArray(archiveAction) &&
            archiveAction.action === 'UNPUBLISH' &&
            recorded && typeof recorded === 'object' && !Array.isArray(recorded) &&
            typeof recorded.draftVersion === 'number' &&
            recorded.draftVersion !== existing.draftVersion) {
          throw new ConflictException('This design changed after it was unpublished. Keep it archived for content review.');
        }
        await this.contentIntegrity.assertApprovedDesignRepublish(tx, designId);
        updateData.status = CollectionStatus.PUBLISHED;
        updateData.archivedFromStatus = null;
      }
      if (action === 'HARD_DELETE') {
        const deleted: { id: string; title: string | null } = {
          id: existing.id,
          title: existing.title ?? null,
        };
        await tx.collection.update({
          where: { id: existing.id },
          data: { deletedAt: new Date() },
        });

        await (tx as any).adminAuditLog.create({
          data: {
            id: uuidv4(),
            actorUserId: actorId,
            createdAt: moderationAt,
            action: AdminAuditAction.ADMIN_COLLECTION_MODERATE,
            targetType: 'Design',
            targetId: designId,
            previousState: {
              status: existing.status,
            },
            newState: {
              action: 'HARD_DELETE',
              reason: dto.reason?.trim() || null,
            },
            metadata: {
              reason: dto.reason?.trim() || null,
            },
            ipAddress: req.socket?.remoteAddress ?? null,
            userAgent: req.headers['user-agent'] ?? null,
          },
        });

        return { existing, updated: { ...deleted, deleted: true, updatedAt: new Date() } };
      }

      let design: {
        id: string;
        title: string | null;
        status: CollectionStatus;
        updatedAt: Date;
      } = {
        id: existing.id,
        title: existing.title ?? null,
        status: (updateData.status as CollectionStatus) ?? existing.status,
        updatedAt: new Date(),
      };
      design = await tx.collection.update({
        where: { id: existing.id },
        data: updateData as any,
        select: {
          id: true,
          title: true,
          status: true,
          updatedAt: true,
        },
      });

      await (tx as any).adminAuditLog.create({
        data: {
          id: uuidv4(),
          actorUserId: actorId,
          createdAt: moderationAt,
          action: AdminAuditAction.ADMIN_COLLECTION_MODERATE,
          targetType: 'Design',
          targetId: designId,
          previousState: {
            status: existing.status,
            draftVersion: existing.draftVersion,
          },
          newState: {
            ...updateData,
            action: action ?? null,
            reason: dto.reason?.trim() || null,
          },
          metadata: {
            reason: dto.reason?.trim() || null,
          },
          ipAddress: req.socket?.remoteAddress ?? null,
          userAgent: req.headers['user-agent'] ?? null,
        },
      });

      return { existing, updated: design };
    });

    if (
      this.notifications &&
      existing.ownerId &&
      existing.ownerId !== actorId &&
      (action === 'UNPUBLISH' || action === 'HARD_DELETE')
    ) {
      try {
        const reasonText = dto.reason?.trim();
        const verb = action === 'HARD_DELETE' ? 'deleted' : 'unpublished';
        const reasonSuffix = reasonText ? ` Reason: ${reasonText}` : '';
        await this.notifications.create(
          existing.ownerId,
          NotificationType.ADMIN_ACTION,
          {
            actorId,
            payload: {
              targetType: 'DESIGN',
              targetId: designId,
              message: `Admin ${verb} your design "${existing.title ?? 'Untitled'}".${reasonSuffix}`,
              reason: reasonText,
            },
          },
        );
      } catch {}
    }

    return updated;
  }
}
