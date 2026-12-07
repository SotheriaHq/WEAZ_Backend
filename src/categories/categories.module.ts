import { Module, forwardRef } from '@nestjs/common';
import { CategoriesAdminController } from './categories.admin.controller';
import { CategoriesPublicController } from './categories.public.controller';
import { CategoriesService } from './categories.service';
import { CategoriesBootstrapService } from './categories.bootstrap.service';
import { NotificationsModule } from 'src/notifications/notifications.module';
import { AdminAuditService } from 'src/admin/services/admin-audit.service';
import { CollectionsModule } from 'src/collections/collections.module';
import { CategorySuggestionsAdminController } from './suggestions/category-suggestions.admin.controller';
import { CategorySuggestionsController } from './suggestions/category-suggestions.controller';
import { CategorySuggestionsService } from './suggestions/category-suggestions.service';

@Module({
  imports: [NotificationsModule, forwardRef(() => CollectionsModule)],
  controllers: [
    CategoriesAdminController,
    CategoriesPublicController,
    CategorySuggestionsAdminController,
    CategorySuggestionsController,
  ],
  providers: [
    CategoriesService,
    CategoriesBootstrapService,
    AdminAuditService,
    CategorySuggestionsService,
  ],
  exports: [CategoriesService, CategorySuggestionsService],
})
export class CategoriesModule {}
