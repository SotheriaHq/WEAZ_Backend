import { Module } from '@nestjs/common';
import { PayoutController } from './payout.controller';
import { PayoutService } from './payout.service';
import { FinanceModule } from 'src/finance/finance.module';
import { PrismaModule } from 'src/prisma/prisma.module';
import { BrandPermissionService } from 'src/brands/permissions/brand-permission.service';
import { AdminAuditService } from 'src/admin/services/admin-audit.service';
import { PasswordService } from 'src/auth/helper/password.service';


@Module({
  imports: [FinanceModule, PrismaModule],
  controllers: [PayoutController],
  providers: [
    PayoutService,
    BrandPermissionService,
    AdminAuditService,
    PasswordService,
  ],
})
export class PayoutModule {}
