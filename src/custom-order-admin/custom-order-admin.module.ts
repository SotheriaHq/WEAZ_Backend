import { UploadModule } from 'src/upload/upload.module';
import { Module } from '@nestjs/common';
import { CustomOrdersModule } from 'src/custom-orders/custom-orders.module';
import { PrismaModule } from 'src/prisma/prisma.module';
import { FinanceModule } from 'src/finance/finance.module';
import { CustomOrderAdminController } from './custom-order-admin.controller';
import { CustomOrderAdminService } from './custom-order-admin.service';
import { CustomOrderQueueModule } from 'src/custom-orders/queue/custom-order-queue.module';

@Module({
  imports: [PrismaModule, CustomOrdersModule, FinanceModule, CustomOrderQueueModule, UploadModule],
  controllers: [CustomOrderAdminController],
  providers: [CustomOrderAdminService],
})
export class CustomOrderAdminModule {}
