import {
  BrandVerificationStatus,
  CollectionStatus,
  CustomOrderCheckoutStatus,
  CustomOrderSourceType,
  CustomOrderStatus,
  PaymentStatus,
} from '@prisma/client';
import { BRAND_ORDER_VERIFICATION_MESSAGE } from 'src/brand-verification/verification-truth.util';
import { BagEligibilityService } from './bag-eligibility.service';
import { BagReadinessPresenter } from './bag-readiness.presenter';
import { BagValidationService } from './bag-validation.service';
import { FittingFreshnessPolicy } from './fitting-freshness.policy';

describe('BagEligibilityService', () => {
  const prisma = {
    $queryRaw: jest.fn(),
    product: { findFirst: jest.fn() },
    customOrderConfiguration: {
      findFirst: jest.fn(),
      findMany: jest.fn(),
    },
    cartItem: { findFirst: jest.fn() },
    userSizeFitProfile: { findUnique: jest.fn() },
    orderItem: { findFirst: jest.fn() },
    customOrder: {
      findFirst: jest.fn(),
      findMany: jest.fn(),
    },
    customOrderCheckoutSession: { findMany: jest.fn() },
    collection: { findFirst: jest.fn() },
    storeCollection: { findFirst: jest.fn() },
    brand: { findUnique: jest.fn() },
    user: { findUnique: jest.fn() },
    design: { findFirst: jest.fn() },
  } as any;

  const service = new BagEligibilityService(
    prisma,
    new FittingFreshnessPolicy(),
    new BagValidationService(),
    new BagReadinessPresenter(),
  );

  const baseProduct = {
    id: 'product_1',
    name: 'Dress',
    deletedAt: null,
    archivedAt: null,
    publicationStatus: CollectionStatus.PUBLISHED,
    isActive: true,
    standardCheckoutEnabled: true,
    customOrderEnabled: false,
    totalStock: 5,
    trackInventory: true,
    allowBackorders: false,
    sizes: [],
    colors: [],
    collections: [],
    variants: [],
    brand: {
      ownerId: 'brand_owner',
      isStoreOpen: true,
      verificationStatus: BrandVerificationStatus.APPROVED,
    },
  };

  const activeConfig = {
    id: 'config_1',
    sourceType: CustomOrderSourceType.PRODUCT,
    sourceId: 'product_1',
    requiredMeasurementKeys: ['WAIST'],
    requiredFreeformPointIds: [],
  };

  beforeEach(() => {
    jest.clearAllMocks();
    prisma.product.findFirst.mockResolvedValue(baseProduct);
    prisma.customOrderConfiguration.findFirst.mockResolvedValue(null);
    prisma.customOrderConfiguration.findMany.mockResolvedValue([]);
    prisma.cartItem.findFirst.mockResolvedValue(null);
    prisma.userSizeFitProfile.findUnique.mockResolvedValue(null);
    prisma.orderItem.findFirst.mockResolvedValue(null);
    prisma.customOrder.findFirst.mockResolvedValue(null);
    prisma.customOrder.findMany.mockResolvedValue([]);
    prisma.customOrderCheckoutSession.findMany.mockResolvedValue([]);
    prisma.$queryRaw.mockResolvedValue([
      {
        productId: 'product_1',
        cartItem: null,
        customConfiguration: null,
        previousStandardOrder: null,
        previousCustomOrder: null,
        checkoutSessions: [],
        customOrders: [],
      },
    ]);
    prisma.storeCollection.findFirst.mockResolvedValue(null);
    prisma.user.findUnique.mockResolvedValue({ type: 'REGULAR' });
  });

  const disabledCustomPolicy = { shippingRules: { customOrderSettings: { customOrdersEnabled: false } } };
  const disabledCustomBrand = { ...baseProduct.brand, policy: disabledCustomPolicy };
  const publicDesign = {
    id: 'design_1', ownerId: 'brand_owner', domain: 'DESIGN',
    status: CollectionStatus.PUBLISHED, visibility: 'PUBLIC', customOrderEnabled: true, deletedAt: null,
  };
  function designConfig() {
    return { ...activeConfig, id: 'design_config_1', sourceType: CustomOrderSourceType.DESIGN, sourceId: 'design_1',
      requiredFreeformPointIds: ['synthetic-private-point'] };
  }
  function mockDesign(row: any = publicDesign, brand: any = baseProduct.brand) {
    prisma.collection.findFirst.mockResolvedValue(row);
    prisma.brand.findUnique.mockResolvedValue(brand);
    prisma.customOrderConfiguration.findFirst.mockResolvedValue(designConfig());
  }
  it.each([{ status: CollectionStatus.DRAFT }, { status: CollectionStatus.IN_REVIEW }, { visibility: 'PRIVATE' }, { domain: 'STORE' }])(
    'does not disclose configuration metadata for an unavailable design to a nonowner (%s)', async patch => {
      mockDesign({ ...publicDesign, ...patch });
      const result = await service.getSourceBagStatus('DESIGN', 'design_1', 'buyer_1') as any;
      expect(result).toMatchObject({ canBag: false, stockState: 'UNAVAILABLE', custom: { configurationId: null, requiredMeasurementKeys: [], requiredFreeformPointIds: [] }, ui: { defaultAction: 'DISABLED' } });
      expect(prisma.customOrderConfiguration.findFirst).not.toHaveBeenCalled();
      expect(prisma.userSizeFitProfile.findUnique).not.toHaveBeenCalled();
      prisma.collection.findFirst.mockResolvedValue(null);
      expect(result).toEqual(await service.getSourceBagStatus('DESIGN', 'design_1', 'buyer_1'));
    });
  it('gives guests the same generic unavailable result for private and missing design IDs', async () => {
    mockDesign({ ...publicDesign, visibility: 'PRIVATE' });
    const result = await service.getSourceBagStatus('DESIGN', 'design_1');
    prisma.collection.findFirst.mockResolvedValue(null);
    expect(result).toEqual(await service.getSourceBagStatus('DESIGN', 'design_1'));
    expect(prisma.customOrderConfiguration.findFirst).not.toHaveBeenCalled();
  });
  it('preserves owner access for their own private design but blocks ordering', async () => {
    mockDesign({ ...publicDesign, visibility: 'PRIVATE', status: CollectionStatus.DRAFT });
    const result = await service.getSourceBagStatus('DESIGN', 'design_1', 'brand_owner') as any;
    expect(result).toMatchObject({ canBag: false, userState: { isOwner: true }, custom: { configurationId: 'design_config_1' } });
  });
  it.each([
    { policy: disabledCustomPolicy },
    { isStoreOpen: false },
    { verificationStatus: BrandVerificationStatus.NOT_SUBMITTED },
  ])('does not advertise a custom configuration for a currently unavailable public design (%s)', async patch => {
    mockDesign(publicDesign, { ...baseProduct.brand, ...patch });
    const result = await service.getSourceBagStatus('DESIGN', 'design_1', 'buyer_1') as any;
    expect(result).toMatchObject({ canBag: false, custom: { configurationId: null, requiredMeasurementKeys: [], requiredFreeformPointIds: [] }, ui: { defaultAction: 'DISABLED' } });
  });
  it('keeps intentional custom design fitting branches for eligible buyers', async () => {
    mockDesign();
    const missing = await service.getSourceBagStatus('DESIGN', 'design_1', 'buyer_1') as any;
    expect(missing).toMatchObject({ canBag: true, custom: { configurationId: 'design_config_1' }, ui: { defaultAction: 'OPEN_FITTINGS' } });
    prisma.userSizeFitProfile.findUnique.mockResolvedValue({ measurements: { WAIST: 32 }, lastUpdatedAt: new Date(), requireUpdateEveryDays: 14 });
    const complete = await service.getSourceBagStatus('DESIGN', 'design_1', 'buyer_1') as any;
    expect(complete).toMatchObject({ canBag: true, custom: { configurationId: 'design_config_1' }, ui: { defaultAction: 'OPEN_CUSTOM_FLOW' } });
  });
  it('explicitly disabled Store custom orders do not disable existing in-stock standard product readiness', async () => {
    prisma.product.findFirst.mockResolvedValue({ ...baseProduct, brand: disabledCustomBrand, customOrderEnabled: true });
    prisma.customOrderConfiguration.findFirst.mockResolvedValue(activeConfig);
    const result = await service.getProductBagStatus('product_1', 'buyer_1');
    expect(result).toMatchObject({ canBag: true, bagMode: 'STANDARD', standard: { enabled: true, stock: 5 }, custom: { available: false, configurationId: null, requiredMeasurementKeys: [] }, ui: { defaultAction: 'ADD_STANDARD' } });
  });
  it('preserves independent standard RTW-plus fitting requirements while Store custom orders are disabled', async () => {
    prisma.product.findFirst.mockResolvedValue({ ...baseProduct, brand: disabledCustomBrand, customOrderEnabled: true, sizingMode: 'RTW_PLUS_FITTINGS', customMeasurementKeys: ['CHEST'] });
    prisma.customOrderConfiguration.findFirst.mockResolvedValue(activeConfig);
    const result = await service.getProductBagStatus('product_1', 'buyer_1');
    expect(result).toMatchObject({ canBag: true, standard: { enabled: true }, custom: { available: false, configurationId: null, requiredMeasurementKeys: ['CHEST'], missingMeasurementKeys: ['CHEST'] }, ui: { defaultAction: 'OPEN_FITTINGS' } });
  });
  it('blocks custom-only public stock-zero readiness when Store custom orders are disabled, and retains public stock values', async () => {
    prisma.product.findFirst.mockResolvedValue({ ...baseProduct, brand: disabledCustomBrand, customOrderEnabled: true, totalStock: 0, colors: ['Blue'] });
    prisma.customOrderConfiguration.findFirst.mockResolvedValue(activeConfig);
    const result = await service.getProductBagStatus('product_1', 'buyer_1');
    expect(result).toMatchObject({ canBag: false, standard: { colors: ['Blue'], stock: 0 }, custom: { configurationId: null, requiredMeasurementKeys: [] }, ui: { defaultAction: 'DISABLED' } });
  });
  it.each([
    { publicationStatus: CollectionStatus.DRAFT },
    { publicationStatus: CollectionStatus.IN_REVIEW },
    { archivedAt: new Date() },
    { isActive: false },
    { publishAt: new Date(Date.now() + 60_000) },
  ])('does not disclose a truly hidden product status to a nonowner (%s)', async patch => {
    prisma.product.findFirst.mockResolvedValue({ ...baseProduct, ...patch, customOrderEnabled: true, sizes: ['private-size'], totalStock: 7 });
    prisma.customOrderConfiguration.findFirst.mockResolvedValue(activeConfig);
    await expect(service.getProductBagStatus('product_1', 'buyer_1')).rejects.toThrow('Product not found');
    expect(prisma.customOrderConfiguration.findFirst).not.toHaveBeenCalled();
    expect(prisma.userSizeFitProfile.findUnique).not.toHaveBeenCalled();
    prisma.product.findFirst.mockResolvedValue(null);
    await expect(service.getProductBagStatus('product_1','buyer_1')).rejects.toThrow('Product not found');
  });
  it('does not disclose an unpublished product to a guest', async () => {
    prisma.product.findFirst.mockResolvedValue({ ...baseProduct, publicationStatus: CollectionStatus.DRAFT });
    await expect(service.getProductBagStatus('product_1')).rejects.toThrow('Product not found');
    expect(prisma.customOrderConfiguration.findFirst).not.toHaveBeenCalled();
  });
  it('preserves the requesting buyer’s own duplicate classification under a disabled Store custom capability', async () => {
    mockDesign(publicDesign, disabledCustomBrand);
    prisma.customOrderConfiguration.findMany.mockResolvedValue([{ id: 'design_config_1' }]);
    prisma.customOrder.findMany.mockResolvedValue([{ id: 'own-order', status: CustomOrderStatus.IN_PRODUCTION, paymentStatus: PaymentStatus.PAID }]);
    const result = await service.getSourceBagStatus('DESIGN', 'design_1', 'buyer_1') as any;
    expect(result).toMatchObject({ canBag: false, custom: { configurationId: null, requiredMeasurementKeys: [] }, duplicateState: { paidActive: true } });
    expect(result.duplicateState.classifications).toContain('PAID_ACTIVE');
  });
  it('preserves owner access and existing public closed-store metadata without enabling purchases', async () => {
    prisma.product.findFirst.mockResolvedValue({ ...baseProduct, publicationStatus: CollectionStatus.DRAFT, customOrderEnabled: true, sizes: ['S'] });
    prisma.customOrderConfiguration.findFirst.mockResolvedValue(activeConfig);
    const own = await service.getProductBagStatus('product_1', 'brand_owner');
    expect(own).toMatchObject({ canBag: false, userState: { isOwner: true }, standard: { sizes: ['S'] }, custom: { configurationId: 'config_1' } });
    prisma.product.findFirst.mockResolvedValue({ ...baseProduct, brand: { ...baseProduct.brand, isStoreOpen: false }, sizes: ['M'], customOrderEnabled: true });
    const publicClosed = await service.getProductBagStatus('product_1', 'buyer_1');
    expect(publicClosed).toMatchObject({ canBag: false, standard: { sizes: ['M'], stock: 5 }, custom: { configurationId: null, requiredMeasurementKeys: [] } });
  });

  it('returns ADD_STANDARD for an in-stock product with no options', async () => {
    const result = await service.getProductBagStatus('product_1', 'buyer_1');

    expect(result.canBag).toBe(true);
    expect(result.bagMode).toBe('STANDARD');
    expect(result.ui.defaultAction).toBe('ADD_STANDARD');
    expect(result.standard.enabled).toBe(true);
    expect(result.custom.freshnessState).toBe('NOT_REQUIRED');
  });

  it('blocks bagging when the brand has not completed store verification', async () => {
    prisma.product.findFirst.mockResolvedValue({
      ...baseProduct,
      brand: {
        ...baseProduct.brand,
        verificationStatus: BrandVerificationStatus.NOT_SUBMITTED,
      },
    });

    const result = await service.getProductBagStatus('product_1', 'buyer_1');

    expect(result.canBag).toBe(false);
    expect(result.standard.enabled).toBe(false);
    expect(result.ui.defaultAction).toBe('DISABLED');
    expect(result.ui.disabledReason).toBe(BRAND_ORDER_VERIFICATION_MESSAGE);
  });

  it('opens fittings for standard RTW-plus products with only the missing required points', async () => {
    prisma.product.findFirst.mockResolvedValue({
      ...baseProduct,
      sizingMode: 'RTW_PLUS_FITTINGS',
      customMeasurementKeys: ['WAIST', 'CHEST'],
    });
    prisma.userSizeFitProfile.findUnique.mockResolvedValue({
      measurements: { WAIST: 32 },
      lastUpdatedAt: new Date(),
      updatedAt: new Date(),
      requireUpdateEveryDays: 14,
    });

    const result = await service.getProductBagStatus('product_1', 'buyer_1');

    expect(result.ui.defaultAction).toBe('OPEN_FITTINGS');
    expect(result.custom.requiredMeasurementKeys).toEqual(['WAIST', 'CHEST']);
    expect(result.custom.missingMeasurementKeys).toEqual(['CHEST']);
  });

  it('auto-bags standard RTW-plus products when required measurements are fresh', async () => {
    prisma.product.findFirst.mockResolvedValue({
      ...baseProduct,
      sizingMode: 'RTW_PLUS_FITTINGS',
      customMeasurementKeys: ['WAIST'],
    });
    prisma.userSizeFitProfile.findUnique.mockResolvedValue({
      measurements: { WAIST: 32 },
      lastUpdatedAt: new Date(),
      updatedAt: new Date(),
      requireUpdateEveryDays: 14,
    });

    const result = await service.getProductBagStatus('product_1', 'buyer_1');

    expect(result.ui.defaultAction).toBe('ADD_STANDARD');
    expect(result.custom.freshnessState).toBe('FRESH');
    expect(result.custom.missingMeasurementKeys).toEqual([]);
  });

  it('returns OPEN_SELECTOR when product requires size', async () => {
    prisma.product.findFirst.mockResolvedValue({
      ...baseProduct,
      sizes: ['S', 'M'],
    });

    const result = await service.getProductBagStatus('product_1', 'buyer_1');

    expect(result.standard.requiresSize).toBe(true);
    expect(result.ui.defaultAction).toBe('OPEN_SELECTOR');
  });

  it('returns OPEN_SELECTOR when product requires color', async () => {
    prisma.product.findFirst.mockResolvedValue({
      ...baseProduct,
      colors: ['Black'],
    });

    const result = await service.getProductBagStatus('product_1', 'buyer_1');

    expect(result.standard.requiresColor).toBe(true);
    expect(result.ui.defaultAction).toBe('OPEN_SELECTOR');
  });

  it('returns OPEN_CUSTOM_FLOW for out-of-stock custom product with fresh fittings', async () => {
    prisma.product.findFirst.mockResolvedValue({
      ...baseProduct,
      totalStock: 0,
      customOrderEnabled: true,
    });
    prisma.customOrderConfiguration.findFirst.mockResolvedValue(activeConfig);
    prisma.customOrderConfiguration.findMany.mockResolvedValue([
      { id: 'config_1' },
    ]);
    prisma.userSizeFitProfile.findUnique.mockResolvedValue({
      measurements: { WAIST: 32 },
      lastUpdatedAt: new Date(),
      updatedAt: new Date(),
      requireUpdateEveryDays: 14,
    });

    const result = await service.getProductBagStatus('product_1', 'buyer_1');

    expect(result.bagMode).toBe('CUSTOM');
    expect(result.stockState).toBe('CUSTOM_ONLY');
    expect(result.ui.defaultAction).toBe('OPEN_CUSTOM_FLOW');
  });

  it('returns OPEN_FITTINGS for custom product with missing fittings', async () => {
    prisma.product.findFirst.mockResolvedValue({
      ...baseProduct,
      totalStock: 0,
      customOrderEnabled: true,
    });
    prisma.customOrderConfiguration.findFirst.mockResolvedValue(activeConfig);
    prisma.customOrderConfiguration.findMany.mockResolvedValue([
      { id: 'config_1' },
    ]);

    const result = await service.getProductBagStatus('product_1', 'buyer_1');

    expect(result.custom.fittingState).toBe('MISSING');
    expect(result.ui.defaultAction).toBe('OPEN_FITTINGS');
  });

  it('returns CONFIRM_STALE_FITTINGS for custom product with stale fittings', async () => {
    const updatedAt = new Date(Date.now() - 20 * 24 * 60 * 60 * 1000);
    prisma.product.findFirst.mockResolvedValue({
      ...baseProduct,
      totalStock: 0,
      customOrderEnabled: true,
    });
    prisma.customOrderConfiguration.findFirst.mockResolvedValue(activeConfig);
    prisma.customOrderConfiguration.findMany.mockResolvedValue([
      { id: 'config_1' },
    ]);
    prisma.userSizeFitProfile.findUnique.mockResolvedValue({
      measurements: { WAIST: 32 },
      lastUpdatedAt: updatedAt,
      updatedAt,
      requireUpdateEveryDays: 14,
    });

    const result = await service.getProductBagStatus('product_1', 'buyer_1');

    expect(result.custom.freshnessState).toBe('STALE');
    expect(result.custom.requiresStaleConfirmation).toBe(true);
    expect(result.ui.defaultAction).toBe('CONFIRM_STALE_FITTINGS');
  });

  it('prevents owner from bagging own product', async () => {
    const result = await service.getProductBagStatus(
      'product_1',
      'brand_owner',
    );

    expect(result.canBag).toBe(false);
    expect(result.userState.isOwner).toBe(true);
    expect(result.ui.defaultAction).toBe('DISABLED');
  });

  it('prevents brand accounts from bagging any product', async () => {
    prisma.user.findUnique.mockResolvedValue({ type: 'BRAND' });

    const result = await service.getProductBagStatus(
      'product_1',
      'brand_buyer',
    );

    expect(result.canBag).toBe(false);
    expect(result.ui.defaultAction).toBe('DISABLED');
    expect(result.ui.disabledReason).toMatch(/Brand accounts cannot bag/i);
  });

  it('returns auth-aware state for unauthenticated users', async () => {
    const result = await service.getProductBagStatus('product_1');

    expect(result.userState.authenticated).toBe(false);
    expect(result.canBag).toBe(true);
    expect(result.ui.defaultAction).toBe('ADD_STANDARD');
  });

  it('marks existing standard cart item as currently bagged', async () => {
    prisma.cartItem.findFirst.mockResolvedValue({
      id: 'cart_1',
      selectedSize: null,
      selectedColor: null,
      quantity: 1,
    });

    const result = await service.getProductBagStatus('product_1', 'buyer_1');

    expect(result.standard.inBag).toBe(true);
    expect(result.ui.heartbeatState).toBe('currently_bagged');
  });

  it('marks existing custom bag line as currently bagged and duplicate in bag', async () => {
    prisma.product.findFirst.mockResolvedValue({
      ...baseProduct,
      totalStock: 0,
      customOrderEnabled: true,
    });
    prisma.customOrderConfiguration.findFirst.mockResolvedValue(activeConfig);
    prisma.customOrderConfiguration.findMany.mockResolvedValue([
      { id: 'config_1' },
    ]);
    prisma.customOrderCheckoutSession.findMany.mockResolvedValue([
      {
        id: 'session_1',
        checkoutIntentId: 'intent_1',
        customOrderId: null,
        status: CustomOrderCheckoutStatus.SUBMITTED,
        lastAttemptStatus: null,
      },
    ]);

    const result = await service.getProductBagStatus('product_1', 'buyer_1');

    expect(result.custom.alreadyBagged).toBe(true);
    expect(result.duplicateState.inBag).toBe(true);
    expect(result.duplicateState.reason).toBe('CUSTOM_ORDER_DUPLICATE_IN_BAG');
    expect(result.ui.heartbeatState).toBe('currently_bagged');
  });

  it('classifies paid active custom duplicate', async () => {
    prisma.product.findFirst.mockResolvedValue({
      ...baseProduct,
      totalStock: 0,
      customOrderEnabled: true,
    });
    prisma.customOrderConfiguration.findFirst.mockResolvedValue(activeConfig);
    prisma.customOrderConfiguration.findMany.mockResolvedValue([
      { id: 'config_1' },
    ]);
    prisma.customOrder.findMany.mockResolvedValue([
      {
        id: 'order_1',
        status: CustomOrderStatus.IN_PRODUCTION,
        paymentStatus: PaymentStatus.PAID,
      },
    ]);

    const result = await service.getProductBagStatus('product_1', 'buyer_1');

    expect(result.duplicateState.paidActive).toBe(true);
    expect(result.duplicateState.reason).toBe(
      'CUSTOM_ORDER_PAID_ACTIVE_DUPLICATE',
    );
  });

  it('supports source-aware design custom readiness with duplicate classification parity', async () => {
    prisma.collection.findFirst.mockResolvedValue({
      id: 'design_1',
      ownerId: 'brand_owner',
      domain: 'DESIGN',
      status: 'PUBLISHED',
      visibility: 'PUBLIC',
      customOrderEnabled: true,
    });
    prisma.brand.findUnique.mockResolvedValue({
      isStoreOpen: true,
      verificationStatus: BrandVerificationStatus.APPROVED,
    });
    prisma.customOrderConfiguration.findFirst.mockResolvedValue({
      ...activeConfig,
      id: 'design_config_1',
      sourceType: CustomOrderSourceType.DESIGN,
      sourceId: 'design_1',
    });
    prisma.customOrderConfiguration.findMany.mockResolvedValue([
      { id: 'design_config_1' },
    ]);
    prisma.customOrder.findMany.mockResolvedValue([
      {
        id: 'order_1',
        status: CustomOrderStatus.IN_PRODUCTION,
        paymentStatus: PaymentStatus.PAID,
      },
    ]);
    prisma.userSizeFitProfile.findUnique.mockResolvedValue({
      measurements: { WAIST: 32 },
      lastUpdatedAt: new Date(),
      updatedAt: new Date(),
      requireUpdateEveryDays: 14,
    });

    const result = (await service.getSourceBagStatus(
      'DESIGN',
      'design_1',
      'buyer_1',
    )) as any;

    expect(result.sourceType).toBe('DESIGN');
    expect(result.bagMode).toBe('CUSTOM');
    expect(result.custom.configurationId).toBe('design_config_1');
    expect(result.duplicateState.classifications).toContain('PAID_ACTIVE');
    expect(result.duplicateState.reason).toBe(
      'CUSTOM_ORDER_PAID_ACTIVE_DUPLICATE',
    );
  });

  it('returns collection readiness with product-level statuses', async () => {
    prisma.storeCollection.findFirst.mockResolvedValue({
      id: 'collection_1',
      ownerId: 'brand_owner',
      title: 'Capsule',
      description: 'Collection products',
      status: 'PUBLISHED',
      visibility: 'PUBLIC',
      isAvailableInStore: true,
      deletedAt: null,
      minPrice: null,
      maxPrice: null,
      owner: {
        brand: {
          id: 'brand_1',
          name: 'Brand',
          ownerId: 'brand_owner',
          currency: 'NGN',
          isStoreOpen: true,
          verificationStatus: BrandVerificationStatus.APPROVED,
        },
      },
      products: [
        {
          product: {
            ...baseProduct,
            id: 'product_1',
            price: 12500,
            currency: 'NGN',
            thumbnail: 'https://example.test/product.jpg',
            images: ['https://example.test/product.jpg'],
            brand: {
              id: 'brand_1',
              name: 'Brand',
              ownerId: 'brand_owner',
              currency: 'NGN',
              isStoreOpen: true,
              verificationStatus: BrandVerificationStatus.APPROVED,
            },
          },
        },
      ],
    });

    const result = await service.getSourceBagStatus(
      'COLLECTION',
      'collection_1',
      'buyer_1',
    );

    expect(result.sourceType).toBe('COLLECTION');
    expect((result as any).summary.canBagAll).toBe(true);
    expect((result as any).summary.eligibleCount).toBe(1);
    expect((result as any).products[0]).toMatchObject({
      productId: 'product_1',
      defaultAction: 'ADD_STANDARD',
      canBag: true,
    });
  });
  const collectionWith = (products: any[]) => ({
    id: 'collection_1',
    ownerId: 'brand_owner',
    title: 'Capsule',
    status: 'PUBLISHED',
    visibility: 'PUBLIC',
    isAvailableInStore: true,
    deletedAt: null,
    owner: {
      brand: {
        id: 'brand_1',
        name: 'Brand',
        ownerId: 'brand_owner',
        currency: 'NGN',
        isStoreOpen: true,
        verificationStatus: BrandVerificationStatus.APPROVED,
      },
    },
    products: products.map((product) => ({ product })),
  });
  it('applies the same Store custom-order disable to the existing batched collection readiness without extra config queries', async () => {
    prisma.storeCollection.findFirst.mockResolvedValue(collectionWith([{ ...baseProduct, customOrderEnabled: true, brand: disabledCustomBrand, totalStock: 0, price: 200, currency: 'NGN' }]));
    prisma.$queryRaw.mockResolvedValue([{ productId: 'product_1', cartItem: null, customConfiguration: activeConfig, previousStandardOrder: null, previousCustomOrder: null, checkoutSessions: [], customOrders: [] }]);
    const result = await service.getCollectionBagStatus('collection_1', 'buyer_1');
    expect(result.products).toHaveLength(1);
    expect(result.products[0]).toMatchObject({ canBag: false, defaultAction: 'DISABLED', price: 200, sourceStatus: { standard: { stock: 0 }, custom: { configurationId: null, requiredMeasurementKeys: [] } } });
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
    expect(prisma.customOrderConfiguration.findFirst).not.toHaveBeenCalled();
  });
  it('does not emit truly hidden linked products in a public collection status', async () => {
    prisma.storeCollection.findFirst.mockResolvedValue(collectionWith([{ ...baseProduct, publicationStatus: CollectionStatus.DRAFT, price: 200, currency: 'NGN' }]));
    const result = await service.getCollectionBagStatus('collection_1', 'buyer_1');
    expect(result.products).toEqual([]);
    expect(prisma.$queryRaw).not.toHaveBeenCalled();
  });
  it('reads readiness once for a fifty-product collection and preserves buyer-specific blockers', async () => {
    const products = Array.from({ length: 50 }, (_, index) => ({
      ...baseProduct,
      id: `product_${index}`,
      price: 100,
      currency: 'NGN',
    }));
    prisma.storeCollection.findFirst.mockResolvedValue(
      collectionWith(products),
    );
    prisma.$queryRaw.mockResolvedValue(
      products.map((product, index) => ({
        productId: product.id,
        cartItem:
          index === 0
            ? {
                id: 'cart_1',
                quantity: 1,
                selectedSize: null,
                selectedColor: null,
              }
            : null,
        customConfiguration: null,
        previousStandardOrder: null,
        previousCustomOrder: null,
        checkoutSessions: [],
        customOrders: [],
      })),
    );
    const result = await service.getCollectionBagStatus(
      'collection_1',
      'buyer_1',
    );
    expect(result.products).toHaveLength(50);
    expect(result.products[0].defaultAction).toBe('ALREADY_IN_BAG');
    expect(result.products[1].defaultAction).toBe('ADD_STANDARD');
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
    expect(prisma.user.findUnique).toHaveBeenCalledTimes(1);
    expect(prisma.userSizeFitProfile.findUnique).toHaveBeenCalledTimes(1);
    expect(prisma.cartItem.findFirst).not.toHaveBeenCalled();
    expect(prisma.customOrderConfiguration.findFirst).not.toHaveBeenCalled();
    expect(prisma.customOrderCheckoutSession.findMany).not.toHaveBeenCalled();
  });
  it('skips the joined projection for an empty guest collection', async () => {
    prisma.storeCollection.findFirst.mockResolvedValue(collectionWith([]));
    const result = await service.getCollectionBagStatus('collection_1');
    expect(result.products).toEqual([]);
    expect(prisma.$queryRaw).not.toHaveBeenCalled();
    expect(prisma.user.findUnique).not.toHaveBeenCalled();
    expect(prisma.userSizeFitProfile.findUnique).not.toHaveBeenCalled();
  });
  it('rejects another owners private collection before reading buyer readiness', async () => {
    prisma.storeCollection.findFirst.mockResolvedValue({
      ...collectionWith([baseProduct]),
      visibility: 'PRIVATE',
    });
    await expect(
      service.getCollectionBagStatus('collection_1', 'buyer_1'),
    ).rejects.toThrow('Collection not found');
    expect(prisma.$queryRaw).not.toHaveBeenCalled();
  });
});
