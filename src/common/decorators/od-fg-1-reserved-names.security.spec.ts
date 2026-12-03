import 'reflect-metadata';

import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';

import { CreateUserDto } from '../../auth/dto/create-auth.dto';
import { GoogleAuthDto } from '../../auth/dto/google-auth.dto';
import { UpdateProfileDto } from '../../auth/dto/update-profile.dto';
import { UserHelperService } from '../../auth/helper/user-helper.service';
import { UpdateBrandProfileDto } from '../../brands/dto/update-brand-profile.dto';
import { UpdateStoreNameDto } from '../../store/dto/update-store-name.dto';
import {
  RESERVED_NAME_MESSAGE,
  isReservedName,
} from './is-not-reserved-name.decorator';

/**
 * OD-FG-1 (owner decision, 3 December 2026): user-chosen brand names,
 * usernames and store names may not pose as the platform.
 */
describe('OD-FG-1: reserved platform names', () => {
  const RESERVED = [
    'ARU',
    'ARU Official',
    'aru_support',
    'Wiez-Help',
    'WEAZ HQ',
    'threadly',
    'The Aru Team',
    'Official ARU',
    'Real Wiez',
    'aru.verified',
    'Aru Customer Care',
    'ARU Payments',
    'aru nigeria',
    'Arú Support', // accent folded
    'ＡＲＵ Ｓｕｐｐｏｒｔ', // full-width letters folded
  ];
  const ALLOWED = [
    'Aru Couture',
    'Aruba Styles',
    'Weazel Wears',
    'Kemi Threads',
    'Lagos Official',
    'aru2',
  ];

  it.each(RESERVED)('refuses %s', (name) => {
    expect(isReservedName(name)).toBe(true);
  });

  it.each(ALLOWED)('allows %s', (name) => {
    expect(isReservedName(name)).toBe(false);
  });

  it('ignores non-strings and empty values (other validators own those)', () => {
    expect(isReservedName(undefined)).toBe(false);
    expect(isReservedName(null)).toBe(false);
    expect(isReservedName(42)).toBe(false);
    expect(isReservedName('')).toBe(false);
    expect(isReservedName('***')).toBe(false);
  });

  describe.each([
    ['signup brand name', CreateUserDto, 'brandFullName'],
    ['Google signup brand name', GoogleAuthDto, 'brandFullName'],
    ['brand profile name', UpdateBrandProfileDto, 'brandFullName'],
    ['profile username', UpdateProfileDto, 'username'],
    ['store rename', UpdateStoreNameDto, 'newName'],
  ] as const)('%s', (_label, Dto, property) => {
    const errorFor = async (value: string) => {
      const errors = await validate(
        plainToInstance(Dto as any, { [property]: value }) as object,
      );
      return errors.find((error) => error.property === property)?.constraints
        ?.isNotReservedName;
    };

    it('rejects a reserved name with a plain message', async () => {
      await expect(errorFor('ARU Official')).resolves.toBe(
        RESERVED_NAME_MESSAGE,
      );
    });

    it('accepts a name that only contains the word', async () => {
      await expect(errorFor('Aru Couture')).resolves.toBeUndefined();
    });
  });

  describe('generated usernames', () => {
    const prisma = { user: { findUnique: jest.fn().mockResolvedValue(null) } };
    const helper = new UserHelperService(prisma as any);

    beforeEach(() => prisma.user.findUnique.mockClear());

    it('never derives a reserved username from a truncated brand name', async () => {
      // "thearuofficialstore" truncates to the reserved "thearuofficial".
      await expect(
        helper.generateUsernameFromBrand('The Aru Official Store'),
      ).resolves.toBe('brand');
    });

    it('keeps ordinary brand slugs', async () => {
      await expect(
        helper.generateUsernameFromBrand('Aru Couture'),
      ).resolves.toBe('arucouture');
    });

    it('never derives a reserved username from a person name', async () => {
      // first initial + last name: "w" + "iezsupport" = "wiezsupport".
      await expect(
        helper.generateUniqueUsername('Wale', 'Iez Support'),
      ).resolves.toBe('user');
      await expect(
        helper.generateUniqueUsername('Ada', 'Okafor'),
      ).resolves.toBe('aokafor');
    });
  });
});
