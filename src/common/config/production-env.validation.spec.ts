import { shouldExposeSwagger, validateProductionSecurityEnv } from './production-env.validation';

describe('Swagger exposure', () => {
  it('does not mount Swagger in production, even if enabled', () => {
    expect(shouldExposeSwagger(' Production ', 'true')).toBe(false);
  });

  it('requires an explicit flag outside production', () => {
    expect(shouldExposeSwagger('test', undefined)).toBe(false);
    expect(shouldExposeSwagger('development', 'true')).toBe(true);
  });
});

describe('validateProductionSecurityEnv', () => {
  it('fails production startup when verification draft secret is missing or legacy', () => {
    expect(() =>
      validateProductionSecurityEnv({ NODE_ENV: 'production' }),
    ).toThrow('VERIFICATION_DRAFT_SECRET');

    for (const legacy of [
      'threadly-verification-draft-secret',
      'wiez-verification-draft-secret',
    ])
      expect(() =>
        validateProductionSecurityEnv({
          NODE_ENV: 'production',
          VERIFICATION_DRAFT_SECRET: legacy,
        }),
      ).toThrow('unsafe legacy value');
  });

  it('allows non-production without production-only secrets', () => {
    expect(() =>
      validateProductionSecurityEnv({ NODE_ENV: 'test' }),
    ).not.toThrow();
  });

  it('requires explicit production break-glass controls', () => {
    expect(() =>
      validateProductionSecurityEnv({
        NODE_ENV: 'production',
        VERIFICATION_DRAFT_SECRET: 'x'.repeat(32),
        BREAK_GLASS_ENABLED: 'true',
      }),
    ).toThrow('BREAK_GLASS_PRODUCTION_ENABLED');

    expect(() =>
      validateProductionSecurityEnv({
        NODE_ENV: 'production',
        VERIFICATION_DRAFT_SECRET: 'x'.repeat(32),
        BREAK_GLASS_ENABLED: 'true',
        BREAK_GLASS_PRODUCTION_ENABLED: 'true',
        BREAK_GLASS_JWT_SECRET: 'y'.repeat(32),
        BREAK_GLASS_RECOVERY_EMAIL: 'security@example.com',
      }),
    ).not.toThrow();
  });
});
