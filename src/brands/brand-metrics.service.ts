import { Injectable } from '@nestjs/common';
import {
  BrandVerificationStatus,
  CollectionDomain,
  CollectionStatus,
  CollectionVisibility,
  PatchMode,
  PatchStatus,
  Prisma,
  UserStatus,
} from '@prisma/client';

import { PrismaService } from '../prisma/prisma.service';
import {
  getBrandVerificationTruth,
  isBrandStoreVerified,
} from 'src/brand-verification/verification-truth.util';

/** Legacy storefront status retained for clients predating the availability codec. */
export type BrandStoreStatus = 'OPEN' | 'CLOSED' | 'PENDING_VERIFICATION';
export type BrandStoreAvailability = 'OPEN' | 'CLOSED' | 'LIMITED';

type BrandMetricSource = {
  id?: string | null;
  isStoreOpen?: boolean | null;
  verificationStatus?: BrandVerificationStatus | null;
  avgRating?: number | null;
  totalReviews?: number | null;
};

export type BrandProfileMetricsInput = {
  ownerId: string;
  brand?: BrandMetricSource | null;
  ownerStatus?: UserStatus | null;
  ownerSuspendedReason?: string | null;
  ownerDeactivatedAt?: Date | null;
  emailVerified?: boolean | null;
};

export type BrandProfileMetrics = {
  collectionsCount: number;
  designsCount: number;
  productsCount: number;
  patchesCount: number;
  followersCount: number;
  totalThreads: number;
  totalLikes: number;
  totalShares: number | null;
  averageRating: number;
  totalReviews: number;
  emailVerified: boolean;
  isStoreOpen: boolean;
  storeStatus: BrandStoreStatus;
  storeAvailability: BrandStoreAvailability;
  verificationStatus: BrandVerificationStatus;
  verificationBadgeVisible: boolean;
  verified: boolean;
  verifiedExplanationUrl: string | null;
};

@Injectable()
export class BrandMetricsService {
  constructor(private readonly prisma: PrismaService) {}

  getPublicCollectionWhere(ownerId: string): Prisma.CollectionWhereInput {
    return {
      ownerId,
      status: CollectionStatus.PUBLISHED,
      visibility: CollectionVisibility.PUBLIC,
      deletedAt: null,
    };
  }

  getPublicProductWhere(
    brandId: string,
    now = new Date(),
  ): Prisma.ProductWhereInput {
    return {
      brandId,
      isActive: true,
      deletedAt: null,
      archivedAt: null,
      OR: [{ publishAt: null }, { publishAt: { lte: now } }],
    };
  }

  getStoreStatus(input: {
    isStoreOpen?: boolean | null;
    verificationStatus?: BrandVerificationStatus | null;
  }): BrandStoreStatus {
    const verificationStatus =
      input.verificationStatus ?? BrandVerificationStatus.NOT_SUBMITTED;

    if (
      verificationStatus === BrandVerificationStatus.PENDING ||
      verificationStatus === BrandVerificationStatus.IN_REVIEW ||
      verificationStatus === BrandVerificationStatus.ADDITIONAL_INFO_REQUESTED
    ) {
      return 'PENDING_VERIFICATION';
    }

    return input.isStoreOpen ? 'OPEN' : 'CLOSED';
  }

  /** Canonical display availability, separate from the raw setup/open flag. */
  getStoreAvailability(input: {
    isStoreOpen?: boolean | null;
    verificationStatus?: BrandVerificationStatus | null;
  }): BrandStoreAvailability {
    if (!input.isStoreOpen) return 'CLOSED';
    return isBrandStoreVerified(input.verificationStatus) ? 'OPEN' : 'LIMITED';
  }

  async getPublicProfileMetrics(
    input: BrandProfileMetricsInput,
  ): Promise<BrandProfileMetrics> {
    const brand = input.brand ?? null;
    const publicCollectionWhere = this.getPublicCollectionWhere(input.ownerId);

    const [
      designsCount,
      collectionsCount,
      productsCount,
      patchesCount,
      collectionThreads,
      mediaThreads,
    ] = await Promise.all([
      this.prisma.collection.count({
        where: { ...publicCollectionWhere, domain: CollectionDomain.DESIGN },
      }),
      this.prisma.collection.count({
        where: { ...publicCollectionWhere, domain: CollectionDomain.STORE },
      }),
      brand?.id
        ? this.prisma.product.count({
            where: this.getPublicProductWhere(brand.id),
          })
        : Promise.resolve(0),
      this.prisma.patchConnection.count({
        where: {
          targetId: input.ownerId,
          status: PatchStatus.ACCEPTED,
          mode: PatchMode.USER_TO_BRAND,
        },
      }),
      this.prisma.collection.aggregate({
        where: publicCollectionWhere,
        _sum: { threadsCount: true },
      }),
      this.prisma.collectionMedia.aggregate({
        where: {
          collection: publicCollectionWhere,
        },
        _sum: { threadsCount: true },
      }),
    ]);

    const totalThreads =
      (collectionThreads._sum.threadsCount ?? 0) +
      (mediaThreads._sum.threadsCount ?? 0);
    const verificationTruth = getBrandVerificationTruth({
      verificationStatus: brand?.verificationStatus,
      isStoreOpen: brand?.isStoreOpen,
      ownerStatus: input.ownerStatus,
      ownerSuspendedReason: input.ownerSuspendedReason ?? null,
      ownerDeactivatedAt: input.ownerDeactivatedAt ?? null,
    });

    return {
      collectionsCount,
      designsCount,
      productsCount,
      patchesCount,
      followersCount: patchesCount,
      totalThreads,
      totalLikes: totalThreads,
      totalShares: null,
      averageRating: brand?.avgRating ?? 0,
      totalReviews: brand?.totalReviews ?? 0,
      emailVerified: Boolean(input.emailVerified),
      isStoreOpen: Boolean(brand?.isStoreOpen),
      storeStatus: this.getStoreStatus({
        isStoreOpen: brand?.isStoreOpen,
        verificationStatus: brand?.verificationStatus,
      }),
      storeAvailability: this.getStoreAvailability({
        isStoreOpen: brand?.isStoreOpen,
        verificationStatus: brand?.verificationStatus,
      }),
      verificationStatus: verificationTruth.verificationStatus,
      verificationBadgeVisible: verificationTruth.verificationBadgeVisible,
      verified: verificationTruth.isVerifiedBrand,
      verifiedExplanationUrl: verificationTruth.verifiedExplanationUrl,
    };
  }
}
