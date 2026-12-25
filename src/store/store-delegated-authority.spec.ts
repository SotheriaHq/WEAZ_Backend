import { ForbiddenException } from '@nestjs/common';
import { StoreService } from './store.service';
import { BRAND_PERMISSIONS } from '../brands/permissions/brand-permissions';

describe('store endpoints reached through a brand membership', () => {
  const BRAND = {
    id: 'brand-1',
    ownerId: 'owner-1',
    tags: [],
    isStoreOpen: true,
    socialInstagram: null as string | null,
    socialTwitter: null as string | null,
    socialTiktok: null as string | null,
    socialWebsite: null as string | null,
  };
  const ACCOUNT = {
    id: 'acct-1',
    provider: 'PAYSTACK',
    status: 'ACTIVE',
    businessName: 'Biz',
    primaryContactName: 'Owner',
    primaryContactEmail: 'owner@example.test',
    primaryContactPhone: '+2348000000000',
    bankCode: '058',
    bankName: 'Test Bank',
    accountName: 'Owner Name',
    accountNumberLast4: '1234',
    subaccountCode: 'ACCT_x',
    subaccountId: 1,
    subaccountActive: true,
    subaccountVerified: true,
    transferRecipientCode: 'RCP_x',
    transferRecipientId: 2,
    transferRecipientActive: true,
    metadata: {},
  };

  const setup = (
    options: { permitted?: boolean; withPermissionService?: boolean } = {},
  ) => {
    const permitted = options.permitted ?? false;
    const prisma = {
      brand: {
        findUnique: jest.fn(
          async ({ where }: { where: { ownerId?: string; id?: string } }) =>
            where.ownerId === BRAND.ownerId || where.id === BRAND.id
              ? { ...BRAND, name: 'Brand' }
              : null,
        ),
        update: jest.fn(),
      },
      storePolicy: {
        findUnique: jest.fn().mockResolvedValue(null),
        upsert: jest.fn(),
      },
      user: {
        findUnique: jest.fn().mockResolvedValue({ isEmailVerified: true }),
      },
      $transaction: jest.fn(async (work: (tx: unknown) => unknown) =>
        work(prisma),
      ),
    };
    const brandPermissionService = {
      assertPermission: jest.fn(async () => {
        if (!permitted)
          throw new ForbiddenException(
            'You do not have permission for this brand action',
          );
      }),
      hasPermission: jest.fn(async () => permitted),
    };
    const service: any = Object.assign(Object.create(StoreService.prototype), {
      prisma,
      brandAccessService: {
        getAccessibleBrandIds: jest.fn().mockResolvedValue([BRAND.id]),
      },
      brandPermissionService:
        options.withPermissionService === false
          ? undefined
          : brandPermissionService,
      assertEmailVerifiedForStoreSetup: jest.fn().mockResolvedValue(undefined),
      resolveBrandByIdOrOwner: jest
        .fn()
        .mockResolvedValue({
          id: BRAND.id,
          ownerId: BRAND.ownerId,
          isStoreOpen: true,
        }),
      getStorePaymentAccountModel: () => ({
        findUnique: jest.fn().mockResolvedValue(ACCOUNT),
      }),
      decryptStorePaymentValue: () => null,
      computeBrandProfileCompleteness: () => ({
        isComplete: true,
        missingFields: [],
      }),
      computeStoreCompleteness: () => ({ isComplete: true, missingFields: [] }),
      getStorePolicies: jest.fn().mockResolvedValue({}),
    });
    return { service, prisma, brandPermissionService };
  };

  it('refuses a profile edit from a member without brand.profile.update and writes nothing', async () => {
    const { service, prisma, brandPermissionService } = setup({
      permitted: false,
    });
    await expect(
      service.updateStoreProfile('viewer-1', {
        contactEmail: 'attacker@example.test',
      }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(brandPermissionService.assertPermission).toHaveBeenCalledWith(
      'viewer-1',
      BRAND.id,
      BRAND_PERMISSIONS.BRAND_PROFILE_UPDATE,
    );
    expect(prisma.brand.update).not.toHaveBeenCalled();
  });

  it('lets a member holding brand.profile.update edit the profile', async () => {
    const { service, prisma } = setup({ permitted: true });
    await service.updateStoreProfile('manager-1', { tagline: 'New tagline' });
    expect(prisma.brand.update).toHaveBeenCalledWith({
      where: { id: BRAND.id },
      data: { tagline: 'New tagline' },
    });
  });

  it('rejects a new post link before any profile or tag mutation', async () => {
    const { service, prisma } = setup({ permitted: true });
    service.tagIndex = { registerPendingCreatorTags: jest.fn() };
    await expect(service.updateStoreProfile(BRAND.ownerId, {
      socialInstagram: 'https://instagram.com/p/post', tags: ['untrusted'],
    })).rejects.toMatchObject({ response: { code:'INVALID_SOCIAL_PROFILE_FORMAT', platform:'instagram' } });
    expect(prisma.brand.update).not.toHaveBeenCalled();
    expect(service.tagIndex.registerPendingCreatorTags).not.toHaveBeenCalled();
  });

  it('normalizes changed profile links, preserving a previously accepted unchanged link', async () => {
    const { service, prisma } = setup({ permitted: true });
    prisma.brand.findUnique.mockResolvedValue({ ...BRAND, name:'Brand', socialInstagram:'https://instagram.com/p/legacy' });
    await service.updateStoreProfile(BRAND.ownerId, {
      socialInstagram:'https://instagram.com/p/legacy',
      socialTwitter:'https://twitter.com/Maker?tracking=1',
      socialTiktok:'@maker.ng',
    });
    expect(prisma.brand.update).toHaveBeenCalledWith({
      where: { id: BRAND.id },
      data: { socialTwitter:'https://x.com/Maker', socialTiktok:'https://tiktok.com/@maker.ng' },
    });
  });

  it('does not ask the legal owner for a delegated permission', async () => {
    const { service, prisma, brandPermissionService } = setup({
      permitted: false,
    });
    await service.updateStoreProfile(BRAND.ownerId, { tagline: 'Owner edit' });
    expect(brandPermissionService.assertPermission).not.toHaveBeenCalled();
    expect(prisma.brand.update).toHaveBeenCalled();
  });

  it('fails closed when the permission service is missing', async () => {
    const { service, prisma } = setup({ withPermissionService: false });
    await expect(
      service.updateStoreProfile('viewer-1', { tagline: 'x' }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(prisma.brand.update).not.toHaveBeenCalled();
  });

  it('refuses a store policy change from a member without settings.update', async () => {
    const { service, prisma, brandPermissionService } = setup({
      permitted: false,
    });
    await expect(
      service.updateStorePolicies('support-1', { returnsAccepted: false }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(brandPermissionService.assertPermission).toHaveBeenCalledWith(
      'support-1',
      BRAND.id,
      BRAND_PERMISSIONS.SETTINGS_UPDATE,
    );
    expect(prisma.storePolicy.upsert).not.toHaveBeenCalled();
  });

  it('lets a member holding settings.update change store policies', async () => {
    const { service, prisma } = setup({ permitted: true });
    await service.updateStorePolicies('manager-1', { returnsAccepted: false });
    expect(prisma.storePolicy.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ where: { brandId: BRAND.id } }),
    );
  });

  it('hides payout destination details from a member without payouts.read, keeping setup state', async () => {
    const { service, brandPermissionService } = setup({ permitted: false });
    const status = await service.getStoreStatus('viewer-1');
    expect(brandPermissionService.hasPermission).toHaveBeenCalledWith(
      'viewer-1',
      BRAND.id,
      BRAND_PERMISSIONS.PAYOUTS_READ,
    );
    expect(status.paymentAccount).toMatchObject({
      provider: 'PAYSTACK',
      status: 'ACTIVE',
      isReady: true,
    });
    for (const key of [
      'id',
      'businessName',
      'primaryContactEmail',
      'primaryContactPhone',
      'bankCode',
      'bankName',
      'accountName',
      'maskedAccountNumber',
      'subaccountCode',
      'subaccountId',
      'transferRecipientCode',
      'transferRecipientId',
    ]) {
      expect(status.paymentAccount[key]).toBeNull();
    }
    expect(status.isSetupComplete).toBe(false);
    expect(status.isReadyToPublish).toBe(true);
  });

  it('shows payout destination details to the legal owner and to a payouts.read holder', async () => {
    const owner = await setup({ permitted: false }).service.getStoreStatus(
      BRAND.ownerId,
    );
    expect(owner.paymentAccount).toMatchObject({
      bankName: 'Test Bank',
      maskedAccountNumber: '******1234',
    });
    const delegated = await setup({ permitted: true }).service.getStoreStatus(
      'finance-1',
    );
    expect(delegated.paymentAccount).toMatchObject({
      accountName: 'Owner Name',
      subaccountCode: 'ACCT_x',
    });
  });

  it('keeps every response key when redacting, so clients stay compatible', async () => {
    const owner = await setup().service.getStoreStatus(BRAND.ownerId);
    const viewer = await setup().service.getStoreStatus('viewer-1');
    expect(Object.keys(viewer.paymentAccount).sort()).toEqual(
      Object.keys(owner.paymentAccount).sort(),
    );
  });
});
