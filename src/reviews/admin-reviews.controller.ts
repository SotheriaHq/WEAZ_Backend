import {
  Controller,
  Get,
  Patch,
  Param,
  Body,
  Query,
  Req,
  UseGuards,
  ValidationPipe,
} from '@nestjs/common';
import { Role } from '@prisma/client';
import { JwtAuthGuard } from '../auth/guard/jwt-auth.guard';
import { RolesGuard } from '../auth/guard/role.guard';
import { Roles } from '../auth/decorator/roles.decorator';
import { AdminPermissionGuard } from '../admin/guards/admin-permission.guard';
import { RequirePermissions } from '../admin/decorators/require-permissions.decorator';
import { ADMIN_PERMISSIONS } from '../admin/constants/permissions';
import { ReviewsService } from './reviews.service';
import { AdminModerationDto, AdminReviewStatusDto } from './dto';
import { queryLimit } from '../common/utils/query-pagination';

@Controller('admin/reviews')
@UseGuards(JwtAuthGuard, RolesGuard, AdminPermissionGuard)
@Roles(Role.SuperAdmin, Role.Admin)
export class AdminReviewsController {
  constructor(private readonly reviewsService: ReviewsService) {}

  @Get()
  @RequirePermissions(ADMIN_PERMISSIONS.MODERATION_READ)
  async getReviews(
    @Query('cursor') cursor?: string,
    @Query('limit') limit?: string,
    @Query('status') status?: string,
  ) {
    return this.reviewsService.adminGetReviews({
      cursor,
      limit: queryLimit(limit),
      status,
    });
  }

  @Get('lifecycle')
  @RequirePermissions(ADMIN_PERMISSIONS.MODERATION_READ)
  async getLifecycleReviews(
    @Query('cursor') cursor?: string,
    @Query('limit') limit?: string,
    @Query('status') status?: string,
    @Query('targetType') targetType?: string,
    @Query('rating') rating?: string,
    @Query('brandId') brandId?: string,
    @Query('dateFrom') dateFrom?: string,
    @Query('dateTo') dateTo?: string,
  ) {
    return this.reviewsService.adminGetLifecycleReviews({
      cursor,
      limit: limit ? parseInt(limit, 10) : undefined,
      status,
      targetType,
      rating: rating ? parseInt(rating, 10) : undefined,
      brandId,
      dateFrom,
      dateTo,
    });
  }

  @Get('analytics')
  @RequirePermissions(ADMIN_PERMISSIONS.MODERATION_READ)
  async getReviewAnalytics() {
    return this.reviewsService.adminGetReviewAnalytics();
  }

  @Get('lifecycle/:reviewId')
  @RequirePermissions(ADMIN_PERMISSIONS.MODERATION_READ)
  async getLifecycleReview(@Param('reviewId') reviewId: string) {
    return this.reviewsService.adminGetLifecycleReview(reviewId);
  }

  @Get('reports')
  @RequirePermissions(ADMIN_PERMISSIONS.MODERATION_READ)
  async getReports(
    @Query('cursor') cursor?: string,
    @Query('limit') limit?: string,
  ) {
    return this.reviewsService.adminGetReports({
      cursor,
      limit: queryLimit(limit),
    });
  }

  @Patch(':reviewId/moderation')
  @RequirePermissions(ADMIN_PERMISSIONS.MODERATION_WRITE)
  async moderateReview(
    @Param('reviewId') reviewId: string,
    @Body(ValidationPipe) dto: AdminModerationDto,
    @Req() req: any,
  ) {
    return this.reviewsService.adminModerateReview(
      req.user.id,
      reviewId,
      dto,
      req,
    );
  }

  @Patch(':reviewId/hide')
  @RequirePermissions(ADMIN_PERMISSIONS.MODERATION_WRITE)
  async hideLifecycleReview(
    @Param('reviewId') reviewId: string,
    @Body(ValidationPipe) dto: AdminReviewStatusDto,
    @Req() req: any,
  ) {
    return this.reviewsService.adminHideLifecycleReview(
      req.user.id,
      reviewId,
      dto.reason,
      req,
    );
  }

  @Patch(':reviewId/approve')
  @RequirePermissions(ADMIN_PERMISSIONS.MODERATION_WRITE)
  async approveLifecycleReview(
    @Param('reviewId') reviewId: string,
    @Req() req: any,
  ) {
    return this.reviewsService.adminApproveLifecycleReview(
      req.user.id,
      reviewId,
      req,
    );
  }

  @Patch(':reviewId/flag')
  @RequirePermissions(ADMIN_PERMISSIONS.MODERATION_WRITE)
  async flagLifecycleReview(
    @Param('reviewId') reviewId: string,
    @Body(ValidationPipe) dto: AdminReviewStatusDto,
    @Req() req: any,
  ) {
    return this.reviewsService.adminFlagLifecycleReview(
      req.user.id,
      reviewId,
      dto.reason,
      req,
    );
  }
}
