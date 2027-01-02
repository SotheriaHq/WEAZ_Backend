import { PasswordCredentialStatus, Prisma, Role } from '@prisma/client';
import { AuthService } from 'src/auth/auth.service';
import { LoginLockoutService } from 'src/auth/helper/login-lockout.service';
import {
  describeAccountDeletionBlockers,
  findAccountDeletionBlockers,
} from './account-deletion-blockers';

const USER = '00000000-0000-4000-8000-000000000001';
const BRAND = '00000000-0000-4000-8000-000000000002';
const id = (start: string) => `${start}-0000-4000-8000-000000000000`;
const NOW = new Date('2026-12-28T06:00:00Z');

/** A database with nothing open. Each test opens one thing. */
function database(over: Record<string, unknown> = {}) {
  const none = () => jest.fn().mockResolvedValue([]);
  const zero = () => jest.fn().mockResolvedValue(0);
  const money = (amount: number) => [
    {
      released: new Prisma.Decimal(amount),
      frozenForDispute: null,
      reserved: new Prisma.Decimal(0),
      paidOut: new Prisma.Decimal(0),
      manualNetDebit: new Prisma.Decimal(0),
    },
  ];
  return {
    order: { findMany: none() },
    customOrder: { findMany: none() },
    standardOrderRefund: { findMany: none() },
    customOrderQueueRefund: { findMany: none() },
    payout: { count: zero() },
    escrowHold: { count: zero() },
    $queryRaw: jest.fn((query: TemplateStringsArray | Prisma.Sql) =>
      Promise.resolve(String('sql' in query ? query.sql : Array.from(query).join('')).includes('FROM "Order" o') ? [] : money(0))),
    ...over,
    money,
  } as any;
}

describe('what stops an account from being deleted', () => {
  it('finds nothing on a settled shopper or brand', async () => {
    await expect(
      findAccountDeletionBlockers(
        database(),
        { userId: USER, brandId: null },
        NOW,
      ),
    ).resolves.toEqual([]);
    await expect(
      findAccountDeletionBlockers(
        database(),
        { userId: USER, brandId: BRAND },
        NOW,
      ),
    ).resolves.toEqual([]);
  });

  it('names a paid order that is not finished, and asks only about paid ones or fresh deliveries', async () => {
    const tx = database({
      order: {
        findMany: jest.fn().mockResolvedValue([{ id: id('c49a3319') }]),
      },
    });
    const blockers = await findAccountDeletionBlockers(
      tx,
      { userId: USER, brandId: null },
      NOW,
    );
    expect(blockers).toEqual([
      {
        code: 'OPEN_ORDERS',
        count: 1,
        message: 'an order you placed is still open (#C49A3319)',
      },
    ]);
    expect(tx.order.findMany.mock.calls[0][0].where).toEqual({
      buyerId: USER,
      paymentStatus: 'PAID',
      OR: [
        { status: { in: ['PENDING', 'PROCESSING', 'SHIPPED'] } },
        {
          status: 'DELIVERED',
          deliveredAt: { gt: new Date('2026-12-25T06:00:00Z') },
        },
      ],
    });
  });

  it("counts a brand's orders apart from the ones its owner placed", async () => {
    const findMany = jest.fn(({ where }: any) =>
      Promise.resolve(
        where.brandId
          ? ['aaaaaaaa', 'bbbbbbbb', 'cccccccc', 'dddddddd'].map((start) => ({
              id: id(start),
            }))
          : [],
      ),
    );
    const blockers = await findAccountDeletionBlockers(
      database({ order: { findMany } }),
      { userId: USER, brandId: BRAND },
      NOW,
    );
    expect(blockers).toEqual([
      {
        code: 'BRAND_OPEN_ORDERS',
        count: 4,
        message:
          '4 orders at your brand are still open (#AAAAAAAA, #BBBBBBBB, #CCCCCCCC and 1 more)',
      },
    ]);
  });

  it('stops on an open dispute and on a refund that has not arrived', async () => {
    const findMany = jest.fn(({ where }: any) =>
      Promise.resolve(where.AND ? [{ id: id('3e613056') }] : []),
    );
    const blockers = await findAccountDeletionBlockers(
      database({
        customOrder: { findMany },
        customOrderQueueRefund: {
          findMany: jest
            .fn()
            .mockResolvedValue([{ customOrderId: id('97414da0') }]),
        },
      }),
      { userId: USER, brandId: null },
      NOW,
    );
    expect(blockers.map(({ code }) => code)).toEqual([
      'OPEN_DISPUTES',
      'REFUNDS_IN_PROGRESS',
    ]);
    expect(describeAccountDeletionBlockers(blockers)).toContain(
      'a dispute or delivery issue is still open (#CO-3E613056); a refund is still on its way (#CO-97414DA0)',
    );
  });

  it('keeps exact distinct same-prefix standard dispute references and scopes SQL to canonical actor/order', async () => {
    const first = id('a1b2c3d4');
    const second = 'a1b2c3d4-0000-4000-8000-000000000001';
    const tx = database({ $queryRaw: jest.fn().mockResolvedValue([{ id:first },{ id:first },{ id:second }]) });
    const result = await findAccountDeletionBlockers(tx,{ userId:USER,brandId:null },NOW);
    expect(result).toEqual([{code:'OPEN_DISPUTES',count:2,message:'2 disputes or delivery issues are still open (#A1B2C3D4, #A1B2C3D4)'}]);
    const [query,buyer,brand] = tx.$queryRaw.mock.calls[0];
    expect(query.join('')).toMatch(/FROM "Order" o[\s\S]*o."buyerId"[\s\S]*o."brandId"[\s\S]*"SizingDispute"[\s\S]*"Dispute"/);
    expect(buyer).toBe(USER);expect(brand).toBeNull();
  });

  it('stops a brand with money still to come, but not over a balance too small to pay out', async () => {
    const rich = database({
      payout: { count: jest.fn().mockResolvedValue(1) },
      escrowHold: { count: jest.fn().mockResolvedValue(2) },
    });
    rich.$queryRaw.mockImplementation((query: any) => Promise.resolve(String('sql' in query ? query.sql : Array.from(query).join('')).includes('FROM "Order" o') ? [] : rich.money(5000)));
    const blockers = await findAccountDeletionBlockers(
      rich,
      { userId: USER, brandId: BRAND },
      NOW,
    );
    expect(blockers.map(({ code }) => code)).toEqual([
      'PAYOUT_IN_PROGRESS',
      'MONEY_ON_HOLD',
      'BALANCE_TO_PAY_OUT',
    ]);
    expect(blockers[2].message).toBe('your brand has ₦5,000.00 to pay out');
    const small = database();
    small.$queryRaw.mockImplementation((query: any) => Promise.resolve(String('sql' in query ? query.sql : Array.from(query).join('')).includes('FROM "Order" o') ? [] : small.money(4999.99)));
    await expect(
      findAccountDeletionBlockers(small, { userId: USER, brandId: BRAND }, NOW),
    ).resolves.toEqual([]);
  });
});

describe('deleting an account', () => {
  const setup = (
    over: Record<string, unknown> = {},
    brand: { id: string } | null = { id: BRAND },
  ) => {
    const prisma = {
      ...database(over),
      user: {
        findUnique: jest.fn().mockResolvedValue({
          id: USER,
          email: 'owner@fixture.invalid',
          username: 'owner',
          password: 'hash',
          passwordCredentialStatus: PasswordCredentialStatus.ENABLED,
          role: Role.User,
          brand,
        }),
        update: jest.fn(),
      },
      brand: { update: jest.fn() },
      brandSubscription: { updateMany: jest.fn() },
      pushDeviceToken: { updateMany: jest.fn() },
      refreshToken: { deleteMany: jest.fn() },
      userMarketAffinity: { deleteMany: jest.fn() },
      userProfile: { updateMany: jest.fn() },
    } as any;
    prisma.$transaction = jest.fn((work: (tx: any) => unknown) => work(prisma));
    const passwords = {
      hashPassword: jest.fn().mockResolvedValue('new'),
      verifyPassword: jest.fn().mockResolvedValue(true),
    };
    const nothing = {} as any;
    const service = new AuthService(
      prisma,
      passwords as any,
      nothing,
      nothing,
      nothing,
      nothing,
      nothing,
      nothing,
      new LoginLockoutService(prisma),
      nothing,
      nothing,
    );
    return {
      prisma,
      remove: () =>
        service.deleteOwnAccount(USER, 'owner@fixture.invalid', 'secret'),
    };
  };

  it.each([null, { id: BRAND }])('changes nothing while something is open, and says what (brand=%s)', async (brand) => {
    const { prisma, remove } = setup(
      {
        order: {
          findMany: jest.fn().mockResolvedValue([{ id: id('c49a3319') }]),
        },
      },
      brand,
    );
    await expect(remove()).rejects.toMatchObject({
      status: 409,
      response: {
        code: 'ACCOUNT_DELETION_BLOCKED',
        message: expect.stringContaining('#C49A3319'),
      },
    });
    for (const write of [
      prisma.user.update,
      prisma.refreshToken.deleteMany,
      prisma.brand.update,
      prisma.brandSubscription.updateMany,
      prisma.pushDeviceToken.updateMany,
      prisma.userMarketAffinity.deleteMany,
      prisma.userProfile.updateMany,
    ])
      expect(write).not.toHaveBeenCalled();
  });

  it('closes the store, stops plan renewals and push notices with the account', async () => {
    const { prisma, remove } = setup();
    await expect(remove()).resolves.toEqual({
      message: 'Your account has been deleted.',
    });
    expect(prisma.brand.update).toHaveBeenCalledWith({
      where: { id: BRAND },
      data: { isStoreOpen: false },
    });
    expect(
      prisma.brandSubscription.updateMany.mock.calls[0][0].data,
    ).toMatchObject({ cancelAtPeriodEnd: true });
    expect(prisma.pushDeviceToken.updateMany.mock.calls[0][0]).toMatchObject({
      where: { userId: USER, isActive: true },
      data: { isActive: false },
    });
    expect(prisma.refreshToken.deleteMany).toHaveBeenCalledWith({
      where: { userId: USER },
    });
    expect(prisma.user.update.mock.calls[0][0].data).toMatchObject({
      status: 'DEACTIVATED',
    });
  });

  it.each([
    ['shopper', null],
    ['brand', { id: BRAND }],
  ] as const)('erases only the deleted %s discovery profile and regional opt-in in the deletion transaction, not a later retention job', async (_role, brand) => {
    const { prisma, remove } = setup({}, brand);
    await expect(remove()).resolves.toEqual({
      message: 'Your account has been deleted.',
    });
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(prisma.userMarketAffinity.deleteMany).toHaveBeenCalledTimes(1);
    expect(prisma.userMarketAffinity.deleteMany).toHaveBeenCalledWith({
      where: { userId: USER },
    });
    expect(prisma.userProfile.updateMany).toHaveBeenCalledTimes(1);
    expect(prisma.userProfile.updateMany).toHaveBeenCalledWith({
      where: { userId: USER },
      data: { marketRegionalOptIn: false },
    });
    expect(prisma.userProfile.updateMany.mock.invocationCallOrder[0]).toBeLessThan(prisma.userMarketAffinity.deleteMany.mock.invocationCallOrder[0]);
    expect(prisma.userMarketAffinity.deleteMany.mock.invocationCallOrder[0]).toBeLessThan(prisma.user.update.mock.invocationCallOrder[0]);
  });

  it('touches no brand when a shopper has none', async () => {
    const { prisma, remove } = setup({}, null);
    await remove();
    expect(prisma.brand.update).not.toHaveBeenCalled();
    expect(prisma.brandSubscription.updateMany).not.toHaveBeenCalled();
  });
});
