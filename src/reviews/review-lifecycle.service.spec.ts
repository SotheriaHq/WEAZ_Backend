import 'reflect-metadata';

import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { validate } from 'class-validator';
import { plainToInstance } from 'class-transformer';
import {
  CustomOrderSourceType,
  CustomOrderStatus,
  OrderStatus,
  PaymentStatus,
  ProductReviewReportReason,
  ProductReviewStatus,
  ReviewPromptStatus,
  ReviewSatisfaction,
  ReviewStatus,
  ReviewTargetType,
} from '@prisma/client';
import { FeatureFlagsService } from 'src/admin/feature-flags/feature-flags.service';
import { SystemConfigService } from 'src/admin/system-config/system-config.service';
import { PrismaService } from 'src/prisma/prisma.service';
import { ReviewAggregateService } from './review-aggregate.service';
import { ReviewEligibilityService } from './review-eligibility.service';
import { ReviewsObservabilityService } from './reviews-observability.service';
import { ReviewsService } from './reviews.service';
import { CreateReviewDto } from './dto';
import { REVIEW_FEATURE_FLAGS } from './review.constants';
import { eligibleBrandWhere, eligibleDesignWhere, eligibleProductWhere } from 'src/market/eligibility/market-eligibility';
import { ReviewLifecycleController } from './review-lifecycle.controller';
import { ReviewsController } from './reviews.controller';
import { BrandReviewsController } from './brand-reviews.controller';

describe('completed-order review lifecycle', () => {
  let prisma: any;
  let featureFlags: any;
  let systemConfig: any;
  let eligibility: ReviewEligibilityService;
  let aggregate: ReviewAggregateService;
  let service: ReviewsService;

  const buildReview = (overrides: Record<string, unknown> = {}) => ({
    id: 'review_1',
    reviewerId: 'buyer_1',
    brandId: 'brand_1',
    productId: 'product_1',
    collectionId: null,
    legacyCollectionId: null,
    designId: null,
    orderId: 'order_1',
    orderItemId: 'order_item_1',
    customOrderId: null,
    targetType: ReviewTargetType.PRODUCT,
    rating: 5,
    satisfaction: ReviewSatisfaction.EXCITED,
    reviewText: 'Excellent fit.',
    verifiedPurchase: true,
    status: ReviewStatus.APPROVED,
    editWindowExpiresAt: new Date(Date.now() + 60 * 60 * 1000),
    editedAt: null,
    deletedAt: null,
    deletedById: null,
    hiddenReason: null,
    createdAt: new Date('2026-05-18T10:00:00.000Z'),
    updatedAt: new Date('2026-05-18T10:00:00.000Z'),
    ...overrides,
  });

  const buildContextReview = (overrides: Record<string, unknown> = {}) => ({
    ...buildReview(),
    hiddenReason: null,
    deletedById: null,
    reviewer: {
      id: 'buyer_1',
      email: 'buyer@example.test',
      username: 'buyer_one',
      userProfile: {
        firstName: 'Ada',
        lastName: 'Buyer',
        profileImage: null,
      },
    },
    deletedBy: null,
    brand: {
      id: 'brand_1',
      name: 'Review Brand',
      logo: null,
    },
    product: {
      id: 'product_1',
      name: 'Reviewed Product',
      slug: 'reviewed-product',
      thumbnail: null,
    },
    collection: null,
    legacyCollection: null,
    orderItem: null,
    customOrder: null,
    ...overrides,
  });

  beforeEach(() => {
    prisma = {
      order: {
        findUnique: jest.fn(),
        findFirst: jest.fn(),
      },
      orderItem: {
        findUnique: jest.fn(),
      },
      customOrder: {
        findUnique: jest.fn(),
        findFirst: jest.fn(),
      },
      brand: {
        findUnique: jest.fn(),
        findFirst: jest.fn(),
        findMany: jest.fn(),
      },
      brandMember: {
        findMany: jest.fn().mockResolvedValue([]),
        findUnique: jest.fn(),
      },
      reviewPrompt: {
        upsert: jest.fn(async ({ create }: any) => ({
          id: `prompt_${create.targetType}`,
          status: ReviewPromptStatus.PENDING,
          ...create,
          createdAt: new Date(),
          updatedAt: new Date(),
        })),
        findUnique: jest.fn(),
        findMany: jest.fn(),
        update: jest.fn(),
        updateMany: jest.fn(),
      },
      review: {
        count: jest.fn(),
        findFirst: jest.fn(),
        findUnique: jest.fn(),
        findMany: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
        updateMany: jest.fn(),
        aggregate: jest.fn(),
        groupBy: jest.fn(),
      },
      productReview: {
        findMany: jest.fn(),
        findUnique: jest.fn(),
        findFirst: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
        aggregate: jest.fn(),
        groupBy: jest.fn(),
      },
      productReviewHelpfulVote: {
        findUnique: jest.fn(),
        create: jest.fn(),
        delete: jest.fn(),
      },
      productReviewReport: {
        create: jest.fn(),
        findMany: jest.fn(),
      },
      sizingDispute: {
        findFirst: jest.fn(),
      },
      fileUpload: {
        findMany: jest.fn(),
      },
      collection: { findFirst: jest.fn(), findMany: jest.fn().mockResolvedValue([]) },
      storeCollection: { findFirst: jest.fn() },
      product: {
        findFirst: jest.fn(),
        findUnique: jest.fn(),
        findMany: jest.fn(),
        update: jest.fn(),
      },
      $transaction: jest.fn(async (callbackOrQueries: any) => {
        if (typeof callbackOrQueries === 'function') {
          return callbackOrQueries(prisma);
        }
        return Promise.all(callbackOrQueries);
      }),
    };

    featureFlags = {
      isEnabled: jest.fn(async (key: string) => {
        if (key === REVIEW_FEATURE_FLAGS.MODERATION_REQUIRED) return false;
        return true;
      }),
      getStates: jest.fn(),
    };
    systemConfig = {
      getNumber: jest.fn().mockResolvedValue(24),
    };

    eligibility = new ReviewEligibilityService(
      prisma as PrismaService,
      featureFlags as FeatureFlagsService,
    );
    aggregate = new ReviewAggregateService(prisma as PrismaService);
    service = new ReviewsService(
      prisma as PrismaService,
      {
        enqueueProductAggregate: jest.fn(),
        enqueueBrandAggregate: jest.fn(),
      } as any,
      featureFlags as FeatureFlagsService,
      { create: jest.fn() } as any,
      { log: jest.fn() } as any,
      {
        recordWrite: jest.fn(),
        recordRead: jest.fn(),
        recordReminderRun: jest.fn(),
        recordAggregate: jest.fn(),
      } as unknown as ReviewsObservabilityService,
      systemConfig as SystemConfigService,
      eligibility,
      aggregate,
    );
  });

  it('reports independent lifecycle capture and prompt switches without altering legacy write', async () => {
    featureFlags.getStates.mockResolvedValue({
      [REVIEW_FEATURE_FLAGS.WRITE]: false,
      [REVIEW_FEATURE_FLAGS.CAPTURE]: true,
      [REVIEW_FEATURE_FLAGS.PROMPT_AFTER_COMPLETION]: true,
    });
    expect(await service.getRuntimeFlags()).toEqual({
      readEnabled: false, writeEnabled: false, brandRepliesEnabled: false,
      captureEnabled: true, promptAfterCompletionEnabled: true,
    });
    featureFlags.getStates.mockResolvedValue({});
    expect(await service.getRuntimeFlags()).toMatchObject({
      captureEnabled: false, promptAfterCompletionEnabled: false,
    });
  });

  it.each([{ orderId: 'standard-fixture' }, { customOrderId: 'custom-fixture' }])(
    'scopes shown prompt bookkeeping to the exact buyer and selected order %j',
    async (query) => {
      prisma.reviewPrompt.findMany.mockResolvedValue([{ id: 'prompt-fixture', status: ReviewPromptStatus.PENDING }]);
      prisma.reviewPrompt.updateMany.mockResolvedValue({ count: 1 });
      const prompts = await service.getReviewPrompts('buyer-fixture', query);
      expect(prisma.reviewPrompt.findMany).toHaveBeenCalledWith(expect.objectContaining({
        where: expect.objectContaining({ buyerId: 'buyer-fixture', ...query }),
      }));
      expect(prisma.reviewPrompt.updateMany).toHaveBeenCalledWith({
        where: { id: { in: ['prompt-fixture'] }, buyerId: 'buyer-fixture' },
        data: { status: ReviewPromptStatus.SHOWN, shownAt: expect.any(Date) },
      });
      expect(prompts[0]).toMatchObject({ id: 'prompt-fixture', status: ReviewPromptStatus.SHOWN });
    },
  );

  it('excludes old built-in collection-holder prompts without hiding ordinary review prompts', async () => {
    prisma.reviewPrompt.findMany.mockResolvedValue([]);
    await expect(
      service.getReviewPrompts('buyer-fixture', { orderId: 'standard-fixture' }),
    ).resolves.toEqual([]);
    expect(prisma.reviewPrompt.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          buyerId: 'buyer-fixture',
          orderId: 'standard-fixture',
          status: { in: [ReviewPromptStatus.PENDING, ReviewPromptStatus.SHOWN] },
          NOT: {
            targetType: ReviewTargetType.COLLECTION,
            collection: { is: { isSystemGenerated: true } },
          },
        }),
      }),
    );
    expect(prisma.reviewPrompt.updateMany).not.toHaveBeenCalled();
  });

  it.each([
    { systemGenerated: true, expected: [ReviewTargetType.PRODUCT, ReviewTargetType.BRAND] },
    { systemGenerated: false, expected: [ReviewTargetType.PRODUCT, ReviewTargetType.COLLECTION, ReviewTargetType.BRAND] },
  ])('keeps only genuine collection review targets for a completed order (%j)', async ({ systemGenerated, expected }) => {
    prisma.order.findFirst.mockResolvedValue({
      id: 'order_1',
      status: OrderStatus.DELIVERED,
      paymentStatus: PaymentStatus.PAID,
      buyerId: 'buyer_1',
      brandId: 'brand_1',
      brand: { ownerId: 'brand_owner_1' },
      orderItems: [{
        id: 'order_item_1',
        productId: 'product_1',
        brandId: 'brand_1',
        product: {
          id: 'product_1',
          collectionId: 'collection_1',
          collection: { isSystemGenerated: systemGenerated },
          brand: { ownerId: 'brand_owner_1' },
        },
      }],
    });
    prisma.review.findMany.mockResolvedValue([]);
    const result = await eligibility.getEligibilityForOrder('buyer_1', 'order_1');
    expect(result.targets.map(({ targetType }) => targetType)).toEqual(expected);
    expect(result.targets.every(({ eligible }) => eligible)).toBe(true);
    expect(prisma.order.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'order_1', buyerId: 'buyer_1' },
        select: expect.objectContaining({
          orderItems: expect.objectContaining({
            select: expect.objectContaining({
              product: expect.objectContaining({
                select: expect.objectContaining({
                  collection: { select: { isSystemGenerated: true } },
                }),
              }),
            }),
          }),
        }),
      }),
    );
  });

  it('rejects ambiguous and empty prompt filters before any query', async () => {
    await expect(service.getReviewPrompts('buyer-fixture', { orderId: '', customOrderId: 'custom' })).rejects.toThrow();
    await expect(service.getReviewPrompts('buyer-fixture', { orderId: '' })).rejects.toThrow();
    expect(prisma.reviewPrompt.findMany).not.toHaveBeenCalled();
  });

  it('asks for no review of the built-in holder for single pieces', async () => {
    prisma.order.findUnique.mockResolvedValue({
      id: 'order_1',
      status: OrderStatus.DELIVERED,
      paymentStatus: PaymentStatus.PAID,
      buyerId: 'buyer_1',
      brandId: 'brand_1',
      brand: { ownerId: 'brand_owner_1' },
      orderItems: [
        {
          id: 'order_item_1',
          productId: 'product_1',
          brandId: 'brand_1',
          product: {
            id: 'product_1',
            brandId: 'brand_1',
            collectionId: 'holder_1',
            collection: { isSystemGenerated: true },
            brand: { ownerId: 'brand_owner_1' },
          },
        },
      ],
    });
    await expect(
      eligibility.createPromptsForCompletedStandardOrder('order_1'),
    ).resolves.toHaveLength(2);
    expect(prisma.reviewPrompt.upsert).not.toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({
          targetType: ReviewTargetType.COLLECTION,
        }),
      }),
    );
  });

  it('completed standard order creates product, collection, and brand prompts', async () => {
    prisma.order.findUnique.mockResolvedValue({
      id: 'order_1',
      status: OrderStatus.DELIVERED,
      paymentStatus: PaymentStatus.PAID,
      buyerId: 'buyer_1',
      brandId: 'brand_1',
      brand: { ownerId: 'brand_owner_1' },
      orderItems: [
        {
          id: 'order_item_1',
          productId: 'product_1',
          brandId: 'brand_1',
          product: {
            id: 'product_1',
            brandId: 'brand_1',
            collectionId: 'collection_1',
            brand: { ownerId: 'brand_owner_1' },
          },
        },
      ],
    });

    const prompts =
      await eligibility.createPromptsForCompletedStandardOrder('order_1');

    expect(prompts).toHaveLength(3);
    expect(prisma.reviewPrompt.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({
          targetType: ReviewTargetType.PRODUCT,
        }),
      }),
    );
    expect(prisma.reviewPrompt.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({
          targetType: ReviewTargetType.COLLECTION,
        }),
      }),
    );
    expect(prisma.reviewPrompt.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({ targetType: ReviewTargetType.BRAND }),
      }),
    );
  });

  it('completed custom design order creates design and brand prompts', async () => {
    prisma.customOrder.findUnique.mockResolvedValue({
      id: 'custom_order_1',
      buyerId: 'buyer_1',
      brandId: 'brand_1',
      sourceType: CustomOrderSourceType.DESIGN,
      sourceId: 'design_1',
      status: CustomOrderStatus.COMPLETED,
      paymentStatus: PaymentStatus.PAID,
      brand: { ownerId: 'brand_owner_1' },
    });

    const prompts =
      await eligibility.createPromptsForCompletedCustomOrder('custom_order_1');

    expect(prompts).toHaveLength(2);
    expect(prisma.reviewPrompt.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({
          targetType: ReviewTargetType.DESIGN,
          designId: 'design_1',
        }),
      }),
    );
    expect(prisma.reviewPrompt.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({ targetType: ReviewTargetType.BRAND }),
      }),
    );
  });

  it('does not create prompts for uncompleted, cancelled, or refunded orders', async () => {
    prisma.order.findUnique.mockResolvedValueOnce({
      id: 'order_1',
      status: OrderStatus.PROCESSING,
      paymentStatus: PaymentStatus.PAID,
      buyerId: 'buyer_1',
      brandId: 'brand_1',
      brand: { ownerId: 'brand_owner_1' },
      orderItems: [],
    });
    await expect(
      eligibility.createPromptsForCompletedStandardOrder('order_1'),
    ).resolves.toEqual([]);

    prisma.order.findUnique.mockResolvedValueOnce({
      id: 'order_2',
      status: OrderStatus.CANCELLED,
      paymentStatus: PaymentStatus.PAID,
      buyerId: 'buyer_1',
      brandId: 'brand_1',
      brand: { ownerId: 'brand_owner_1' },
      orderItems: [],
    });
    await expect(
      eligibility.createPromptsForCompletedStandardOrder('order_2'),
    ).resolves.toEqual([]);

    prisma.customOrder.findUnique.mockResolvedValueOnce({
      id: 'custom_order_1',
      buyerId: 'buyer_1',
      brandId: 'brand_1',
      sourceType: CustomOrderSourceType.PRODUCT,
      sourceId: 'product_1',
      status: CustomOrderStatus.COMPLETED,
      paymentStatus: PaymentStatus.REFUNDED,
      brand: { ownerId: 'brand_owner_1' },
    });
    await expect(
      eligibility.createPromptsForCompletedCustomOrder('custom_order_1'),
    ).resolves.toEqual([]);
  });

  it('submits a verified product review and marks the prompt submitted', async () => {
    prisma.reviewPrompt.findUnique.mockResolvedValue({
      id: 'prompt_1',
      buyerId: 'buyer_1',
      brandId: 'brand_1',
      productId: 'product_1',
      collectionId: null,
      legacyCollectionId: null,
      designId: null,
      orderId: 'order_1',
      orderItemId: 'order_item_1',
      customOrderId: null,
      targetType: ReviewTargetType.PRODUCT,
      status: ReviewPromptStatus.SHOWN,
      expiresAt: null,
    });
    prisma.orderItem.findUnique.mockResolvedValue({
      id: 'order_item_1',
      productId: 'product_1',
      brandId: 'brand_1',
      product: { collectionId: null },
      order: {
        id: 'order_1',
        buyerId: 'buyer_1',
        status: OrderStatus.DELIVERED,
        paymentStatus: PaymentStatus.PAID,
      },
    });
    prisma.brand.findUnique.mockResolvedValue({ ownerId: 'brand_owner_1' });
    prisma.review.findFirst.mockResolvedValue(null);
    prisma.review.create.mockResolvedValue(buildReview());
    prisma.reviewPrompt.update.mockResolvedValue({});

    const result = await service.submitLifecycleReview('buyer_1', {
      promptId: 'prompt_1',
      targetType: ReviewTargetType.PRODUCT,
      rating: 5,
      satisfaction: ReviewSatisfaction.EXCITED,
      reviewText: 'Excellent fit.',
    });

    expect(result.verifiedPurchase).toBe(true);
    expect(prisma.review.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          verifiedPurchase: true,
          targetType: ReviewTargetType.PRODUCT,
          editWindowExpiresAt: expect.any(Date),
        }),
      }),
    );
    expect(prisma.reviewPrompt.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: ReviewPromptStatus.SUBMITTED }),
      }),
    );
  });

  it.each([
    [ReviewTargetType.COLLECTION, true, true, false],
    [ReviewTargetType.COLLECTION, true, false, false],
    [ReviewTargetType.COLLECTION, false, true, true],
    [ReviewTargetType.COLLECTION, false, false, true],
    [ReviewTargetType.PRODUCT, true, true, true],
    [ReviewTargetType.BRAND, true, false, true],
  ] as const)(
    'checks submission target %s, system holder %s, prompt %s',
    async (targetType, systemGenerated, usePrompt, allowed) => {
      const target = {
        brandId: 'brand_1',
        productId: 'product_1',
        collectionId: 'collection_1',
        orderId: 'order_1',
        orderItemId: 'order_item_1',
        targetType,
      };
      prisma.reviewPrompt.findUnique.mockResolvedValue({
        ...target,
        id: 'prompt_1',
        buyerId: 'buyer_1',
        status: ReviewPromptStatus.SHOWN,
        expiresAt: null,
      });
      prisma.orderItem.findUnique.mockResolvedValue({
        id: 'order_item_1',
        productId: 'product_1',
        brandId: 'brand_1',
        product: {
          collectionId: 'collection_1',
          collection: { isSystemGenerated: systemGenerated },
        },
        order: {
          id: 'order_1',
          buyerId: 'buyer_1',
          status: OrderStatus.DELIVERED,
          paymentStatus: PaymentStatus.PAID,
        },
      });
      prisma.brand.findUnique.mockResolvedValue({ ownerId: 'brand_owner_1' });
      prisma.review.findFirst.mockResolvedValue(null);

      const submission = eligibility.assertEligibleForSubmission('buyer_1', {
        ...target,
        ...(usePrompt ? { promptId: 'prompt_1' } : {}),
        rating: 5,
        satisfaction: ReviewSatisfaction.HAPPY,
      });
      if (allowed) {
        await expect(submission).resolves.toMatchObject({ targetType });
      } else {
        await expect(submission).rejects.toBeInstanceOf(BadRequestException);
      }
      expect(prisma.orderItem.findUnique).toHaveBeenCalledWith(
        expect.objectContaining({
          select: expect.objectContaining({
            product: {
              select: {
                collectionId: true,
                collection: { select: { isSystemGenerated: true } },
              },
            },
          }),
        }),
      );
    },
  );

  it('submits a custom design review through verified custom order eligibility', async () => {
    prisma.reviewPrompt.findUnique.mockResolvedValue({
      id: 'prompt_1',
      buyerId: 'buyer_1',
      brandId: 'brand_1',
      productId: null,
      collectionId: null,
      legacyCollectionId: null,
      designId: 'design_1',
      orderId: null,
      orderItemId: null,
      customOrderId: 'custom_order_1',
      targetType: ReviewTargetType.DESIGN,
      status: ReviewPromptStatus.SHOWN,
      expiresAt: null,
    });
    prisma.customOrder.findUnique.mockResolvedValue({
      id: 'custom_order_1',
      buyerId: 'buyer_1',
      brandId: 'brand_1',
      sourceType: CustomOrderSourceType.DESIGN,
      sourceId: 'design_1',
      status: CustomOrderStatus.COMPLETED,
      paymentStatus: PaymentStatus.PAID,
    });
    prisma.brand.findUnique.mockResolvedValue({ ownerId: 'brand_owner_1' });
    prisma.review.findFirst.mockResolvedValue(null);
    prisma.review.create.mockResolvedValue(
      buildReview({
        targetType: ReviewTargetType.DESIGN,
        productId: null,
        designId: 'design_1',
        orderId: null,
        orderItemId: null,
        customOrderId: 'custom_order_1',
      }),
    );

    const result = await service.submitLifecycleReview('buyer_1', {
      promptId: 'prompt_1',
      targetType: ReviewTargetType.DESIGN,
      rating: 4,
      satisfaction: ReviewSatisfaction.HAPPY,
    });

    expect(result.targetType).toBe(ReviewTargetType.DESIGN);
    expect(prisma.review.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          customOrderId: 'custom_order_1',
          designId: 'design_1',
        }),
      }),
    );
  });

  it.each([
    ['direct collection target', false, { targetType: ReviewTargetType.COLLECTION }],
    ['cached collection prompt', true, { targetType: ReviewTargetType.COLLECTION, collectionId: 'foreign_collection' }],
    ['direct foreign collection link', false, { collectionId: 'foreign_collection' }],
    ['cached built-in holder link', true, { collectionId: 'system_holder' }],
    ['direct legacy collection link', false, { legacyCollectionId: 'foreign_legacy' }],
    ['cached legacy collection link', true, { legacyCollectionId: 'foreign_legacy' }],
    ['mixed standard order item', false, { orderItemId: 'unrelated_order_item' }],
    ['mixed standard order', true, { orderId: 'unrelated_order' }],
  ] as const)(
    'rejects %s before creating a verified custom-order review',
    async (_name, usePrompt, extra) => {
      const target = {
        customOrderId: 'custom_order_1',
        productId: 'product_1',
        brandId: 'brand_1',
        targetType: ReviewTargetType.CUSTOM_ORDER,
        ...extra,
      };
      prisma.reviewPrompt.findUnique.mockResolvedValue({
        ...target,
        id: 'prompt_1',
        buyerId: 'buyer_1',
        status: ReviewPromptStatus.SHOWN,
        expiresAt: null,
      });
      prisma.customOrder.findUnique.mockResolvedValue({
        id: 'custom_order_1',
        buyerId: 'buyer_1',
        brandId: 'brand_1',
        sourceType: CustomOrderSourceType.PRODUCT,
        sourceId: 'product_1',
        status: CustomOrderStatus.COMPLETED,
        paymentStatus: PaymentStatus.PAID,
      });
      prisma.brand.findUnique.mockResolvedValue({ ownerId: 'brand_owner_1' });
      prisma.review.findFirst.mockResolvedValue(null);
      await expect(
        service.submitLifecycleReview('buyer_1', {
          ...target,
          ...(usePrompt ? { promptId: 'prompt_1' } : {}),
          rating: 5,
          satisfaction: ReviewSatisfaction.HAPPY,
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(prisma.review.create).not.toHaveBeenCalled();
      expect(prisma.reviewPrompt.update).not.toHaveBeenCalled();
    },
  );

  it.each([
    [ReviewTargetType.CUSTOM_ORDER, CustomOrderSourceType.PRODUCT],
    [ReviewTargetType.PRODUCT, CustomOrderSourceType.PRODUCT],
    [ReviewTargetType.DESIGN, CustomOrderSourceType.DESIGN],
    [ReviewTargetType.BRAND, CustomOrderSourceType.PRODUCT],
  ] as const)(
    'keeps legitimate %s review proof for %s custom orders',
    async (targetType, sourceType) => {
      const sourceId = sourceType === CustomOrderSourceType.DESIGN
        ? 'design_1'
        : 'product_1';
      prisma.customOrder.findUnique.mockResolvedValue({
        id: 'custom_order_1',
        buyerId: 'buyer_1',
        brandId: 'brand_1',
        sourceType,
        sourceId,
        status: CustomOrderStatus.COMPLETED,
        paymentStatus: PaymentStatus.PAID,
      });
      prisma.brand.findUnique.mockResolvedValue({ ownerId: 'brand_owner_1' });
      prisma.review.findFirst.mockResolvedValue(null);
      await expect(
        eligibility.assertEligibleForSubmission('buyer_1', {
          customOrderId: 'custom_order_1',
          brandId: 'brand_1',
          targetType,
          ...(targetType === ReviewTargetType.BRAND
            ? {}
            : sourceType === CustomOrderSourceType.DESIGN
              ? { designId: sourceId }
              : { productId: sourceId }),
          rating: 5,
          satisfaction: ReviewSatisfaction.HAPPY,
        }),
      ).resolves.toMatchObject({ targetType, customOrderId: 'custom_order_1' });
    },
  );

  it.each([
    ['standard direct foreign design', false, { targetType: ReviewTargetType.PRODUCT, designId: 'foreign_design' }],
    ['standard cached foreign design', true, { targetType: ReviewTargetType.BRAND, designId: 'foreign_design' }],
    ['standard direct foreign legacy collection', false, { targetType: ReviewTargetType.PRODUCT, legacyCollectionId: 'foreign_legacy' }],
    ['standard cached foreign legacy collection', true, { targetType: ReviewTargetType.COLLECTION, legacyCollectionId: 'foreign_legacy' }],
    ['standard direct DESIGN target', false, { targetType: ReviewTargetType.DESIGN }],
    ['standard cached CUSTOM_ORDER target', true, { targetType: ReviewTargetType.CUSTOM_ORDER }],
  ] as const)(
    'rejects %s before attaching a verified review to an unrelated target',
    async (_name, usePrompt, extra) => {
      const target = {
        orderId: 'order_1',
        orderItemId: 'order_item_1',
        brandId: 'brand_1',
        productId: 'product_1',
        collectionId: 'actual_collection',
        ...extra,
      };
      prisma.reviewPrompt.findUnique.mockResolvedValue({
        ...target,
        id: 'prompt_1',
        buyerId: 'buyer_1',
        status: ReviewPromptStatus.SHOWN,
        expiresAt: null,
      });
      prisma.orderItem.findUnique.mockResolvedValue({
        id: 'order_item_1',
        productId: 'product_1',
        brandId: 'brand_1',
        product: {
          collectionId: 'actual_collection',
          collection: { isSystemGenerated: false },
        },
        order: {
          id: 'order_1',
          buyerId: 'buyer_1',
          status: OrderStatus.DELIVERED,
          paymentStatus: PaymentStatus.PAID,
        },
      });
      prisma.brand.findUnique.mockResolvedValue({ ownerId: 'brand_owner_1' });
      prisma.review.findFirst.mockResolvedValue(null);
      prisma.review.create.mockResolvedValue(buildReview());
      prisma.reviewPrompt.update.mockResolvedValue({});
      await expect(service.submitLifecycleReview('buyer_1', {
        ...target,
        ...(usePrompt ? { promptId: 'prompt_1' } : {}),
        rating: 5,
        satisfaction: ReviewSatisfaction.HAPPY,
      })).rejects.toBeInstanceOf(BadRequestException);
      expect(prisma.review.create).not.toHaveBeenCalled();
      expect(prisma.reviewPrompt.update).not.toHaveBeenCalled();
    },
  );

  it.each([
    [ReviewTargetType.DESIGN, CustomOrderSourceType.PRODUCT, false],
    [ReviewTargetType.DESIGN, CustomOrderSourceType.PRODUCT, true],
    [ReviewTargetType.PRODUCT, CustomOrderSourceType.DESIGN, false],
    [ReviewTargetType.PRODUCT, CustomOrderSourceType.DESIGN, true],
  ] as const)(
    'rejects %s verified review target for a %s custom order (cached: %s)',
    async (targetType, sourceType, usePrompt) => {
      const target = {
        customOrderId: 'custom_order_1',
        brandId: 'brand_1',
        targetType,
      };
      prisma.reviewPrompt.findUnique.mockResolvedValue({
        ...target,
        id: 'prompt_1',
        buyerId: 'buyer_1',
        status: ReviewPromptStatus.SHOWN,
        expiresAt: null,
      });
      prisma.customOrder.findUnique.mockResolvedValue({
        id: 'custom_order_1',
        buyerId: 'buyer_1',
        brandId: 'brand_1',
        sourceType,
        sourceId: 'actual_source',
        status: CustomOrderStatus.COMPLETED,
        paymentStatus: PaymentStatus.PAID,
      });
      prisma.brand.findUnique.mockResolvedValue({ ownerId: 'brand_owner_1' });
      prisma.review.findFirst.mockResolvedValue(null);
      prisma.review.create.mockResolvedValue(buildReview());
      prisma.reviewPrompt.update.mockResolvedValue({});
      await expect(service.submitLifecycleReview('buyer_1', {
        ...target,
        ...(usePrompt ? { promptId: 'prompt_1' } : {}),
        rating: 5,
        satisfaction: ReviewSatisfaction.HAPPY,
      })).rejects.toBeInstanceOf(BadRequestException);
      expect(prisma.review.create).not.toHaveBeenCalled();
      expect(prisma.reviewPrompt.update).not.toHaveBeenCalled();
    },
  );

  it('blocks duplicate and own-brand submissions', async () => {
    prisma.reviewPrompt.findUnique.mockResolvedValue({
      id: 'prompt_1',
      buyerId: 'buyer_1',
      brandId: 'brand_1',
      productId: 'product_1',
      collectionId: null,
      legacyCollectionId: null,
      designId: null,
      orderId: 'order_1',
      orderItemId: 'order_item_1',
      customOrderId: null,
      targetType: ReviewTargetType.PRODUCT,
      status: ReviewPromptStatus.SHOWN,
      expiresAt: null,
    });
    prisma.orderItem.findUnique.mockResolvedValue({
      id: 'order_item_1',
      productId: 'product_1',
      brandId: 'brand_1',
      product: { collectionId: null },
      order: {
        id: 'order_1',
        buyerId: 'buyer_1',
        status: OrderStatus.DELIVERED,
        paymentStatus: PaymentStatus.PAID,
      },
    });

    prisma.brand.findUnique.mockResolvedValueOnce({ ownerId: 'brand_owner_1' });
    prisma.review.findFirst.mockResolvedValueOnce({ id: 'review_existing' });
    await expect(
      service.submitLifecycleReview('buyer_1', {
        promptId: 'prompt_1',
        targetType: ReviewTargetType.PRODUCT,
        rating: 5,
        satisfaction: ReviewSatisfaction.HAPPY,
      }),
    ).rejects.toBeInstanceOf(ConflictException);

    prisma.brand.findUnique.mockResolvedValueOnce({ ownerId: 'buyer_1' });
    prisma.review.findFirst.mockResolvedValueOnce(null);
    await expect(
      service.submitLifecycleReview('buyer_1', {
        promptId: 'prompt_1',
        targetType: ReviewTargetType.PRODUCT,
        rating: 5,
        satisfaction: ReviewSatisfaction.HAPPY,
      }),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('edits within 24 hours without resetting the original edit window', async () => {
    const originalExpiry = new Date(Date.now() + 60 * 60 * 1000);
    prisma.review.findUnique.mockResolvedValue(
      buildReview({ editWindowExpiresAt: originalExpiry }),
    );
    prisma.review.update.mockResolvedValue(
      buildReview({
        rating: 4,
        editedAt: new Date(),
        editWindowExpiresAt: originalExpiry,
      }),
    );

    await service.updateLifecycleReview('buyer_1', 'review_1', {
      rating: 4,
      satisfaction: ReviewSatisfaction.HAPPY,
    });

    expect(prisma.review.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.not.objectContaining({
          editWindowExpiresAt: expect.anything(),
        }),
      }),
    );
  });

  it('blocks edits after 24 hours but allows owner delete after 24 hours', async () => {
    prisma.review.findUnique.mockResolvedValueOnce(
      buildReview({
        editWindowExpiresAt: new Date(Date.now() - 60 * 1000),
      }),
    );

    await expect(
      service.updateLifecycleReview('buyer_1', 'review_1', {
        rating: 3,
      }),
    ).rejects.toBeInstanceOf(ForbiddenException);

    prisma.review.findUnique.mockResolvedValueOnce(
      buildReview({
        editWindowExpiresAt: new Date(Date.now() - 60 * 1000),
      }),
    );
    prisma.review.update.mockResolvedValue(
      buildReview({ status: ReviewStatus.DELETED }),
    );

    await service.deleteLifecycleReview('buyer_1', 'review_1');

    expect(prisma.review.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: ReviewStatus.DELETED,
          deletedById: 'buyer_1',
        }),
      }),
    );
  });

  it('does not let a brand user delete the buyer review', async () => {
    prisma.review.findUnique.mockResolvedValue(
      buildReview({ reviewerId: 'buyer_1' }),
    );

    await expect(
      service.deleteLifecycleReview('brand_owner_1', 'review_1'),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('excludes deleted and hidden reviews from public lists and aggregates', async () => {
    prisma.product.findFirst.mockResolvedValue({ id: 'product_1' });
    prisma.review.findMany.mockResolvedValue([buildReview()]);
    prisma.review.aggregate.mockResolvedValue({
      _avg: { rating: 5 },
      _count: { rating: 1 },
    });
    prisma.review.groupBy
      .mockResolvedValueOnce([{ rating: 5, _count: { rating: 1 } }])
      .mockResolvedValueOnce([
        {
          satisfaction: ReviewSatisfaction.EXCITED,
          _count: { satisfaction: 1 },
        },
      ]);

    const result = await service.getLifecycleProductReviews('10000000-0000-4000-a000-000000000001', {
      limit: 20,
    });

    expect(result.summary.reviewCount).toBe(1);
    expect(prisma.review.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ status: ReviewStatus.APPROVED }),
      }),
    );
    expect(prisma.review.aggregate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ status: ReviewStatus.APPROVED }),
      }),
    );
  });

  it('rejects inaccessible targets at every actual public review entry point before fetching any review', async () => {
    const lifecycle = new ReviewLifecycleController(service);
    const legacy = new ReviewsController(service);
    const brand = new BrandReviewsController(service);
    // Each canonical DB predicate refuses an unpublished, private, deleted, closed-store or suspended-owner target.
    for (const call of [
      () => lifecycle.getProductReviews('10000000-0000-4000-a000-000000000001', {}),
      () => lifecycle.getCollectionReviews('10000000-0000-4000-a000-000000000002', {}),
      () => lifecycle.getDesignReviews('10000000-0000-4000-a000-000000000003', {}),
      () => lifecycle.getBrandReviews('10000000-0000-4000-a000-000000000004', {}),
      () => lifecycle.getBrandSummary('10000000-0000-4000-a000-000000000004'),
      () => legacy.getProductReviews('10000000-0000-4000-a000-000000000001', {}, {}),
      () => brand.getBrandReviews('10000000-0000-4000-a000-000000000004', {}, {}),
    ]) {
      await expect(call()).rejects.toBeInstanceOf(NotFoundException);
    }
    expect(prisma.collection.findFirst).toHaveBeenCalledWith({
      where: { id: '10000000-0000-4000-a000-000000000003', ...eligibleDesignWhere() }, select: { id: true },
    });
    expect(prisma.storeCollection.findFirst.mock.calls[0][0].where).toMatchObject({
      id: '10000000-0000-4000-a000-000000000002', status: 'PUBLISHED', visibility: 'PUBLIC', deletedAt: null,
      products: { some: { product: { isActive: true, publicationStatus: 'PUBLISHED' } } },
    });
    expect(prisma.review.findMany).not.toHaveBeenCalled();
    expect(prisma.review.aggregate).not.toHaveBeenCalled();
    expect(prisma.review.groupBy).not.toHaveBeenCalled();
    expect(prisma.productReview.findMany).not.toHaveBeenCalled();
    expect(prisma.productReview.aggregate).not.toHaveBeenCalled();
  });

  it('uses a single public-target population for brand lists and summary, strips private custom order reference', async () => {
    prisma.brand.findFirst.mockResolvedValue({ id: '10000000-0000-4000-a000-000000000005', ownerId: '10000000-0000-4000-a000-000000000006' });
    prisma.collection.findMany.mockResolvedValue([{ id: 'design_public' }]);
    prisma.review.findMany.mockResolvedValue([buildReview({
      targetType: ReviewTargetType.BRAND, productId: null, customOrderId: 'private_order',
    })]);
    prisma.review.aggregate.mockResolvedValue({ _avg: { rating: 5 }, _count: { rating: 1 } });
    prisma.review.groupBy.mockResolvedValue([]);
    const controller = new ReviewLifecycleController(service);
    const list = await controller.getBrandReviews('10000000-0000-4000-a000-000000000005', {});
    const summary = await controller.getBrandSummary('10000000-0000-4000-a000-000000000005');
    expect(list.items[0].customOrderId).toBeNull();
    expect(list.items[0].reviewerId).toBeNull();
    const self = await controller.getBrandReviews('10000000-0000-4000-a000-000000000005', {}, { user: { id: 'buyer_1' } });
    const stranger = await controller.getBrandReviews('10000000-0000-4000-a000-000000000005', {}, { user: { id: 'other_buyer' } });
    expect(self.items[0].reviewerId).toBe('buyer_1');
    expect(stranger.items[0].reviewerId).toBeNull();
    expect(summary).toEqual(list.summary);
    const where = prisma.review.findMany.mock.calls[0][0].where;
    expect(where).toMatchObject({
      brandId: '10000000-0000-4000-a000-000000000005', status: ReviewStatus.APPROVED,
      OR: [
        { targetType: ReviewTargetType.BRAND },
        { targetType: { in: [ReviewTargetType.PRODUCT, ReviewTargetType.CUSTOM_ORDER] }, product: { isActive: true, deletedAt: null, publicationStatus: 'PUBLISHED' } },
        { targetType: ReviewTargetType.COLLECTION, collection: { status: 'PUBLISHED', visibility: 'PUBLIC', deletedAt: null } },
        { targetType: ReviewTargetType.DESIGN, designId: { in: ['design_public'] } },
      ],
    });
    expect(prisma.brand.findFirst).toHaveBeenCalledWith({
      where: { ...eligibleBrandWhere(), AND: [{ OR: [{ id: '10000000-0000-4000-a000-000000000005' }, { ownerId: '10000000-0000-4000-a000-000000000005' }] }] },
      select: { id: true, ownerId: true },
    });
    expect(prisma.collection.findMany).toHaveBeenCalledWith({
      where: { ...eligibleDesignWhere(), ownerId: '10000000-0000-4000-a000-000000000006' },
      select: { id: true },
    });
    expect(prisma.review.aggregate).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ brandId: '10000000-0000-4000-a000-000000000005', status: ReviewStatus.APPROVED }) }));
    expect(prisma.review.groupBy).toHaveBeenCalledWith(expect.objectContaining({ where }));
  });

  it('filters legacy brand review list and summary to currently public products', async () => {
    prisma.brand.findFirst.mockResolvedValue({ id: '10000000-0000-4000-a000-000000000005' });
    prisma.productReview.findMany.mockResolvedValue([]);
    prisma.productReview.aggregate.mockResolvedValue({ _avg: { rating: 0 }, _count: { rating: 0 } });
    prisma.productReview.groupBy.mockResolvedValue([]);
    const result = await new BrandReviewsController(service).getBrandReviews('10000000-0000-4000-a000-000000000005', {}, {});
    expect(result.summary.totalReviews).toBe(0);
    const population = prisma.productReview.aggregate.mock.calls[0][0].where;
    const expected = eligibleProductWhere(new Date(0));
    expect(population).toMatchObject({
      brandId: '10000000-0000-4000-a000-000000000005', status: ProductReviewStatus.PUBLISHED,
      product: { ...expected, AND: [
        { OR: [{ publishAt: null }, { publishAt: { lte: expect.any(Date) } }] },
        ...(Array.isArray(expected.AND) ? expected.AND.slice(1) : []),
      ] },
    });
    expect(prisma.productReview.findMany.mock.calls[0][0].where.AND[0]).toEqual(population);
    expect(prisma.productReview.groupBy.mock.calls[0][0].where).toEqual(population);
  });

  it('validates rating 1-5 and required satisfaction', async () => {
    const invalid = plainToInstance(CreateReviewDto, {
      targetType: ReviewTargetType.PRODUCT,
      orderItemId: '550e8400-e29b-41d4-a716-446655440000',
      rating: 6,
    });

    const errors = await validate(invalid);

    expect(errors.some((error) => error.property === 'rating')).toBe(true);
    expect(errors.some((error) => error.property === 'satisfaction')).toBe(
      true,
    );
  });

  it('skips prompts and does not expose public displays when the flag is off', async () => {
    prisma.reviewPrompt.findUnique.mockResolvedValue({
      id: 'prompt_1',
      buyerId: 'buyer_1',
      status: ReviewPromptStatus.SHOWN,
    });
    prisma.reviewPrompt.update.mockResolvedValue({
      id: 'prompt_1',
      status: ReviewPromptStatus.SKIPPED,
    });

    await service.skipReviewPrompt('buyer_1', 'prompt_1');
    expect(prisma.reviewPrompt.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: ReviewPromptStatus.SKIPPED }),
      }),
    );

    featureFlags.isEnabled.mockImplementation(async (key: string) => {
      if (key === REVIEW_FEATURE_FLAGS.PUBLIC_DESIGN) return false;
      return true;
    });

    await expect(
      service.getLifecycleDesignReviews('design_1', { limit: 20 }),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('lists lifecycle reviews for admin moderation with filters and reviewer context', async () => {
    prisma.review.findMany.mockResolvedValue([
      {
        ...buildReview({
          status: ReviewStatus.FLAGGED,
          rating: 2,
          hiddenReason: 'Reported language',
        }),
        reviewer: {
          id: 'buyer_1',
          email: 'buyer@example.test',
          username: 'buyer_one',
          userProfile: {
            firstName: 'Ada',
            lastName: 'Buyer',
            profileImage: null,
          },
        },
        deletedBy: null,
        brand: {
          id: 'brand_1',
          name: 'Review Brand',
          logo: null,
        },
        product: {
          id: 'product_1',
          name: 'Reviewed Product',
          slug: 'reviewed-product',
          thumbnail: null,
        },
        orderItem: null,
        customOrder: null,
      },
    ]);

    const result = await service.adminGetLifecycleReviews({
      status: ReviewStatus.FLAGGED,
      targetType: ReviewTargetType.PRODUCT,
      rating: 2,
      brandId: 'brand_1',
    });

    expect(featureFlags.isEnabled).toHaveBeenCalledWith(
      REVIEW_FEATURE_FLAGS.ADMIN_MODERATION,
    );
    expect(prisma.review.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          status: ReviewStatus.FLAGGED,
          targetType: ReviewTargetType.PRODUCT,
          rating: 2,
          brandId: 'brand_1',
        }),
      }),
    );
    expect(result.items[0].reviewer.displayName).toBe('Ada Buyer');
    expect(result.items[0].brand.name).toBe('Review Brand');
    expect(result.items[0].target.name).toBe('Reviewed Product');
    expect(result.items[0].canDelete).toBe(false);
  });

  it('returns lifecycle review detail for admin moderation', async () => {
    prisma.review.findUnique.mockResolvedValue({
      ...buildReview({ status: ReviewStatus.PENDING_MODERATION }),
      reviewer: {
        id: 'buyer_1',
        email: 'buyer@example.test',
        username: 'buyer_one',
        userProfile: null,
      },
      deletedBy: null,
      brand: {
        id: 'brand_1',
        name: 'Review Brand',
        logo: null,
      },
      product: null,
      orderItem: {
        id: 'order_item_1',
        nameAtPurchase: 'Order Item Product',
        thumbnailAtPurchase: null,
      },
      customOrder: null,
    });

    const result = await service.adminGetLifecycleReview('review_1');

    expect(prisma.review.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'review_1' } }),
    );
    expect(result.status).toBe(ReviewStatus.PENDING_MODERATION);
    expect(result.target.name).toBe('Order Item Product');
  });

  it('lists only the authenticated buyer lifecycle reviews by default', async () => {
    prisma.review.findMany.mockResolvedValue([buildContextReview()]);

    const result = await service.getMyLifecycleReviews('buyer_1', {});

    expect(prisma.review.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          AND: expect.arrayContaining([
            { reviewerId: 'buyer_1' },
            { status: { not: ReviewStatus.DELETED } },
          ]),
        }),
      }),
    );
    expect(result.items[0].reviewer.displayName).toBe('Ada Buyer');
    expect(result.items[0].target.name).toBe('Reviewed Product');
    expect(result.items[0].canDelete).toBe(true);
  });

  it('lists brand-owned lifecycle reviews with summary and target breakdown', async () => {
    prisma.brand.findUnique.mockResolvedValue({ id: 'brand_1' });
    prisma.review.findMany
      .mockResolvedValueOnce([buildContextReview()])
      .mockResolvedValueOnce([
        {
          targetType: ReviewTargetType.PRODUCT,
          productId: 'product_1',
          collectionId: null,
          legacyCollectionId: null,
          designId: null,
          customOrderId: null,
          brandId: 'brand_1',
          rating: 5,
          product: { id: 'product_1', name: 'Reviewed Product' },
          collection: null,
          legacyCollection: null,
          customOrder: null,
          brand: { id: 'brand_1', name: 'Review Brand' },
        },
      ]);
    prisma.review.aggregate.mockResolvedValue({
      _avg: { rating: 5 },
      _count: { rating: 1 },
    });
    prisma.review.groupBy
      .mockResolvedValueOnce([{ rating: 5, _count: { rating: 1 } }])
      .mockResolvedValueOnce([
        { satisfaction: ReviewSatisfaction.EXCITED, _count: { _all: 1 } },
      ])
      .mockResolvedValueOnce([
        { status: ReviewStatus.APPROVED, _count: { _all: 1 } },
      ])
      .mockResolvedValueOnce([
        { targetType: ReviewTargetType.PRODUCT, _count: { _all: 1 } },
      ]);

    const result = await service.getBrandLifecycleDashboard('brand_owner_1', {
      targetType: ReviewTargetType.PRODUCT,
    });

    expect(prisma.brand.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { ownerId: 'brand_owner_1' } }),
    );
    expect(prisma.review.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          brandId: 'brand_1',
          targetType: ReviewTargetType.PRODUCT,
          status: { not: ReviewStatus.DELETED },
        }),
      }),
    );
    expect(result.summary.reviewCount).toBe(1);
    expect(result.breakdown.targets[0]).toMatchObject({
      targetType: ReviewTargetType.PRODUCT,
      targetId: 'product_1',
      name: 'Reviewed Product',
      reviewCount: 1,
    });
  });

  it('records product review reports and increments the moderation counter', async () => {
    prisma.productReview.findUnique.mockResolvedValue({
      id: 'product_review_1',
      userId: 'buyer_1',
      productId: 'product_1',
      brandId: 'brand_1',
      status: ProductReviewStatus.PUBLISHED,
    });

    await service.reportReview('buyer_2', 'product_review_1', {
      reason: ProductReviewReportReason.SPAM,
      details: '  suspicious repeated review  ',
    });

    expect(prisma.productReviewReport.create).toHaveBeenCalledWith({
      data: {
        reviewId: 'product_review_1',
        reporterId: 'buyer_2',
        brandId: null,
        reason: ProductReviewReportReason.SPAM,
        details: 'suspicious repeated review',
      },
    });
    expect(prisma.productReview.update).toHaveBeenCalledWith({
      where: { id: 'product_review_1' },
      data: { reportCount: { increment: 1 } },
    });
  });

  it('lets a brand report only its own lifecycle reviews without delete power', async () => {
    prisma.brand.findUnique.mockResolvedValue({ id: 'brand_1' });
    const original = buildContextReview();
    prisma.review.findUnique
      .mockResolvedValueOnce(original)
      .mockResolvedValueOnce(buildContextReview({
        status: ReviewStatus.FLAGGED,
        hiddenReason: 'Brand report: OFF_TOPIC',
      }));
    prisma.review.updateMany.mockResolvedValue({ count: 1 });

    const result = await service.reportLifecycleReviewForBrand(
      'brand_owner_1',
      'review_1',
      { reason: 'OFF_TOPIC' as any },
    );

    expect(prisma.review.updateMany).toHaveBeenCalledWith({
      where: { id: 'review_1', brandId: 'brand_1', status: ReviewStatus.APPROVED, hiddenReason: null, updatedAt: original.updatedAt },
      data: { status: ReviewStatus.FLAGGED, hiddenReason: 'Brand report: OFF_TOPIC' },
    });
    expect(prisma.review.update).not.toHaveBeenCalled();
    expect(result.status).toBe(ReviewStatus.FLAGGED);

    prisma.review.findUnique.mockResolvedValue(
      buildContextReview({ brandId: 'brand_other' }),
    );
    await expect(
      service.reportLifecycleReviewForBrand('brand_owner_1', 'review_1', {
        reason: 'SPAM' as any,
      }),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('returns an already reported review without another write', async () => {
    prisma.brand.findUnique.mockResolvedValue({ id: 'brand_1' });
    const reported = buildContextReview({ status: ReviewStatus.FLAGGED, hiddenReason: 'Brand report: OFF_TOPIC' });
    prisma.review.findUnique.mockResolvedValue(reported);
    const result = await service.reportLifecycleReviewForBrand('brand_owner_1', 'review_1', { reason: 'SPAM' as any });
    expect(result).toMatchObject({ status: ReviewStatus.FLAGGED, hiddenReason: 'Brand report: OFF_TOPIC' });
    expect(prisma.review.updateMany).not.toHaveBeenCalled();
  });

  it('keeps the winning reason when concurrent reports read the same prior review', async () => {
    prisma.brand.findUnique.mockResolvedValue({ id: 'brand_1' });
    const original = buildContextReview();
    let stored = original;
    let firstReads = 0;
    let releaseReads!: () => void;
    const bothRead = new Promise<void>(resolve => { releaseReads = resolve; });
    prisma.review.findUnique.mockImplementation(async () => {
      if (++firstReads <= 2) {
        if (firstReads === 2) releaseReads();
        await bothRead;
        return original;
      }
      return stored;
    });
    prisma.review.updateMany.mockImplementation(async ({ where, data }: any) => {
      if (stored.status !== where.status || stored.hiddenReason !== where.hiddenReason) return { count: 0 };
      stored = { ...stored, ...data };
      return { count: 1 };
    });
    const results = await Promise.all([
      service.reportLifecycleReviewForBrand('brand_owner_1', 'review_1', { reason: 'OFF_TOPIC' as any }),
      service.reportLifecycleReviewForBrand('brand_owner_1', 'review_1', { reason: 'SPAM' as any }),
    ]);
    expect(prisma.review.updateMany).toHaveBeenCalledTimes(2);
    expect(results[0].hiddenReason).toEqual(results[1].hiddenReason);
    expect(results[0].hiddenReason).toEqual(stored.hiddenReason);
    expect(results.every(result => result.status === ReviewStatus.FLAGGED)).toBe(true);
  });

  it('does not overwrite intervening admin moderation', async () => {
    prisma.brand.findUnique.mockResolvedValue({ id: 'brand_1' });
    prisma.review.findUnique
      .mockResolvedValueOnce(buildContextReview())
      .mockResolvedValueOnce(buildContextReview({ status: ReviewStatus.HIDDEN, hiddenReason: 'Admin moderation' }));
    prisma.review.updateMany.mockResolvedValue({ count: 0 });
    await expect(service.reportLifecycleReviewForBrand('brand_owner_1', 'review_1', { reason: 'SPAM' as any }))
      .rejects.toThrow('Review changed. Refresh before reporting again.');
    expect(prisma.review.updateMany).toHaveBeenCalledTimes(1);
    expect(prisma.review.update).not.toHaveBeenCalled();
  });

  it('requires the separate admin moderation flag for queue, detail and analytics', async () => {
    featureFlags.isEnabled.mockImplementation(async (key: string) => key === REVIEW_FEATURE_FLAGS.CAPTURE);
    await expect(service.adminGetLifecycleReviews({})).rejects.toThrow('REVIEW_FEATURE_DISABLED');
    await expect(service.adminGetReviewAnalytics()).rejects.toThrow('REVIEW_FEATURE_DISABLED');
    await expect(service.adminGetLifecycleReview('review_1')).rejects.toThrow('REVIEW_FEATURE_DISABLED');
    expect(prisma.review.findMany).not.toHaveBeenCalled();
    expect(prisma.review.aggregate).not.toHaveBeenCalled();
  });

  it('returns admin review analytics structure', async () => {
    prisma.review.count.mockResolvedValue(8);
    prisma.review.aggregate.mockResolvedValue({
      _avg: { rating: 4.25 },
      _count: { rating: 7 },
    });
    prisma.review.groupBy
      .mockResolvedValueOnce([
        { status: ReviewStatus.APPROVED, _count: { _all: 5 } },
        { status: ReviewStatus.FLAGGED, _count: { _all: 1 } },
        { status: ReviewStatus.DELETED, _count: { _all: 1 } },
      ])
      .mockResolvedValueOnce([
        { targetType: ReviewTargetType.PRODUCT, _count: { _all: 6 } },
      ])
      .mockResolvedValueOnce([
        { satisfaction: ReviewSatisfaction.HAPPY, _count: { _all: 4 } },
      ])
      .mockResolvedValueOnce([
        {
          brandId: 'brand_1',
          _count: { _all: 6 },
          _avg: { rating: 4.5 },
        },
      ])
      .mockResolvedValueOnce([
        {
          productId: 'product_1',
          _count: { _all: 4 },
          _avg: { rating: 5 },
        },
      ]);
    prisma.review.findMany.mockResolvedValue([
      { createdAt: new Date('2026-05-18T10:00:00.000Z') },
    ]);
    prisma.brand.findMany.mockResolvedValue([
      { id: 'brand_1', name: 'Review Brand' },
    ]);
    prisma.product.findMany.mockResolvedValue([
      { id: 'product_1', name: 'Reviewed Product' },
    ]);

    const result = await service.adminGetReviewAnalytics();

    expect(result.totalReviews).toBe(8);
    expect(result.flaggedCount).toBe(1);
    expect(result.deletedCount).toBe(1);
    expect(result.targetTypeCounts.PRODUCT).toBe(6);
    expect(result.topReviewedBrands[0].name).toBe('Review Brand');
    expect(result.reviewsCreatedOverTime['2026-05-18']).toBe(1);
  });
});
