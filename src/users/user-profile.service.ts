import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { createHash } from 'crypto';
import { PrismaService } from '../prisma/prisma.service';
import { Prisma, ProfileVisibility } from '@prisma/client';
import {
  PublicUserProfileResponseDto,
  UserProfileResponseDto,
} from './dto/user-profile.dto';
import { ProfilePhotoViewService } from './profile-photo-view.service';
import { UpdateProfileDto } from '../auth/dto/update-profile.dto';
import {
  isThemePreference,
  normalizeThemePreference,
  type ThemePreference,
} from 'src/common/theme.contract';
import {
  canonicalUserProfileSelect,
  composeLocationLine,
  getRejectedProfileMediaUrlReason,
  normalizeProfileMediaUrlForPersistence,
  resolveBannerImage,
  resolveNullableProfileField,
  resolveProfileGender,
  resolveProfileImage,
  resolveProfileVisibility,
  resolveRequiredProfileField,
  resolveShowLocation,
  resolveShowUsername,
} from 'src/common/user-profile-source.helper';
import { parseProfileGender } from 'src/common/profile-gender';
import {
  isEmptyPhone,
  normalizePhoneToE164,
  PHONE_E164_MAX_LENGTH,
  PHONE_INVALID_MESSAGE,
} from 'src/common/utils/phone-number';

const userProfileResponseSelect = Prisma.validator<Prisma.UserSelect>()({
  id: true,
  username: true,
  type: true,
  themePreference: true,
  createdAt: true,
  userProfile: {
    select: canonicalUserProfileSelect,
  },
});

type UserProfileResponseSource = Prisma.UserGetPayload<{
  select: typeof userProfileResponseSelect;
}>;

@Injectable()
export class UserProfileService {
  constructor(
    private prisma: PrismaService,
    private readonly profilePhotoViewService: ProfilePhotoViewService,
  ) {}

  private async toUserProfileResponse(
    user: UserProfileResponseSource,
    options: { includeThemePreference?: boolean } = {},
  ): Promise<UserProfileResponseDto> {
    const address = resolveNullableProfileField(user, 'address') ?? undefined;
    const country = resolveNullableProfileField(user, 'country') ?? undefined;
    const state = resolveNullableProfileField(user, 'state') ?? undefined;
    const city = resolveNullableProfileField(user, 'city') ?? undefined;
    const profileImage = resolveProfileImage(user);
    const bannerImage = resolveBannerImage(user);
    const profilePhotoViewState =
      await this.profilePhotoViewService.getViewStateForOwner(user, user.id);

    return new UserProfileResponseDto({
      id: user.id,
      username: user.username,
      firstName: resolveRequiredProfileField(user, 'firstName'),
      lastName: resolveRequiredProfileField(user, 'lastName'),
      gender: resolveProfileGender(user),
      type: user.type,
      profileImage: profileImage.url ?? undefined,
      profileImageId: profileImage.fileId ?? undefined,
      profileImageFile: profileImage.file,
      profilePhotoUpdatedAt: profilePhotoViewState.profilePhotoUpdatedAt,
      profilePhotoViewState,
      bannerImage: bannerImage.url ?? undefined,
      bannerImageId: bannerImage.fileId ?? undefined,
      bannerImageFile: bannerImage.file,
      address,
      country,
      state,
      city,
      location: composeLocationLine({ city, state, country }) ?? address,
      profileVisibility: resolveProfileVisibility(user),
      showUsername: resolveShowUsername(user),
      showLocation: resolveShowLocation(user),
      ...(options.includeThemePreference
        ? { themePreference: normalizeThemePreference(user.themePreference) }
        : {}),
      createdAt: user.createdAt.toISOString(),
    });
  }

  private async toPublicUserProfileResponse(
    user: UserProfileResponseSource,
    viewerId?: string | null,
  ): Promise<PublicUserProfileResponseDto> {
    const profileImage = resolveProfileImage(user);
    const bannerImage = resolveBannerImage(user);
    const profilePhotoViewState =
      await this.profilePhotoViewService.getViewStateForOwner(user, viewerId);
    const isOwnerViewer = Boolean(viewerId && viewerId === user.id);
    const usernameVisible = isOwnerViewer || resolveShowUsername(user);

    return new PublicUserProfileResponseDto({
      id: user.id,
      username: usernameVisible ? user.username : undefined,
      firstName: resolveRequiredProfileField(user, 'firstName'),
      lastName: resolveRequiredProfileField(user, 'lastName'),
      type: user.type,
      profileImage: this.safePublicProfileUrl(profileImage.url) ?? undefined,
      profileImageId: profileImage.fileId ?? undefined,
      profilePhotoUpdatedAt: profilePhotoViewState.profilePhotoUpdatedAt,
      profilePhotoViewState,
      bannerImage: this.safePublicProfileUrl(bannerImage.url) ?? undefined,
      bannerImageId: bannerImage.fileId ?? undefined,
      profileVisibility: resolveProfileVisibility(user),
      createdAt: user.createdAt.toISOString(),
    });
  }

  private safePublicProfileUrl(value?: string | null): string | undefined {
    const url = String(value ?? '').trim();
    if (!url) {
      return undefined;
    }

    try {
      const parsed = new URL(url);
      const hostname = parsed.hostname.toLowerCase();
      if (hostname.includes('amazonaws.com')) {
        return undefined;
      }
      return url;
    } catch {
      return url;
    }
  }

  async getOwnProfile(userId: string): Promise<UserProfileResponseDto> {
    if (!userId) {
      throw new UnauthorizedException('Unauthorized');
    }

    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: userProfileResponseSelect,
    });

    if (!user) {
      throw new NotFoundException('User not found');
    }

    return this.toUserProfileResponse(user, { includeThemePreference: true });
  }

  private async assertOwnedProfileMediaId(
    userId: string,
    fileId: string | null,
    fieldName: 'profileImageId' | 'bannerImageId',
  ): Promise<string | null> {
    if (fileId === null) {
      return null;
    }
    const normalized = String(fileId).trim();
    if (!normalized) {
      return null;
    }
    const file = await this.prisma.fileUpload.findFirst({
      where: { id: normalized, userId, productAttachmentPendingAt: null },
      select: { id: true },
    });
    if (!file) {
      throw new ForbiddenException(
        `${fieldName} must reference a file you uploaded`,
      );
    }
    return file.id;
  }

  async updateOwnProfile(
    userId: string,
    dto: UpdateProfileDto,
  ): Promise<UserProfileResponseDto> {
    if (!userId) {
      throw new UnauthorizedException('Unauthorized');
    }

    const forbiddenFields = [
      'password',
      'email',
      'role',
      'type',
      'status',
      'isActive',
      'isEmailVerified',
      'authVersion',
      'mustResetPassword',
      'brandFullName',
      'brandDescription',
      'brandCountry',
      'brandState',
      'brandCity',
      'brandTags',
      'brandBusinessType',
      'socialInstagram',
      'socialFacebook',
      'socialTwitter',
      'socialWebsite',
      'cacNumber',
      'tin',
      'ceoNin',
      'ceoFirstName',
      'ceoLastName',
      'companyLocation',
      'industriNumber',
    ] as const;
    type ForbiddenProfileUpdateField = (typeof forbiddenFields)[number];
    type AllowedProfileUpdateField =
      | 'firstName'
      | 'lastName'
      | 'phoneNumber'
      | 'address'
      | 'country'
      | 'state'
      | 'city'
      | 'profileImage'
      | 'profileImageId'
      | 'bannerImage'
      | 'bannerImageId'
      | 'gender';
    type AllowedProfileUpdateData = Partial<
      Record<AllowedProfileUpdateField, string | null>
    >;

    const dtoRecord = dto as UpdateProfileDto &
      Partial<Record<ForbiddenProfileUpdateField, unknown>>;
    const attemptedForbiddenField = forbiddenFields.find(
      (field) => dtoRecord[field] !== undefined,
    );
    if (attemptedForbiddenField) {
      throw new BadRequestException(
        `${attemptedForbiddenField} cannot be updated here`,
      );
    }

    const profileData: AllowedProfileUpdateData = {};
    const assignString = (
      field: Extract<
        AllowedProfileUpdateField,
        | 'firstName'
        | 'lastName'
        | 'phoneNumber'
        | 'address'
        | 'country'
        | 'state'
        | 'city'
      >,
    ) => {
      const value = dto[field];
      if (value !== undefined) {
        profileData[field] = typeof value === 'string' ? value.trim() : value;
      }
    };

    assignString('firstName');
    assignString('lastName');
    assignString('address');
    assignString('country');
    assignString('state');
    assignString('city');

    if (dto.gender !== undefined) {
      const parsed = parseProfileGender(dto.gender);
      if (!parsed) {
        throw new BadRequestException(
          "Gender must be Man, Woman, Non-binary, or I'd rather not say",
        );
      }
      profileData.gender = parsed;
    }

    if (dto.phoneNumber !== undefined) {
      if (isEmptyPhone(dto.phoneNumber)) {
        profileData.phoneNumber = null;
      } else {
        const e164 = normalizePhoneToE164(dto.phoneNumber);
        if (!e164) {
          throw new BadRequestException(PHONE_INVALID_MESSAGE);
        }
        profileData.phoneNumber = e164;
      }
    }

    const assignMediaUrl = (
      field: Extract<AllowedProfileUpdateField, 'profileImage' | 'bannerImage'>,
    ) => {
      const value = dto[field];
      if (value === undefined) return;

      const rejectedReason = getRejectedProfileMediaUrlReason(value);
      if (rejectedReason) {
        throw new BadRequestException(
          `${field} must reference a persisted uploaded file, not a temporary display URL`,
        );
      }

      profileData[field] =
        normalizeProfileMediaUrlForPersistence(value) ?? null;
    };

    assignMediaUrl('profileImage');
    if (dto.profileImageId !== undefined) {
      profileData.profileImageId = await this.assertOwnedProfileMediaId(
        userId,
        dto.profileImageId,
        'profileImageId',
      );
    }
    const profilePhotoWasProvided =
      dto.profileImage !== undefined || dto.profileImageId !== undefined;
    const profilePhotoUpdatedAt = profilePhotoWasProvided
      ? new Date()
      : undefined;
    assignMediaUrl('bannerImage');
    if (dto.bannerImageId !== undefined) {
      profileData.bannerImageId = await this.assertOwnedProfileMediaId(
        userId,
        dto.bannerImageId,
        'bannerImageId',
      );
    }

    const user = await this.prisma.$transaction(async (tx) => {
      const existingUser = await tx.user.findUnique({
        where: { id: userId },
        select: {
          id: true,
          userProfile: {
            select: {
              firstName: true,
              lastName: true,
              profileVisibility: true,
            },
          },
        },
      });

      if (!existingUser) {
        throw new NotFoundException('User not found');
      }

      if (Object.keys(profileData).length > 0) {
        await tx.userProfile.upsert({
          where: { userId },
          create: {
            userId,
            firstName:
              (profileData.firstName as string | undefined) ??
              existingUser.userProfile?.firstName ??
              '',
            lastName:
              (profileData.lastName as string | undefined) ??
              existingUser.userProfile?.lastName ??
              '',
            phoneNumber:
              (profileData.phoneNumber as string | null | undefined) ?? null,
            address: (profileData.address as string | null | undefined) ?? null,
            country: (profileData.country as string | null | undefined) ?? null,
            state: (profileData.state as string | null | undefined) ?? null,
            city: (profileData.city as string | null | undefined) ?? null,
            profileImage:
              (profileData.profileImage as string | null | undefined) ?? null,
            profileImageId:
              (profileData.profileImageId as string | null | undefined) ?? null,
            ...(profilePhotoUpdatedAt ? { profilePhotoUpdatedAt } : {}),
            bannerImage:
              (profileData.bannerImage as string | null | undefined) ?? null,
            bannerImageId:
              (profileData.bannerImageId as string | null | undefined) ?? null,
            profileVisibility:
              existingUser.userProfile?.profileVisibility ?? 'UNLOCKED',
            ...(profileData.gender
              ? { gender: profileData.gender as any }
              : {}),
          },
          update: {
            ...profileData,
            ...(profilePhotoUpdatedAt ? { profilePhotoUpdatedAt } : {}),
          } as Prisma.UserProfileUncheckedUpdateInput,
        });
      }

      return tx.user.findUnique({
        where: { id: userId },
        select: userProfileResponseSelect,
      });
    });

    if (!user) {
      throw new NotFoundException('User not found');
    }

    return this.toUserProfileResponse(user, { includeThemePreference: true });
  }

  async getPublicProfile(
    userId: string,
    viewerId?: string | null,
  ): Promise<PublicUserProfileResponseDto> {
    let user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: userProfileResponseSelect,
    });

    if (!user) {
      const brandRecord = await this.prisma.brand.findUnique({
        where: { id: userId },
        select: { ownerId: true },
      });
      if (brandRecord?.ownerId) {
        user = await this.prisma.user.findUnique({
          where: { id: brandRecord.ownerId },
          select: userProfileResponseSelect,
        });
      }
    }

    if (!user) {
      throw new NotFoundException('User not found');
    }

    return this.toPublicUserProfileResponse(user, viewerId);
  }

  async resolvePublicProfileByUsername(
    username: string,
    viewerId?: string | null,
  ): Promise<PublicUserProfileResponseDto> {
    const normalizedUsername = username.trim();
    if (!normalizedUsername) {
      throw new NotFoundException('User not found');
    }

    const user = await this.prisma.user.findUnique({
      where: { username: normalizedUsername },
      select: userProfileResponseSelect,
    });

    if (!user) {
      throw new NotFoundException('User not found');
    }

    const isOwnerViewer = Boolean(viewerId && viewerId === user.id);
    if (!isOwnerViewer && !resolveShowUsername(user)) {
      throw new NotFoundException('User not found');
    }

    return this.toPublicUserProfileResponse(user, viewerId);
  }

  async getProfilePhotoViewState(userId: string, viewerId?: string | null) {
    return this.profilePhotoViewService.getViewState(userId, viewerId);
  }

  async markProfilePhotoViewed(userId: string, viewerId: string) {
    return this.profilePhotoViewService.markViewed(userId, viewerId);
  }

  async updateProfileVisibility(
    userId: string,
    profileVisibility: ProfileVisibility,
  ) {
    const user = await this.prisma.$transaction(async (tx) => {
      const existingUser = await tx.user.findUnique({
        where: { id: userId },
        select: {
          id: true,
          userProfile: { select: { firstName: true, lastName: true } },
        },
      });

      if (!existingUser) {
        throw new NotFoundException('User not found');
      }

      return tx.userProfile.upsert({
        where: { userId },
        create: {
          userId,
          firstName: existingUser.userProfile?.firstName ?? '',
          lastName: existingUser.userProfile?.lastName ?? '',
          profileVisibility,
        },
        update: { profileVisibility },
      });
    });

    return user;
  }

  async updateProfilePrivacy(
    userId: string,
    input: { showUsername?: boolean; showLocation?: boolean },
  ): Promise<{ showUsername: boolean; showLocation: boolean }> {
    if (!userId) {
      throw new UnauthorizedException('Unauthorized');
    }

    const data: { showUsername?: boolean; showLocation?: boolean } = {};
    if (typeof input.showUsername === 'boolean') {
      data.showUsername = input.showUsername;
    }
    if (typeof input.showLocation === 'boolean') {
      data.showLocation = input.showLocation;
    }
    if (Object.keys(data).length === 0) {
      throw new BadRequestException(
        'Provide showUsername and/or showLocation as booleans',
      );
    }

    const profile = await this.prisma.$transaction(async (tx) => {
      const existingUser = await tx.user.findUnique({
        where: { id: userId },
        select: {
          id: true,
          userProfile: { select: { firstName: true, lastName: true } },
        },
      });

      if (!existingUser) {
        throw new NotFoundException('User not found');
      }

      return tx.userProfile.upsert({
        where: { userId },
        create: {
          userId,
          firstName: existingUser.userProfile?.firstName ?? '',
          lastName: existingUser.userProfile?.lastName ?? '',
          ...data,
        },
        update: data,
        select: { showUsername: true, showLocation: true },
      });
    });

    return {
      showUsername: profile.showUsername,
      showLocation: profile.showLocation,
    };
  }

  async updatePreferences(
    userId: string,
    themePreference: unknown,
  ): Promise<{ themePreference: ThemePreference }> {
    if (!userId) {
      throw new UnauthorizedException('Unauthorized');
    }

    if (!isThemePreference(themePreference)) {
      throw new BadRequestException(
        'themePreference must be one of: light, dark, system',
      );
    }

    const user = await this.prisma.user.update({
      where: { id: userId },
      data: { themePreference },
      select: { themePreference: true },
    });

    return {
      themePreference: normalizeThemePreference(user.themePreference),
    };
  }

  async getRunwayGuide(userId: string): Promise<{ seen: boolean }> {
    if (!userId) throw new UnauthorizedException('Unauthorized');
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { runwayGuideSeen: true },
    });
    if (!user) throw new NotFoundException('Account not found');
    return { seen: user.runwayGuideSeen };
  }

  async markRunwayGuide(userId: string): Promise<{ seen: true; claimed: boolean }> {
    if (!userId) throw new UnauthorizedException('Unauthorized');
    // Atomic compare-and-set: only one signed-in device can claim the guide.
    const updated = await this.prisma.user.updateMany({
      where: { id: userId, runwayGuideSeen: false },
      data: { runwayGuideSeen: true },
    });
    if (updated.count === 1) return { seen: true, claimed: true };
    const user = await this.getRunwayGuide(userId);
    if (!user.seen) throw new NotFoundException('Account not found');
    return { seen: true, claimed: false };
  }

  private static readonly MAX_DELIVERY_ADDRESSES = 10;

  private deliveryAddressIdentity(address: Record<string, string>): string {
    const normalize = (value: string) => value.normalize('NFC').trim().replace(/\s+/g, ' ').toLowerCase();
    return JSON.stringify([
      address.firstName, address.lastName, address.customerName, address.contactEmail,
      address.phone, address.street, address.apartment, address.city, address.state,
      address.postalCode, address.country,
    ].map(normalize));
  }

  private sanitizeDeliveryAddresses(
    input: unknown,
    userId: string,
    canonical: Array<Record<string, string>> = [],
  ): Array<Record<string, string>> {
    const items = Array.isArray(input) ? input : [];
    const clean = (value: unknown, max: number): string =>
      String(value ?? '').trim().slice(0, max);
    const canonicalByIdentity = new Map(canonical.map(address => [this.deliveryAddressIdentity(address), address.id]));

    const candidates = items
      .map((entry) => {
        const record =
          entry && typeof entry === 'object'
            ? (entry as Record<string, unknown>)
            : {};
        const explicitName = clean(record.customerName, 160);
        const nameParts = explicitName.split(/\s+/).filter(Boolean);
        const rawFirstName = clean(record.firstName, 80);
        const rawLastName = clean(record.lastName, 80);
        const hasSplitName = Boolean(rawFirstName || rawLastName);
        const firstName = hasSplitName ? rawFirstName : clean(nameParts[0], 80);
        const lastName = hasSplitName ? rawLastName : clean(nameParts.slice(1).join(' '), 80);
        const customerName = explicitName || [firstName, lastName].filter(Boolean).join(' ');
        const rawPhone = clean(record.phone ?? record.contactPhone, 40);
        const phone = normalizePhoneToE164(rawPhone) ?? '';
        const stamp = Date.parse(clean(record.updatedAt, 40));
        const address = {
          id: clean(record.id, 64),
          firstName,
          lastName,
          customerName,
          contactEmail: clean(record.contactEmail, 254),
          phone: phone.slice(0, PHONE_E164_MAX_LENGTH),
          street: clean(record.street, 200),
          apartment: clean(record.apartment, 120),
          city: clean(record.city, 120),
          state: clean(record.state, 120),
          postalCode: clean(record.postalCode, 20),
          country: clean(record.country, 80) || 'Nigeria',
          updatedAt: new Date(Number.isFinite(stamp) ? stamp : 0).toISOString(),
        };
        return address.customerName && address.street && address.city && address.state && address.phone
          ? address : null;
      })
      .filter((entry): entry is NonNullable<typeof entry> => Boolean(entry))
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));

    // Select an already stored identifier when exact contact and destination
    // details match; blank legacy identifiers derive an owner-scoped fallback.
    const ids = new Set<string>();
    const identities = new Set<string>();
    const explicitIds = new Map<string, string>();
    const explicitIdentitiesById = new Map<string, string>();
    for (const address of candidates) {
      const identity = this.deliveryAddressIdentity(address);
      if (address.id && !explicitIds.has(identity)) explicitIds.set(identity, address.id);
      if (address.id && !explicitIdentitiesById.has(address.id)) explicitIdentitiesById.set(address.id, identity);
    }
    const result: Array<Record<string, string>> = [];
    for (const address of candidates) {
      const identity = this.deliveryAddressIdentity(address);
      const canonicalId = canonicalByIdentity.get(identity);
      const canonicalStillAvailable = canonicalId && (!explicitIdentitiesById.has(canonicalId) || explicitIdentitiesById.get(canonicalId) === identity);
      const id = (canonicalStillAvailable ? canonicalId : undefined) || explicitIds.get(identity) ||
        `addr_${createHash('sha256').update(JSON.stringify([userId, identity])).digest('hex').slice(0, 32)}`;
      if (ids.has(id) || identities.has(identity)) continue;
      ids.add(id);
      identities.add(identity);
      result.push({ ...address, id });
      if (result.length >= UserProfileService.MAX_DELIVERY_ADDRESSES) break;
    }
    return result;
  }

  async getDeliveryAddresses(userId: string) {
    if (!userId) {
      throw new UnauthorizedException('Unauthorized');
    }
    const profile = await this.prisma.userProfile.findUnique({
      where: { userId },
      select: { deliveryAddresses: true },
    });
    return { items: this.sanitizeDeliveryAddresses(profile?.deliveryAddresses, userId) };
  }

  async replaceDeliveryAddresses(userId: string, items: unknown) {
    if (!userId) {
      throw new UnauthorizedException('Unauthorized');
    }
    const profile = await this.prisma.userProfile.findUnique({
      where: { userId },
      select: { deliveryAddresses: true },
    });
    const canonical = this.sanitizeDeliveryAddresses(profile?.deliveryAddresses, userId);
    const sanitized = this.sanitizeDeliveryAddresses(items, userId, canonical);
    await this.prisma.userProfile.update({
      where: { userId },
      data: { deliveryAddresses: sanitized as any },
    });
    return { items: sanitized };
  }

  async getPatchedBrands(userId: string, viewerId?: string): Promise<any[]> {
    const isOwner = viewerId === userId;

    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        userProfile: {
          select: { profileVisibility: true },
        },
      },
    });

    if (!user) {
      throw new NotFoundException('User not found');
    }

    if (!isOwner && user.userProfile?.profileVisibility === 'LOCKED') {
      return [];
    }

    const patchConnections = await this.prisma.patchConnection.findMany({
      where: {
        requesterId: userId,
        status: 'ACCEPTED', // Only show accepted patches
      },
      include: {
        target: {
          select: {
            id: true,
            username: true,
            userProfile: {
              select: canonicalUserProfileSelect,
            },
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
              },
            },
            _count: {
              select: {
                patchConnectionsReceived: {
                  where: { status: 'ACCEPTED' },
                },
              },
            },
          },
        },
      },
    });

    return patchConnections.map((connection) => {
      const target = connection.target;
      const profileImage = resolveProfileImage(target);
      const bannerImage = resolveBannerImage(target);
      const location = resolveShowLocation(target)
        ? composeLocationLine({
            city: target.brand?.city,
            state: target.brand?.state,
            country: target.brand?.country,
          }) ||
          composeLocationLine({
            city: resolveNullableProfileField(target, 'city'),
            state: resolveNullableProfileField(target, 'state'),
            country: resolveNullableProfileField(target, 'country'),
          })
        : null;

      return {
        id: target.id,
        username: target.username,
        firstName: resolveRequiredProfileField(target, 'firstName'),
        lastName: resolveRequiredProfileField(target, 'lastName'),
        profileImage: profileImage.url,
        profileImageId: profileImage.fileId,
        profileImageFile: profileImage.file,
        brandName: target.brand?.name || target.username,
        brandLogo: target.brand?.logo,
        brandTitle: target.brand?.tagline || target.brand?.name || null,
        location,
        description: target.brand?.description || null,
        bannerImage: bannerImage.url ?? target.brand?.banner ?? null,
        patchedAt: connection.createdAt,
        patchCount: target._count?.patchConnectionsReceived || 0,
      };
    });
  }
}
