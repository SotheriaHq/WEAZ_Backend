import { Test, TestingModule } from '@nestjs/testing';
import { BrandsService } from './brands.service';
import { BrandMetricsService } from './brand-metrics.service';
import { BrandProfileLinkService } from './brand-profile-link.service';
import { PrismaService } from '../prisma/prisma.service';
import { UploadService } from '../upload/upload.service';
import { NotificationsService } from '../notifications/notifications.service';
import { BadRequestException } from '@nestjs/common';
import { PatchStatus, UserType } from '@prisma/client';
import { SystemTagsService } from '../tags/system-tags.service';
import { TagIndexService } from '../tags/tag-index.service';
import { ProfilePhotoViewService } from '../users/profile-photo-view.service';

describe('BrandsService', () => {
  let service: BrandsService;
  const mockBrandProfileLinks = {
    getBrandProfileLinks: jest.fn(() => ({
      publicProfileUrl: 'https://wiez.test/u/maison',
      qrTargetUrl: 'https://wiez.test/u/maison',
      shareUrl: 'https://wiez.test/u/maison',
    })),
  };
  const mockProfilePhotoViewService = {
    getViewStateForOwner: jest.fn((owner) => ({
      ownerId: owner.id,
      profilePhotoUpdatedAt: null,
      viewed: true,
      hasUnviewedUpdate: false,
      canMarkViewed: false,
    })),
  };

  const mockPrisma = {
    user: {
      findUnique: jest.fn(),
      update: jest.fn(),
    },
    brand: {
      findUnique: jest.fn(),
      upsert: jest.fn(),
    },
    collection: {
      count: jest.fn(),
      aggregate: jest.fn(),
    },
    collectionMedia: {
      aggregate: jest.fn(),
    },
    product: {
      count: jest.fn(),
    },
    patchConnection: {
      count: jest.fn(),
    },
    brandPatch: {
      findUnique: jest.fn(),
      count: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
    },
    $transaction: jest.fn((callback) => callback(mockPrisma)),
    $executeRaw: jest.fn(async () => 0),
    $queryRaw: jest.fn(async () => []),
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    mockPrisma.$transaction.mockImplementation((callback) =>
      callback(mockPrisma),
    );

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        BrandsService,
        BrandMetricsService,
        { provide: BrandProfileLinkService, useValue: mockBrandProfileLinks },
        { provide: PrismaService, useValue: mockPrisma },
        { provide: UploadService, useValue: {} },
        { provide: NotificationsService, useValue: { create: jest.fn() } },
        { provide: SystemTagsService, useValue: { syncTags: jest.fn() } },
        { provide: TagIndexService, useValue: { syncEntityTags: jest.fn(), registerPendingCreatorTags: jest.fn() } },
        {
          provide: ProfilePhotoViewService,
          useValue: mockProfilePhotoViewService,
        },
      ],
    }).compile();

    service = module.get<BrandsService>(BrandsService);
  });

  describe('requestBrandPatch', () => {
    const requesterId = 'requester-id';
    const receiverId = 'receiver-id';

    it('should throw if requester has less than 3 collections', async () => {
      mockPrisma.user.findUnique.mockResolvedValue({
        id: requesterId,
        type: UserType.BRAND,
      });
      mockPrisma.collection.count.mockResolvedValue(2);

      await expect(
        service.requestBrandPatch(requesterId, receiverId),
      ).rejects.toThrow(BadRequestException);
    });

    it('should throw if rate limit exceeded (3 requests in 30 days)', async () => {
      mockPrisma.user.findUnique.mockResolvedValue({
        id: requesterId,
        type: UserType.BRAND,
      });
      mockPrisma.collection.count.mockResolvedValue(5);
      mockPrisma.brandPatch.count.mockResolvedValue(3); // 3 recent requests

      await expect(
        service.requestBrandPatch(requesterId, receiverId),
      ).rejects.toThrow('limit of 3 patch requests');
    });

    it('should throw if cooldown active (< 72h)', async () => {
      mockPrisma.user.findUnique.mockResolvedValue({
        id: requesterId,
        type: UserType.BRAND,
      });
      mockPrisma.collection.count.mockResolvedValue(5);
      mockPrisma.brandPatch.count.mockResolvedValue(0);

      const oneHourAgo = new Date();
      oneHourAgo.setHours(oneHourAgo.getHours() - 1);

      mockPrisma.brandPatch.findUnique.mockResolvedValue({
        id: 'patch-id',
        status: PatchStatus.REJECTED,
        updatedAt: oneHourAgo,
      });

      await expect(
        service.requestBrandPatch(requesterId, receiverId),
      ).rejects.toThrow('Patch request rejected recently');
    });

    it('should allow request if cooldown passed (> 72h)', async () => {
      mockPrisma.user.findUnique.mockResolvedValue({
        id: requesterId,
        type: UserType.BRAND,
      });
      mockPrisma.collection.count.mockResolvedValue(5);
      mockPrisma.brandPatch.count.mockResolvedValue(0);

      const fourDaysAgo = new Date();
      fourDaysAgo.setDate(fourDaysAgo.getDate() - 4);

      mockPrisma.brandPatch.findUnique.mockResolvedValue({
        id: 'patch-id',
        status: PatchStatus.REJECTED,
        updatedAt: fourDaysAgo,
      });

      await service.requestBrandPatch(requesterId, receiverId);
      expect(mockPrisma.brandPatch.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'patch-id' },
          data: expect.objectContaining({ status: PatchStatus.PENDING }),
        }),
      );
    });
  });

  describe('updateBrandProfile', () => {
    it('writes Brand canonical fields without dual-writing legacy User fields', async () => {
      mockPrisma.user.findUnique
        .mockResolvedValueOnce({
          id: 'owner-1',
          username: 'brand-owner',
          firstName: 'Ada',
          lastName: 'Okafor',
          email: 'ada@example.com',
          phoneNumber: null,
          address: null,
          brandFullName: 'Legacy Name',
          brandDescription: null,
          brandCountry: null,
          brandState: null,
          brandCity: null,
          brandTags: [],
          brandBusinessType: null,
          socialInstagram: null,
          socialFacebook: null,
          socialTwitter: null,
          socialWebsite: null,
          companyLocation: null,
          industriNumber: 'IND-1',
          profileImage: null,
          profileImageFile: null,
          bannerImage: null,
          bannerImageId: null,
          bannerImageFile: null,
          cacNumber: null,
          tin: null,
          isEmailVerified: true,
          status: 'ACTIVE',
          deactivatedAt: null,
          createdAt: new Date('2026-05-05T00:00:00.000Z'),
          updatedAt: new Date('2026-05-05T00:00:00.000Z'),
          type: UserType.BRAND,
          brand: {
            id: 'brand-1',
            name: 'Legacy Name',
            tags: [],
            isStoreOpen: false,
            verificationStatus: 'NOT_SUBMITTED',
            avgRating: 0,
            totalReviews: 0,
          },
        })
        .mockResolvedValueOnce({
          id: 'owner-1',
          username: 'brand-owner',
          role: 'User',
          type: UserType.BRAND,
          firstName: 'Ada',
          lastName: 'Okafor',
          email: 'ada@example.com',
          status: 'ACTIVE',
          brand: {
            id: 'brand-1',
            name: 'Canonical Name',
            description: 'Canonical description',
            tags: ['ankara'],
            country: 'Nigeria',
            state: 'Lagos',
            city: 'Ikeja',
            businessType: 'Atelier',
            socialInstagram: 'https://instagram.com/canonical',
            socialFacebook: null,
            socialTwitter: null,
            socialWebsite: null,
            isStoreOpen: false,
            verificationStatus: 'NOT_SUBMITTED',
          },
          adminPermissionGrants: [],
          phoneNumber: null,
          address: null,
          brandFullName: 'Canonical Name',
          brandDescription: 'Canonical description',
          brandCountry: 'Nigeria',
          brandState: 'Lagos',
          brandCity: 'Ikeja',
          brandTags: ['ankara'],
          brandBusinessType: 'Atelier',
          socialInstagram: 'https://instagram.com/canonical',
          socialFacebook: null,
          socialTwitter: null,
          socialWebsite: null,
          cacNumber: null,
          tin: null,
          ceoNin: null,
          ceoFirstName: null,
          ceoLastName: null,
          companyLocation: 'Ikeja, Lagos, Nigeria',
          profileImage: null,
          profileImageId: null,
          bannerImage: null,
          bannerImageId: null,
          isEmailVerified: true,
          isActive: 'Active',
          themePreference: 'system',
          mustResetPassword: false,
          authVersion: 0,
          createdAt: new Date('2026-05-05T00:00:00.000Z'),
          updatedAt: new Date('2026-05-05T00:00:00.000Z'),
          userProfile: null,
        });
      mockPrisma.brand.upsert.mockResolvedValue({});
      mockPrisma.brand.findUnique.mockResolvedValueOnce({ country: null, state: null, city: null });
      mockPrisma.user.update.mockResolvedValue({});

      const response = await service.updateBrandProfile('owner-1', {
        brandFullName: 'Canonical Name',
        brandDescription: 'Canonical description',
        brandCountry: 'Nigeria',
        brandState: 'Lagos',
        brandCity: 'Ikeja',
        brandTags: ['ankara'],
        businessType: 'Atelier',
        socialInstagram: '@canonical',
      });

      expect(mockPrisma.brand.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { ownerId: 'owner-1' },
          update: expect.objectContaining({
            name: 'Canonical Name',
            description: 'Canonical description',
            country: 'Nigeria',
            tags: ['ankara'],
            businessType: 'Atelier',
            socialInstagram: 'https://instagram.com/canonical',
          }),
        }),
      );
      expect(mockPrisma.user.update).not.toHaveBeenCalled();
      expect(response.brandFullName).toBe('Canonical Name');
      expect(response.brandTags).toEqual(['ankara']);
    });

    it.each([
      { input: { brandCountry: 'American Samoa' }, expected: { country: 'American Samoa', state: null, city: null } },
      { input: { brandState: null }, expected: { state: null, city: null } },
      { input: { brandCity: null }, expected: { city: null } },
    ])('writes dependent location patch atomically: $input', async ({ input, expected }) => {
      const stored = { country: 'Nigeria', state: 'Lagos State', city: 'Eti-Osa' };
      const owner = {
        id: 'owner-1', username: 'brand-owner', type: UserType.BRAND, role: 'User',
        status: 'ACTIVE', createdAt: new Date('2026-05-05'), updatedAt: new Date('2026-05-05'),
        brand: { id: 'brand-1', name: 'Brand', ...stored, tags: [] },
        userProfile: null,
      };
      mockPrisma.user.findUnique.mockReset();
      mockPrisma.user.findUnique.mockResolvedValueOnce(owner).mockResolvedValueOnce({
        ...owner, brand: { ...owner.brand, ...expected },
      });
      mockPrisma.brand.upsert.mockResolvedValue({});
      mockPrisma.brand.findUnique.mockResolvedValueOnce(stored);
      const result = await service.updateBrandProfile('owner-1', input);
      expect(mockPrisma.brand.upsert).toHaveBeenCalledWith(expect.objectContaining({
        update: expected, create: expect.objectContaining({ ...stored, ...expected }),
      }));
      expect(result.brandCountry).toBe(expected.country ?? stored.country);
      expect(result.brandState).toBe('state' in expected ? expected.state : stored.state);
      expect(result.brandCity).toBe('city' in expected ? expected.city : stored.city);
    });

    it('does not modify a historical inconsistent tuple on an unrelated edit', async () => {
      const owner = {
        id: 'owner-1', username: 'brand-owner', type: UserType.BRAND, role: 'User',
        status: 'ACTIVE', createdAt: new Date('2026-05-05'), updatedAt: new Date('2026-05-05'),
        brand: { id: 'brand-1', name: 'Brand', country: 'American Samoa', state: 'Lagos State', city: 'Eti-Osa', tags: [] },
        userProfile: null,
      };
      mockPrisma.user.findUnique.mockReset();
      mockPrisma.user.findUnique.mockResolvedValue(owner);
      mockPrisma.brand.upsert.mockResolvedValue({});
      await service.updateBrandProfile('owner-1', { brandDescription: 'Updated description' });
      expect(mockPrisma.brand.upsert).toHaveBeenCalledWith(expect.objectContaining({
        update: { description: 'Updated description' },
      }));
    });

    it('skips location writes and row locks for an unchanged historical mismatch', async () => {
      const stored = { country: 'American Samoa', state: 'Lagos State', city: 'Eti-Osa' };
      const owner = { id: 'owner-1', username: 'brand-owner', type: UserType.BRAND, role: 'User', status: 'ACTIVE', createdAt: new Date(), updatedAt: new Date(), brand: { id: 'brand-1', name: 'Brand', ...stored, tags: [] }, userProfile: null };
      mockPrisma.user.findUnique.mockReset();
      mockPrisma.user.findUnique.mockResolvedValue(owner);
      mockPrisma.brand.upsert.mockResolvedValue({});
      await service.updateBrandProfile('owner-1', { brandDescription: 'Updated description', brandCountry: stored.country, brandState: stored.state, brandCity: stored.city });
      expect(mockPrisma.brand.upsert).toHaveBeenCalledWith(expect.objectContaining({ update: { description: 'Updated description' } }));
      expect(mockPrisma.$executeRaw).not.toHaveBeenCalled();
      expect(mockPrisma.$queryRaw).not.toHaveBeenCalled();
    });

    it('rejects a known inconsistent explicit location before writing the profile', async () => {
      mockPrisma.user.findUnique.mockReset().mockResolvedValue({ id: 'owner-1', type: UserType.BRAND, brand: { id: 'brand-1', country: 'Nigeria', state: 'Lagos State', city: 'Eti-Osa', tags: [] } });
      await expect(service.updateBrandProfile('owner-1', { brandCountry: 'American Samoa', brandState: 'Lagos State', brandCity: 'Eti-Osa' })).rejects.toMatchObject({ response: expect.objectContaining({ code: 'BRAND_LOCATION_RELATION_MISMATCH' }) });
      expect(mockPrisma.brand.upsert).not.toHaveBeenCalled();
      expect(mockPrisma.$transaction).not.toHaveBeenCalled();
    });

    it('rechecks a partial city edit against the newer location read under the row lock', async () => {
      const stored = { country: 'Nigeria', state: 'Lagos State', city: 'Eti-Osa' };
      mockPrisma.user.findUnique.mockReset().mockResolvedValue({ id: 'owner-1', type: UserType.BRAND, brand: { id: 'brand-1', ...stored, tags: [] } });
      mockPrisma.brand.findUnique.mockResolvedValueOnce({ country: 'Nigeria', state: 'Ogun State', city: 'Abeokuta North' });
      // Valid on the original Lagos snapshot, contradictory after another edit changed the parent.
      await expect(service.updateBrandProfile('owner-1', { brandCity: 'Ikeja' })).rejects.toMatchObject({ response: expect.objectContaining({ code: 'BRAND_LOCATION_RELATION_MISMATCH' }) });
      expect(mockPrisma.$executeRaw).toHaveBeenCalledTimes(1);
      expect(mockPrisma.$queryRaw).toHaveBeenCalledTimes(1);
      expect(mockPrisma.brand.findUnique).toHaveBeenCalledWith({ where: { ownerId: 'owner-1' }, select: { country: true, state: true, city: true } });
      expect(mockPrisma.brand.upsert).not.toHaveBeenCalled();
    });

    it('rejects a foreign-platform link before the brand write', async () => {
      mockPrisma.user.findUnique.mockResolvedValue({ id:'owner-1', type:UserType.BRAND, brand:{ socialInstagram:null } });
      await expect(service.updateBrandProfile('owner-1', { socialInstagram:'https://x.com/maker' })).rejects.toMatchObject({ response: { code:'INVALID_SOCIAL_PROFILE_FORMAT', platform:'instagram' } });
      expect(mockPrisma.brand.upsert).not.toHaveBeenCalled();
      expect(mockPrisma.user.update).not.toHaveBeenCalled();
    });
  });

  describe('getBrandProfile', () => {
    it.each([
      ['APPROVED', true, 'OPEN', 'OPEN'],
      ['NOT_SUBMITTED', true, 'OPEN', 'LIMITED'],
      ['PHYSICAL_PENDING', true, 'OPEN', 'LIMITED'],
      ['REJECTED', true, 'OPEN', 'LIMITED'],
      ['CANCELLED', true, 'OPEN', 'LIMITED'],
      ['PENDING', true, 'PENDING_VERIFICATION', 'LIMITED'],
      ['PENDING', false, 'PENDING_VERIFICATION', 'CLOSED'],
    ] as const)('returns canonical profile media and compatible store projection for %s and open=%s', async (verificationStatus, isStoreOpen, legacyStatus, availability) => {
      const createdAt = new Date('2026-05-01T00:00:00.000Z');
      const updatedAt = new Date('2026-05-02T00:00:00.000Z');
      mockPrisma.user.findUnique.mockResolvedValue({
        id: 'owner-1',
        username: 'maison',
        email: 'owner@example.com',
        isEmailVerified: true,
        status: 'ACTIVE',
        deactivatedAt: null,
        createdAt,
        updatedAt,
        type: UserType.BRAND,
        userProfile: {
          firstName: 'Maison',
          lastName: 'Vant',
          phoneNumber: null,
          address: null,
          profileImage: 'https://cdn.example.com/logo.jpg',
          profileImageId: 'logo-file-id',
          profileImageFile: {
            id: 'logo-file-id',
            s3Url: 's3://logo.jpg',
            fileName: 'logo.jpg',
            originalName: 'logo-original.jpg',
            createdAt,
            updatedAt,
          },
          bannerImage: 'https://cdn.example.com/banner.jpg',
          bannerImageId: 'banner-file-id',
          bannerImageFile: {
            id: 'banner-file-id',
            s3Url: 's3://banner.jpg',
            fileName: 'banner.jpg',
            originalName: 'banner-original.jpg',
            createdAt,
            updatedAt,
          },
        },
        brand: {
          id: 'brand-1',
          name: 'Maison Vant',
          description: 'Luxury menswear.',
          logo: 'https://cdn.example.com/brand-logo.jpg',
          banner: 'https://cdn.example.com/brand-banner.jpg',
          tags: ['menswear', 'minimalist'],
          country: 'USA',
          state: 'New York',
          city: 'New York',
          businessType: 'Atelier',
          companyLocation: null,
          socialInstagram: null,
          socialFacebook: null,
          socialTwitter: null,
          socialWebsite: null,
          cacNumber: null,
          tin: null,
          ceoNin: null,
          ceoFirstName: null,
          ceoLastName: null,
          industriNumber: null,
          isStoreOpen,
          verificationStatus,
          avgRating: 4.8,
          totalReviews: 12,
        },
      });
      mockPrisma.collection.count.mockResolvedValue(3);
      mockPrisma.product.count.mockResolvedValue(7);
      mockPrisma.patchConnection.count.mockResolvedValue(42);
      mockPrisma.collection.aggregate.mockResolvedValue({
        _sum: { threadsCount: 10 },
      });
      mockPrisma.collectionMedia.aggregate.mockResolvedValue({
        _sum: { threadsCount: 15 },
      });

      const response = await service.getBrandProfile('brand-1');

      expect(mockPrisma.collection.count).toHaveBeenCalledWith({
        where: expect.objectContaining({
          ownerId: 'owner-1',
          status: 'PUBLISHED',
          visibility: 'PUBLIC',
          deletedAt: null,
        }),
      });
      expect(mockPrisma.collectionMedia.aggregate).toHaveBeenCalledWith({
        where: {
          collection: expect.objectContaining({
            ownerId: 'owner-1',
            status: 'PUBLISHED',
            visibility: 'PUBLIC',
            deletedAt: null,
          }),
        },
        _sum: { threadsCount: true },
      });
      expect(response.logoImage).toBe('https://cdn.example.com/brand-logo.jpg');
      expect(response.logoImageId).toBe('logo-file-id');
      expect(response.bannerImage).toBe('https://cdn.example.com/banner.jpg');
      expect(response.bannerImageId).toBe('banner-file-id');
      expect(response.bannerImageMeta).toEqual(
        expect.objectContaining({
          fileId: 'banner-file-id',
          url: 's3://banner.jpg',
        }),
      );
      expect(response.followersCount).toBe(42);
      expect(response.totalThreads).toBe(25);
      expect(response.totalLikes).toBe(25);
      expect(response.designsCount).toBe(3);
      expect(response.productsCount).toBe(7);
      expect(response.storeStatus).toBe(legacyStatus);
      expect(response.storeAvailability).toBe(availability);
      expect(response.isStoreOpen).toBe(isStoreOpen);
      expect(response.verificationStatus).toBe(verificationStatus);
      expect(response.emailVerified).toBe(true);
      expect(response.totalShares).toBeNull();
      expect(mockBrandProfileLinks.getBrandProfileLinks).toHaveBeenCalledWith({
        ownerId: 'owner-1',
        username: 'maison',
      });
      expect(response.username).toBe('maison');
      expect(response.publicProfileUrl).toBe('https://wiez.test/u/maison');
      expect(response.qrTargetUrl).toBe('https://wiez.test/u/maison');
      expect(response.shareUrl).toBe('https://wiez.test/u/maison');
      expect(response.contactInfo.email).toBeNull();
      expect(response.cacNumber).toBeNull();
      expect(response.tin).toBeNull();
    });

    it('returns owner email and verification ids only to the brand owner viewer', async () => {
      const createdAt = new Date('2026-05-01T00:00:00.000Z');
      const updatedAt = new Date('2026-05-02T00:00:00.000Z');
      mockPrisma.user.findUnique.mockResolvedValue({
        id: 'owner-1',
        username: 'maison',
        email: 'owner@example.com',
        isEmailVerified: true,
        status: 'ACTIVE',
        deactivatedAt: null,
        createdAt,
        updatedAt,
        type: UserType.BRAND,
        userProfile: {
          firstName: 'Maison',
          lastName: 'Vant',
          phoneNumber: null,
          address: null,
          profileImage: 'https://cdn.example.com/logo.jpg',
          profileImageId: 'logo-file-id',
          profileImageFile: {
            id: 'logo-file-id',
            s3Url: 's3://logo.jpg',
            fileName: 'logo.jpg',
            originalName: 'logo-original.jpg',
            createdAt,
            updatedAt,
          },
          bannerImage: 'https://cdn.example.com/banner.jpg',
          bannerImageId: 'banner-file-id',
          bannerImageFile: {
            id: 'banner-file-id',
            s3Url: 's3://banner.jpg',
            fileName: 'banner.jpg',
            originalName: 'banner-original.jpg',
            createdAt,
            updatedAt,
          },
        },
        brand: {
          id: 'brand-1',
          name: 'Maison Vant',
          description: 'Luxury menswear.',
          logo: 'https://cdn.example.com/brand-logo.jpg',
          banner: 'https://cdn.example.com/brand-banner.jpg',
          tags: ['menswear'],
          country: 'USA',
          state: 'New York',
          city: 'New York',
          businessType: 'Atelier',
          companyLocation: null,
          socialInstagram: null,
          socialFacebook: null,
          socialTwitter: null,
          socialWebsite: null,
          cacNumber: 'RC-123',
          tin: 'TIN-456',
          ceoNin: null,
          ceoFirstName: null,
          ceoLastName: null,
          industriNumber: null,
          isStoreOpen: true,
          verificationStatus: 'APPROVED',
          avgRating: 4.8,
          totalReviews: 12,
        },
      });
      mockPrisma.collection.count.mockResolvedValue(0);
      mockPrisma.product.count.mockResolvedValue(0);
      mockPrisma.patchConnection.count.mockResolvedValue(0);
      mockPrisma.collection.aggregate.mockResolvedValue({
        _sum: { threadsCount: 0 },
      });
      mockPrisma.collectionMedia.aggregate.mockResolvedValue({
        _sum: { threadsCount: 0 },
      });

      const response = await service.getBrandProfile('owner-1', 'owner-1');

      expect(response.contactInfo.email).toBe('owner@example.com');
      expect(response.cacNumber).toBe('RC-123');
      expect(response.tin).toBe('TIN-456');
      expect(response.username).toBe('maison');
    });

    it('never falls back to a private street address for other viewers', async () => {
      const now = new Date('2026-05-01T00:00:00.000Z');
      mockPrisma.user.findUnique.mockResolvedValue({
        id: 'owner-1',
        username: 'maison',
        email: 'owner@example.com',
        isEmailVerified: true,
        status: 'ACTIVE',
        deactivatedAt: null,
        createdAt: now,
        updatedAt: now,
        type: UserType.BRAND,
        userProfile: { address: '1 Private Close' },
        brand: { id: 'brand-1', name: 'Maison Vant', tags: [] },
      });
      mockPrisma.collection.count.mockResolvedValue(0);
      mockPrisma.product.count.mockResolvedValue(0);
      mockPrisma.patchConnection.count.mockResolvedValue(0);
      mockPrisma.collection.aggregate.mockResolvedValue({
        _sum: { threadsCount: 0 },
      });
      mockPrisma.collectionMedia.aggregate.mockResolvedValue({
        _sum: { threadsCount: 0 },
      });

      const guest = await service.getBrandProfile('owner-1', null);
      const owner = await service.getBrandProfile('owner-1', 'owner-1');

      expect(guest.location).toBeNull();
      expect(JSON.stringify(guest)).not.toContain('1 Private Close');
      expect(owner.location).toBe('1 Private Close');
    });
  });
});
