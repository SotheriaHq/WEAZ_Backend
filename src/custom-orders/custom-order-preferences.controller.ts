import { Controller, Get, Req, UseGuards } from '@nestjs/common';
import { UserType } from '@prisma/client';
import { Request } from 'express';
import { JwtAuthGuard } from 'src/auth/guard/jwt-auth.guard';
import { CustomOrdersService } from './custom-orders.service';

/**
 * Reading the size-chart display preference is safe for any signed-in user.
 * Shoppers get their saved choice; brand and admin accounts, which have no
 * shopper preference, get the default instead of a 400 from the shopper-only
 * guard. Saving it stays shopper-only on the buyer controller.
 */
@Controller('custom-orders')
@UseGuards(JwtAuthGuard)
export class CustomOrderPreferencesController {
  constructor(private readonly ordersService: CustomOrdersService) {}

  @Get('preferences/display-chart')
  async getDisplayChartPreference(
    @Req() req: Request & { user: { id: string; type?: UserType | null } },
  ) {
    const type = req.user?.type;
    if (type && type !== UserType.REGULAR) {
      return this.ordersService.defaultDisplayChartPreference();
    }
    return this.ordersService.getDisplayChartPreference(req.user.id);
  }
}
