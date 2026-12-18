import { LegalDocumentKey, UserType } from '@prisma/client';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { CreateUserDto } from './create-auth.dto';
import { GoogleAuthDto } from './google-auth.dto';
import { PASSWORD_POLICY_MAX_LENGTH } from '../helper/password-policy.helper';

function signup(type: UserType, lastName: string) {
  return plainToInstance(CreateUserDto, {
    firstName: '  Ame\u0301lie  ', lastName, type, email: 'shopper@example.com',
    password: 'Synthetic signup credential 42',
    ...(type === UserType.BRAND ? { brandFullName: 'Indigo Studio' } : {}),
  });
}

it.each([UserType.REGULAR, UserType.BRAND])('accepts international names for %s', async (type) => {
  const dto = signup(type, 'O’Connor-王');
  expect(dto.firstName).toBe('Amélie');
  expect(await validate(dto)).toEqual([]);
});

it.each(['1234', 'Ada\nExample', 'a'.repeat(101)])('rejects invalid or oversized names at the field', async (lastName) => {
  const errors = await validate(signup(UserType.BRAND, lastName));
  expect(errors).toEqual(expect.arrayContaining([expect.objectContaining({ property: 'lastName' })]));
});

it('uses the same upper password boundary on the signup DTO before hashing', async () => {
  const dto = signup(UserType.REGULAR, 'Ade');
  dto.password = 'a'.repeat(PASSWORD_POLICY_MAX_LENGTH + 1);
  const errors = await validate(dto);
  expect(errors).toEqual(expect.arrayContaining([
    expect.objectContaining({ property: 'password', constraints: expect.objectContaining({ maxLength: expect.any(String) }) }),
  ]));
});

it('bounds large legal acceptance lists on both signup DTOs', async () => {
  const legalAcceptances = Array.from({ length: 17 }, () => ({
    documentKey: Object.values(LegalDocumentKey)[0], version: 'test',
  }));
  const shopper = signup(UserType.REGULAR, 'Ade');
  shopper.legalAcceptances = legalAcceptances;
  const google = plainToInstance(GoogleAuthDto, { idToken: 'synthetic-token', intent: 'SIGNUP', legalAcceptances });
  for (const request of [shopper, google]) {
    expect(await validate(request)).toEqual(expect.arrayContaining([
      expect.objectContaining({ property: 'legalAcceptances',
        constraints: expect.objectContaining({ arrayMaxSize: expect.any(String) }) }),
    ]));
  }
});
