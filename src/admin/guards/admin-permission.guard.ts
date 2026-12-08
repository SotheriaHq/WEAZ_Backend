import {
  Injectable,
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Optional,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Role } from '@prisma/client';
import { AdminPermissionCode } from '../constants/permissions';
import { ADMIN_PERMISSIONS_KEY } from '../decorators/require-permissions.decorator';
import { MonitoringService } from 'src/monitoring/monitoring.service';
import { SessionRiskService } from 'src/auth/access/session-risk.service';

@Injectable()
export class AdminPermissionGuard implements CanActivate {
  constructor(
    private reflector: Reflector,
    @Optional()
    private readonly monitoring?: MonitoringService,
    @Optional() private readonly sessionRisk?: SessionRiskService,
  ) {}

  canActivate(context: ExecutionContext): boolean {
    const requiredPermissions = this.reflector.getAllAndOverride<
      AdminPermissionCode[]
    >(ADMIN_PERMISSIONS_KEY, [context.getHandler(), context.getClass()]);

    if (!requiredPermissions || requiredPermissions.length === 0) {
      return true;
    }

    const { user } = context.switchToHttp().getRequest();
    if (!user) {
      this.emitDeniedAlert(context, null, requiredPermissions, 'NO_USER');
      throw new ForbiddenException('Authentication required');
    }

    if (user.role === Role.SuperAdmin) {
      return true;
    }

    const userPermissions: string[] = user.permissions ?? [];

    const hasRequired = requiredPermissions.every((perm) =>
      userPermissions.includes(perm),
    );

    if (!hasRequired) {
      if (user.id && user.sid) void this.sessionRisk?.recordDenied(user).catch(() => undefined);
      this.emitDeniedAlert(
        context,
        user,
        requiredPermissions,
        'MISSING_PERMISSION',
      );
      throw new ForbiddenException(
        'Insufficient admin permissions for this action',
      );
    }

    return true;
  }

  private emitDeniedAlert(
    context: ExecutionContext,
    user: any,
    requiredPermissions: AdminPermissionCode[],
    reason: 'NO_USER' | 'MISSING_PERMISSION',
  ): void {
    const request = context.switchToHttp().getRequest();
    this.monitoring?.emitAlert({
      category: 'SECURITY',
      severity: 'warning',
      event: 'admin_permission_denied',
      message: 'Admin permission denied',
      actorId: typeof user?.sub === 'string' ? user.sub : user?.id,
      entityType: 'User',
      entityId:
        (typeof user?.sub === 'string' ? user.sub : user?.id) ?? 'anonymous',
      metadata: {
        reason,
        role: user?.role ?? null,
        requiredPermissions,
        method: request?.method,
        path: request?.route?.path ?? request?.url,
      },
    });
  }
}
