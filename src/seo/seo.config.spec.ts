import { describe, expect, it } from '@jest/globals';
import { parseSeoPath } from './seo-path.parser';
import {
  SEO_STATIC_INDEXABLE_PATHS,
  getDefaultSeoImageUrl,
  isSeoIndexingEnabled,
  isSeoNoindexPath,
  normalizeSeoPath,
} from './seo.config';

describe('seo.config', () => {
  it('normalizes absolute and relative paths', () => {
    expect(normalizeSeoPath('/brand/acme/')).toBe('/brand/acme');
    expect(normalizeSeoPath('https://§WIEZ_ME§/p/slug?x=1')).toBe('/p/slug');
  });

  it('marks private app surfaces as noindex', () => {
    expect(isSeoNoindexPath('/studio/store')).toBe(true);
    expect(isSeoNoindexPath('/search?q=shoes')).toBe(true);
    expect(isSeoNoindexPath('/brand/acme')).toBe(false);
  });

  it.each(['/email/verify', '/email/sign-in', '/email/reset'])(
    'keeps the mailed link page %s out of search',
    (path) => expect(isSeoNoindexPath(path)).toBe(true),
  );

  it('lists each public page once, and only pages it can describe', () => {
    expect(new Set(SEO_STATIC_INDEXABLE_PATHS).size).toBe(
      SEO_STATIC_INDEXABLE_PATHS.length,
    );
    for (const path of SEO_STATIC_INDEXABLE_PATHS) {
      expect(parseSeoPath(path).kind).not.toBe('unknown');
      expect(isSeoNoindexPath(path)).toBe(false);
    }
  });

  it('falls back to a picture that the web app has', () => {
    expect(new URL(getDefaultSeoImageUrl()).pathname).toBe('/brand/aru-og.png');
  });

  it.each(['sit', 'uat', 'development', 'test', 'staging', 'preview', 'prodution', '', undefined])(
    'keeps indexing off in %s even when explicitly requested',
    (appEnv) => {
      const current = process.env;
      process.env = { ...current, SEO_INDEXING_ENABLED: 'true' };
      if (appEnv === undefined) delete process.env.APP_ENV;
      else process.env.APP_ENV = appEnv;

      try {
        expect(isSeoIndexingEnabled()).toBe(false);
      } finally {
        process.env = current;
      }
    },
  );

  it.each<[string | undefined, boolean]>([
    [undefined, true],
    [' TRUE ', true],
    ['false', false],
    ['invalid', false],
  ])('applies the supported production indexing flag %s', (flag, enabled) => {
    const current = process.env;
    process.env = { ...current, APP_ENV: ' Production ' };
    if (flag === undefined) delete process.env.SEO_INDEXING_ENABLED;
    else process.env.SEO_INDEXING_ENABLED = flag;

    try {
      expect(isSeoIndexingEnabled()).toBe(enabled);
    } finally {
      process.env = current;
    }
  });
});
