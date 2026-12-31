import { ForbiddenException } from '@nestjs/common';
import { AdminAuditAction, Role } from '@prisma/client';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import type { Request } from 'express';
import { AdminUsersService } from './admin-users.service';
import { CreateAdminDto } from './dto/create-admin.dto';
import { UpdateRoleDto } from './dto/update-role.dto';
import { BASELINE_ADMIN_PERMISSIONS } from '../constants/permissions';

jest.mock('src/common/utils/web-app-url', () => ({
  ...jest.requireActual('src/common/utils/web-app-url'),
  resolveWebAppBaseUrl: () => 'https://synthetic.example.test',
}));

const actorId = '11111111-1111-4111-8111-111111111111';
const targetId = '22222222-2222-4222-8222-222222222222';
const req = { socket: {}, headers: {} } as Request;
const create = { email: 'synthetic-admin@example.test', firstName: 'Synthetic', lastName: 'Admin' };

function fixture(role: Role = Role.User) {
  const user = { id: targetId, role, email: create.email };
  const tx = {
    $queryRaw: jest.fn().mockResolvedValue([]),
    user: {
      findUnique: jest.fn().mockResolvedValue(user),
      create: jest.fn().mockImplementation(async ({ data }) => ({ ...data, id: targetId })),
      update: jest.fn().mockImplementation(async ({ data }) => ({ ...user, role: data.role })),
    },
    adminPermissionGrant: {
      createMany: jest.fn().mockResolvedValue({ count: BASELINE_ADMIN_PERMISSIONS.length }),
      deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    adminAuditLog: { create: jest.fn().mockResolvedValue({}) },
  };
  const prisma = {
    user: { findUnique: jest.fn().mockResolvedValue(null) },
    $transaction: jest.fn().mockImplementation(async (work) => work(tx)),
  };
  const password = { hashPassword: jest.fn().mockResolvedValue('synthetic-hash') };
  const tokens = { revokeAllRefreshTokens: jest.fn().mockResolvedValue(undefined) };
  const helper = { generateUniqueUsername: jest.fn().mockResolvedValue('synthetic-admin') };
  const email = { getAppName: jest.fn().mockReturnValue('ARU'), send: jest.fn().mockResolvedValue(undefined) };
  const service = new AdminUsersService(prisma as any, {} as any, password as any, tokens as any, helper as any, email as any);
  const noWrites = () => {
    for (const call of [tx.user.create, tx.user.update, tx.adminPermissionGrant.createMany, tx.adminPermissionGrant.deleteMany,
      tx.adminAuditLog.create, tokens.revokeAllRefreshTokens, password.hashPassword, helper.generateUniqueUsername, email.send]) {
      expect(call).not.toHaveBeenCalled();
    }
  };
  return { service, prisma, tx, tokens, email, noWrites };
}

describe('Seed-only SuperAdmin role boundaries', () => {
  it('rejects SuperAdmin creation and promotion at DTO validation while retaining normal Admin and User inputs', async () => {
    expect(await validate(plainToInstance(CreateAdminDto, { ...create, role: Role.SuperAdmin }))).not.toHaveLength(0);
    expect(await validate(plainToInstance(CreateAdminDto, { ...create, role: Role.User }))).not.toHaveLength(0);
    expect(await validate(plainToInstance(CreateAdminDto, create))).toHaveLength(0);
    expect(await validate(plainToInstance(CreateAdminDto, { ...create, role: Role.Admin }))).toHaveLength(0);
    expect(await validate(plainToInstance(UpdateRoleDto, { role: Role.SuperAdmin }))).not.toHaveLength(0);
    expect(await validate(plainToInstance(UpdateRoleDto, { role: Role.Admin }))).toHaveLength(0);
    expect(await validate(plainToInstance(UpdateRoleDto, { role: Role.User }))).toHaveLength(0);
  });
  it.each([Role.SuperAdmin, Role.User])('denies direct service create of %s before any lookup, write or credential issuance', async (role) => {
    const f = fixture();
    await expect(f.service.createAdmin({ ...create, role }, actorId, req)).rejects.toBeInstanceOf(ForbiddenException);
    expect(f.prisma.user.findUnique).not.toHaveBeenCalled();
    expect(f.prisma.$transaction).not.toHaveBeenCalled();
    f.noWrites();
  });
  it('denies direct service promotion to SuperAdmin before any transaction or target lookup', async () => {
    const f = fixture(Role.Admin);
    await expect(f.service.updateRole(targetId, Role.SuperAdmin, actorId, req)).rejects.toBeInstanceOf(ForbiddenException);
    expect(f.prisma.$transaction).not.toHaveBeenCalled();
    expect(f.tx.user.findUnique).not.toHaveBeenCalled();
    f.noWrites();
  });
  it.each([Role.Admin, Role.User])('denies generic change of a seeded target to %s under the target lock', async (role) => {
    const f = fixture(Role.SuperAdmin);
    await expect(f.service.updateRole(targetId, role, actorId, req)).rejects.toBeInstanceOf(ForbiddenException);
    expect(f.tx.$queryRaw).toHaveBeenCalledTimes(1);
    expect(f.tx.user.findUnique).toHaveBeenCalledWith({ where: { id: targetId }, select: { id: true, role: true, email: true } });
    f.noWrites();
  });
  it.each([undefined, Role.Admin])('creates only a normal Admin with baseline grants and audit (%s)', async (role) => {
    const f = fixture();
    await f.service.createAdmin({ ...create, role }, actorId, req);
    expect(f.tx.user.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ role: Role.Admin, mustResetPassword: true }) }));
    expect(f.tx.adminPermissionGrant.createMany).toHaveBeenCalledWith({ data: BASELINE_ADMIN_PERMISSIONS.map(permissionCode =>
      expect.objectContaining({ userId: targetId, permissionCode, grantedById: actorId })) });
    expect(f.tx.adminAuditLog.create).toHaveBeenCalledWith({ data: expect.objectContaining({ actorUserId: actorId,
      action: AdminAuditAction.ADMIN_USER_CREATE, targetId, newState: expect.objectContaining({ role: Role.Admin }) }) });
    expect(f.email.send).toHaveBeenCalledTimes(1);
  });
  it.each([[Role.User, Role.Admin], [Role.Admin, Role.User]] as const)('retains ordinary transition %s to %s, audit and session revocation', async (oldRole, newRole) => {
    const f = fixture(oldRole);
    await f.service.updateRole(targetId, newRole, actorId, req);
    expect(f.tx.$queryRaw).toHaveBeenCalledTimes(1);
    expect(f.tx.user.update).toHaveBeenCalledWith(expect.objectContaining({ where: { id: targetId }, data: { role: newRole, authVersion: { increment: 1 } } }));
    expect(f.tx.adminPermissionGrant.deleteMany).toHaveBeenCalledTimes(oldRole === Role.Admin ? 1 : 0);
    expect(f.tx.adminAuditLog.create).toHaveBeenCalledWith({ data: expect.objectContaining({ action: AdminAuditAction.ADMIN_USER_ROLE_UPDATE,
      targetId, previousState: { role: oldRole }, newState: { role: newRole } }) });
    expect(f.tokens.revokeAllRefreshTokens).toHaveBeenCalledWith(targetId);
  });
});
