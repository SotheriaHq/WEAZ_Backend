import { ConfigService } from '@nestjs/config';

import { TokenService } from './general.helper';

describe('refresh-token HMAC pepper', () => {
  const ORIGINAL_ENV = process.env;

  const buildService = (env: Record<string, string | undefined>) => {
    const config = {
      get: (key: string) => env[key],
    } as unknown as ConfigService;

    return new TokenService(
      {} as never, // JwtService — unused by the hashing paths under test
      {} as never, // PrismaService
      config,
    ) as unknown as {
      hashRefreshSecret: (secret: string) => string;
      verifyRefreshSecret: (
        secret: string,
        storedHash: string,
      ) => Promise<boolean>;
    };
  };

  beforeEach(() => {
    process.env = { ...ORIGINAL_ENV, APP_ENV: undefined, NODE_ENV: 'test' };
  });

  afterAll(() => {
    process.env = ORIGINAL_ENV;
  });

  it('refuses to fall back to JWT_ACCESS_SECRET in a deployed environment', () => {
    process.env.APP_ENV = 'sit';
    const service = buildService({ JWT_ACCESS_SECRET: 'jwt-secret' });

    expect(() => service.hashRefreshSecret('refresh-secret')).toThrow(
      'Authentication configuration error',
    );
  });

  it('still falls back locally, where there is no rotation story', () => {
    const service = buildService({ JWT_ACCESS_SECRET: 'jwt-secret' });
    expect(service.hashRefreshSecret('refresh-secret')).toMatch(/^hmac1:/);
  });

  it('accepts hashes written with the PREVIOUS pepper', async () => {
    const secret = 'refresh-secret';
    const oldHash = buildService({
      REFRESH_TOKEN_HASH_SECRET: 'pepper-v1',
    }).hashRefreshSecret(secret);

    const rotated = buildService({
      REFRESH_TOKEN_HASH_SECRET: 'pepper-v2',
      REFRESH_TOKEN_HASH_SECRET_PREVIOUS: 'pepper-v1',
    });

    await expect(rotated.verifyRefreshSecret(secret, oldHash)).resolves.toBe(
      true,
    );
    expect(rotated.hashRefreshSecret(secret)).toBe(
      buildService({ REFRESH_TOKEN_HASH_SECRET: 'pepper-v2' }).hashRefreshSecret(
        secret,
      ),
    );
  });

  it('accepts legacy hashes peppered with JWT_ACCESS_SECRET', async () => {
    const secret = 'refresh-secret';
    const legacyHash = buildService({
      JWT_ACCESS_SECRET: 'jwt-secret',
    }).hashRefreshSecret(secret);

    const adopted = buildService({
      REFRESH_TOKEN_HASH_SECRET: 'pepper-v1',
      JWT_ACCESS_SECRET: 'jwt-secret',
    });

    await expect(adopted.verifyRefreshSecret(secret, legacyHash)).resolves.toBe(
      true,
    );
  });

  it('rejects a hash from an unrelated key', async () => {
    const secret = 'refresh-secret';
    const foreignHash = buildService({
      REFRESH_TOKEN_HASH_SECRET: 'someone-elses-pepper',
    }).hashRefreshSecret(secret);

    const service = buildService({
      REFRESH_TOKEN_HASH_SECRET: 'pepper-v1',
      REFRESH_TOKEN_HASH_SECRET_PREVIOUS: 'pepper-v0',
      JWT_ACCESS_SECRET: 'jwt-secret',
    });

    await expect(service.verifyRefreshSecret(secret, foreignHash)).resolves.toBe(
      false,
    );
  });
});
