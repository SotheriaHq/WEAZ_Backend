import { UserType } from '@prisma/client';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { CreateUserDto } from './create-auth.dto';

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
