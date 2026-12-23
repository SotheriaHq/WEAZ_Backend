import { ForbiddenException } from '@nestjs/common';
import { AdminAuditAction, Role, UserStatus } from '@prisma/client';
import { validate } from 'class-validator';
import type { Request } from 'express';
import { AdminUsersService } from './admin-users.service';
import { ReissueTempPasswordDto } from './dto/reissue-temp-password.dto';
import { canonicalProfileUid, generateUserUid, isProfileUid } from './profile-uid';

const legacyUid = (canonical: string) => `WIE${canonical.slice(2, -1)}Z`;

describe('administrator password reissue', () => {
  const actor = { id: '36ee88f6-0180-49a6-adac-502dd241c2a5', role: Role.SuperAdmin,
    email: 'actor@example.test', userProfile: { firstName: 'Ada' }, status: UserStatus.ACTIVE };
  const target = { id: 'a6100f5b-2859-4951-8ed1-1514040929e7', role: Role.Admin,
    email: 'target@example.test', userProfile: { firstName: 'Musa' }, status: UserStatus.ACTIVE };
  const input = { actorEmail: actor.email, actorProfileUid: generateUserUid(actor.id, 'Ada'),
    targetProfileUid: generateUserUid(target.id, 'Musa') };
  const req = { headers: {} } as Request;

  type FixtureAccount = Omit<typeof target, 'role' | 'status'> & { role: Role; status: UserStatus };

  function fixture(account: FixtureAccount = target, principal: FixtureAccount = actor) {
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([]),
      user: {
        findUnique: jest.fn(({ where }: { where: { id: string } }) =>
          Promise.resolve(where.id === actor.id ? principal : where.id === target.id ? account : null)),
        update: jest.fn().mockResolvedValue(undefined),
      },
      refreshToken: { deleteMany: jest.fn().mockResolvedValue({ count: 1 }) },
      studioHandoffCode: { deleteMany: jest.fn().mockResolvedValue({ count: 1 }) },
    };
    const prisma = { $transaction: jest.fn((work: (client: typeof tx) => Promise<unknown>) => work(tx)) };
    const audit = { logInTransaction: jest.fn().mockResolvedValue(undefined) };
    const tokenService = { revokeAllRefreshTokens: jest.fn() };
    const service = new AdminUsersService(prisma as never, audit as never,
      { hashPassword: jest.fn().mockResolvedValue('fixture-hash') } as never, tokenService as never, {} as never, {} as never);
    return { service, prisma, audit, tx, tokenService };
  }

  it('uses the current stored email without depending on the request principal carrying an email claim', async () => {
    const { service, prisma, audit, tx, tokenService } = fixture();
    const result = await service.reissueTempPasswordForAdmin(target.id, input, actor.id, req);
    expect(result.email).toBe(target.email);
    expect(result.temporaryPassword).toBeTruthy();
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(tx.user.update).toHaveBeenCalledWith({ where: { id: target.id }, data: {
      password: 'fixture-hash', mustResetPassword: true, authVersion: { increment: 1 },
    } });
    expect(tx.refreshToken.deleteMany).toHaveBeenCalledWith({ where: { userId: target.id } });
    expect(tx.studioHandoffCode.deleteMany).toHaveBeenCalledWith({ where: { userId: target.id } });
    expect(audit.logInTransaction).toHaveBeenCalledWith(tx, expect.objectContaining({
      actorUserId: actor.id, targetId: target.id, action: AdminAuditAction.ADMIN_USER_FORCE_PASSWORD_RESET,
    }), req);
    expect(tokenService.revokeAllRefreshTokens).not.toHaveBeenCalled();
  });

  it.each([
    { ...input, actorProfileUid: legacyUid(input.actorProfileUid), targetProfileUid: legacyUid(input.targetProfileUid) },
    { ...input, actorProfileUid: legacyUid(input.actorProfileUid) },
    { ...input, targetProfileUid: legacyUid(input.targetProfileUid) },
  ])('accepts the matching bound account in either UID format', async (details) => {
    expect(await validate(Object.assign(new ReissueTempPasswordDto(), details))).toEqual([]);
    const { service, tx } = fixture();
    await expect(service.reissueTempPasswordForAdmin(target.id, details, actor.id, req)).resolves.toMatchObject({ email: target.email });
    expect(tx.user.update).toHaveBeenCalledTimes(1);
  });

  it.each([
    { ...input, actorEmail: 'other@example.test' },
    { ...input, actorProfileUid: input.targetProfileUid, targetProfileUid: input.actorProfileUid },
    { ...input, targetProfileUid: input.actorProfileUid },
    { ...input, targetProfileUid: legacyUid(input.actorProfileUid) },
    { ...input, actorProfileUid: legacyUid(input.targetProfileUid), targetProfileUid: legacyUid(input.actorProfileUid) },
    { ...input, actorProfileUid: input.actorProfileUid.replace(/U$/, 'Z') },
    { ...input, targetProfileUid: target.id },
  ])('rejects inconsistent confirmations without resetting the target', async (details) => {
    const { service, tx, audit } = fixture();
    await expect(service.reissueTempPasswordForAdmin(target.id, details, actor.id, req)).rejects.toBeInstanceOf(ForbiddenException);
    expect(tx.user.update).not.toHaveBeenCalled();
    expect(audit.logInTransaction).not.toHaveBeenCalled();
  });

  it('rejects a deactivated or promoted target and the wrong selected account', async () => {
    for (const changed of [{ ...target, status: UserStatus.DEACTIVATED }, { ...target, role: Role.SuperAdmin }]) {
      const { service, tx } = fixture(changed);
      await expect(service.reissueTempPasswordForAdmin(target.id, input, actor.id, req)).rejects.toBeInstanceOf(ForbiddenException);
      await expect(service.reissueTempPasswordForAdmin('03d633db-24f1-4ca3-8dec-4524470b4416', input, actor.id, req)).rejects.toBeInstanceOf(ForbiddenException);
      expect(tx.user.update).not.toHaveBeenCalled();
    }
  });

  it('does not return a credential if transactional audit fails', async () => {
    const { service, audit } = fixture();
    audit.logInTransaction.mockRejectedValueOnce(new Error('audit unavailable'));
    await expect(service.reissueTempPasswordForAdmin(target.id, input, actor.id, req)).rejects.toThrow('audit unavailable');
  });

  it('rejects the former UUID body and accepts matching profile UID syntax', async () => {
    const uuidBody = Object.assign(new ReissueTempPasswordDto(), {
      actorEmail: actor.email, actorUserIdConfirm: actor.id, targetUserIdConfirm: target.id,
    });
    await expect(validate(uuidBody)).resolves.toEqual(expect.arrayContaining([
      expect.objectContaining({ property: 'actorProfileUid' }),
      expect.objectContaining({ property: 'targetProfileUid' }),
    ]));
    await expect(validate(Object.assign(new ReissueTempPasswordDto(), input))).resolves.toEqual([]);
  });
});

describe('profile UID branding compatibility', () => {
  it.each([
    ['user-1', 'Jayden', 'WIEJ8545654785Z', 'ARJ8545654785U'],
    ['user-3', '真', 'WIEX8369018505Z', 'ARX8369018505U'],
    ['user-4', 'nuel', 'WIEN4747616729Z', 'ARN4747616729U'],
  ])('preserves the legacy payload for %s', (id, name, legacy, canonical) => {
    expect(generateUserUid(id, name)).toBe(canonical);
    expect(canonicalProfileUid(legacy)).toBe(canonical);
    expect(canonicalProfileUid(canonical)).toBe(canonical);
    expect(isProfileUid(legacy)).toBe(true);
    expect(isProfileUid(canonical)).toBe(true);
  });

  it.each(['ARJ8545654785Z', 'WIEJ8545654785U', 'arj8545654785u', 'AR8545654785U', ' ARJ8545654785U', '', null])('rejects malformed alias %p', (uid) => {
    expect(isProfileUid(uid)).toBe(false);
    expect(canonicalProfileUid(uid)).toBeNull();
  });
});
