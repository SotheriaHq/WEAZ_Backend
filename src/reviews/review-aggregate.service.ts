import { Injectable, NotFoundException } from '@nestjs/common';
import {
  Prisma,
  ReviewSatisfaction,
  ReviewStatus,
  ReviewTargetType,
} from '@prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';
import { resourceUuid } from 'src/common/content-audience';
import { eligibleBrandWhere, eligibleDesignWhere, eligibleProductWhere, eligibleStoreCollectionWhere } from 'src/market/eligibility/market-eligibility';

export type ReviewAggregateSummary = {
  averageRating: number;
  reviewCount: number;
  ratingBreakdown: Record<1 | 2 | 3 | 4 | 5, number>;
  satisfactionDistribution: Record<ReviewSatisfaction, number>;
};

@Injectable()
export class ReviewAggregateService {
  constructor(private readonly prisma: PrismaService) {}

  async getPublicTargetReviews(
    target: 'product' | 'collection' | 'design' | 'brand',
    id: string,
    limit: number,
    summaryOnly = false,
    viewerId?: string,
  ) {
    if (!resourceUuid.test(id)) throw new NotFoundException('Review target not found');
    return this.prisma.$transaction(async (tx) => {
      const now = new Date();
      let visible: { id: string } | null;
      let where: Prisma.ReviewWhereInput;
      switch (target) {
        case 'product':
          visible = await tx.product.findFirst({ where: { id, ...eligibleProductWhere(now) }, select: { id: true } });
          where = { productId: id, targetType: { in: [ReviewTargetType.PRODUCT, ReviewTargetType.CUSTOM_ORDER] } };
          break;
        case 'collection':
          visible = await tx.storeCollection.findFirst({ where: { id, ...eligibleStoreCollectionWhere(now) }, select: { id: true } });
          where = { collectionId: id, targetType: ReviewTargetType.COLLECTION };
          break;
        case 'design':
          visible = await tx.collection.findFirst({ where: { id, ...eligibleDesignWhere() }, select: { id: true } });
          where = { designId: id, targetType: ReviewTargetType.DESIGN };
          break;
        case 'brand':
          const brand = await tx.brand.findFirst({
            where: { ...eligibleBrandWhere(), AND: [{ OR: [{ id }, { ownerId: id }] }] },
            select: { id: true, ownerId: true },
          });
          visible = brand;
          if (!brand) throw new NotFoundException('Review target not found');
          // designId is a historic scalar, not a Prisma relation; resolve only this
          // eligible seller's public design IDs once, then reuse the same population.
          const publicDesigns = await tx.collection.findMany({
            where: { ...eligibleDesignWhere(), ownerId: brand.ownerId },
            select: { id: true },
          });
          where = {
            brandId: brand.id,
            OR: [
              { targetType: ReviewTargetType.BRAND },
              { targetType: { in: [ReviewTargetType.PRODUCT, ReviewTargetType.CUSTOM_ORDER] }, product: eligibleProductWhere(now) },
              { targetType: ReviewTargetType.COLLECTION, collection: eligibleStoreCollectionWhere(now) },
              { targetType: ReviewTargetType.DESIGN, designId: { in: publicDesigns.map((design) => design.id) } },
            ],
          };
          break;
      }

      if (!visible) throw new NotFoundException('Review target not found');
      const [items, summary] = await Promise.all([
        summaryOnly ? Promise.resolve([]) : this.listPublicReviews(where, limit, tx, viewerId),
        this.computeSummary(where, tx),
      ]);
      return { items, summary, nextCursor: null };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
  }

  async getProductSummary(productId: string) {
    return this.computeSummary({ productId });
  }

  async getCollectionSummary(collectionId: string) {
    return this.computeSummary({ collectionId });
  }

  async getDesignSummary(designId: string) {
    return this.computeSummary({ designId });
  }

  async getBrandSummary(brandId: string) {
    return this.computeSummary({ brandId });
  }

  async getCustomOrderSummary(customOrderId: string) {
    return this.computeSummary({ customOrderId });
  }

  async listPublicReviews(where: Prisma.ReviewWhereInput, limit: number, db: Prisma.TransactionClient = this.prisma, viewerId?: string) {
    const items = await db.review.findMany({
      where: {
        ...where,
        status: ReviewStatus.APPROVED,
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: Math.min(Math.max(Number(limit) || 20, 1), 100),
    });

    return items.map((review) => this.mapPublicReview(review, viewerId));
  }

  private async computeSummary(
    targetWhere: Prisma.ReviewWhereInput,
    db: Prisma.TransactionClient = this.prisma,
  ): Promise<ReviewAggregateSummary> {
    const where = {
      ...targetWhere,
      status: ReviewStatus.APPROVED,
    };

    const [ratingStats, ratingRows, satisfactionRows] = await Promise.all([
      db.review.aggregate({
        where,
        _avg: { rating: true },
        _count: { rating: true },
      }),
      db.review.groupBy({
        by: ['rating'],
        where,
        _count: { rating: true },
      }),
      db.review.groupBy({
        by: ['satisfaction'],
        where,
        _count: { satisfaction: true },
      }),
    ]);

    const ratingBreakdown: ReviewAggregateSummary['ratingBreakdown'] = {
      1: 0,
      2: 0,
      3: 0,
      4: 0,
      5: 0,
    };
    for (const row of ratingRows) {
      if (row.rating >= 1 && row.rating <= 5) {
        ratingBreakdown[row.rating as 1 | 2 | 3 | 4 | 5] = row._count.rating;
      }
    }

    const satisfactionDistribution = Object.values(ReviewSatisfaction).reduce(
      (result, level) => {
        result[level] = 0;
        return result;
      },
      {} as Record<ReviewSatisfaction, number>,
    );
    for (const row of satisfactionRows) {
      satisfactionDistribution[row.satisfaction] = row._count.satisfaction;
    }

    return {
      averageRating: Math.round((ratingStats._avg.rating ?? 0) * 100) / 100,
      reviewCount: ratingStats._count.rating,
      ratingBreakdown,
      satisfactionDistribution,
    };
  }

  private mapPublicReview(review: {
    id: string;
    reviewerId: string;
    brandId: string | null;
    productId: string | null;
    collectionId: string | null;
    legacyCollectionId: string | null;
    designId: string | null;
    customOrderId: string | null;
    targetType: ReviewTargetType;
    rating: number;
    satisfaction: ReviewSatisfaction;
    reviewText: string | null;
    verifiedPurchase: boolean;
    editWindowExpiresAt: Date;
    createdAt: Date;
    updatedAt: Date;
    editedAt: Date | null;
  }, viewerId?: string) {
    return {
      id: review.id,
      reviewerId: viewerId && review.reviewerId === viewerId ? viewerId : null,
      brandId: review.brandId,
      productId: review.productId,
      collectionId: review.collectionId,
      legacyCollectionId: review.legacyCollectionId,
      designId: review.designId,
      customOrderId: null,
      targetType: review.targetType,
      rating: review.rating,
      satisfaction: review.satisfaction,
      reviewText: review.reviewText,
      verifiedPurchase: review.verifiedPurchase,
      editWindowExpiresAt: review.editWindowExpiresAt,
      createdAt: review.createdAt,
      updatedAt: review.updatedAt,
      editedAt: review.editedAt,
    };
  }
}
