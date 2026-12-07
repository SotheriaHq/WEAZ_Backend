import { readFileSync } from 'fs';
import { join } from 'path';


const read = (...segments: string[]) =>
  readFileSync(join(__dirname, ...segments), 'utf8');

const methodBody = (source: string, signature: string): string => {
  const start = source.indexOf(signature);
  if (start === -1) {
    throw new Error(`Could not find "${signature}" — did it get renamed?`);
  }
  const lines = source.slice(start).split(/\r?\n/);
  const end = lines.findIndex((line, index) => index > 0 && line === '  }');
  if (end === -1) {
    throw new Error(`Could not find the end of "${signature}"`);
  }
  return lines.slice(0, end + 1).join('\n');
};

const matchAll = (body: string, pattern: RegExp): string[] =>
  Array.from(body.matchAll(pattern)).map((match) => match[1]);

describe('store setup completeness', () => {
  const storeSource = read('store.service.ts');
  const verificationSource = read(
    '..',
    'brand-verification',
    'brand-verification.service.ts',
  );

  const completenessBody = methodBody(
    storeSource,
    'private computeStoreCompleteness(',
  );
  const readinessBody = methodBody(verificationSource, 'async getStoreReadiness(');

  const completenessCodes = new Set(
    matchAll(completenessBody, /missingFields\.push\('([^']+)'\)/g),
  );
  const readinessCodes = new Set(matchAll(readinessBody, /code: '([^']+)'/g));

  it('publish/studio and verification agree on which fields are required', () => {
    const expected = new Set(readinessCodes);
    expected.delete('publish');

    expect([...completenessCodes].sort()).toEqual([...expected].sort());
  });

  it('requires business hours on both sides', () => {
    expect(completenessCodes.has('businessHours')).toBe(true);
    expect(readinessCodes.has('businessHours')).toBe(true);
  });

  it('defaults the working-hours requirement to on', () => {
    expect(storeSource).toMatch(
      /process\.env\.STORE_WORKING_HOURS_REQUIRED \?\? 'true'/,
    );
  });

  it('points every outstanding step at a route that exists', () => {
    const REAL_ROUTES = [
      '/studio/store/setup',
      '/studio/store/essentials',
      '/settings?tab=store-hours',
      '/settings?tab=billing',
    ];

    const hrefs = matchAll(readinessBody, /href: '([^']+)'/g);
    expect(hrefs.length).toBeGreaterThan(0);
    for (const href of hrefs) {
      expect(REAL_ROUTES).toContain(href);
    }
  });
});
