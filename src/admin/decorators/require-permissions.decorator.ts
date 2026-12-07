import { SetMetadata } from '@nestjs/common';
import { AdminPermissionCode } from '../constants/permissions';

export const ADMIN_PERMISSIONS_KEY = 'admin_permissions';

export const RequirePermissions = (...permissions: AdminPermissionCode[]) =>
  SetMetadata(ADMIN_PERMISSIONS_KEY, permissions);
