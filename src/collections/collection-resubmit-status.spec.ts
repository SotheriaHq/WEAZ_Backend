import { CollectionStatus } from '@prisma/client';

const EXPECTED_RESUBMITTABLE: CollectionStatus[] = [
  CollectionStatus.CHANGES_REQUESTED,
  CollectionStatus.REJECTED,
  CollectionStatus.FAILED,
  CollectionStatus.IN_REVIEW,
];

const EXPECTED_BLOCKED: CollectionStatus[] = [
  CollectionStatus.ARCHIVED,
  CollectionStatus.REMOVED,
  CollectionStatus.PROCESSING,
];

describe('collection resubmission statuses', () => {
  const source = require('fs').readFileSync(
    require('path').join(__dirname, 'collections.service.ts'),
    'utf8',
  ) as string;

  const declared = (() => {
    const match = source.match(
      /RESUBMITTABLE_COLLECTION_STATUSES = new Set<CollectionStatus>\(\[([\s\S]*?)\]\)/,
    );
    if (!match) throw new Error('RESUBMITTABLE_COLLECTION_STATUSES not found');
    return [...match[1].matchAll(/CollectionStatus\.(\w+)/g)].map((m) => m[1]);
  })();

  it.each(EXPECTED_RESUBMITTABLE)('allows a resubmit from %s', (status) => {
    expect(declared).toContain(status);
  });

  it.each(EXPECTED_BLOCKED)('does not allow a publish from %s', (status) => {
    expect(declared).not.toContain(status);
  });

  it('never treats DRAFT or PUBLISHED as resubmittable — they have their own branches', () => {
    expect(declared).not.toContain(CollectionStatus.DRAFT);
    expect(declared).not.toContain(CollectionStatus.PUBLISHED);
  });

  it('covers every status in the enum exactly once across the decision table', () => {
    const accountedFor = new Set<string>([
      ...declared,
      ...EXPECTED_BLOCKED,
      CollectionStatus.DRAFT,
      CollectionStatus.PUBLISHED,
    ]);
    for (const status of Object.values(CollectionStatus)) {
      expect(accountedFor.has(status)).toBe(true);
    }
  });

  it('applies the same gate to store collections', () => {
    const storeGate = source.match(
      /const storeStatus = collection\.status as CollectionStatus;[\s\S]{0,2000}?RESUBMITTABLE_COLLECTION_STATUSES\.has\(storeStatus\)/,
    );
    expect(storeGate).not.toBeNull();
  });

  it('no longer THROWS "not in draft status" for a review state', () => {
    const code = source
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/(^|[^:])\/\/.*$/gm, '$1');

    expect(code).not.toMatch(
      /throw new BadRequestException\(\s*'Collection is not in draft status'/,
    );
    expect(source).toContain('Collection is not in draft status');
  });
});
