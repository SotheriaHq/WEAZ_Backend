import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
} from '@nestjs/common';
import { v4 as uuidv4 } from 'uuid';
import { PrismaService } from '../prisma/prisma.service';
import { PatchMode, PatchStatus, NotificationType } from '@prisma/client';
import { NotificationsService } from '../notifications/notifications.service';
import {
  canonicalUserProfileSelect,
  resolveBannerImage,
  resolveNullableProfileField,
  resolveProfileImage,
  resolveRequiredProfileField,
} from 'src/common/user-profile-source.helper';

@Injectable()
export class PatchingService {
  constructor(
    private prisma: PrismaService,
    private readonly notifications?: NotificationsService,
  ) {}

  private async resolveBrandUserId(brandId: string): Promise<string> {
    const direct = await this.prisma.user.findUnique({
      where: { id: brandId },
      select: { id: true },
    });
    if (direct) return direct.id;

    const brandRecord = await this.prisma.brand.findUnique({
      where: { id: brandId },
      select: { ownerId: true },
    });
    if (brandRecord?.ownerId) return brandRecord.ownerId;

    throw new NotFoundException('Brand not found');
  }

  private async resolveBrandUserIds(
    brandIds: string[],
  ): Promise<Map<string, string>> {
    const resolved = new Map<string, string>();
    if (brandIds.length === 0) return resolved;

    const users = await this.prisma.user.findMany({
      where: { id: { in: brandIds } },
      select: { id: true },
    });
    for (const user of users) resolved.set(user.id, user.id);

    const unresolved = brandIds.filter((id) => !resolved.has(id));
    if (unresolved.length > 0) {
      const brands = await this.prisma.brand.findMany({
        where: { id: { in: unresolved } },
        select: { id: true, ownerId: true },
      });
      for (const brand of brands) {
        if (brand.ownerId) resolved.set(brand.id, brand.ownerId);
      }
    }

    return resolved;
  }

  async patchBrand(requesterId: string, brandIdOrUserId: string) {
    const brandId = await this.resolveBrandUserId(brandIdOrUserId);
    const requester = await this.prisma.user.findUnique({
      where: { id: requesterId },
      select: { id: true, type: true },
    });

    if (!requester) {
      throw new NotFoundException('Requester not found');
    }

    if (requester.type !== 'REGULAR') {
      throw new ForbiddenException('Only end users can patch brands');
    }

    if (requesterId === brandId) {
      throw new BadRequestException('Cannot patch yourself');
    }

    const targetUser = await this.prisma.user.findUnique({
      where: { id: brandId },
      include: { brand: { select: { name: true } } },
    });

    if (!targetUser) {
      throw new NotFoundException('Brand not found');
    }

    if (targetUser.type !== 'BRAND') {
      throw new BadRequestException('Can only patch brand accounts');
    }

    let patchConnection = await this.prisma.patchConnection.findUnique({
      where: {
        requesterId_targetId: {
          requesterId,
          targetId: brandId,
        },
      },
    });

    if (patchConnection) {
      if (patchConnection.status === PatchStatus.ACCEPTED) {
        return patchConnection;
      }
      // If pending, update to accepted
      else if (patchConnection.status === PatchStatus.PENDING) {
        patchConnection = await this.prisma.patchConnection.update({
          where: { id: patchConnection.id },
          data: {
            status: PatchStatus.ACCEPTED,
            mode: PatchMode.USER_TO_BRAND,
          },
        });
      }
    } else {
      await this.prisma.patchConnection.createMany({
        data: [
          {
            id: uuidv4(),
            requesterId,
            targetId: brandId,
            status: PatchStatus.ACCEPTED, // User-to-brand patches are auto-accepted
            mode: PatchMode.USER_TO_BRAND,
          },
        ],
        skipDuplicates: true,
      });
      patchConnection = await this.prisma.patchConnection.findUniqueOrThrow({
        where: { requesterId_targetId: { requesterId, targetId: brandId } },
      });
    }

    const brandName = targetUser.brand?.name || targetUser.username || 'the brand';

    if (this.notifications && requesterId !== brandId) {
      try {
        await this.notifications.create(brandId, NotificationType.PATCH, {
          actorId: requesterId,
          target: { type: 'USER', id: brandId },
          payload: {
            target: { type: 'USER', id: brandId },
            action: 'PROFILE_PATCHED', // Specify that this is a profile patch, not collection patch
            brandName,
          },
          dedupeMs: 5 * 60 * 1000,
        });
      } catch {}

      try {
        await this.notifications.create(requesterId, NotificationType.PATCH, {
          actorId: brandId,
          target: { type: 'USER', id: brandId },
          payload: {
            target: { type: 'USER', id: brandId },
            action: 'USER_PATCH_CONFIRMED',
            brandName,
          },
          dedupeMs: 5 * 60 * 1000,
        });
      } catch {}
    }

    return patchConnection;
  }

  async unpatchBrand(requesterId: string, brandIdOrUserId: string) {
    const brandId = await this.resolveBrandUserId(brandIdOrUserId);
    const existing = await this.prisma.patchConnection.findFirst({
      where: {
        requesterId,
        targetId: brandId,
        mode: PatchMode.USER_TO_BRAND,
      },
    });

    if (!existing) {
      return { message: 'Brand is not patched', isPatched: false };
    }

    const result = await this.prisma.patchConnection.deleteMany({
      where: {
        requesterId,
        targetId: brandId,
        mode: PatchMode.USER_TO_BRAND,
      },
    });

    if (result.count > 0 && this.notifications && requesterId !== brandId) {
      try {
        await this.notifications.create(brandId, NotificationType.PATCH, {
          actorId: requesterId,
          target: { type: 'USER', id: brandId },
          payload: {
            target: { type: 'USER', id: brandId },
            action: 'PROFILE_UNPATCHED',
            targetUrl: '/settings?tab=notifications',
          },
          dedupeMs: 30 * 1000,
        });
      } catch {}
    }

    return { message: 'Successfully unpatched brand', isPatched: false };
  }

  async getBrandPatches(userId: string) {
    const patchConnections = await this.prisma.patchConnection.findMany({
      where: {
        requesterId: userId,
        status: PatchStatus.ACCEPTED,
        mode: PatchMode.USER_TO_BRAND,
      },
      include: {
        target: {
          select: {
            id: true,
            username: true,
            userProfile: { select: canonicalUserProfileSelect },
            brand: {
              select: {
                name: true,
                logo: true,
                banner: true,
                description: true,
                tagline: true,
                country: true,
                state: true,
                city: true,
                companyLocation: true,
              },
            },
          },
        },
      },
      orderBy: {
        createdAt: 'desc',
      },
    });

    return patchConnections.map((connection) => {
      const target = connection.target;
      const profileImage = resolveProfileImage(target);
      const bannerImage = resolveBannerImage(target);
      const location =
        target.brand?.companyLocation ||
        [target.brand?.city, target.brand?.state, target.brand?.country]
          .filter(Boolean)
          .join(', ') ||
        resolveNullableProfileField(target, 'address') ||
        null;

      return {
        id: target.id,
        username: target.username,
        firstName: resolveRequiredProfileField(target, 'firstName'),
        lastName: resolveRequiredProfileField(target, 'lastName'),
        profileImage: profileImage.url,
        brandName: target.brand?.name || target.username,
        brandLogo: target.brand?.logo,
        brandTitle: target.brand?.tagline || target.brand?.name || null,
        location,
        description: target.brand?.description || null,
        bannerImage: target.brand?.banner || bannerImage.url,
        patchedAt: connection.createdAt,
      };
    });
  }

  async checkPatchStatus(requesterId: string, brandIdOrUserId: string) {
    const targetId = await this.resolveBrandUserId(brandIdOrUserId);
    const patchConnection = await this.prisma.patchConnection.findUnique({
      where: {
        requesterId_targetId: {
          requesterId,
          targetId,
        },
      },
    });

    return {
      isPatched:
        !!patchConnection && patchConnection.status === PatchStatus.ACCEPTED,
    };
  }

  async checkPatchBatch(requesterId: string, targetIds: string[]) {
    if (!targetIds?.length) {
      throw new BadRequestException('targetIds is required');
    }

    const uniqueIds = Array.from(new Set(targetIds));
    const resolvedByRequestedId = await this.resolveBrandUserIds(uniqueIds);
    const patched = await this.prisma.patchConnection.findMany({
      where: {
        requesterId,
        targetId: { in: Array.from(new Set(resolvedByRequestedId.values())) },
        status: PatchStatus.ACCEPTED,
        mode: PatchMode.USER_TO_BRAND,
      },
      select: { targetId: true },
    });

    const patchedSet = new Set(patched.map((item) => item.targetId));
    return {
      items: targetIds.map((id) => ({
        targetId: id,
        isPatched: patchedSet.has(resolvedByRequestedId.get(id) ?? id),
      })),
    };
  }
}
