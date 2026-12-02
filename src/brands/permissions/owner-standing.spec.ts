import {
  ForbiddenException,
  BadRequestException,
  NotFoundException,
} from '@nestjs/common';
import { LOGIN_LOCKOUT_SUSPENSION_REASON } from 'src/auth/helper/login-lockout.constants';
import { ReviewsService } from 'src/reviews/reviews.service';
import { BRAND_PERMISSION_CODES } from './brand-permissions';
import { effectiveBrandPermissions } from './effective-brand-permissions';
import {
  delegatePermissionsUnderOwner,
  ownerInGoodStandingWhere,
  ownerRestrictsDelegates,
  SUSPENDED_OWNER_STAFF_PERMISSIONS,
} from './owner-standing';

const KEPT = [
  'orders.read',
  'orders.update',
  'messages.read',
  'messages.reply',
];

describe('owner standing (DD-1: suspended owner restricts delegates)', () => {
  it('keeps exactly the order and message permissions', () => {
    expect([...SUSPENDED_OWNER_STAFF_PERMISSIONS].sort()).toEqual(
      [...KEPT].sort(),
    );
  });

  it.each([
    ['active owner', { status: 'ACTIVE', adminSuspendedReason: null }, false],
    [
      'admin suspension',
      { status: 'SUSPENDED', adminSuspendedReason: 'Brand suspended by admin' },
      true,
    ],
    [
      'suspension without a reason',
      { status: 'SUSPENDED', adminSuspendedReason: null },
      true,
    ],
    [
      'deactivated owner',
      { status: 'DEACTIVATED', adminSuspendedReason: null },
      true,
    ],
    [
      'login lockout',
      {
        status: 'SUSPENDED',
        adminSuspendedReason: LOGIN_LOCKOUT_SUSPENSION_REASON,
      },
      false,
    ],
    ['missing owner row', null, true],
  ])('%s', (_label, owner, restricted) => {
    expect(ownerRestrictsDelegates(owner as never)).toBe(restricted);
  });

  it('narrows a permission list and never adds to it', () => {
    const suspended = { status: 'SUSPENDED', adminSuspendedReason: 'x' };
    expect(
      delegatePermissionsUnderOwner([...BRAND_PERMISSION_CODES], suspended),
    ).toEqual(BRAND_PERMISSION_CODES.filter((code) => KEPT.includes(code)));
    expect(
      delegatePermissionsUnderOwner(
        ['orders.read', 'catalog.write'],
        suspended,
      ),
    ).toEqual(['orders.read']);
    expect(
      delegatePermissionsUnderOwner(['catalog.write'], {
        status: 'ACTIVE',
        adminSuspendedReason: null,
      }),
    ).toEqual(['catalog.write']);
  });

  const clientFor = (owner: unknown, member: unknown) => ({
    brand: {
      findFirst: jest
        .fn()
        .mockResolvedValue({ id: 'brand-1', ownerId: 'owner-1', owner }),
    },
    brandMember: { findUnique: jest.fn().mockResolvedValue(member) },
  });

  it('applies to role-default staff and to co-owners, not to the legal owner', async () => {
    const suspended = {
      status: 'SUSPENDED',
      adminSuspendedReason: 'Brand suspended by admin',
    };
    const manager = {
      id: 'm',
      brandId: 'brand-1',
      userId: 'staff',
      role: 'MANAGER',
      status: 'ACTIVE',
      permissionGrants: [],
    };
    const coOwner = { ...manager, role: 'OWNER' };
    expect(
      await effectiveBrandPermissions(
        clientFor(suspended, manager) as never,
        'staff',
        'brand-1',
      ),
    ).toEqual(KEPT);
    expect(
      await effectiveBrandPermissions(
        clientFor(suspended, coOwner) as never,
        'staff',
        'brand-1',
      ),
    ).toEqual(KEPT);
    expect(
      await effectiveBrandPermissions(
        clientFor(suspended, null) as never,
        'owner-1',
        'brand-1',
      ),
    ).toEqual([...BRAND_PERMISSION_CODES]);
  });
});

describe('owner standing Prisma filter (CYCLE-E-E05-01)', () => {
  // Minimal evaluator for the exact shape ownerInGoodStandingWhere returns.
  const matches = (
    where: ReturnType<typeof ownerInGoodStandingWhere>,
    owner: { status: string; adminSuspendedReason: string | null },
  ) =>
    (where.OR as Array<Record<string, any>>).some(
      (branch) =>
        branch.status === owner.status &&
        (!branch.adminSuspendedReason ||
          String(owner.adminSuspendedReason ?? '').startsWith(
            branch.adminSuspendedReason.startsWith,
          )),
    );

  it.each([
    ['ACTIVE', null],
    ['SUSPENDED', 'Policy violation'],
    ['SUSPENDED', null],
    ['SUSPENDED', LOGIN_LOCKOUT_SUSPENSION_REASON],
    ['DEACTIVATED', 'USER_SELF_DELETE'],
    ['DEACTIVATED', LOGIN_LOCKOUT_SUSPENSION_REASON],
  ])('agrees with ownerRestrictsDelegates for %s / %s', (status, reason) => {
    const owner = { status, adminSuspendedReason: reason };
    expect(matches(ownerInGoodStandingWhere(), owner)).toBe(
      !ownerRestrictsDelegates(owner),
    );
  });
});

describe('ReviewsService brand resolution (CYCLE-D-D01-03)', () => {
  const resolverFor = (prisma: unknown) => {
    const service = Object.create(ReviewsService.prototype) as {
      prisma: unknown;
    };
    service.prisma = prisma;
    return (userId: string, permission: string) =>
      (service as any).resolveBrandIdForUser(
        userId,
        permission,
      ) as Promise<string>;
  };
  const prismaFor = (
    owned: unknown,
    memberships: Array<{ brandId: string; role: string }>,
    owner = { status: 'ACTIVE', adminSuspendedReason: null },
  ) => ({
    brand: {
      findUnique: jest.fn().mockResolvedValue(owned),
      findFirst: jest.fn(({ where }) =>
        Promise.resolve({ id: where.OR[0].id, ownerId: 'owner-x', owner }),
      ),
    },
    brandMember: {
      findMany: jest
        .fn()
        .mockResolvedValue(memberships.map(({ brandId }) => ({ brandId }))),
      findUnique: jest.fn(({ where }) => {
        const found = memberships.find(
          (m) => m.brandId === where.brandId_userId.brandId,
        );
        return Promise.resolve(
          found
            ? {
                id: `m-${found.brandId}`,
                brandId: found.brandId,
                userId: 'staff',
                role: found.role,
                status: 'ACTIVE',
                permissionGrants: [],
              }
            : null,
        );
      }),
    },
  });

  it('uses the actor’s own brand first', async () => {
    await expect(
      resolverFor(prismaFor({ id: 'own' }, []))('owner', 'messages.reply'),
    ).resolves.toBe('own');
  });

  it('lets every orders.read role see the dashboard, and only reply roles report', async () => {
    const viewer = prismaFor(null, [{ brandId: 'b1', role: 'VIEWER' }]);
    await expect(resolverFor(viewer)('staff', 'orders.read')).resolves.toBe(
      'b1',
    );
    await expect(
      resolverFor(viewer)('staff', 'messages.reply'),
    ).rejects.toBeInstanceOf(ForbiddenException);
    const support = prismaFor(null, [{ brandId: 'b1', role: 'SUPPORT_AGENT' }]);
    await expect(resolverFor(support)('staff', 'messages.reply')).resolves.toBe(
      'b1',
    );
  });

  it('refuses several qualifying brands instead of guessing', async () => {
    const multi = prismaFor(null, [
      { brandId: 'b1', role: 'MANAGER' },
      { brandId: 'b2', role: 'VIEWER' },
    ]);
    await expect(
      resolverFor(multi)('staff', 'orders.read'),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(resolverFor(multi)('staff', 'messages.reply')).resolves.toBe(
      'b1',
    );
  });

  it('keeps 404 for accounts with no brand at all', async () => {
    await expect(
      resolverFor(prismaFor(null, []))('stranger', 'orders.read'),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('follows the suspended-owner rule: orders and messages stay available', async () => {
    const suspended = prismaFor(null, [{ brandId: 'b1', role: 'MANAGER' }], {
      status: 'SUSPENDED',
      adminSuspendedReason: 'Brand suspended by admin',
    } as never);
    await expect(resolverFor(suspended)('staff', 'orders.read')).resolves.toBe(
      'b1',
    );
    await expect(
      resolverFor(suspended)('staff', 'messages.reply'),
    ).resolves.toBe('b1');
  });
});
