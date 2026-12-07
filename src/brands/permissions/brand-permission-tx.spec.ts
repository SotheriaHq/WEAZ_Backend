import { ForbiddenException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  assertBrandPermissionInTransaction,
  brandPermissionPredicateSql,
  lockBrandMemberForRevocation,
} from './brand-permission-tx';
import { BRAND_PERMISSIONS } from './brand-permissions';
import { BrandPermissionService } from './brand-permission.service';

const sqlText = (call: unknown[]): string => {
  const [first] = call as [unknown];

  if (first && typeof first === 'object' && 'sql' in first)
    return (first as { sql: string }).sql;
  return (first as TemplateStringsArray).join('?');
};

describe('CYCLE-I-I08-01 in-transaction brand permission re-check', () => {
  const user = '00000000-0000-4000-8000-000000000001';
  const brand = '00000000-0000-4000-8000-000000000002';

  it('locks the member row first, then evaluates the predicate in a separate statement', async () => {
    const tx: any = {
      $queryRaw: jest
        .fn()
        .mockResolvedValueOnce([{ id: 'member' }])
        .mockResolvedValueOnce([{ id: brand }]),
    };
    await assertBrandPermissionInTransaction(
      tx,
      user,
      brand,
      BRAND_PERMISSIONS.ORDERS_UPDATE,
    );
    expect(tx.$queryRaw).toHaveBeenCalledTimes(2);
    const [lock, check] = tx.$queryRaw.mock.calls.map(sqlText);
    expect(lock).toMatch(/FROM "BrandMember"[\s\S]*FOR SHARE/);
    expect(check).not.toMatch(/FOR (SHARE|UPDATE)/);
    expect(check).toMatch(/FROM "Brand" brand/);
    expect(check).toMatch(/permission_member\.status = 'ACTIVE'/);
    expect(check).toMatch(/"BrandPermissionGrant"/);
  });

  it('refuses when the fresh predicate no longer matches (removed, demoted or grant revoked)', async () => {
    const tx: any = {
      $queryRaw: jest
        .fn()
        .mockResolvedValueOnce([{ id: 'member' }])
        .mockResolvedValueOnce([]),
    };
    await expect(
      assertBrandPermissionInTransaction(
        tx,
        user,
        brand,
        BRAND_PERMISSIONS.ORDERS_UPDATE,
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('still lets the owner act: no member row to lock, the owner branch matches', async () => {
    const tx: any = {
      $queryRaw: jest
        .fn()
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ id: brand }]),
    };
    await expect(
      assertBrandPermissionInTransaction(
        tx,
        user,
        brand,
        BRAND_PERMISSIONS.ORDERS_UPDATE,
      ),
    ).resolves.toBeUndefined();
    expect(sqlText(tx.$queryRaw.mock.calls[1])).toMatch(
      /brand\."ownerId" = (\$\d+|\?)::uuid OR/,
    );
  });

  it('rejects an unknown permission code before touching the database', async () => {
    const tx: any = { $queryRaw: jest.fn() };
    await expect(
      assertBrandPermissionInTransaction(
        tx,
        user,
        brand,
        'payouts.write' as any,
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(tx.$queryRaw).not.toHaveBeenCalled();
  });

  it('gates non-order permissions on owner standing and keeps order work under a suspended owner', () => {
    const owner = Prisma.sql`brand."ownerId"`;
    const id = Prisma.sql`brand."_id"`;
    const catalog = brandPermissionPredicateSql(
      user,
      BRAND_PERMISSIONS.CATALOG_WRITE,
      id,
      owner,
    ).sql;
    const orders = brandPermissionPredicateSql(
      user,
      BRAND_PERMISSIONS.ORDERS_UPDATE,
      id,
      owner,
    ).sql;
    expect(catalog).not.toEqual(orders);
    expect(orders).toMatch(/OR \(TRUE AND EXISTS/);
  });

  it('is the same predicate the service builds for joined reads', () => {
    const service = new BrandPermissionService({} as any);
    const owner = Prisma.sql`b."ownerId"`;
    const id = Prisma.sql`b."_id"`;
    const fromService = service.buildPermissionPredicate(
      user,
      BRAND_PERMISSIONS.MESSAGES_READ,
      id,
      owner,
    );
    const direct = brandPermissionPredicateSql(
      user,
      BRAND_PERMISSIONS.MESSAGES_READ,
      id,
      owner,
    );
    expect(fromService.sql).toEqual(direct.sql);
    expect(fromService.values).toEqual(direct.values);
  });

  it('grant edits take the member row lock that in-flight staff actions share', async () => {
    const tx: any = { $queryRaw: jest.fn().mockResolvedValue([{ id: 'm' }]) };
    await lockBrandMemberForRevocation(tx, 'member-id');
    expect(sqlText(tx.$queryRaw.mock.calls[0])).toMatch(
      /FROM "BrandMember" WHERE id = \?::uuid FOR UPDATE/,
    );
  });
});
