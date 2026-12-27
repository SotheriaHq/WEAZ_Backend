import { BadRequestException, Controller, Get, Query, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from 'src/auth/guard/jwt-auth.guard';
import { RolesGuard } from 'src/auth/guard/role.guard';
import { Roles } from 'src/auth/decorator/roles.decorator';
import { AdminAuditAction, Role } from '@prisma/client';
import { AdminPermissionGuard } from '../guards/admin-permission.guard';
import { RequirePermissions } from '../decorators/require-permissions.decorator';
import { AdminAuditService } from '../services/admin-audit.service';
import { ADMIN_PERMISSIONS } from '../constants/permissions';

@Controller('admin/audit-logs')
@UseGuards(JwtAuthGuard, RolesGuard, AdminPermissionGuard)
@Roles(Role.SuperAdmin, Role.Admin)
export class AdminAuditController {
  constructor(private readonly auditService: AdminAuditService) {}

  @Get()
  @RequirePermissions(ADMIN_PERMISSIONS.AUDIT_READ)
  list(
    @Query('cursor') cursor?: string,
    @Query('limit') limit?: string,
    @Query('actorUserId') actorUserId?: string,
    @Query('action') action?: string,
    @Query('targetType') targetType?: string,
    @Query('targetId') targetId?: string,
    @Query('q') q?: string,
  ) {
    const actionFilter = action === '' || action === undefined ? undefined : action;
    if (actionFilter !== undefined && !Object.values(AdminAuditAction).includes(actionFilter as AdminAuditAction)) {
      throw new BadRequestException('Choose a valid audit action.');
    }
    if (q !== undefined && (typeof q !== 'string' || q.length > 120)) {
      throw new BadRequestException('Use up to 120 characters to search the audit log.');
    }
    if (limit !== undefined && (typeof limit !== 'string' || !/^\d{1,3}$/.test(limit) || Number(limit) < 1 || Number(limit) > 100)) {
      throw new BadRequestException('Choose a page size between 1 and 100.');
    }
    if (cursor !== undefined && (typeof cursor !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(cursor))) {
      throw new BadRequestException('Invalid audit page. Refresh and try again.');
    }
    return this.auditService.findMany({
      cursor,
      limit: limit ? parseInt(limit, 10) : undefined,
      actorUserId,
      action: actionFilter as AdminAuditAction | undefined,
      targetType,
      targetId,
      q: q?.trim() || undefined,
    });
  }
}
