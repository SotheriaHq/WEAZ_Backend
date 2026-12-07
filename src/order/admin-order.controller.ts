import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { OrderStatus, Role } from '@prisma/client';
import type { Request } from 'express';
import { Roles } from 'src/auth/decorator/roles.decorator';
import { JwtAuthGuard } from 'src/auth/guard/jwt-auth.guard';
import { RolesGuard } from 'src/auth/guard/role.guard';
import { ADMIN_PERMISSIONS } from 'src/admin/constants/permissions';
import { RequirePermissions } from 'src/admin/decorators/require-permissions.decorator';
import { AdminPermissionGuard } from 'src/admin/guards/admin-permission.guard';
import { QueueReconcileRefundDto } from 'src/custom-orders/queue/custom-order-queue.dto';
import { StandardOrderRefundsService } from 'src/finance/standard-order-refunds.service';
import { OrderService } from './order.service';
import { queryLimit, queryPage } from '../common/utils/query-pagination';
import { OptionalEnumPipe } from '../common/pipes/optional-enum.pipe';

@Controller('admin/orders')
@UseGuards(JwtAuthGuard, RolesGuard, AdminPermissionGuard)
@Roles(Role.SuperAdmin, Role.Admin)
export class AdminOrderController {
  constructor(
    private readonly orderService: OrderService,
    private readonly refunds: StandardOrderRefundsService,
  ) {}

  @Get()
  @RequirePermissions(ADMIN_PERMISSIONS.PAYOUTS_READ)
  async findAll(
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('status', new OptionalEnumPipe(OrderStatus)) status?: OrderStatus,
    @Query('q') search?: string,
  ) {
    return this.orderService.findAllForAdmin(
      queryPage(page),
      queryLimit(limit),
      status,
      search,
    );
  }

  @Get(':orderId')
  @RequirePermissions(ADMIN_PERMISSIONS.PAYOUTS_READ)
  async findOne(@Param('orderId') orderId: string) {
    return this.orderService.findOneForAdmin(orderId);
  }

  @Post(':orderId/sla-cancel')
  @Throttle({ default: { limit: 20, ttl: 60000 } })
  @RequirePermissions(ADMIN_PERMISSIONS.PAYOUTS_PROCESS)
  async slaCancel(
    @Param('orderId') orderId: string,
    @Req() req: Request & { user: { id: string } },
  ) {
    return this.orderService.cancelOverdueOrderByAdmin(orderId, req.user.id);
  }

  @Post('refunds/:refundId/reconcile')
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @RequirePermissions(ADMIN_PERMISSIONS.PAYOUTS_PROCESS)
  async reconcileRefund(
    @Param('refundId', ParseUUIDPipe) refundId: string,
    @Body() dto: QueueReconcileRefundDto,
    @Req() req: Request & { user: { id: string } },
  ) {
    return this.refunds.reconcile(refundId, dto.providerRefundId, req.user.id);
  }

  @Post('refunds/:refundId/resubmit')
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @RequirePermissions(ADMIN_PERMISSIONS.PAYOUTS_PROCESS)
  async resubmitRefund(
    @Param('refundId', ParseUUIDPipe) refundId: string,
    @Req() req: Request & { user: { id: string } },
  ) {
    return this.refunds.resubmit(refundId, req.user.id, req);
  }
}
