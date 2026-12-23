import { Module, forwardRef } from '@nestjs/common';
import { CollectionsService } from './collections.service';
import { RunwayDiscoveryService } from './runway-discovery.service';
import { RunwayFeedService } from './runway-feed.service';
import { CollectionsController } from './collections.controller';
import { StoreCollectionsController } from './store-collections.controller';
import { CollectionSchedulerService } from './collection-scheduler.service';
import { UploadModule } from 'src/upload/upload.module';
import { HelperService } from './helper/Helper.service';
import { AnalyticsModule } from 'src/analytics/analytics.module';
import { NotificationsModule } from 'src/notifications/notifications.module';
import { RealtimeModule } from 'src/realtime/realtime.module';
import { StoreModule } from 'src/store/store.module';
import { IdempotencyInterceptor } from 'src/common/interceptors/idempotency.interceptor';
import { TagsModule } from 'src/tags/tags.module';
import { QueueModule } from 'src/queue/queue.module';
import { CategoriesModule } from 'src/categories/categories.module';
import { SystemConfigModule } from 'src/admin/system-config/system-config.module';
import { BrandAccessService } from 'src/brands/brand-access.service';
import { BrandPermissionService } from 'src/brands/permissions/brand-permission.service';
import { ContentIntegrityModule } from 'src/content-integrity/content-integrity.module';
import { SearchModule } from 'src/search/search.module';

@Module({
  imports: [



    UploadModule,
    SystemConfigModule,
    AnalyticsModule,
    NotificationsModule,
    forwardRef(() => StoreModule),
    TagsModule,
    QueueModule,
    forwardRef(() => CategoriesModule),
    ContentIntegrityModule,
    SearchModule,
    RealtimeModule,
  ],
  providers: [
    RunwayFeedService,
    RunwayDiscoveryService,
    CollectionsService,
    CollectionSchedulerService,
    HelperService,
    IdempotencyInterceptor,
    BrandAccessService,
    BrandPermissionService,
  ],
  controllers: [CollectionsController, StoreCollectionsController],
  exports: [CollectionsService, CollectionSchedulerService],
})
export class CollectionsModule {}
