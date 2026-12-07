import {
  Controller,
  Get,
  Post,
  Body,
  Param,
  Query,
  Req,
  UseGuards,
  BadRequestException,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { PayoutService } from './payout.service';
import { JwtAuthGuard } from '../auth/guard/jwt-auth.guard';
import { BrandBalanceService } from 'src/finance/brand-balance.service';
import { BrandPermissionService } from 'src/brands/permissions/brand-permission.service';
import { BRAND_PERMISSIONS } from 'src/brands/permissions/brand-permissions';
import { ConfirmPayoutRequestDto, RequestPayoutDto } from './dto/payout-request.dto';
import { queryLimit, queryPage } from '../common/utils/query-pagination';

@Controller('brands/:brandId/payouts')
@UseGuards(JwtAuthGuard)
@Throttle({ default: { limit: 40, ttl: 60000 } })
export class PayoutController {
  constructor(
    private readonly payoutService: PayoutService,
    private readonly brandPermissionService: BrandPermissionService,
    private readonly brandBalanceService: BrandBalanceService,
  ) {}

  @Get()
  async findAll(
    @Param('brandId') brandId: string,
    @Req() req: any,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    await this.brandPermissionService.assertPermission(
      req.user.id,
      brandId,
      BRAND_PERMISSIONS.PAYOUTS_READ,
    );
    return this.payoutService.findAll(
      brandId,
      queryPage(page),
      queryLimit(limit),
    );
  }

  @Get('overview')
  @Throttle({ default: { limit: 20, ttl: 60000 } })
  async getOverview(@Param('brandId') brandId: string, @Req() req: any) {
    await this.brandPermissionService.assertPermission(
      req.user.id,
      brandId,
      BRAND_PERMISSIONS.PAYOUTS_READ,
    );
    return this.payoutService.getOverview(brandId);
  }

  @Get('balance-adjustments')
  @Throttle({ default: { limit: 20, ttl: 60000 } })
  async getBalanceAdjustments(
    @Param('brandId') brandId: string,
    @Req() req: any,
    @Query('limit') limit?: string,
  ) {
    await this.brandPermissionService.assertPermission(
      req.user.id,
      brandId,
      BRAND_PERMISSIONS.PAYOUTS_READ,
    );
    return this.brandBalanceService.getStatement(brandId, {
      limit: limit ? parseInt(limit, 10) : undefined,
    });
  }

  @Get('incoming')
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  async getIncomingTransactions(
    @Param('brandId') brandId: string,
    @Req() req: any,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    await this.brandPermissionService.assertPermission(
      req.user.id,
      brandId,
      BRAND_PERMISSIONS.PAYOUTS_READ,
    );
    return this.payoutService.listIncomingTransactions(
      brandId,
      page ? parseInt(page, 10) : 1,
      limit ? parseInt(limit, 10) : 20,
    );
  }

  @Get('held-funds')
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  async getHeldFunds(
    @Param('brandId') brandId: string,
    @Req() req: any,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    await this.brandPermissionService.assertPermission(
      req.user.id,
      brandId,
      BRAND_PERMISSIONS.PAYOUTS_READ,
    );
    return this.payoutService.listHeldFunds(
      brandId,
      page ? parseInt(page, 10) : 1,
      limit ? parseInt(limit, 10) : 20,
    );
  }

  @Post('request')
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  async requestPayout(
    @Param('brandId') brandId: string,
    @Body() body: RequestPayoutDto,
    @Req() req: any,
  ) {
    await this.payoutService.assertBrandOwnership(brandId, req.user.id);
    if (!body.amount || body.amount <= 0) {
      throw new BadRequestException('Invalid amount');
    }
    return this.payoutService.requestPayout(brandId, body.amount, req.user.id);
  }

  @Post('request/confirm')
  @Throttle({ default: { limit: 10, ttl: 300000 } })
  async confirmPayoutRequest(
    @Param('brandId') brandId: string,
    @Body() body: ConfirmPayoutRequestDto,
    @Req() req: any,
  ) {
    await this.payoutService.assertBrandOwnership(brandId, req.user.id);
    const code = String(body?.code ?? '').trim();
    if (!code) {
      throw new BadRequestException('Enter the code we emailed you.');
    }
    return this.payoutService.confirmPayoutRequest(brandId, code, req.user.id);
  }

  @Post(':payoutId/cancel-failed')
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  async cancelFailedPayout(
    @Param('brandId') brandId: string,
    @Param('payoutId') payoutId: string,
    @Req() req: any,
  ) {
    await this.payoutService.assertBrandOwnership(brandId, req.user.id);
    return this.payoutService.cancelFailedPayout(
      brandId,
      payoutId,
      req.user.id,
      req,
    );
  }
}
