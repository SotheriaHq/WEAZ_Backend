import { Module } from '@nestjs/common';
import { PrismaModule } from 'src/prisma/prisma.module';
import { SystemConfigService } from './system-config.service';
import { PublicConfigController } from './public-config.controller';

@Module({
  imports: [PrismaModule],
  controllers: [PublicConfigController],
  providers: [SystemConfigService],
  exports: [SystemConfigService],
})
export class SystemConfigModule {}
