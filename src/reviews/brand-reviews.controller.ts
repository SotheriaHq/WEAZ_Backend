import {
  Controller,
  Get,
  Header,
  Patch,
  Post,
  Param,
  Body,
  Query,
  Req,
  UseGuards,
  UseInterceptors,
  ValidationPipe,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { JwtAuthGuard } from '../auth/guard/jwt-auth.guard';
import { OptionalJwtAuthGuard } from '../auth/guard/optional-jwt-auth.guard';
import { UserTypeGuard } from '../auth/guard/user-type.guard';
import { UserType } from '@prisma/client';
import { IdempotencyInterceptor } from '../common/interceptors/idempotency.interceptor';
import { ReviewsService } from './reviews.service';
import {
  ReviewQueryDto,
  ReplyToProductReviewDto,
  ReportReviewDto,
} from './dto';

@Controller('brands')
export class BrandReviewsController {
  constructor(private readonly reviewsService: ReviewsService) {}

  @UseGuards(JwtAuthGuard, new UserTypeGuard(UserType.BRAND))
  @Get('reviews/lifecycle')
  async getLifecycleDashboard(
    @Req() req: any,
    @Query('cursor') cursor?: string,
    @Query('limit') limit?: string,
    @Query('status') status?: string,
    @Query('targetType') targetType?: string,
    @Query('productId') productId?: string,
    @Query('collectionId') collectionId?: string,
    @Query('legacyCollectionId') legacyCollectionId?: string,
    @Query('designId') designId?: string,
    @Query('rating') rating?: string,
    @Query('dateFrom') dateFrom?: string,
    @Query('dateTo') dateTo?: string,
  ) {
    return this.reviewsService.getBrandLifecycleDashboard(req.user.id, {
      cursor,
      limit: limit ? parseInt(limit, 10) : undefined,
      status,
      targetType,
      productId,
      collectionId,
      legacyCollectionId,
      designId,
      rating: rating ? parseInt(rating, 10) : undefined,
      dateFrom,
      dateTo,
    });
  }

  @UseGuards(JwtAuthGuard, new UserTypeGuard(UserType.BRAND))
  @UseInterceptors(IdempotencyInterceptor)
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @Post('reviews/lifecycle/:reviewId/report')
  async reportLifecycleReview(
    @Param('reviewId') reviewId: string,
    @Body(ValidationPipe) dto: ReportReviewDto,
    @Req() req: any,
  ) {
    return this.reviewsService.reportLifecycleReviewForBrand(
      req.user.id,
      reviewId,
      dto,
    );
  }

  @UseGuards(OptionalJwtAuthGuard)
  @Get(':brandId/reviews')
  @Header('Cache-Control', 'private, no-store')
  async getBrandReviews(
    @Param('brandId') brandId: string,
    @Query(new ValidationPipe({ transform: true })) query: ReviewQueryDto,
    @Req() req: any,
  ) {
    const viewerId = req.user?.id;
    return this.reviewsService.getBrandReviews(brandId, query, viewerId);
  }

  @UseGuards(JwtAuthGuard, new UserTypeGuard(UserType.BRAND))
  @UseInterceptors(IdempotencyInterceptor)
  @Patch('reviews/:reviewId/reply')
  async replyToReview(
    @Param('reviewId') reviewId: string,
    @Body(ValidationPipe) dto: ReplyToProductReviewDto,
    @Req() req: any,
  ) {
    const brandId = await this.reviewsService.getBrandIdForOwner(req.user.id);
    return this.reviewsService.replyToReview(brandId, reviewId, dto);
  }

  @UseGuards(JwtAuthGuard, new UserTypeGuard(UserType.BRAND))
  @UseInterceptors(IdempotencyInterceptor)
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @Post('reviews/:reviewId/report')
  @HttpCode(HttpStatus.NO_CONTENT)
  async reportReview(
    @Param('reviewId') reviewId: string,
    @Body(ValidationPipe) dto: ReportReviewDto,
    @Req() req: any,
  ) {
    const brandId = await this.reviewsService.getBrandIdForOwner(req.user.id);
    await this.reviewsService.reportReview(req.user.id, reviewId, dto, brandId);
  }
}
