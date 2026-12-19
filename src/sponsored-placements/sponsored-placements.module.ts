import { Module } from '@nestjs/common';
import { AdminModule } from 'src/admin/admin.module';
import { AuthModule } from 'src/auth/auth.module';
import { SponsoredPlacementsAdminController, SponsoredPlacementsController } from './sponsored-placements.controller';
import { SponsoredPlacementsService } from './sponsored-placements.service';

@Module({
  imports: [AdminModule, AuthModule],
  controllers: [SponsoredPlacementsAdminController, SponsoredPlacementsController],
  providers: [SponsoredPlacementsService],
})
export class SponsoredPlacementsModule {}
