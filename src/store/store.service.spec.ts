import { BadRequestException } from '@nestjs/common';
import { CollectionStatus } from '@prisma/client';
import { BRAND_PERMISSIONS } from 'src/brands/permissions/brand-permissions';
import { createCipheriv, createHash, randomBytes } from 'crypto';
import { StoreService } from './store.service';
import { StorePaymentAccountSynchronizer } from './store-payment-account-sync';
import { ConflictException } from '@nestjs/common';

const OWNER_IN_GOOD_STANDING = {
  OR: [
    { status: 'ACTIVE' },
    {
      status: 'SUSPENDED',
      adminSuspendedReason: { startsWith: 'Automatic security suspension' },
    },
  ],
};


describe('StoreService', () => {
  const originalStorePaymentAccountSecret =
    process.env.STORE_PAYMENT_ACCOUNT_SECRET;
  const originalVerificationDraftSecret = process.env.VERIFICATION_DRAFT_SECRET;

  const prisma = {
    brand: { findUnique: jest.fn() },
    user: { findUnique: jest.fn() },
    storePolicy: { findUnique: jest.fn() },
    storePaymentAccount: {
      findUnique: jest.fn(),
      upsert: jest.fn(),
    },
  } as any;

  const service = new StoreService(prisma, {} as any, {} as any, {} as any);

  const createProductValidationService = (
    validationPrisma: any,
    categoriesService: any,
  ) =>
    new StoreService(
      validationPrisma,
      {} as any,
      {} as any,
      {} as any,
      undefined,
      undefined,
      undefined,
      categoriesService,
    );

  const paystackSecretEnvKeys = [
    'PAYSTACK_SECRET_KEY',
    'PAYSTACK_SECRET',
    'PAYSTACK_SECRET_API',
    'PAYSTACK_TEST_SECRET_API',
    'PAYSTACK_DEPLOYMENT', 'PAYSTACK_MERCHANT_ID',
  ];
  const originalPaystackSecrets = paystackSecretEnvKeys.map(
    (key) => process.env[key],
  );

  function configureSandbox() {
    process.env.PAYSTACK_DEPLOYMENT = 'test';
    process.env.PAYSTACK_MERCHANT_ID = 'fixture';
    process.env.PAYSTACK_SECRET_KEY = 'sk_test_' + 'a'.repeat(40);
  }

  function allowTestBank() {
    configureSandbox();
  }

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.STORE_PAYMENT_ACCOUNT_SECRET = 'store-secret';
    process.env.VERIFICATION_DRAFT_SECRET = 'legacy-store-secret';
    for (const key of paystackSecretEnvKeys) {
      delete process.env[key];
    }
  });

  afterEach(() => {
    process.env.STORE_PAYMENT_ACCOUNT_SECRET =
      originalStorePaymentAccountSecret;
    process.env.VERIFICATION_DRAFT_SECRET = originalVerificationDraftSecret;
    paystackSecretEnvKeys.forEach((key, index) => {
      const original = originalPaystackSecrets[index];
      if (original === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = original;
      }
    });
  });

  it('coalesces supported bank list fetches while the first request is in flight', async () => {
    const callPaystackSpy = jest.spyOn(service as any, 'callPaystack');
    let resolveBanks: (value: any) => void = () => undefined;
    callPaystackSpy.mockReturnValue(
      new Promise((resolve) => {
        resolveBanks = resolve;
      }),
    );

    const first = service.listSupportedPaymentBanks();
    const second = service.listSupportedPaymentBanks();
    resolveBanks([
      {
        id: 1,
        code: '058',
        name: 'Bank A',
        active: true,
        currency: 'NGN',
        type: 'nuban',
      },
      {
        id: 2,
        code: '011',
        name: 'Bank B',
        active: true,
        currency: 'NGN',
        type: 'nuban',
      },
    ]);

    const [firstBanks, secondBanks] = await Promise.all([first, second]);

    expect(callPaystackSpy).toHaveBeenCalledTimes(1);
    expect(firstBanks).toEqual(secondBanks);
    expect(firstBanks).toHaveLength(2);
  });

  it('always offers the synthetic 001 test bank on a sandbox with a test key', async () => {
    allowTestBank();
    jest.spyOn(service as any, 'callPaystack').mockResolvedValue([
      {
        id: 1,
        code: '058',
        name: 'Bank A',
        active: true,
        currency: 'NGN',
        type: 'nuban',
      },
    ]);

    const banks = await service.listSupportedPaymentBanks();

    expect(banks.some((bank: any) => bank.code === '001')).toBe(true);
  });

  it('does not offer the 001 test bank when a Paystack live key is configured', async () => {
    process.env.PAYSTACK_SECRET_KEY = 'sk_live_example';
    jest.spyOn(service as any, 'callPaystack').mockResolvedValue([
      {
        id: 1,
        code: '058',
        name: 'Bank A',
        active: true,
        currency: 'NGN',
        type: 'nuban',
      },
    ]);

    const banks = await service.listSupportedPaymentBanks();

    expect(banks.some((bank: any) => bank.code === '001')).toBe(false);
  });

  it('bypasses provider sync for the 001 test bank on any sandbox with a test key', () => {
    allowTestBank();
    const originalAppEnv = process.env.APP_ENV;
    process.env.APP_ENV = 'production';

    try {
      expect(
        (service as any).shouldBypassPaystackSyncForDevTestAccount('001'),
      ).toBe(true);
      expect(
        (service as any).shouldBypassPaystackSyncForDevTestAccount('058'),
      ).toBe(false);
    } finally {
      if (originalAppEnv === undefined) {
        delete process.env.APP_ENV;
      } else {
        process.env.APP_ENV = originalAppEnv;
      }
    }
  });

  it('never bypasses provider sync for the 001 bank under a live key in production', () => {
    process.env.PAYSTACK_SECRET_KEY = 'sk_live_example';
    const originalAppEnv = process.env.APP_ENV;
    process.env.APP_ENV = 'production';

    try {
      expect(
        (service as any).shouldBypassPaystackSyncForDevTestAccount('001'),
      ).toBe(false);
    } finally {
      if (originalAppEnv === undefined) {
        delete process.env.APP_ENV;
      } else {
        process.env.APP_ENV = originalAppEnv;
      }
    }
  });

  it('requires STORE_PAYMENT_ACCOUNT_SECRET for new payout-account encryption', () => {
    delete process.env.STORE_PAYMENT_ACCOUNT_SECRET;

    expect(() =>
      (service as any).encryptStorePaymentValue('1234567890'),
    ).toThrow(BadRequestException);
  });

  it('decrypts legacy payout-account values created with the fallback secret', () => {
    const iv = randomBytes(12);
    const legacyKey = createHash('sha256')
      .update(String(process.env.VERIFICATION_DRAFT_SECRET ?? '').trim())
      .digest();
    const cipher = createCipheriv('aes-256-gcm', legacyKey, iv);
    const encrypted = Buffer.concat([
      cipher.update('1234567890', 'utf8'),
      cipher.final(),
    ]);
    const tag = cipher.getAuthTag();
    const payload = `${iv.toString('base64')}.${tag.toString('base64')}.${encrypted.toString('base64')}`;

    expect((service as any).decryptStorePaymentValue(payload)).toBe(
      '1234567890',
    );
  });

  it('rejects shortened payout-account authentication tags and appended ciphertext components', () => {
    const payload = (service as any).encryptStorePaymentValue('0123456789');
    const parts = payload.split('.');
    parts[1] = Buffer.from(parts[1], 'base64').subarray(0, 12).toString('base64');
    expect((service as any).decryptStorePaymentValue(parts.join('.'))).toBeNull();
    expect((service as any).decryptStorePaymentValue(`${payload}.extra`)).toBeNull();
  });

  it('requires server-resolved product measurements for RTW-plus cart items', () => {
    expect(() =>
      (service as any).resolveCartItemSizing(
        {
          name: 'Custom dress',
          sizingMode: 'RTW_PLUS_FITTINGS',
          customMeasurementKeys: ['WAIST', 'CHEST'],
        },
        {
          requiredMeasurementKeys: ['WAIST'],
          sizeFitProfile: {
            measurements: { WAIST: 32 },
            lastUpdatedAt: new Date(),
            updatedAt: new Date(),
            requireUpdateEveryDays: 14,
          },
        },
        'Custom dress',
      ),
    ).toThrow(BadRequestException);
  });

  it('stores only required measurement snapshot values on RTW-plus cart items', () => {
    const result = (service as any).resolveCartItemSizing(
      {
        name: 'Custom dress',
        sizingMode: 'RTW_PLUS_FITTINGS',
        customMeasurementKeys: ['WAIST'],
      },
      {
        sizeFitData: { measurements: { WAIST: 1, CHEST: 2 } },
        sizeFitProfile: {
          measurements: { WAIST: 32, CHEST: 40 },
          lastUpdatedAt: new Date(),
          updatedAt: new Date(),
          requireUpdateEveryDays: 14,
        },
      },
      'Custom dress',
    );

    expect(result.requiredMeasurementKeys).toEqual(['WAIST']);
    expect(Object.keys(result.sizeFitData.measurements)).toEqual(['WAIST']);
    expect(result.sizeFitData.measurementSnapshot).toMatchObject({
      requiredMeasurementKeys: ['WAIST'],
      freshnessState: 'FRESH',
      measurementOverrideAccepted: false,
    });
  });

  it('requires and records stale measurement override for RTW-plus cart items', () => {
    const product = {
      name: 'Custom dress',
      sizingMode: 'RTW_PLUS_FITTINGS',
      customMeasurementKeys: ['WAIST'],
    };
    const staleProfile = {
      measurements: { WAIST: 32 },
      lastUpdatedAt: new Date('2026-04-01T00:00:00.000Z'),
      updatedAt: new Date('2026-04-01T00:00:00.000Z'),
      requireUpdateEveryDays: 14,
    };

    expect(() =>
      (service as any).resolveCartItemSizing(
        product,
        { sizeFitProfile: staleProfile },
        'Custom dress',
      ),
    ).toThrow(BadRequestException);

    const result = (service as any).resolveCartItemSizing(
      product,
      {
        sizeFitProfile: staleProfile,
        measurementOverrideAccepted: true,
      },
      'Custom dress',
    );

    expect(result.sizeFitData.measurementSnapshot).toMatchObject({
      freshnessState: 'VERY_STALE',
      measurementOverrideAccepted: true,
    });
    expect(result.sizeFitData.measurementSnapshot.overrideAcceptedAt).toEqual(
      expect.any(String),
    );
  });

  it('rejects active product publish validation without structured filters', async () => {
    const validationPrisma = {
      entityFilter: {
        findMany: jest.fn().mockResolvedValue([]),
      },
    };
    const categoriesService = {
      validateEntityFilterValues: jest.fn().mockResolvedValue([]),
    };
    const validationService = createProductValidationService(
      validationPrisma,
      categoriesService,
    );

    await expect(
      (validationService as any).assertProductStructuredFiltersForPublish(
        'product-1',
      ),
    ).rejects.toThrow('Add at least one style detail.');
  });

  it('accepts valid structured filters for active product publish validation', async () => {
    const validationPrisma = {};
    const categoriesService = {
      validateEntityFilterValues: jest.fn().mockResolvedValue(['filter-style']),
    };
    const validationService = createProductValidationService(
      validationPrisma,
      categoriesService,
    );

    await expect(
      (validationService as any).assertProductStructuredFiltersForPublish(
        null,
        ['filter-style'],
      ),
    ).resolves.toEqual(['filter-style']);
    expect(categoriesService.validateEntityFilterValues).toHaveBeenCalledWith(
      'PRODUCT',
      ['filter-style'],
    );
  });

  it('leaves the current account intact when the durable synchronizer reports an uncertain update', async () => {
    configureSandbox();
    const originalIdentity = process.env.STORE_PAYOUT_IDENTITY_SECRET;
    process.env.STORE_PAYOUT_IDENTITY_SECRET = randomBytes(32).toString('base64');
    const syncSpy = jest.spyOn(StorePaymentAccountSynchronizer.prototype, 'synchronize')
      .mockRejectedValue(new ConflictException({ code: 'PAYOUT_ACCOUNT_SYNC_PENDING', message: 'Still being checked' }));
    try {
      jest.spyOn(service as any, 'resolveBrandByIdOrOwner').mockResolvedValue({ id: 'brand_1', ownerId: 'owner_1' });
      jest.spyOn(service as any, 'listSupportedPaymentBanks').mockResolvedValue([{ id: 1, code: '058', name: 'Bank A', currency: 'NGN' }]);
      prisma.brand.findUnique.mockResolvedValue({ id: 'brand_1', name: 'Brand One' });
      prisma.user.findUnique.mockResolvedValue({ id: 'owner_1', email: 'fixture@example.invalid', isEmailVerified: true });
      prisma.storePaymentAccount.findUnique.mockResolvedValue({ id: 'account_1', brandId: 'brand_1', status: 'ACTIVE',
        paystackMerchantId: 'fixture', paystackEnvironment: 'test', bankCode: '058', accountNumberEncrypted: (service as any).encryptStorePaymentValue('1234567890'),
        updatedAt: new Date('2026-03-01T00:00:00Z'), transferRecipientCode: 'RCP_OLD', subaccountCode: 'ACCT_OLD', bankClaimFingerprint: 'fixture' });
      await expect(service.updateStorePaymentAccount('owner_1', { bankCode: '058', accountNumber: '1234567890' }))
        .rejects.toMatchObject({ status: 409 });
      expect(prisma.storePaymentAccount.upsert).not.toHaveBeenCalled();
      expect(syncSpy).toHaveBeenCalledWith(expect.objectContaining({ brandId: 'brand_1', actorId: 'owner_1',
        bankCode: '058', accountNumber: '1234567890', previous: expect.objectContaining({ recipientCode: 'RCP_OLD' }) }), expect.any(Function));
    } finally {
      syncSpy.mockRestore();
      if (originalIdentity === undefined) delete process.env.STORE_PAYOUT_IDENTITY_SECRET;
      else process.env.STORE_PAYOUT_IDENTITY_SECRET = originalIdentity;
    }
  });

  it('reports brand profile completeness separately from store setup completeness', async () => {
    prisma.brand.findUnique.mockResolvedValue({
      id: 'brand_1',
      name: 'Brand One',
      description: 'A valid store description for setup.',
      tags: ['fashion'],
      logo: null,
      banner: null,
      isStoreOpen: false,
      tagline: null,
      contactEmail: null,
      socialInstagram: null,
      socialTwitter: null,
      socialTiktok: null,
      socialWebsite: null,
      responseTimeSla: null,
    });
    prisma.user.findUnique.mockResolvedValue({
      id: 'owner_1',
      isEmailVerified: true,
      brandDescription: 'Short bio',
      brandTags: [],
      brandCountry: null,
      brandState: null,
    });
    prisma.storePolicy.findUnique.mockResolvedValue({ responseTimeSla: '24h' });
    prisma.storePaymentAccount.findUnique.mockResolvedValue(null);

    const status = await service.getStoreStatus('owner_1');

    expect(status.isEmailVerified).toBe(true);
    expect(status.isProfileComplete).toBe(false);
    expect(status.profileMissingFields).toEqual(['location']);
    expect(status.isSetupComplete).toBe(false);
  });

  it('resolves store status through an active staff brand membership', async () => {
    const brandAccess = {
      getPrimaryBrandContext: jest.fn().mockResolvedValue({
        activeBrandId: 'brand_1',
        memberships: [],
      }),
    };
    const statusPrisma = {
      brand: {
        findUnique: jest
          .fn()
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce({
            id: 'brand_1',
            isStoreOpen: true,
            ownerId: 'owner_1',
          })
          .mockResolvedValueOnce({
            id: 'brand_1',
            name: 'Brand One',
            description: 'A valid store description for setup.',
            tagline: null,
            logo: null,
            banner: null,
            tags: ['fashion'],
            country: 'Nigeria',
            state: 'Lagos',
            city: 'Lagos',
            contactEmail: 'owner@example.com',
            socialInstagram: null,
            socialFacebook: null,
            socialTwitter: null,
            socialTiktok: null,
            socialWebsite: null,
            responseTimeSla: null,
            isStoreOpen: true,
            ownerId: 'owner_1',
          }),
      },
      user: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'owner_1',
          isEmailVerified: true,
          brandDescription: 'A valid store description for setup.',
          brandTags: ['fashion'],
          brandCountry: 'Nigeria',
          brandState: 'Lagos',
        }),
      },
      storePolicy: {
        findUnique: jest.fn().mockResolvedValue({ responseTimeSla: '24h' }),
      },
      storePaymentAccount: { findUnique: jest.fn().mockResolvedValue(null) },
    } as any;
    const statusService = new StoreService(
      statusPrisma,
      {} as any,
      {} as any,
      {} as any,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      brandAccess as any,
    );

    const status = await statusService.getStoreStatus('staff_1');

    expect(status.brandId).toBe('brand_1');
    expect(brandAccess.getPrimaryBrandContext).toHaveBeenCalledWith('staff_1');
    expect(statusPrisma.user.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'owner_1' } }),
    );
  });

  it('requires payouts.read for staff-facing store payout reads', async () => {
    const brandPermissionService = {
      assertPermission: jest.fn().mockResolvedValue(undefined),
    };
    const payoutReadService = new StoreService(
      { brand: { findUnique: jest.fn() } } as any,
      {} as any,
      {} as any,
      {} as any,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      brandPermissionService as any,
    );
    jest
      .spyOn(payoutReadService as any, 'resolveBrandByIdOrOwner')
      .mockResolvedValue({
        id: 'brand_1',
        isStoreOpen: true,
        ownerId: 'owner_1',
      });

    await expect(
      (payoutReadService as any).resolveBrandForPayoutRead('staff_1'),
    ).resolves.toEqual({
      id: 'brand_1',
      isStoreOpen: true,
      ownerId: 'owner_1',
    });
    expect(brandPermissionService.assertPermission).toHaveBeenCalledWith(
      'staff_1',
      'brand_1',
      BRAND_PERMISSIONS.PAYOUTS_READ,
    );
  });

  it('resolves catalog brand from an active brand membership', async () => {
    const brandAccess = {
      getPrimaryBrandContext: jest.fn().mockResolvedValue({
        activeBrandId: 'brand_1',
        memberships: [],
      }),
      assertCanManageCatalog: jest.fn().mockResolvedValue(undefined),
    };
    const catalogPrisma = {
      brand: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'brand_1',
          ownerId: 'owner_1',
          currency: 'NGN',
        }),
      },
    } as any;
    const catalogService = new StoreService(
      catalogPrisma,
      {} as any,
      {} as any,
      {} as any,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      brandAccess as any,
    );

    await expect(
      (catalogService as any).resolveCatalogBrandForActor('staff_1'),
    ).resolves.toEqual({
      id: 'brand_1',
      ownerId: 'owner_1',
      currency: 'NGN',
    });
    expect(brandAccess.assertCanManageCatalog).toHaveBeenCalledWith(
      'staff_1',
      'brand_1',
      'catalog.write',
    );
  });

  it('allows an active catalog manager to manage an existing product', async () => {
    const brandAccess = {
      assertCanManageCatalog: jest.fn().mockResolvedValue(undefined),
    };
    const catalogPrisma = {
      product: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'product_1',
          brandId: 'brand_1',
          brand: { id: 'brand_1', ownerId: 'owner_1' },
        }),
      },
    } as any;
    const catalogService = new StoreService(
      catalogPrisma,
      {} as any,
      {} as any,
      {} as any,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      brandAccess as any,
    );

    await expect(
      (catalogService as any).assertBrandOwnsProduct(
        'catalog_manager_1',
        'product_1',
      ),
    ).resolves.toEqual({
      id: 'product_1',
      brandId: 'brand_1',
      brand: { id: 'brand_1', ownerId: 'owner_1' },
    });
    expect(brandAccess.assertCanManageCatalog).toHaveBeenCalledWith(
      'catalog_manager_1',
      'brand_1',
      'catalog.write',
    );
  });

  it('requires catalog.delete for product media deletion', async () => {
    const brandAccess = {
      assertCanManageCatalog: jest.fn().mockResolvedValue(undefined),
    };
    const catalogPrisma = {
      product: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'product_1',
          brandId: 'brand_1',
          brand: { id: 'brand_1', ownerId: 'owner_1' },
          images: ['https://cdn.example.com/image.jpg'],
          thumbnail: 'https://cdn.example.com/image.jpg',
        }),
        update: jest.fn().mockResolvedValue({}),
      },
      fileUpload: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'media_1',
          s3Url: 'https://cdn.example.com/image.jpg',
          userId: 'catalog_manager_1',
        }),
      },
    } as any;
    catalogPrisma.$transaction = jest.fn(async (work) => work(catalogPrisma));
    catalogPrisma.$queryRaw = jest.fn(async (query) =>
      /AS "inUse"/.test(query.text)
        ? [{ id: 'media_1', inUse: true, idle: true }]
        : [{ id: 'source' }],
    );
    catalogPrisma.product.findUniqueOrThrow = jest.fn().mockResolvedValue({
      images: ['https://cdn.example.com/image.jpg'],
      thumbnail: 'https://cdn.example.com/image.jpg',
      publicationStatus: 'DRAFT',
    });
    catalogPrisma.productMedia = {
      findFirst: jest.fn().mockResolvedValue(null),
      deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
    };
    const uploadService = {
      deleteFileIfUnused: jest.fn().mockResolvedValue(false),
    };
    const catalogService = new StoreService(
      catalogPrisma,
      {} as any,
      uploadService as any,
      {} as any,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      brandAccess as any,
    );

    await expect(
      catalogService.deleteProductMedia(
        'catalog_manager_1',
        'product_1',
        'media_1',
      ),
    ).resolves.toEqual({ success: true });
    expect(uploadService.deleteFileIfUnused).not.toHaveBeenCalled();
    expect(catalogPrisma.$transaction).toHaveBeenCalledTimes(1);
    expect(catalogPrisma.productMedia.deleteMany).toHaveBeenCalledWith({
      where: { productId: 'product_1', fileUploadId: 'media_1' },
    });
    expect(brandAccess.assertCanManageCatalog).toHaveBeenCalledWith(
      'catalog_manager_1',
      'brand_1',
      'catalog.delete',
    );
  });

  it('rejects catalog brand resolution when the actor has no active brand', async () => {
    const brandAccess = {
      getPrimaryBrandContext: jest.fn().mockResolvedValue({
        activeBrandId: null,
        memberships: [],
      }),
      assertCanManageCatalog: jest.fn(),
    };
    const catalogService = new StoreService(
      { brand: { findUnique: jest.fn() } } as any,
      {} as any,
      {} as any,
      {} as any,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      brandAccess as any,
    );

    await expect(
      (catalogService as any).resolveCatalogBrandForActor('regular_1'),
    ).rejects.toThrow('active brand membership');
  });

  it.each(['brand-1', 'owner-1'])('restricts public storefront products to the canonical public published products for %s', async (requestedId) => {
    const productFindMany = jest.fn().mockResolvedValue([]);
    const productCount = jest.fn().mockResolvedValue(0);
    const storefrontService = new StoreService(
      {
        brand: {
          findUnique: jest.fn().mockImplementation(async ({ where }) =>
            where.id === 'brand-1' || where.ownerId === 'owner-1'
              ? { id: 'brand-1', ownerId: 'owner-1', isStoreOpen: true }
              : null,
          ),
        },
        product: {
          findMany: productFindMany,
          count: productCount,
        },
      } as any,
      {} as any,
      {} as any,
      {} as any,
    );

    const result = await storefrontService.getBrandProducts(requestedId);
    expect(result.catalogScope).toEqual({ brandId: 'brand-1', ownerId: 'owner-1' });
    expect(result.items).toEqual([]);
    await expect(storefrontService.getBrandProducts('unrelated-brand')).rejects.toThrow('Store not found');
    expect(productFindMany).toHaveBeenCalledTimes(1);

    const publicWhere = productFindMany.mock.calls[0][0].where;
    expect(publicWhere.brandId).toBe('brand-1');
    expect(publicWhere.AND).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          publicationStatus: CollectionStatus.PUBLISHED,
          brand: { isStoreOpen: true, owner: OWNER_IN_GOOD_STANDING },
          price: { gt: 0 },
        }),
      ]),
    );
    expect(productCount).toHaveBeenCalledWith({ where: publicWhere });
  });
});

describe('published product media', () => {
  const file = { originalname: 'photo.jpg' } as Express.Multer.File;

  it('preserves current media and does not upload an addition to a published product', async () => {
    const uploadFile = jest.fn();
    const service = Object.assign(Object.create(StoreService.prototype), {
      assertBrandOwnsProduct: jest.fn().mockResolvedValue({ publicationStatus: CollectionStatus.PUBLISHED }),
      uploadService: { uploadFile },
    });
    await expect(service.uploadProductMedia('owner', 'product', file, false))
      .rejects.toThrow('Current media was kept.');
    expect(uploadFile).not.toHaveBeenCalled();
  });

  it('does not attach new media if the product was published while upload completed', async () => {
    const write = jest.fn();
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([]),
      product: {
        findUnique: jest.fn().mockResolvedValue({ publicationStatus: CollectionStatus.PUBLISHED }),
        update: write,
      },
    };
    const uploadFile = jest.fn().mockResolvedValue({ id: 'file', url: 'url' });
    const service = Object.assign(Object.create(StoreService.prototype), {
      assertBrandOwnsProduct: jest.fn().mockResolvedValue({ publicationStatus: CollectionStatus.DRAFT }),
      uploadService: { uploadFile },
      prisma: { $transaction: jest.fn().mockImplementation((work) => work(tx)) },
    });
    await expect(service.uploadProductMedia('owner', 'product', file, false))
      .rejects.toThrow('Current media was kept.');
    expect(uploadFile).toHaveBeenCalledTimes(1);
    expect(write).not.toHaveBeenCalled();
  });
});


describe('direct staged media display fallback', () => {
  it('signs committed original/variant data, denies pending and incomplete staged projections', async () => {
    const getTemporarySignedDisplayUrl = jest.fn().mockResolvedValue('signed');
    const service = Object.assign(Object.create(StoreService.prototype),{uploadService:{getPublicDisplayUrl:()=>null,getTemporarySignedDisplayUrl}});
    const s3Key='POST_IMAGE/owner/product-attachment-staging/id/token.jpg';
    const file={id:'id',s3Key,s3Url:`https://example.invalid/${s3Key}`};
    await expect(service.resolveProductDisplayUrl({...file,productAttachmentPendingAt:new Date()})).resolves.toBeNull();
    await expect(service.resolveProductDisplayUrl(file)).resolves.toBeNull();
    await expect(service.resolveProductDisplayUrl({...file,productAttachmentPendingAt:null})).resolves.toBe('signed');
    await expect(service.resolveProductDisplayUrl({...file,s3Key:s3Key+'/card',productAttachmentPendingAt:null})).resolves.toBe('signed');
    expect(getTemporarySignedDisplayUrl).toHaveBeenCalledTimes(2);
  });
});

describe('thumbnail-only direct staging legacy display', () => {
  it('suppresses pending or unknown staged thumbnail and signs only a committed exact row', async () => {
    const s3Key='POST_IMAGE/owner/product-attachment-staging/id/token.jpg';
    const thumbnail='https://example.invalid/'+s3Key;
    const committed={id:'id',s3Key,s3Url:thumbnail,productAttachmentPendingAt:null,isPublic:false};
    const findFirst=jest.fn().mockResolvedValueOnce(null).mockResolvedValueOnce({...committed,productAttachmentPendingAt:new Date()}).mockResolvedValueOnce(committed);
    const sign=jest.fn().mockResolvedValue('signed');
    const service=Object.assign(Object.create(StoreService.prototype),{
      prisma:{productMedia:{findMany:jest.fn().mockResolvedValue([])},fileUpload:{findFirst}},
      transformProduct:(product:any)=>product,blockedPublicTags:async()=>new Set(),
      attachProductFiltersToView:async(product:any)=>product,resolveProductDisplayUrl:sign,
    });
    const product={id:'product',images:[],thumbnail,tags:[]};
    await expect(service.attachProductMedia(product)).resolves.toEqual(expect.objectContaining({thumbnail:null,media:[]}));
    await expect(service.attachProductMedia(product)).resolves.toEqual(expect.objectContaining({thumbnail:null,media:[]}));
    await expect(service.attachProductMedia(product)).resolves.toEqual(expect.objectContaining({thumbnail:'signed',media:[]}));
    expect(findFirst).toHaveBeenCalledWith(expect.objectContaining({where:{s3Url:thumbnail,productAttachmentPendingAt:null}}));
    expect(sign).toHaveBeenCalledTimes(1);expect(sign).toHaveBeenCalledWith(committed);
    await expect(service.attachProductMedia({...product,thumbnail:'https://legacy.invalid/photo.jpg'})).resolves.toEqual(expect.objectContaining({thumbnail:'https://legacy.invalid/photo.jpg'}));
  });
});

describe('atomic product media replacement', () => {
  const file = { originalname: 'replacement.jpg' } as Express.Multer.File;
  const make = (uploadError = false, previousMissing = false) => {
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([]),
      product: {
        findUnique: jest.fn().mockResolvedValue({ publicationStatus: CollectionStatus.DRAFT, images: ['front','back','left','right','detail','model'], thumbnail: 'front', brandId: 'brand' }),
        update: jest.fn().mockResolvedValue({}),
      },
      fileUpload: { findFirst: jest.fn().mockResolvedValue({ s3Url: 'front' }), updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      presignedUpload: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      productMedia: {
        findFirst: jest.fn().mockResolvedValue(previousMissing ? null : { id:'media', orderIndex: 0, viewSlot:'FRONT' }),
        update: jest.fn().mockResolvedValue({}),
      },
    };
    const uploadFile = uploadError ? jest.fn().mockRejectedValue(new Error('upload unavailable')) : jest.fn().mockResolvedValue({ id:'new-upload', url:'replacement' });
    const service = Object.assign(Object.create(StoreService.prototype), {
      assertBrandOwnsProduct: jest.fn().mockResolvedValue({ publicationStatus: CollectionStatus.DRAFT }),
      uploadService: { uploadFile, dispatchPresignedImageProcessing: jest.fn().mockResolvedValue(undefined) },
      contentIntegrity: { normalizeViewSlot: (value: string) => value },
      maxProductMediaCount: 6,
      prisma: { $transaction: jest.fn().mockImplementation(work => work(tx)) },
    });
    return { service, tx, uploadFile };
  };
  it('replaces a full-cap product image only after upload, retaining slot/order and cover', async () => {
    const { service, tx, uploadFile } = make();
    await expect(service.uploadProductMedia('owner', 'product', file, false, 'FRONT', 'old-upload')).resolves.toEqual({id:'new-upload',url:'replacement'});
    expect(service.assertBrandOwnsProduct).toHaveBeenCalledWith('owner','product',BRAND_PERMISSIONS.CATALOG_DELETE);
    expect(uploadFile).toHaveBeenCalledWith(file, 'owner', 'POST_IMAGE', expect.objectContaining({ productAttachmentPending: true }));
    expect(tx.fileUpload.updateMany).toHaveBeenCalledWith({ where: { id: 'new-upload', userId: 'owner', fileType: 'POST_IMAGE', productAttachmentPendingAt: { not: null } }, data: { productAttachmentPendingAt: null } });
    expect(tx.presignedUpload.updateMany).toHaveBeenCalledWith({where:{id:'new-upload',userId:'owner',status:'USED',processingRequestedAt:null,processingEnqueuedAt:null},data:{processingRequestedAt:expect.any(Date)}});
    expect(tx.productMedia.update).toHaveBeenCalledWith({where:{id:'media'},data:expect.objectContaining({fileUploadId:'new-upload'})});
    expect(tx.product.update).toHaveBeenCalledWith({where:{id:'product'},data:{images:['replacement','back','left','right','detail','model'],thumbnail:'replacement'}});
    expect(service.uploadService.dispatchPresignedImageProcessing).toHaveBeenCalledWith('new-upload');
    expect(service.uploadService.dispatchPresignedImageProcessing.mock.invocationCallOrder[0]).toBeGreaterThan(tx.product.update.mock.invocationCallOrder[0]);
  });
  it('retains the occupied cover after a failed transfer and retries the same exact replacement once', async () => {
    const { service, tx, uploadFile } = make();
    uploadFile.mockRejectedValueOnce(new Error('upload unavailable'));
    const replace = () => service.uploadProductMedia('owner', 'product', file, false, 'FRONT', 'old-upload');

    await expect(replace()).rejects.toThrow('upload unavailable');
    expect(service.prisma.$transaction).not.toHaveBeenCalled();
    expect(tx.productMedia.update).not.toHaveBeenCalled();
    expect(tx.product.update).not.toHaveBeenCalled();

    await expect(replace()).resolves.toEqual({ id: 'new-upload', url: 'replacement' });
    expect(uploadFile).toHaveBeenCalledTimes(2);
    expect(service.prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(tx.productMedia.findFirst).toHaveBeenCalledWith({
      where: { productId: 'product', fileUploadId: 'old-upload' },
      select: { id: true, orderIndex: true, viewSlot: true },
    });
    expect(tx.productMedia.update).toHaveBeenCalledTimes(1);
    expect(tx.productMedia.update).toHaveBeenCalledWith({ where: { id: 'media' },
      data: { fileUploadId: 'new-upload', createdById: 'owner', reviewStatus: 'APPROVED' } });
    expect(tx.product.update).toHaveBeenCalledTimes(1);
    expect(tx.product.update).toHaveBeenCalledWith({ where: { id: 'product' },
      data: { images: ['replacement', 'back', 'left', 'right', 'detail', 'model'], thumbnail: 'replacement' } });
  });

  it('rejects a staged image whose marker was already consumed or removed and never touches the original', async () => {
    const { service, tx } = make();
    tx.fileUpload.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(service.uploadProductMedia('owner', 'product', file, false, 'FRONT', 'old-upload'))
      .rejects.toThrow('The new image is no longer available.');
    expect(tx.productMedia.update).not.toHaveBeenCalled();
    expect(tx.product.update).not.toHaveBeenCalled();
  });

  it('never writes current media if new transfer fails or the original changed in another session', async () => {
    const failed = make(true);
    await expect(failed.service.uploadProductMedia('owner','product',file,false,'FRONT','old-upload')).rejects.toThrow('upload unavailable');
    expect(failed.tx.productMedia.update).not.toHaveBeenCalled();
    const stale = make(false,true);
    await expect(stale.service.uploadProductMedia('owner','product',file,false,'FRONT','old-upload')).rejects.toThrow('selected image changed');
    expect(stale.tx.productMedia.update).not.toHaveBeenCalled();
    expect(stale.tx.product.update).not.toHaveBeenCalled();
    expect(stale.service.uploadService.dispatchPresignedImageProcessing).not.toHaveBeenCalled();
  });
});

describe('Product update collection admission', () => {
  const build = (count: number, systemGenerated = false) => {
    const tx = {
      storeCollection: {
        findUnique: jest.fn().mockResolvedValue({ isSystemGenerated: systemGenerated, deletedAt: null }),
      },
      storeCollectionProduct: { count: jest.fn().mockResolvedValue(count) },
    };
    const service = Object.assign(Object.create(StoreService.prototype), {
      maxProductsPerCollection: 5,
    });
    return { tx, admit: (hasLink: boolean) =>
      service.assertNewCollectionMembershipCapacity(tx, 'collection-id', hasLink) };
  };

  it.each([5, 8])('does not recheck an existing membership with %i links on review resubmission', async (count) => {
    const { tx, admit } = build(count);
    await expect(admit(true)).resolves.toBeUndefined();
    expect(tx.storeCollection.findUnique).not.toHaveBeenCalled();
    expect(tx.storeCollectionProduct.count).not.toHaveBeenCalled();
  });

  it('exempts the hidden standalone bucket when a link really is new', async () => {
    const { tx, admit } = build(12, true);
    await expect(admit(false)).resolves.toBeUndefined();
    expect(tx.storeCollectionProduct.count).not.toHaveBeenCalled();
  });

  it('blocks a sixth current member moving or being added to a real collection', async () => {
    const { tx, admit } = build(5);
    await expect(admit(false)).rejects.toThrow('Collections can contain maximum 5 products.');
    expect(tx.storeCollectionProduct.count).toHaveBeenCalledWith({
      where: { collectionId: 'collection-id', product: { deletedAt: null } },
    });
  });

  it('allows a genuine add below capacity', async () => {
    const { admit } = build(4);
    await expect(admit(false)).resolves.toBeUndefined();
  });

  describe('cart line quantity authority', () => {
    function fixture(current: any = {
      selectedSize: 'M',
      selectedColor: 'Black',
      product: { trackInventory: true, allowBackorders: false, totalStock: 52,
        variants: [{ size: 'M', color: 'Black', stock: 2 }, { size: 'L', color: 'Blue', stock: 50 }] },
    }) {
      const tx = {
        $executeRaw: jest.fn().mockResolvedValue(1),
        cartItem: {
          findFirst: jest.fn().mockResolvedValue(current),
          update: jest.fn().mockResolvedValue({ id: 'line' }),
        },
      };
      const db = { $transaction: jest.fn(async (operation: any) => operation(tx)) };
      const cartService = new StoreService(db as any, {} as any, {} as any, {} as any);
      const getCart = jest.spyOn(cartService, 'getCart').mockResolvedValue({} as any);
      return { tx, db, cartService, getCart };
    }

    it('updates only the buyer-owned exact SKU at its available quantity under the cart transaction', async () => {
      const { cartService, tx, getCart } = fixture();
      await cartService.updateCartItem('buyer', 'line', { quantity: 2 });
      expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
      expect(tx.cartItem.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'line', userId: 'buyer' } }));
      expect(tx.cartItem.update).toHaveBeenCalledWith({ where: { id: 'line' }, data: { quantity: 2 } });
      expect(getCart).toHaveBeenCalledWith('buyer');
    });

    it('never treats sibling SKU stock as stock for the chosen variant', async () => {
      const { cartService, tx, getCart } = fixture();
      await expect(cartService.updateCartItem('buyer', 'line', { quantity: 3 })).rejects.toThrow('Only 2 items available');
      expect(tx.cartItem.update).not.toHaveBeenCalled();
      expect(getCart).not.toHaveBeenCalled();
    });

    it.each([0, -1, 1.5, 100])('rejects invalid cart quantity %s before opening a transaction', async (quantity) => {
      const { cartService, db } = fixture();
      await expect(cartService.updateCartItem('buyer', 'line', { quantity })).rejects.toThrow('whole number between 1 and 99');
      expect(db.$transaction).not.toHaveBeenCalled();
    });

    it('rejects a removed variant or a missing owner-scoped item without a write', async () => {
      const removed = fixture({
        selectedSize: 'M',
        selectedColor: 'Black',
        product: { trackInventory: true, allowBackorders: false, totalStock: 50,
          variants: [{ size: 'L', color: 'Blue', stock: 50 }] },
      });
      await expect(removed.cartService.updateCartItem('buyer', 'line', { quantity: 1 })).rejects.toThrow('Selected variant is not available');
      expect(removed.tx.cartItem.update).not.toHaveBeenCalled();
      const absent = fixture(null);
      await expect(absent.cartService.updateCartItem('buyer', 'other-line', { quantity: 1 })).rejects.toThrow('Cart item not found');
      expect(absent.tx.cartItem.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'other-line', userId: 'buyer' } }));
      expect(absent.tx.cartItem.update).not.toHaveBeenCalled();
    });
  });
});

describe('brand setup opening and destination rule admission', () => {
  const ownerId = 'owner-fixture';
  const brandId = 'brand-fixture';
  const publishedAt = new Date('2026-12-24T10:00:00Z');
  const setupBrand = { id: brandId, ownerId, name: 'Synthetic atelier',
    description: 'Synthetic store for onboarding regression only', tags: ['fashion'],
    isStoreOpen: false, storePublishedAt: null, businessHoursConfiguredAt: publishedAt };
  const fixture = () => {
    const db = {
      user: { findUnique: jest.fn().mockResolvedValue({ id: ownerId, isEmailVerified: true }) },
      brand: { findUnique: jest.fn().mockResolvedValue(setupBrand), update: jest.fn().mockResolvedValue({}) },
      storePaymentAccount: { findUnique: jest.fn().mockResolvedValue({ status: 'ACTIVE' }) },
      storePolicy: { findUnique: jest.fn(), upsert: jest.fn().mockResolvedValue({}) },
      product: { findMany: jest.fn().mockResolvedValue([]), count: jest.fn().mockResolvedValue(0) },
      $queryRaw: jest.fn().mockResolvedValue([]), $transaction: jest.fn(),
    };
    db.$transaction.mockImplementation(async (work) => work(db));
    const legal = { ensureCurrentAcceptancesForUser: jest.fn().mockResolvedValue(undefined) };
    const notification = { create: jest.fn().mockResolvedValue(undefined) };
    const service = new StoreService(db as any, {} as any, {} as any, {} as any, notification as any);
    Object.assign(service, { legalService: legal });
    return { db, service, legal, notification };
  };
  const originalHours = process.env.STORE_WORKING_HOURS_REQUIRED;
  beforeEach(() => { process.env.STORE_WORKING_HOURS_REQUIRED = 'true'; });
  afterEach(() => {
    if (originalHours === undefined) delete process.env.STORE_WORKING_HOURS_REQUIRED;
    else process.env.STORE_WORKING_HOURS_REQUIRED = originalHours;
  });

  it('refuses unverified owner before legal checks, store lookup or opening effects', async () => {
    const { db, service, legal, notification } = fixture();
    db.user.findUnique.mockResolvedValue({ id: ownerId, isEmailVerified: false });
    await expect(service.openStore(ownerId)).rejects.toThrow('Verify your email before completing store setup');
    expect(legal.ensureCurrentAcceptancesForUser).not.toHaveBeenCalled();
    expect(db.brand.findUnique).not.toHaveBeenCalled();
    expect(db.storePaymentAccount.findUnique).not.toHaveBeenCalled();
    expect(db.brand.update).not.toHaveBeenCalled();
    expect(notification.create).not.toHaveBeenCalled();
  });

  it('refuses incomplete setup and stale legal acceptance without opening the store', async () => {
    const { db, service, legal, notification } = fixture();
    db.brand.findUnique.mockResolvedValue({ ...setupBrand, description: '', tags: [], businessHoursConfiguredAt: null });
    db.storePaymentAccount.findUnique.mockResolvedValue({ status: 'PENDING' });
    await expect(service.openStore(ownerId)).rejects.toMatchObject({ response: {
      message: expect.stringContaining('Store setup is incomplete'),
      missingFields: ['description', 'tags', 'paymentAccount', 'businessHours'],
    } });
    expect(db.brand.update).not.toHaveBeenCalled();
    expect(notification.create).not.toHaveBeenCalled();
    legal.ensureCurrentAcceptancesForUser.mockRejectedValueOnce(new BadRequestException('Current terms required'));
    await expect(service.openStore(ownerId)).rejects.toThrow('Current terms required');
    expect(db.brand.update).not.toHaveBeenCalled();
    expect(notification.create).not.toHaveBeenCalled();
  });

  it.each([null, 'PENDING_SETUP', 'PENDING_SYNC', 'SYNC_ERROR'])(
    'keeps an otherwise complete store closed when payment setup status is %s',
    async (status) => {
      const { db, service, legal, notification } = fixture();
      db.storePaymentAccount.findUnique.mockResolvedValue(status === null ? null : { status });
      await expect(service.openStore(ownerId)).rejects.toMatchObject({
        response: {
          message: expect.stringContaining('Store setup is incomplete'),
          missingFields: ['paymentAccount'],
        },
      });
      expect(legal.ensureCurrentAcceptancesForUser).toHaveBeenCalledTimes(1);
      expect(db.storePaymentAccount.findUnique).toHaveBeenCalledWith({ where: { brandId } });
      expect(db.brand.update).not.toHaveBeenCalled();
      expect(notification.create).not.toHaveBeenCalled();
    },
  );

  it('opens only after required setup, preserves the first publishing timestamp and closes idempotently', async () => {
    const { db, service, legal, notification } = fixture();
    await expect(service.openStore(ownerId)).resolves.toMatchObject({ success: true, brandId });
    expect(legal.ensureCurrentAcceptancesForUser).toHaveBeenCalledWith(expect.objectContaining({
      userId: ownerId, requiredKeys: expect.arrayContaining(['SELLER_TERMS', 'STORE_GUIDELINES']),
    }));
    expect(db.brand.update).toHaveBeenCalledWith({ where: { id: brandId },
      data: { isStoreOpen: true, storePublishedAt: expect.any(Date) } });
    expect(notification.create).toHaveBeenCalledTimes(1);
    db.brand.findUnique.mockResolvedValue({ ...setupBrand, isStoreOpen: true, storePublishedAt: publishedAt });
    await expect(service.openStore(ownerId)).resolves.toMatchObject({ message: 'Store is already open' });
    expect(db.brand.update).toHaveBeenCalledTimes(1);
    expect(notification.create).toHaveBeenCalledTimes(1);
    await expect(service.closeStore(ownerId)).resolves.toMatchObject({ message: 'Store is now closed' });
    expect(db.brand.update).toHaveBeenLastCalledWith({ where: { id: brandId }, data: { isStoreOpen: false } });
    db.brand.findUnique.mockResolvedValue({ ...setupBrand, storePublishedAt: publishedAt });
    await expect(service.closeStore(ownerId)).resolves.toMatchObject({ message: 'Store is already closed' });
    expect(db.brand.update).toHaveBeenCalledTimes(2);
    await expect(service.openStore(ownerId)).resolves.toMatchObject({ success: true });
    expect(db.brand.update).toHaveBeenLastCalledWith({ where: { id: brandId }, data: { isStoreOpen: true } });
  });

  it('opens a completed synthetic store, exposes its canonical scope to a shopper, then denies public access after closing', async () => {
    const { db, service, legal, notification } = fixture();
    let saved = { ...setupBrand };
    db.brand.findUnique.mockImplementation(async ({ where }) =>
      where.ownerId === ownerId || where.id === brandId ? { ...saved } : null);
    db.brand.update.mockImplementation(async ({ where, data }) => {
      expect(where).toEqual({ id: brandId });
      saved = { ...saved, ...data };
      return { ...saved };
    });
    // A local fixture models legal acceptance and the confirmed destination status:
    // it deliberately does not contact a provider or claim real bank ownership.
    legal.ensureCurrentAcceptancesForUser.mockRejectedValueOnce(new BadRequestException('Current terms required'));
    await expect(service.openStore(ownerId)).rejects.toThrow('Current terms required');
    expect(db.brand.update).not.toHaveBeenCalled();
    db.storePaymentAccount.findUnique.mockResolvedValueOnce({ status: 'PENDING_SYNC' });
    await expect(service.openStore(ownerId)).rejects.toMatchObject({
      response: { missingFields: ['paymentAccount'] },
    });
    await expect(service.getBrandProducts(brandId, { requesterId: 'shopper-fixture' })).rejects.toThrow('Store is closed');
    expect(db.product.findMany).not.toHaveBeenCalled();
    db.storePaymentAccount.findUnique.mockResolvedValue({ status: 'ACTIVE' });
    await expect(service.openStore(ownerId)).resolves.toMatchObject({ brandId, success: true });
    expect(saved.isStoreOpen).toBe(true);
    expect(notification.create).toHaveBeenCalledTimes(1);
    await expect(service.getBrandProducts(brandId, { requesterId: 'shopper-fixture' }))
      .resolves.toMatchObject({ catalogScope: { brandId, ownerId }, items: [] });
    await expect(service.getBrandProducts(ownerId)).resolves.toMatchObject({ catalogScope: { brandId, ownerId }, items: [] });
    for (const [query] of db.product.findMany.mock.calls) {
      expect(query.where).toMatchObject({
        brandId,
        AND: expect.arrayContaining([expect.objectContaining({
          publicationStatus: CollectionStatus.PUBLISHED,
          brand: { isStoreOpen: true, owner: OWNER_IN_GOOD_STANDING },
        })]),
      });
    }
    expect(db.product.findMany).toHaveBeenCalledTimes(2);
    await expect(service.closeStore(ownerId)).resolves.toMatchObject({ brandId, success: true });
    expect(saved.isStoreOpen).toBe(false);
    await expect(service.getBrandProducts(brandId, { requesterId: 'shopper-fixture' })).rejects.toThrow('Store is closed');
    await expect(service.getBrandProducts(ownerId)).rejects.toThrow('Store is closed');
    expect(db.product.findMany).toHaveBeenCalledTimes(2);
    expect(db.product.count).toHaveBeenCalledTimes(2);
  });

  it('closed storefront denies guest and unrelated reads before querying catalog; owner can inspect drafts', async () => {
    const { db, service } = fixture();
    await expect(service.getBrandProducts(brandId)).rejects.toThrow('Store is closed');
    await expect(service.getBrandProducts(brandId, { requesterId: 'unrelated-fixture' })).rejects.toThrow('Store is closed');
    expect(db.product.findMany).not.toHaveBeenCalled();
    expect(db.product.count).not.toHaveBeenCalled();
    await expect(service.getBrandProducts(brandId, { requesterId: ownerId, publicationStatus: CollectionStatus.DRAFT })).resolves.toBeDefined();
    expect(db.product.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({
      brandId, publicationStatus: CollectionStatus.DRAFT,
    }) }));
  });

  it('rejects disabled or stale delivery revisions and methods outside seller choices before persistence', async () => {
    const { db, service } = fixture();
    const { standardDeliverySettingsContract } = require('./standard-delivery-settings');
    const policy = { brandId, updatedAt: publishedAt, shippingMethods: ['standard'], shippingRegions: ['Nigeria'], standardDeliveryRules: [] };
    const destinationCatalog = JSON.stringify([{ id: 'ng-la', countryCode: 'NG', countryLabels: ['Nigeria'],
      subdivisionCode: 'LA', subdivisionLabels: ['Lagos'], timeZones: ['Africa/Lagos'] }]);
    db.storePolicy.findUnique.mockResolvedValue(policy);
    const config = jest.spyOn(service as any, 'standardDeliverySettingsConfig').mockResolvedValue({ enabled: false, destinationCatalog });
    const rule = { countryCode: 'NG', subdivisionCode: 'LA', methodId: 'standard', currency: 'NGN',
      calendar: 'CALENDAR_DAYS', timeZone: 'Africa/Lagos', dispatchMinDays: 1, dispatchMaxDays: 2,
      transitMinDays: 3, transitMaxDays: 4, rateMinor: 10000 };
    const revision = standardDeliverySettingsContract(policy, { enabled: true, destinationCatalog }).revision;
    await expect(service.updateStorePolicies(ownerId, { standardDeliveryRules: [rule], standardDeliveryRulesExpectedRevision: revision } as any))
      .rejects.toMatchObject({ response: expect.objectContaining({ code: 'STANDARD_DELIVERY_RULES_CHANGED' }) });
    config.mockResolvedValue({ enabled: true, destinationCatalog });
    await expect(service.updateStorePolicies(ownerId, { standardDeliveryRules: [rule], standardDeliveryRulesExpectedRevision: '0'.repeat(64) } as any))
      .rejects.toMatchObject({ response: expect.objectContaining({ code: 'STANDARD_DELIVERY_RULES_CHANGED' }) });
    await expect(service.updateStorePolicies(ownerId, { standardDeliveryRules: [{ ...rule, methodId: 'express' }], standardDeliveryRulesExpectedRevision: revision } as any))
      .rejects.toThrow('Select a configured shipping destination and method');
    expect(db.storePolicy.upsert).not.toHaveBeenCalled();
    jest.spyOn(service, 'getStorePolicies').mockResolvedValue({ brandId } as any);
    await expect(service.updateStorePolicies(ownerId, { standardDeliveryRules: [rule], standardDeliveryRulesExpectedRevision: revision } as any)).resolves.toMatchObject({ brandId });
    expect(db.storePolicy.upsert).toHaveBeenCalledTimes(1);
    expect(db.storePolicy.upsert).toHaveBeenCalledWith(expect.objectContaining({ where: { brandId }, update: expect.objectContaining({ standardDeliveryRules: [rule] }) }));
    expect(db.brand.update).not.toHaveBeenCalled();
  });
});

describe('guarded product media sequence reorder', () => {
  const original = ['front-id', 'back-id', 'left-id', 'right-id'];
  const next = [original[0], original[2], original[1], original[3]];
  const make = () => {
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([{ id: 'product' }]),
      product: { findUniqueOrThrow: jest.fn().mockResolvedValue({ images: ['front','back','left','right'], thumbnail:'front' }), update: jest.fn().mockResolvedValue({}) },
      productMedia: { findMany: jest.fn().mockResolvedValue(original.map(id => ({fileUploadId:id,file:{s3Url:id.replace('-id','')}}))), update: jest.fn().mockResolvedValue({}) },
    };
    const service = Object.assign(Object.create(StoreService.prototype), {
      assertBrandOwnsProduct: jest.fn().mockResolvedValue({}),
      maxProductMediaCount: 6,
      prisma: { $transaction: jest.fn().mockImplementation(work => work(tx)) },
    });
    return { service, tx };
  };
  it('changes only the complete sequence, retaining cover and semantic slots', async () => {
    const {service,tx} = make();
    await expect(service.reorderProductMedia('owner','product', next, original)).resolves.toEqual({success:true});
    expect(tx.product.update).toHaveBeenCalledWith({where:{id:'product'},data:{images:['front','left','back','right']}});
    expect(tx.productMedia.update.mock.calls).toEqual(next.map((id,orderIndex) => [{where:{productId_fileUploadId:{productId:'product',fileUploadId:id}},data:{orderIndex}}]));
  });
  it.each([[[],original],[next,undefined],[[original[0]],original],[[original[0],original[0]],original],[[...original.slice(0,3),'foreign'],original]])('rejects incomplete, malformed or changed identities before writes', async (ids, expected) => {
    const {service,tx}=make();
    await expect(service.reorderProductMedia('owner','product',ids,expected)).rejects.toThrow();
    expect(tx.product.update).not.toHaveBeenCalled();
    expect(tx.productMedia.update).not.toHaveBeenCalled();
  });
  it('rejects moving another image ahead of the retained cover', async () => {
    const {service,tx}=make();
    await expect(service.reorderProductMedia('owner','product',[original[1],original[0],original[2],original[3]],original)).rejects.toThrow('Keep the current cover');
    expect(tx.product.update).not.toHaveBeenCalled();
    expect(tx.productMedia.update).not.toHaveBeenCalled();
  });
  it('rejects divergent structured media order without rewriting either projection', async () => {
    const {service,tx}=make();
    tx.productMedia.findMany.mockResolvedValue([original[0],original[2],original[1],original[3]].map(id => ({fileUploadId:id,file:{s3Url:id.replace('-id','')}})));
    await expect(service.reorderProductMedia('owner','product',next,original)).rejects.toThrow('Saved image order changed');
    expect(tx.product.update).not.toHaveBeenCalled();
    expect(tx.productMedia.update).not.toHaveBeenCalled();
    expect(tx.productMedia.findMany).toHaveBeenCalledWith(expect.objectContaining({
      orderBy: [{orderIndex:'asc'},{createdAt:'asc'}],
    }));
  });
  it('rejects stale same-set sequence while holding content transaction lock', async () => {
    const {service,tx}=make();
    tx.product.findUniqueOrThrow.mockResolvedValue({images:['back','front','left','right'],thumbnail:'front'});
    await expect(service.reorderProductMedia('owner','product',next,original)).rejects.toThrow('Saved image order changed');
    expect(tx.product.update).not.toHaveBeenCalled();
    expect(tx.productMedia.update).not.toHaveBeenCalled();
  });
});
