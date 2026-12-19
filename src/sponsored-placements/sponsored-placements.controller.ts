import {
  Body, Controller, Get, Header, HttpCode, Param, ParseUUIDPipe, Post, Query, Req, UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { Role } from '@prisma/client';
import type { Request } from 'express';
import { ADMIN_PERMISSIONS } from 'src/admin/constants/permissions';
import { RequirePermissions } from 'src/admin/decorators/require-permissions.decorator';
import { AdminPermissionGuard } from 'src/admin/guards/admin-permission.guard';
import { IsPublic } from 'src/auth/decorator/is-public.decorator';
import { Roles } from 'src/auth/decorator/roles.decorator';
import { JwtAuthGuard } from 'src/auth/guard/jwt-auth.guard';
import { RolesGuard } from 'src/auth/guard/role.guard';
import {
  ApproveSponsoredPlacementDto,
  CreateSponsoredPlacementDto,
  ListSponsoredPlacementsDto,
  RevokeSponsoredPlacementDto,
  SponsoredContextDto,
  SponsoredEventDto,
} from './sponsored-placements.dto';
import { SponsoredPlacementsService } from './sponsored-placements.service';

type AdminRequest = Request & { user: { sub: string } };

@IsPublic()
@Controller('sponsored-placements')
export class SponsoredPlacementsController {
  constructor(private readonly service: SponsoredPlacementsService) {}

  @Get()
  @Header('Cache-Control', 'private, no-store')
  @Throttle({ default: { limit: 60, ttl: 60000 } })
  list(@Query() query: SponsoredContextDto) {
    return this.service.listPublic(query);
  }

  @Post(':id/events')
  @HttpCode(204)
  @Header('Cache-Control', 'private, no-store')
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  record(@Param('id', ParseUUIDPipe) id: string, @Body() dto: SponsoredEventDto) {
    return this.service.record(id, dto);
  }
}

@Controller('admin/sponsored-placements')
@UseGuards(JwtAuthGuard, RolesGuard, AdminPermissionGuard)
@Roles(Role.Admin, Role.SuperAdmin)
export class SponsoredPlacementsAdminController {
  constructor(private readonly service: SponsoredPlacementsService) {}

  @Get()
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions(ADMIN_PERMISSIONS.SPONSORSHIP_READ)
  list(@Query() query: ListSponsoredPlacementsDto) {
    return this.service.listAdmin(query.cursor);
  }

  @Post()
  @RequirePermissions(ADMIN_PERMISSIONS.SPONSORSHIP_MANAGE)
  create(@Body() dto: CreateSponsoredPlacementDto, @Req() req: AdminRequest) {
    return this.service.create(dto, req.user.sub);
  }

  @Post(':id/approve')
  @Roles(Role.SuperAdmin)
  @RequirePermissions(ADMIN_PERMISSIONS.SPONSORSHIP_APPROVE)
  approve(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ApproveSponsoredPlacementDto,
    @Req() req: AdminRequest,
  ) {
    return this.service.approve(id, dto, req.user.sub);
  }

  @Post(':id/revoke')
  @RequirePermissions(ADMIN_PERMISSIONS.SPONSORSHIP_MANAGE)
  revoke(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RevokeSponsoredPlacementDto,
    @Req() req: AdminRequest,
  ) {
    return this.service.revoke(id, dto, req.user.sub);
  }

  @Get(':id/report')
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions(ADMIN_PERMISSIONS.SPONSORSHIP_READ)
  report(@Param('id', ParseUUIDPipe) id: string) {
    return this.service.report(id);
  }
}
