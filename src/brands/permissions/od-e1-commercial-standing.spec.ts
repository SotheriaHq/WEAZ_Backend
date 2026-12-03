import { readFileSync } from 'fs';
import { join } from 'path';
import { BrandVerificationStatus } from '@prisma/client';
import {
  AUTO_LOCKOUT_REASON_MARKER,
  LOGIN_LOCKOUT_SUSPENSION_REASON,
  adminSuspensionReason,
} from 'src/auth/helper/login-lockout.constants';
import { getBrandVerificationTruth } from 'src/brand-verification/verification-truth.util';
import {
  eligibleBrandSql,
  eligibleBrandWhere,
  eligibleDesignWhere,
  eligibleProductWhere,
  eligibleStoreCollectionWhere,
  isEligibleProduct,
  PRODUCT_ELIGIBILITY_BRAND_FIELDS,
} from 'src/market/eligibility/market-eligibility';
import {
  delegatePermissionsUnderOwner,
  ownerInGoodStanding,
  ownerInGoodStandingSqlFor,
  ownerInGoodStandingWhere,
} from './owner-standing';
import { BRAND_PERMISSIONS } from './brand-permissions';

/*
  OD-E1 (owner decision, 3 December): an automatic login lockout must not
  independently hide Market listings, stop purchases or custom-order intake,
  disable authorised staff work, or interrupt existing commercial activity.
  Admin suspension and deactivation keep every restriction.
*/
const OWNERS = [
  ['active', { status: 'ACTIVE', adminSuspendedReason: null }, true],
  [
    'login lockout',
    { status: 'SUSPENDED', adminSuspendedReason: LOGIN_LOCKOUT_SUSPENSION_REASON },
    true,
  ],
  [
    'admin suspension',
    { status: 'SUSPENDED', adminSuspendedReason: 'Chargeback fraud review' },
    false,
  ],
  ['admin suspension, no reason', { status: 'SUSPENDED', adminSuspendedReason: null }, false],
  ['deactivated', { status: 'DEACTIVATED', adminSuspendedReason: null }, false],
] as const;

function product(owner: { status: string; adminSuspendedReason: string | null } | null) {
  return {
    isActive: true,
    publicationStatus: 'PUBLISHED',
    deletedAt: null,
    archivedAt: null,
    publishAt: null,
    price: '5000',
    thumbnail: 'https://cdn.example/p.webp',
    images: [],
    totalStock: 3,
    customOrderEnabled: false,
    brand: { isStoreOpen: true, owner },
    collections: [],
  };
}

describe('OD-E1 owner standing for commerce', () => {
  it.each(OWNERS)('%s owner: in good standing = %s', (_label, owner, expected) => {
    expect(ownerInGoodStanding(owner)).toBe(expected);
  });

  it('a missing owner is never in good standing', () => {
    expect(ownerInGoodStanding(null)).toBe(false);
    expect(ownerInGoodStanding(undefined)).toBe(false);
  });

  it.each(OWNERS)(
    '%s owner: a Market product is listed = %s',
    (_label, owner, expected) => {
      expect(isEligibleProduct(product(owner))).toBe(expected);
    },
  );

  it('a row read without the suspension reason fails closed for a SUSPENDED owner', () => {
    const row = product({ status: 'SUSPENDED', adminSuspendedReason: null });
    delete (row.brand.owner as Record<string, unknown>).adminSuspendedReason;
    expect(isEligibleProduct(row)).toBe(false);
  });

  it('the shared eligibility select reads the suspension reason', () => {
    expect(PRODUCT_ELIGIBILITY_BRAND_FIELDS.owner.select).toEqual({
      status: true,
      adminSuspendedReason: true,
    });
  });

  it('every Prisma Market filter uses the standing rule, not a strict ACTIVE', () => {
    const standing = ownerInGoodStandingWhere();
    expect(standing).toEqual({
      OR: [
        { status: 'ACTIVE' },
        {
          status: 'SUSPENDED',
          adminSuspendedReason: { startsWith: AUTO_LOCKOUT_REASON_MARKER },
        },
      ],
    });
    expect(eligibleBrandWhere()).toEqual({ isStoreOpen: true, owner: standing });
    expect((eligibleProductWhere() as any).brand).toEqual({
      isStoreOpen: true,
      owner: standing,
    });
    expect((eligibleStoreCollectionWhere() as any).owner).toEqual({
      ...standing,
      brand: { isStoreOpen: true },
    });
    expect((eligibleDesignWhere() as any).owner).toEqual({
      ...standing,
      brand: { isStoreOpen: true },
    });
  });

  it('the SQL brand rule binds the marker as a value and allows only ACTIVE or a lockout', () => {
    const sql = eligibleBrandSql();
    expect(sql.sql).toContain(`eligibility_owner.status = 'ACTIVE'`);
    expect(sql.sql).toContain(`eligibility_owner.status = 'SUSPENDED'`);
    expect(sql.sql).toContain(`eligibility_owner."adminSuspendedReason" LIKE`);
    expect(sql.values).toEqual([`${AUTO_LOCKOUT_REASON_MARKER}%`]);
  });

  it('the SQL helper refuses an alias that is not a plain identifier', () => {
    expect(() => ownerInGoodStandingSqlFor('u; DROP TABLE x')).toThrow(
      'Invalid SQL alias',
    );
    expect(() => ownerInGoodStandingSqlFor('"u"')).toThrow('Invalid SQL alias');
    expect(ownerInGoodStandingSqlFor('owner').sql).toContain('owner.status');
  });

  it('the stored-flag migration uses the same marker as the code', () => {
    const migration = readFileSync(
      join(
        __dirname,
        '../../../prisma/migrations/20261203090000_market_eligibility_owner_standing/migration.sql',
      ),
      'utf8',
    );
    const literal = `LIKE '${AUTO_LOCKOUT_REASON_MARKER}%'`;
    // Function body and backfill both use it; nothing else decides standing.
    expect(migration.split(literal).length - 1).toBe(2);
    expect(migration).toContain(
      'AFTER UPDATE OF status, "adminSuspendedReason" ON "User"',
    );
  });

  it.each(OWNERS)(
    '%s owner: verified badge visible = %s',
    (_label, owner, expected) => {
      expect(
        getBrandVerificationTruth({
          verificationStatus: BrandVerificationStatus.APPROVED,
          isStoreOpen: true,
          ownerStatus: owner.status,
          ownerSuspendedReason: owner.adminSuspendedReason,
        }).verificationBadgeVisible,
      ).toBe(expected);
    },
  );

  it('the badge stays hidden for a SUSPENDED owner when the caller cannot see the reason', () => {
    expect(
      getBrandVerificationTruth({
        verificationStatus: BrandVerificationStatus.APPROVED,
        isStoreOpen: true,
        ownerStatus: 'SUSPENDED',
      }).verificationBadgeVisible,
    ).toBe(false);
  });

  it.each(OWNERS)(
    '%s owner: staff keep catalogue and finance permissions = %s',
    (_label, owner, expected) => {
      const all = [
        BRAND_PERMISSIONS.ORDERS_READ,
        BRAND_PERMISSIONS.CATALOG_WRITE,
        BRAND_PERMISSIONS.MESSAGES_REPLY,
      ];
      const kept = delegatePermissionsUnderOwner(all, owner);
      expect(kept.includes(BRAND_PERMISSIONS.CATALOG_WRITE)).toBe(expected);
      // Orders and messages always survive, so open orders are still served.
      expect(kept).toEqual(expect.arrayContaining([BRAND_PERMISSIONS.ORDERS_READ]));
    },
  );
});

describe('OD-E1 admin suspensions can never read as a lockout', () => {
  it('prefixes admin text that starts with the lockout marker', () => {
    const forged = `${AUTO_LOCKOUT_REASON_MARKER}: looks automatic`;
    const stored = adminSuspensionReason(forged);
    expect(stored).toBe(`Admin suspension: ${forged}`);
    expect(
      ownerInGoodStanding({ status: 'SUSPENDED', adminSuspendedReason: stored }),
    ).toBe(false);
  });

  it('keeps ordinary admin text, empty text and a missing reason unchanged', () => {
    expect(adminSuspensionReason('Fraud review')).toBe('Fraud review');
    expect(adminSuspensionReason('')).toBe('');
    expect(adminSuspensionReason(undefined)).toBeNull();
    expect(adminSuspensionReason(null)).toBeNull();
  });
});
