import 'reflect-metadata';
import { PATH_METADATA } from '@nestjs/common/constants';
import { AuthController } from './auth.controller';
import { IS_PUBLIC_KEY } from './decorator/is-public.decorator';
import { THROTTLE_BY_CLIENT_ADDRESS_KEY } from './decorator/throttle-by-client-address.decorator';

/**
 * Which public authentication routes are counted by client address only.
 *
 * Routes that check a guessable credential must not let an attached access
 * token buy a per-account budget. Routes whose secret is a high-entropy token
 * keep the default so signed-in users behind a shared carrier address are not
 * pooled. A new public route has to be placed in one list or the other.
 */
describe('AuthController rate-limit identity per route', () => {
  const ADDRESS_ONLY = [
    'login',
    'signup',
    'google',
    'login-options',
    'email-login-code/request',
    'email-login-code/confirm',
    'password/setup',
    'account-reactivation/request',
    'admin/reset-password/request',
    'admin/reset-password/confirm',
    'admin/reset-password/first-login',
    'password-reset/request',
    'password-reset/confirm',
    'verify-email-code',
  ];
  const HIGH_ENTROPY_TOKEN = [
    'refresh',
    'logout',
    'studio-handoff/exchange',
    'change-email/confirm',
    'verify-email',
    'app-link/verify-email',
    'app-link/reset-password',
  ];

  // Descriptors, not property reads: the controller has getters that must not
  // run without an instance.
  const handlers = Object.values(
    Object.getOwnPropertyDescriptors(AuthController.prototype),
  )
    .map((descriptor) => descriptor.value)
    .filter(
      (fn) =>
        typeof fn === 'function' &&
        fn !== AuthController &&
        Reflect.hasMetadata(PATH_METADATA, fn),
    );
  const publicRoutes = handlers.filter((fn) =>
    Reflect.getMetadata(IS_PUBLIC_KEY, fn),
  );
  const pathOf = (fn: object) => String(Reflect.getMetadata(PATH_METADATA, fn));
  const addressOnly = (fn: object) =>
    Reflect.getMetadata(THROTTLE_BY_CLIENT_ADDRESS_KEY, fn) === true;

  it('marks every guessable-credential route', () => {
    const marked = publicRoutes.filter(addressOnly).map(pathOf).sort();
    expect(marked).toEqual([...ADDRESS_ONLY].sort());
  });

  it('leaves high-entropy token routes on the default identity', () => {
    const unmarked = publicRoutes
      .filter((fn) => !addressOnly(fn))
      .map(pathOf)
      .sort();
    expect(unmarked).toEqual([...HIGH_ENTROPY_TOKEN].sort());
  });

  it('does not mark the controller as a whole', () => {
    expect(
      Reflect.getMetadata(THROTTLE_BY_CLIENT_ADDRESS_KEY, AuthController),
    ).toBeUndefined();
  });
});
