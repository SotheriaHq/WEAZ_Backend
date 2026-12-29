import {
  BadRequestException,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { ProfileVisibility, UserType } from '@prisma/client';

import { UserProfileService } from './user-profile.service';
import { PrismaService } from '../prisma/prisma.service';

describe('UserProfileService theme preferences', () => {
  const mockPrisma = {
    user: {
      findUnique: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
    },
    userProfile: {
      upsert: jest.fn(),
    },
    $transaction: jest.fn((callback) => callback(mockPrisma)),
  } as unknown as PrismaService;
  const mockProfilePhotoViewService = {
    getViewStateForOwner: jest.fn((user: { id: string }) =>
      Promise.resolve({
        ownerId: user.id,
        profilePhotoUpdatedAt: null,
        viewed: true,
        hasUnviewedUpdate: false,
        canMarkViewed: false,
      }),
    ),
    getViewState: jest.fn(),
    markViewed: jest.fn(),
  };

  let service: UserProfileService;

  beforeEach(() => {
    jest.clearAllMocks();
    mockProfilePhotoViewService.getViewStateForOwner.mockImplementation(
      (user: { id: string }) =>
        Promise.resolve({
          ownerId: user.id,
          profilePhotoUpdatedAt: null,
          viewed: true,
          hasUnviewedUpdate: false,
          canMarkViewed: false,
        }),
    );
    service = new UserProfileService(
      mockPrisma,
      mockProfilePhotoViewService as any,
    );
  });

  it('claims the Runway guide only once, and never resets another account', async () => {
    (mockPrisma.user.findUnique as jest.Mock).mockResolvedValue({ runwayGuideSeen: false });
    await expect(service.getRunwayGuide('user-1')).resolves.toEqual({ seen: false });
    expect(mockPrisma.user.findUnique).toHaveBeenCalledWith({ where: { id: 'user-1' }, select: { runwayGuideSeen: true } });
    (mockPrisma.user.updateMany as jest.Mock).mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });
    await expect(service.markRunwayGuide('user-1')).resolves.toEqual({ seen: true, claimed: true });
    (mockPrisma.user.findUnique as jest.Mock).mockResolvedValue({ runwayGuideSeen: true });
    await expect(service.markRunwayGuide('user-1')).resolves.toEqual({ seen: true, claimed: false });
    expect(mockPrisma.user.updateMany).toHaveBeenCalledWith({ where: { id: 'user-1', runwayGuideSeen: false }, data: { runwayGuideSeen: true } });
    await expect(service.markRunwayGuide('')).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(service.getRunwayGuide('')).rejects.toBeInstanceOf(UnauthorizedException);
    expect(mockPrisma.user.updateMany).toHaveBeenCalledTimes(2);
  });

  it('preserves explicitly stored System on own profile', async () => {
    (mockPrisma.user.findUnique as jest.Mock).mockResolvedValue({
      id: 'user-1',
      username: 'alex',
      firstName: 'Alex',
      lastName: 'Doe',
      type: UserType.REGULAR,
      profileImage: null,
      profileImageId: null,
      profileImageFile: null,
      bannerImage: null,
      bannerImageId: null,
      bannerImageFile: null,
      address: null,
      themePreference: 'system',
      profileVisibility: ProfileVisibility.UNLOCKED,
      createdAt: new Date('2026-05-05T00:00:00.000Z'),
      userProfile: null,
    });

    const result = await service.getOwnProfile('user-1');

    expect(result.themePreference).toBe('system');
    expect(mockPrisma.user.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'user-1' },
        select: expect.objectContaining({ themePreference: true }),
      }),
    );
  });

  it('reads UserProfile fields and ignores divergent legacy User fields', async () => {
    (mockPrisma.user.findUnique as jest.Mock).mockResolvedValue({
      id: 'user-1',
      username: 'alex',
      firstName: 'Legacy',
      lastName: 'Name',
      type: UserType.REGULAR,
      profileImage: 'legacy-avatar.jpg',
      profileImageId: 'legacy-avatar-id',
      profileImageFile: {
        id: 'legacy-avatar-id',
        s3Url: 'legacy-avatar-s3.jpg',
      },
      bannerImage: 'legacy-banner.jpg',
      bannerImageId: null,
      bannerImageFile: null,
      address: 'legacy-address',
      themePreference: 'system',
      profileVisibility: ProfileVisibility.UNLOCKED,
      createdAt: new Date('2026-05-05T00:00:00.000Z'),
      userProfile: {
        firstName: 'Profile',
        lastName: 'Owner',
        phoneNumber: null,
        address: 'profile-address',
        profileImage: null,
        profileImageId: null,
        profileImageFile: null,
        bannerImage: 'profile-banner.jpg',
        bannerImageId: null,
        bannerImageFile: null,
        profileVisibility: ProfileVisibility.LOCKED,
      },
    });

    const result = await service.getOwnProfile('user-1');

    expect(result.firstName).toBe('Profile');
    expect(result.lastName).toBe('Owner');
    expect(result.profileImage).toBeUndefined();
    expect(result.bannerImage).toBe('profile-banner.jpg');
    expect(result.address).toBe('profile-address');
    expect(result.location).toBe('profile-address');
    expect(result.profileVisibility).toBe(ProfileVisibility.LOCKED);
  });

  it('updates own profile through the canonical users route and returns private editable fields', async () => {
    (mockPrisma.user.findUnique as jest.Mock)
      .mockResolvedValueOnce({
        id: 'user-1',
        userProfile: {
          firstName: 'Old',
          lastName: 'Name',
          profileVisibility: ProfileVisibility.UNLOCKED,
        },
      })
      .mockResolvedValueOnce({
        id: 'user-1',
        username: 'alex',
        type: UserType.REGULAR,
        themePreference: 'system',
        createdAt: new Date('2026-05-05T00:00:00.000Z'),
        userProfile: {
          firstName: 'Alex',
          lastName: 'Doe',
          phoneNumber: null,
          address: 'Lagos',
          profileImage: null,
          profileImageId: null,
          profileImageFile: null,
          bannerImage: null,
          bannerImageId: null,
          bannerImageFile: null,
          profileVisibility: ProfileVisibility.UNLOCKED,
        },
      });

    const result = await service.updateOwnProfile('user-1', {
      firstName: ' Alex ',
      lastName: ' Doe ',
      username: 'ignored-legacy-user-name',
      address: ' Lagos ',
    });

    expect(mockPrisma.userProfile.upsert).toHaveBeenCalledWith({
      where: { userId: 'user-1' },
      create: expect.objectContaining({
        userId: 'user-1',
        firstName: 'Alex',
        lastName: 'Doe',
        address: 'Lagos',
      }),
      update: expect.objectContaining({
        firstName: 'Alex',
        lastName: 'Doe',
        address: 'Lagos',
      }),
    });
    expect(result).toMatchObject({
      id: 'user-1',
      username: 'alex',
      firstName: 'Alex',
      lastName: 'Doe',
      address: 'Lagos',
      location: 'Lagos',
      themePreference: 'system',
    });
  });

  it('rejects forbidden account fields on the canonical own profile update route', async () => {
    await expect(
      service.updateOwnProfile('user-1', {
        firstName: 'Alex',
        email: 'new@example.test',
      } as any),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(mockPrisma.userProfile.upsert).not.toHaveBeenCalled();
  });

  it('redacts private fields and internal media metadata from public profile by id', async () => {
    (mockPrisma.user.findUnique as jest.Mock).mockResolvedValue({
      id: 'user-1',
      username: 'alex',
      email: 'alex@example.test',
      role: 'Admin',
      type: UserType.REGULAR,
      themePreference: 'dark',
      createdAt: new Date('2026-05-05T00:00:00.000Z'),
      authIdentities: [{ provider: 'GOOGLE' }],
      trustedDevices: [{ id: 'device-1' }],
      userProfile: {
        firstName: 'Alex',
        lastName: 'Doe',
        phoneNumber: '+2348012345678',
        address: '12 Private Street, Lagos',
        profileImage:
          'https://wiez-private.s3.eu-north-1.amazonaws.com/profile/avatar.jpg',
        profileImageId: 'profile-avatar-id',
        profileImageFile: {
          id: 'profile-avatar-id',
          s3Key: 'profile/private/avatar.jpg',
          s3Url:
            'https://wiez-private.s3.eu-north-1.amazonaws.com/profile/avatar.jpg',
          fileName: 'avatar.jpg',
          originalName: 'avatar.jpg',
        },
        bannerImage: 'https://cdn.wiez.test/banner.jpg',
        bannerImageId: 'profile-banner-id',
        bannerImageFile: {
          id: 'profile-banner-id',
          s3Key: 'profile/private/banner.jpg',
          s3Url: 'https://cdn.wiez.test/banner.jpg',
        },
        profileVisibility: ProfileVisibility.UNLOCKED,
      },
    });

    const result = await service.getPublicProfile('user-1');
    const publicResult = result as unknown as Record<string, unknown>;

    expect(result).toMatchObject({
      id: 'user-1',
      username: 'alex',
      firstName: 'Alex',
      lastName: 'Doe',
      type: UserType.REGULAR,
      profileImageId: 'profile-avatar-id',
      bannerImage: 'https://cdn.wiez.test/banner.jpg',
      bannerImageId: 'profile-banner-id',
      profileVisibility: ProfileVisibility.UNLOCKED,
      createdAt: '2026-05-05T00:00:00.000Z',
    });
    expect(publicResult.profileImage).toBeUndefined();
    expect(publicResult.address).toBeUndefined();
    expect(publicResult.location).toBeUndefined();
    expect(publicResult.phoneNumber).toBeUndefined();
    expect(publicResult.email).toBeUndefined();
    expect(publicResult.role).toBeUndefined();
    expect(publicResult.themePreference).toBeUndefined();
    expect(publicResult.authIdentities).toBeUndefined();
    expect(publicResult.trustedDevices).toBeUndefined();
    expect(publicResult.profileImageFile).toBeUndefined();
    expect(publicResult.bannerImageFile).toBeUndefined();
    expect(JSON.stringify(result)).not.toContain('s3Key');
    expect(JSON.stringify(result)).not.toContain('Private Street');
    expect(JSON.stringify(result)).not.toContain('+2348012345678');
  });

  it('redacts private fields from public profile by username, including locked profiles', async () => {
    (mockPrisma.user.findUnique as jest.Mock).mockResolvedValue({
      id: 'user-2',
      username: 'zara',
      email: 'zara@example.test',
      type: UserType.REGULAR,
      themePreference: 'system',
      createdAt: new Date('2026-05-06T00:00:00.000Z'),
      userProfile: {
        firstName: 'Zara',
        lastName: 'Okafor',
        phoneNumber: '+2348099999999',
        address: 'Private Estate, Abuja',
        profileImage: 'https://images.example.test/zara.jpg',
        profileImageId: null,
        profileImageFile: null,
        bannerImage: null,
        bannerImageId: null,
        bannerImageFile: null,
        profileVisibility: ProfileVisibility.LOCKED,
      },
    });

    const result = await service.resolvePublicProfileByUsername(' zara ');
    const publicResult = result as unknown as Record<string, unknown>;

    expect(mockPrisma.user.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { username: 'zara' },
      }),
    );
    expect(result).toMatchObject({
      id: 'user-2',
      username: 'zara',
      firstName: 'Zara',
      lastName: 'Okafor',
      profileImage: 'https://images.example.test/zara.jpg',
      profileVisibility: ProfileVisibility.LOCKED,
    });
    expect(publicResult.address).toBeUndefined();
    expect(publicResult.location).toBeUndefined();
    expect(publicResult.phoneNumber).toBeUndefined();
    expect(publicResult.email).toBeUndefined();
    expect(publicResult.themePreference).toBeUndefined();
  });

  const hiddenUsernameUser = {
    id: 'user-3',
    username: 'ghost',
    type: UserType.REGULAR,
    themePreference: 'system',
    createdAt: new Date('2026-07-01T00:00:00.000Z'),
    userProfile: {
      firstName: 'Gia',
      lastName: 'Nwosu',
      phoneNumber: null,
      address: null,
      profileImage: null,
      profileImageId: null,
      profileImageFile: null,
      bannerImage: null,
      bannerImageId: null,
      bannerImageFile: null,
      profileVisibility: ProfileVisibility.UNLOCKED,
      showUsername: false,
      showLocation: true,
    },
  };

  it('omits a hidden username from the public profile for other viewers but keeps it for the owner', async () => {
    (mockPrisma.user.findUnique as jest.Mock).mockResolvedValue(
      hiddenUsernameUser,
    );

    const strangerView = (await service.getPublicProfile(
      'user-3',
      'someone-else',
    )) as unknown as Record<string, unknown>;
    expect(strangerView.username).toBeUndefined();
    expect(strangerView.firstName).toBe('Gia');

    const anonymousView = (await service.getPublicProfile(
      'user-3',
    )) as unknown as Record<string, unknown>;
    expect(anonymousView.username).toBeUndefined();

    const ownerView = (await service.getPublicProfile(
      'user-3',
      'user-3',
    )) as unknown as Record<string, unknown>;
    expect(ownerView.username).toBe('ghost');
  });

  it('refuses to resolve a hidden username for non-owner viewers (no association leak)', async () => {
    (mockPrisma.user.findUnique as jest.Mock).mockResolvedValue(
      hiddenUsernameUser,
    );

    await expect(
      service.resolvePublicProfileByUsername('ghost', 'someone-else'),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      service.resolvePublicProfileByUsername('ghost'),
    ).rejects.toBeInstanceOf(NotFoundException);

    const ownerResult = (await service.resolvePublicProfileByUsername(
      'ghost',
      'user-3',
    )) as unknown as Record<string, unknown>;
    expect(ownerResult.username).toBe('ghost');
  });

  it('persists privacy toggles only for the authenticated user and rejects empty patches', async () => {
    (mockPrisma.user.findUnique as jest.Mock).mockResolvedValue({
      id: 'user-1',
      userProfile: { firstName: 'Alex', lastName: 'Doe' },
    });
    (mockPrisma.userProfile.upsert as jest.Mock).mockResolvedValue({
      showUsername: false,
      showLocation: true,
    });

    const result = await service.updateProfilePrivacy('user-1', {
      showUsername: false,
    });

    expect(result).toEqual({ showUsername: false, showLocation: true });
    expect(mockPrisma.userProfile.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { userId: 'user-1' },
        update: { showUsername: false },
      }),
    );

    await expect(
      service.updateProfilePrivacy('user-1', {}),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      service.updateProfilePrivacy('', { showUsername: true }),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it.each(['light', 'dark', 'system'] as const)(
    'updates themePreference to %s',
    async (themePreference) => {
      (mockPrisma.user.update as jest.Mock).mockResolvedValue({
        themePreference,
      });

      const result = await service.updatePreferences('user-1', themePreference);

      expect(result).toEqual({ themePreference });
      expect(mockPrisma.user.update).toHaveBeenCalledWith({
        where: { id: 'user-1' },
        data: { themePreference },
        select: { themePreference: true },
      });
    },
  );

  it.each(['auto', 'time', 'blue', '', null, undefined])(
    'rejects invalid themePreference value %p',
    async (themePreference) => {
      await expect(
        service.updatePreferences('user-1', themePreference),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(mockPrisma.user.update).not.toHaveBeenCalled();
    },
  );

  it('rejects missing authenticated user id', async () => {
    await expect(service.updatePreferences('', 'dark')).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    expect(mockPrisma.user.update).not.toHaveBeenCalled();
  });
});

describe('UserProfileService delivery address identity', () => {
  const address = {
    id:'', firstName:'Ada', lastName:'Test', customerName:'Ada Test',
    contactEmail:'ada@example.test', phone:'+2348030000000',
    street:'1 Allen Avenue', apartment:'Flat 2', city:'Ikeja', state:'Lagos',
    postalCode:'100001', country:'Nigeria', updatedAt:'2026-12-22T10:00:00.000Z',
  };
  let stored: Array<Record<string, string>>;
  let service: UserProfileService;
  let profile: { findUnique: jest.Mock; update: jest.Mock };
  beforeEach(() => {
    stored = [];
    profile = {
      findUnique: jest.fn(async () => ({deliveryAddresses: stored})),
      update: jest.fn(async ({data}) => { stored = data.deliveryAddresses; }),
    };
    service = new UserProfileService({ userProfile: profile } as unknown as PrismaService, {} as any);
  });

  it('returns one stable owner-scoped identifier for legacy blank duplicates on repeated reads, without writing', async () => {
    stored = Array.from({length:8}, () => ({...address}));
    const first = await service.getDeliveryAddresses('owner-a');
    const second = await service.getDeliveryAddresses('owner-a');
    expect(first.items).toHaveLength(1);
    expect(first.items[0].id).toMatch(/^addr_[0-9a-f]{32}$/);
    expect(second).toEqual(first);
    expect((await service.getDeliveryAddresses('owner-b')).items[0].id).not.toBe(first.items[0].id);
    expect(profile.update).not.toHaveBeenCalled();
  });

  it('preserves canonical existing ID across repeated PUT, collapses exact normalized duplicates, and keeps different destination/contact details', async () => {
    stored = [{...address,id:'server-canonical'}];
    const incoming = [
      {...address,id:'  ',street:'1  ALLEN Avenue',contactEmail:'ADA@EXAMPLE.TEST'},
      {...address,id:'other-client'},
      {...address,id:'different-apartment',apartment:'Flat 3'},
      {...address,id:'different-postal',postalCode:'100002'},
      {...address,id:'different-contact',contactEmail:'other@example.test'},
      {...address,id:'different-phone',phone:'+2348030000001'},
    ];
    const first = await service.replaceDeliveryAddresses('owner-a', incoming);
    expect(first.items).toHaveLength(5);
    expect(first.items[0].id).toBe('server-canonical');
    expect(first.items.map(item=>item.id)).toEqual(['server-canonical','different-apartment','different-postal','different-contact','different-phone']);
    expect(await service.replaceDeliveryAddresses('owner-a', incoming)).toEqual(first);
    expect(await service.getDeliveryAddresses('owner-a')).toEqual(first);
  });

  it('does not conflate same street with distinct delivery instructions, or resurrect removed entries', async () => {
    stored = [{...address,id:'old'}, {...address,id:'second',apartment:'Flat 3'}];
    const result = await service.replaceDeliveryAddresses('owner-a', [{...address,id:'old',apartment:'Flat 7'}]);
    expect(result.items).toEqual([{...address,id:'old',apartment:'Flat 7'}]);
    expect(await service.getDeliveryAddresses('owner-a')).toEqual(result);
  });
});
