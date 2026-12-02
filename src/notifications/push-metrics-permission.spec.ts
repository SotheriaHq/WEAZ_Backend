import { ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { Role } from '@prisma/client';
import { ADMIN_PERMISSIONS } from 'src/admin/constants/permissions';
import { ADMIN_PERMISSIONS_KEY } from 'src/admin/decorators/require-permissions.decorator';
import { AdminPermissionGuard } from 'src/admin/guards/admin-permission.guard';
import { NotificationsController } from './notifications.controller';

describe('GET /notifications/push/metrics needs alerts.read (CYCLE-D-D05-01)', () => {
  const handler = NotificationsController.prototype.pushMetrics;

  it('declares the admin permission guard and alerts.read', () => {
    expect(Reflect.getMetadata(GUARDS_METADATA, handler)).toContain(
      AdminPermissionGuard,
    );
    expect(Reflect.getMetadata(ADMIN_PERMISSIONS_KEY, handler)).toEqual([
      ADMIN_PERMISSIONS.ALERTS_READ,
    ]);
  });

  const contextFor = (user: unknown) =>
    ({
      getHandler: () => handler,
      getClass: () => NotificationsController,
      switchToHttp: () => ({ getRequest: () => ({ user }) }),
    }) as never;
  const guard = new AdminPermissionGuard(new Reflector());

  it('refuses an Admin without alerts.read and admits one with it; SuperAdmin bypasses', () => {
    expect(() =>
      guard.canActivate(
        contextFor({ id: 'a', role: Role.Admin, permissions: [] }),
      ),
    ).toThrow(ForbiddenException);
    expect(
      guard.canActivate(
        contextFor({
          id: 'a',
          role: Role.Admin,
          permissions: [ADMIN_PERMISSIONS.ALERTS_READ],
        }),
      ),
    ).toBe(true);
    expect(
      guard.canActivate(
        contextFor({ id: 's', role: Role.SuperAdmin, permissions: [] }),
      ),
    ).toBe(true);
  });
});
