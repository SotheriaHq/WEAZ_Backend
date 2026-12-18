import { retrySignupGeneratedIdentifier } from './signup-identifier-retry';
import { UserHelperService } from './user-helper.service';

it('checks shopper and brand handles in one bounded query each', async () => {
  const findMany = jest.fn().mockResolvedValueOnce([{ username: 'abello' }]).mockResolvedValueOnce([]);
  const helper = new UserHelperService({ user: { findMany } } as any);
  expect(await helper.generateUniqueUsername('Ada', 'Bello')).toMatch(/^abello[0-9a-f]{8}$/);
  expect(await helper.generateUsernameFromBrand('Indigo Studio')).toBe('indigostudio');
  expect(findMany).toHaveBeenCalledTimes(2);
  for (const [query] of findMany.mock.calls) expect(query.where.username.in).toHaveLength(9);
});

it('checks all industry-number candidates against Brand and stops when occupied', async () => {
  const findMany = jest.fn().mockImplementation(({ where }) =>
    Promise.resolve(where.industriNumber.in.map((industriNumber: string) => ({ industriNumber }))),
  );
  const userRead = jest.fn();
  const helper = new UserHelperService({ brand: { findMany }, user: { findMany: userRead } } as any);
  await expect(helper.generateIndustriNumber()).rejects.toThrow('Could not allocate a brand number');
  expect(findMany).toHaveBeenCalledTimes(1);
  expect(findMany.mock.calls[0][0].where.industriNumber.in).toHaveLength(8);
  for (const candidate of findMany.mock.calls[0][0].where.industriNumber.in) {
    expect(candidate).toMatch(/^IDT\d{12}$/);
  }
  expect(userRead).not.toHaveBeenCalled();
});

it.each(['username', 'Brand_industriNumber_key'])('retries only the %s generated identifier collision', async (target) => {
  const conflict = { code: 'P2002', meta: { target: [target] } };
  const attempt = jest.fn().mockRejectedValueOnce(conflict).mockResolvedValueOnce('created');
  await expect(retrySignupGeneratedIdentifier(attempt)).resolves.toBe('created');
  expect(attempt).toHaveBeenCalledTimes(2);
});

it('does not retry email conflicts or ambiguous unique errors, and caps eligible retries', async () => {
  const duplicateEmail = { code: 'P2002', meta: { target: ['email'] } };
  const noTarget = { code: 'P2002' };
  for (const problem of [duplicateEmail, noTarget]) {
    const attempt = jest.fn().mockRejectedValue(problem);
    await expect(retrySignupGeneratedIdentifier(attempt)).rejects.toBe(problem);
    expect(attempt).toHaveBeenCalledTimes(1);
  }
  const conflictingHandle = { code: 'P2002', meta: { target: ['username'] } };
  const exhausted = jest.fn().mockRejectedValue(conflictingHandle);
  await expect(retrySignupGeneratedIdentifier(exhausted)).rejects.toBe(conflictingHandle);
  expect(exhausted).toHaveBeenCalledTimes(3);
});
