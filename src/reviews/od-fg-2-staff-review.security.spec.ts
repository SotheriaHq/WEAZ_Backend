import 'reflect-metadata';

import * as fs from 'fs';
import * as path from 'path';

import { ForbiddenException } from '@nestjs/common';
import {
  BrandMemberStatus,
  CustomOrderSourceType,
  CustomOrderStatus,
  OrderStatus,
  PaymentStatus,
  ReviewPromptStatus,
  ReviewSatisfaction,
  ReviewStatus,
  ReviewTargetType,
} from '@prisma/client';
import { FeatureFlagsService } from 'src/admin/feature-flags/feature-flags.service';
import { SystemConfigService } from 'src/admin/system-config/system-config.service';
import { PrismaService } from 'src/prisma/prisma.service';
import { REVIEW_BLOCKING_MEMBER_STATUSES } from './brand-affiliation';
import { ReviewAggregateService } from './review-aggregate.service';
import { ReviewEligibilityService } from './review-eligibility.service';
import { REVIEW_ERRORS, REVIEW_FEATURE_FLAGS } from './review.constants';
import { ReviewsObservabilityService } from './reviews-observability.service';
import { ReviewsService } from './reviews.service';

/**
 * OD-FG-2 (owner decision, 3 December 2026): the brand owner and its ACTIVE or
 * SUSPENDED staff may buy from the brand but may not review it. INVITED and
 * REMOVED members, and everyone else, review like any buyer.
 */
describe('OD-FG-2: brand owner and staff cannot review their own brand', () => {
  const BRAND = 'brand_1';
  const OWNER = 'brand_owner_1';

  let members: Array<{
    userId: string;
    brandId: string;
    status: BrandMemberStatus;
  }>;
  let prisma: any;
  let eligibility: ReviewEligibilityService;
  let service: ReviewsService;

  // brandMember.findMany honours the real filter, so the status list is tested.
  const findMembers = jest.fn(async ({ where, select }: any) =>
    members
      .filter(
        (row) =>
          row.userId === where.userId &&
          where.brandId.in.includes(row.brandId) &&
          where.status.in.includes(row.status),
      )
      .map((row) => (select ? { brandId: row.brandId } : row)),
  );

  beforeEach(() => {
    members = [];
    findMembers.mockClear();
    prisma = {
      order: { findUnique: jest.fn(), findFirst: jest.fn() },
      orderItem: { findUnique: jest.fn() },
      customOrder: { findUnique: jest.fn(), findFirst: jest.fn() },
      brand: {
        findUnique: jest.fn().mockResolvedValue({ ownerId: OWNER }),
      },
      brandMember: { findMany: findMembers },
      reviewPrompt: {
        upsert: jest.fn(async ({ create }: any) => ({
          id: `prompt_${create.targetType}`,
          status: ReviewPromptStatus.PENDING,
          ...create,
        })),
        findUnique: jest.fn(),
        update: jest.fn().mockResolvedValue({}),
      },
      review: {
        findFirst: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue([]),
        create: jest.fn(async ({ data }: any) => ({
          id: 'review_1',
          ...data,
          status: ReviewStatus.APPROVED,
          editedAt: null,
          deletedAt: null,
          createdAt: new Date('2026-12-03T10:00:00.000Z'),
          updatedAt: new Date('2026-12-03T10:00:00.000Z'),
        })),
      },
      productReview: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn(async ({ data }: any) => ({
          id: 'product_review_1',
          ...data,
          status: 'PUBLISHED',
          helpfulCount: 0,
          createdAt: new Date('2026-12-03T10:00:00.000Z'),
          updatedAt: new Date('2026-12-03T10:00:00.000Z'),
          user: { id: data.userId, username: 'buyer', userProfile: null },
          helpfulVotes: [],
        })),
      },
      sizingDispute: { findFirst: jest.fn().mockResolvedValue(null) },
      fileUpload: { findMany: jest.fn().mockResolvedValue([]) },
      $transaction: jest.fn(async (arg: any) =>
        typeof arg === 'function' ? arg(prisma) : Promise.all(arg),
      ),
    };

    const featureFlags = {
      isEnabled: jest.fn(
        async (key: string) => key !== REVIEW_FEATURE_FLAGS.MODERATION_REQUIRED,
      ),
      getStates: jest.fn(),
    };
    eligibility = new ReviewEligibilityService(
      prisma as PrismaService,
      featureFlags as unknown as FeatureFlagsService,
    );
    service = new ReviewsService(
      prisma as PrismaService,
      {
        enqueueProductAggregate: jest.fn().mockResolvedValue(undefined),
        enqueueBrandAggregate: jest.fn().mockResolvedValue(undefined),
      } as any,
      featureFlags as unknown as FeatureFlagsService,
      { create: jest.fn() } as any,
      { log: jest.fn() } as any,
      {
        recordWrite: jest.fn(),
        recordRead: jest.fn(),
        recordReminderRun: jest.fn(),
        recordAggregate: jest.fn(),
      } as unknown as ReviewsObservabilityService,
      {
        getNumber: jest.fn().mockResolvedValue(24),
      } as unknown as SystemConfigService,
      eligibility,
      new ReviewAggregateService(prisma as PrismaService),
    );
  });

  const staff = (userId: string, status: BrandMemberStatus) =>
    members.push({ userId, brandId: BRAND, status });

  const deliveredOrder = (buyerId: string) => ({
    id: 'order_1',
    status: OrderStatus.DELIVERED,
    paymentStatus: PaymentStatus.PAID,
    buyerId,
    brandId: BRAND,
    brand: { ownerId: OWNER },
    orderItems: [
      {
        id: 'order_item_1',
        productId: 'product_1',
        brandId: BRAND,
        product: {
          id: 'product_1',
          brandId: BRAND,
          collectionId: 'collection_1',
          brand: { ownerId: OWNER },
        },
      },
    ],
  });

  const deliveredItem = (buyerId: string) => ({
    id: 'order_item_1',
    productId: 'product_1',
    brandId: BRAND,
    nameAtPurchase: 'Product',
    thumbnailAtPurchase: null,
    selectedSize: 'M',
    selectedColor: null,
    product: { collectionId: null },
    order: {
      id: 'order_1',
      buyerId,
      status: OrderStatus.DELIVERED,
      paymentStatus: PaymentStatus.PAID,
    },
  });

  const legacyReview = (userId: string) => {
    prisma.orderItem.findUnique.mockResolvedValue(deliveredItem(userId));
    return service.createReview(userId, {
      productId: 'product_1',
      orderItemId: 'order_item_1',
      rating: 5,
      content: 'Fits well and arrived quickly.',
    } as any);
  };

  const lifecycleReview = (userId: string) => {
    prisma.orderItem.findUnique.mockResolvedValue(deliveredItem(userId));
    return service.submitLifecycleReview(userId, {
      targetType: ReviewTargetType.PRODUCT,
      brandId: BRAND,
      productId: 'product_1',
      orderId: 'order_1',
      orderItemId: 'order_item_1',
      rating: 5,
      satisfaction: ReviewSatisfaction.EXCITED,
      reviewText: 'Fits well and arrived quickly.',
    } as any);
  };

  it('blocks exactly the ACTIVE and SUSPENDED member statuses', () => {
    expect([...REVIEW_BLOCKING_MEMBER_STATUSES].sort()).toEqual(
      [BrandMemberStatus.ACTIVE, BrandMemberStatus.SUSPENDED].sort(),
    );
  });

  describe.each([
    ['product review (createReview)', legacyReview],
    ['lifecycle review (submitLifecycleReview)', lifecycleReview],
  ])('%s', (_label, submit) => {
    it('refuses the brand owner', async () => {
      await expect(submit(OWNER)).rejects.toThrow(
        new ForbiddenException(REVIEW_ERRORS.FORBIDDEN),
      );
    });

    it.each([BrandMemberStatus.ACTIVE, BrandMemberStatus.SUSPENDED])(
      'refuses a %s staff member',
      async (status) => {
        staff('staff_1', status);
        await expect(submit('staff_1')).rejects.toThrow(
          new ForbiddenException(REVIEW_ERRORS.FORBIDDEN),
        );
        expect(prisma.review.create).not.toHaveBeenCalled();
        expect(prisma.productReview.create).not.toHaveBeenCalled();
      },
    );

    it.each([BrandMemberStatus.INVITED, BrandMemberStatus.REMOVED])(
      'allows a %s member like any buyer',
      async (status) => {
        staff('member_1', status);
        await expect(submit('member_1')).resolves.toBeDefined();
      },
    );

    it('allows an unrelated buyer', async () => {
      await expect(submit('buyer_1')).resolves.toBeDefined();
    });

    it('does not let staff of another brand count against this one', async () => {
      members.push({
        userId: 'buyer_1',
        brandId: 'brand_other',
        status: BrandMemberStatus.ACTIVE,
      });
      await expect(submit('buyer_1')).resolves.toBeDefined();
    });
  });

  describe('prompts', () => {
    it('creates no standard-order prompts for ACTIVE or SUSPENDED staff', async () => {
      for (const status of REVIEW_BLOCKING_MEMBER_STATUSES) {
        members = [];
        prisma.reviewPrompt.upsert.mockClear();
        staff('staff_1', status);
        prisma.order.findUnique.mockResolvedValue(deliveredOrder('staff_1'));

        await expect(
          eligibility.createPromptsForCompletedStandardOrder('order_1'),
        ).resolves.toEqual([]);
        expect(prisma.reviewPrompt.upsert).not.toHaveBeenCalled();
      }
    });

    it('still creates all three prompts for an INVITED member', async () => {
      staff('member_1', BrandMemberStatus.INVITED);
      prisma.order.findUnique.mockResolvedValue(deliveredOrder('member_1'));

      const prompts =
        await eligibility.createPromptsForCompletedStandardOrder('order_1');
      expect(prompts.map((prompt: any) => prompt.targetType).sort()).toEqual(
        [
          ReviewTargetType.BRAND,
          ReviewTargetType.COLLECTION,
          ReviewTargetType.PRODUCT,
        ].sort(),
      );
    });

    it('creates no custom-order prompts for the owner or staff', async () => {
      const customOrder = (buyerId: string) => ({
        id: 'custom_order_1',
        buyerId,
        brandId: BRAND,
        sourceType: CustomOrderSourceType.DESIGN,
        sourceId: 'design_1',
        status: CustomOrderStatus.COMPLETED,
        paymentStatus: PaymentStatus.PAID,
        brand: { ownerId: OWNER },
      });

      prisma.customOrder.findUnique.mockResolvedValue(customOrder(OWNER));
      await expect(
        eligibility.createPromptsForCompletedCustomOrder('custom_order_1'),
      ).resolves.toEqual([]);

      staff('staff_1', BrandMemberStatus.SUSPENDED);
      prisma.customOrder.findUnique.mockResolvedValue(customOrder('staff_1'));
      await expect(
        eligibility.createPromptsForCompletedCustomOrder('custom_order_1'),
      ).resolves.toEqual([]);

      expect(prisma.reviewPrompt.upsert).not.toHaveBeenCalled();
    });
  });

  describe('eligibility reads', () => {
    it('reports every target ineligible for ACTIVE staff on a standard order', async () => {
      staff('staff_1', BrandMemberStatus.ACTIVE);
      prisma.order.findFirst.mockResolvedValue(deliveredOrder('staff_1'));
      prisma.order.findUnique.mockResolvedValue(deliveredOrder('staff_1'));

      const result: any = await eligibility.getEligibilityForOrder(
        'staff_1',
        'order_1',
      );
      const targets = Array.isArray(result) ? result : result.targets;
      expect(targets.length).toBeGreaterThan(0);
      expect(targets.every((target: any) => target.eligible === false)).toBe(
        true,
      );
    });

    it('reports the same order as eligible for an unrelated buyer', async () => {
      prisma.order.findFirst.mockResolvedValue(deliveredOrder('buyer_1'));
      prisma.order.findUnique.mockResolvedValue(deliveredOrder('buyer_1'));

      const result: any = await eligibility.getEligibilityForOrder(
        'buyer_1',
        'order_1',
      );
      const targets = Array.isArray(result) ? result : result.targets;
      expect(targets.some((target: any) => target.eligible === true)).toBe(
        true,
      );
    });
  });

  /**
   * REVIEW-G-G07-01 (Cycle H): editing is reviewing. A buyer who reviewed
   * before joining the brand's staff must not re-rate that review from inside.
   */
  describe('edits (REVIEW-G-G07-01)', () => {
    const existingProductReview = (userId: string) => ({
      id: 'product_review_1',
      userId,
      productId: 'product_1',
      brandId: BRAND,
      orderItemId: 'order_item_1',
      rating: 3,
      status: 'PUBLISHED',
      editedAt: null,
      mediaIds: [],
    });
    const existingLifecycleReview = (userId: string) => ({
      id: 'review_1',
      reviewerId: userId,
      brandId: BRAND,
      targetType: ReviewTargetType.PRODUCT,
      status: ReviewStatus.APPROVED,
      rating: 3,
      editWindowExpiresAt: new Date(Date.now() + 60 * 60 * 1000),
    });

    beforeEach(() => {
      prisma.productReview.findUnique = jest.fn();
      prisma.productReview.update = jest.fn(async ({ data }: any) => ({
        ...existingProductReview('buyer_1'),
        ...data,
        helpfulCount: 0,
        createdAt: new Date('2026-12-03T10:00:00.000Z'),
        updatedAt: new Date('2026-12-03T10:00:00.000Z'),
        user: { id: 'buyer_1', username: 'buyer', userProfile: null },
        helpfulVotes: [],
      }));
      prisma.review.findUnique = jest.fn();
      prisma.review.update = jest.fn(async ({ data }: any) => ({
        ...existingLifecycleReview('buyer_1'),
        ...data,
        createdAt: new Date('2026-12-03T10:00:00.000Z'),
        updatedAt: new Date('2026-12-03T10:00:00.000Z'),
      }));
    });

    const editProduct = (userId: string) => {
      prisma.productReview.findUnique.mockResolvedValue(
        existingProductReview(userId),
      );
      return service.updateReview(userId, 'product_review_1', {
        rating: 5,
      } as any);
    };
    const editLifecycle = (userId: string) => {
      prisma.review.findUnique.mockResolvedValue(
        existingLifecycleReview(userId),
      );
      return service.updateLifecycleReview(userId, 'review_1', {
        rating: 5,
      } as any);
    };

    describe.each([
      ['product review (updateReview)', editProduct, 'productReview'],
      ['lifecycle review (updateLifecycleReview)', editLifecycle, 'review'],
    ])('%s', (_label, edit, model) => {
      it.each([BrandMemberStatus.ACTIVE, BrandMemberStatus.SUSPENDED])(
        'refuses an author who is now %s staff and writes nothing',
        async (status) => {
          staff('author_1', status);
          await expect(edit('author_1')).rejects.toThrow(
            new ForbiddenException(REVIEW_ERRORS.FORBIDDEN),
          );
          expect(prisma[model].update).not.toHaveBeenCalled();
        },
      );

      it('refuses an author who is now the brand owner', async () => {
        await expect(edit(OWNER)).rejects.toThrow(
          new ForbiddenException(REVIEW_ERRORS.FORBIDDEN),
        );
        expect(prisma[model].update).not.toHaveBeenCalled();
      });

      it('still lets an unrelated author edit', async () => {
        await expect(edit('buyer_1')).resolves.toBeDefined();
        expect(prisma[model].update).toHaveBeenCalledTimes(1);
      });

      it('still lets a REMOVED former member edit', async () => {
        staff('author_1', BrandMemberStatus.REMOVED);
        await expect(edit('author_1')).resolves.toBeDefined();
      });
    });
  });

  it('leaves purchasing untouched: no commerce module reads review affiliation', () => {
    const roots = ['payment', 'store', 'orders', 'custom-orders', 'cart'].map(
      (dir) => path.join(__dirname, '..', dir),
    );
    const offenders: string[] = [];
    const walk = (dir: string) => {
      if (!fs.existsSync(dir)) return;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (
          entry.name.endsWith('.ts') &&
          /brand-affiliation|findStaffBrandIds|REVIEW_BLOCKING_MEMBER_STATUSES/.test(
            fs.readFileSync(full, 'utf8'),
          )
        ) {
          offenders.push(full);
        }
      }
    };
    roots.forEach(walk);
    expect(offenders).toEqual([]);
  });
});
