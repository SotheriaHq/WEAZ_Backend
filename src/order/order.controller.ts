import {
  Body,
  Controller,
  Get,
  Param,
  Patch,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { OrderService } from './order.service';
import { JwtAuthGuard } from '../auth/guard/jwt-auth.guard';
import { OrderStatus } from '@prisma/client';
import { BrandPermissionService } from 'src/brands/permissions/brand-permission.service';
import { BRAND_PERMISSIONS } from 'src/brands/permissions/brand-permissions';
import { OrderAccessService } from './order-access.service';
import { UpdateOrderStatusDto } from './dto/update-order-status.dto';
import { queryLimit, queryPage } from '../common/utils/query-pagination';
import { OptionalEnumPipe } from '../common/pipes/optional-enum.pipe';

@Controller('brands/:brandId/orders')
@UseGuards(JwtAuthGuard)
export class OrderController {
  constructor(
    private readonly orderService: OrderService,
    private readonly orderAccessService: OrderAccessService,
    private readonly brandPermissionService: BrandPermissionService,
  ) {}

  @Get()
  async findAll(
    @Param('brandId') brandId: string,
    @Req() req: any,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('status', new OptionalEnumPipe(OrderStatus)) status?: OrderStatus,
    @Query('q') search?: string,
  ) {
    await this.brandPermissionService.assertPermission(
      req.user.id,
      brandId,
      BRAND_PERMISSIONS.ORDERS_READ,
    );
    return this.orderService.findAll(
      brandId,
      queryPage(page),
      queryLimit(limit),
      status,
      search,
    );
  }

  @Get(':orderId')
  async findOne(
    @Param('brandId') brandId: string,
    @Param('orderId') orderId: string,
    @Req() req: any,
  ) {
    await this.orderAccessService.assertOrderBrandRead(
      req.user.id,
      orderId,
      brandId,
    );
    return this.orderService.findOne(brandId, orderId);
  }

  @Patch(':orderId/status')
  async updateStatus(
    @Param('brandId') brandId: string,
    @Param('orderId') orderId: string,
    @Body() body: UpdateOrderStatusDto,
    @Req() req: any,
  ) {
    await this.orderAccessService.assertOrderBrandUpdate(
      req.user.id,
      orderId,
      brandId,
    );
    return this.orderService.updateStatus(
      brandId,
      orderId,
      body.status,
      req.user.id,
    );
  }
}
