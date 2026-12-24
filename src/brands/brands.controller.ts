import {
  BadRequestException,
  Body,
  Controller,
  Header,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Delete,
  Query,
  Req,
  UseGuards,
  UseInterceptors,
  ValidationPipe,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { BrandsService, BrandProfileResponse } from './brands.service';
import { BrandCustomersService } from './brand-customers.service';
import { BrandCustomersQueryDto, UpdateCustomerSettingsDto } from './dto/brand-customers.dto';
import { UpdateBrandProfileDto } from './dto/update-brand-profile.dto';
import { AuthUserResponseDto } from '../auth/dto/auth-response.dto';
import { TransformInterceptor } from '../transform/transform.interceptor';
import { Request } from 'express';
import { CollectionsService } from '../collections/collections.service';
import { UserTypeGuard } from '../auth/guard/user-type.guard';
import { UserType, PatchStatus } from '@prisma/client';
import { JwtAuthGuard } from '../auth/guard/jwt-auth.guard';
import { OptionalJwtAuthGuard } from '../auth/guard/optional-jwt-auth.guard';
import { BrandVerificationService } from '../brand-verification/brand-verification.service';
import { BrandAccessService } from './brand-access.service';
import {
  FinalizeVerificationUploadDto,
  PresignVerificationUploadDto,
  ResubmitVerificationInfoDto,
  SaveVerificationDraftDto,
  SignVerificationLetterDto,
  SubmitBrandVerificationDto,
  VerificationNudgePreferenceDto,
  VerificationVersionDto,
} from '../brand-verification/dto/verification.dto';
import {
  AccessStateDto,
  ApproveUsersDto,
  RespondStatusDto,
} from '../collections/dto/collection-request-input.dto';
import { queryLimit, queryPage } from '../common/utils/query-pagination';

@Controller()
export class BrandsController {
  constructor(
    private readonly brandsService: BrandsService,
    private readonly collectionsService: CollectionsService,
    private readonly brandVerificationService: BrandVerificationService,
    private readonly brandAccessService: BrandAccessService,
    private readonly customersService: BrandCustomersService,
  ) {}


  @UseGuards(JwtAuthGuard)
  @Get('brands/:id/customers')
  @Header('Cache-Control', 'private, no-store')
  async customers(@Param('id') id: string, @Req() req: any, @Query() query: BrandCustomersQueryDto) {
    return this.customersService.list(req.user.id, id, query);
  }

  @UseGuards(JwtAuthGuard)
  @Get('brands/:id/launch-notifications')
  @Header('Cache-Control', 'private, no-store')
  async launchNotifications(@Param('id', ParseUUIDPipe) id: string, @Req() req: any) {
    return this.brandsService.launchNotifications(req.user.id, id);
  }

  @UseGuards(JwtAuthGuard)
  @Patch('brands/:id/launch-notifications')
  async updateLaunchNotifications(@Param('id', ParseUUIDPipe) id: string, @Req() req: any, @Body() body: { enabled?: unknown }) {
    if (typeof body?.enabled !== 'boolean') throw new BadRequestException('enabled must be a boolean');
    return this.brandsService.updateLaunchNotifications(req.user.id, id, body.enabled);
  }

  @UseGuards(JwtAuthGuard)
  @Get('brands/:id/customer-settings')
  @Header('Cache-Control', 'private, no-store')
  async customerSettings(@Param('id') id: string, @Req() req: any) {
    return this.customersService.settings(req.user.id, id);
  }

  @UseGuards(JwtAuthGuard)
  @Patch('brands/:id/customer-settings')
  async updateCustomerSettings(@Param('id') id: string, @Req() req: any, @Body() dto: UpdateCustomerSettingsDto) {
    return this.customersService.updateSettings(req.user.id, id, dto.minimumOrders);
  }


  @UseGuards(JwtAuthGuard, new UserTypeGuard(UserType.BRAND))
  @Post('brands/:id/patches/request')
  async requestBrandPatch(
    @Param('id') brandId: string, // Target brand ID
    @Req() req: any,
  ) {
    return this.brandsService.requestBrandPatch(req.user.id, brandId);
  }

  @UseGuards(JwtAuthGuard, new UserTypeGuard(UserType.BRAND))
  @Patch('brands/patches/:patchId/respond')
  async respondToBrandPatch(
    @Param('patchId') patchId: string,
    @Body() body: RespondStatusDto,
    @Req() req: any,
  ) {
    const status =
      body.status === 'ACCEPTED' ? PatchStatus.ACCEPTED : PatchStatus.REJECTED;
    return this.brandsService.respondToBrandPatch(req.user.id, patchId, status);
  }

  @UseGuards(JwtAuthGuard)
  @Get('brands/:id/patches')
  async getBrandPatches(
    @Param('id') brandId: string,
    @Query('status') status?: 'PENDING' | 'ACCEPTED' | 'REJECTED',
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Req() req?: any,
  ) {
    const { ownerId } = await this.brandAccessService.assertBrandOwnerAndResolve(
      req.user.id,
      brandId,
    );
    return this.brandsService.getBrandPatches(
      ownerId,
      status === 'PENDING'
        ? PatchStatus.PENDING
        : status === 'REJECTED'
          ? PatchStatus.REJECTED
          : PatchStatus.ACCEPTED,
      page ? parseInt(page, 10) : 1,
      limit ? parseInt(limit, 10) : 20,
    );
  }

  @UseGuards(JwtAuthGuard)
  @Get('brands/:id/patches/history')
  async getBrandPatchHistory(
    @Param('id') brandId: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Req() req?: any,
  ) {
    const { ownerId } = await this.brandAccessService.assertBrandOwnerAndResolve(
      req.user.id,
      brandId,
    );

    return this.brandsService.getBrandPatchHistory(
      ownerId,
      page ? parseInt(page, 10) : 1,
      limit ? parseInt(limit, 10) : 20,
    );
  }

  @UseGuards(JwtAuthGuard, new UserTypeGuard(UserType.BRAND))
  @Delete('brands/patches/:patchId')
  async cancelBrandPatch(@Param('patchId') patchId: string, @Req() req: any) {
    return this.brandsService.cancelBrandPatch(req.user.id, patchId);
  }

  @UseGuards(JwtAuthGuard, new UserTypeGuard(UserType.BRAND))
  @Get('brands/me/patches/requests')
  async getMyPatchRequests(@Req() req: any) {
    return this.brandsService.getPendingPatchRequests(req.user.id);
  }

  @Get('brands/:id')
  @Header('Cache-Control', 'private, no-store')
  @Throttle({ default: { limit: 60, ttl: 60000 } })
  @UseGuards(OptionalJwtAuthGuard)
  async getBrandProfile(
    @Param('id') id: string,
    @Req() req?: Request & { user?: { id?: string; sub?: string } },
  ): Promise<BrandProfileResponse> {
    if (!id) {
      throw new BadRequestException('Brand id is required');
    }
    return this.brandsService.getBrandProfile(
      id,
      req?.user?.id ?? req?.user?.sub,
    );
  }

  @Get('brands/:id/business-contact-phone')
  @Header('Cache-Control', 'private, no-store')
  @UseGuards(JwtAuthGuard)
  async getOwnerBusinessContactPhone(@Param('id', ParseUUIDPipe) id: string, @Req() req: Request & { user: { id: string } }) {
    return this.brandsService.getOwnerBusinessContactPhone(id, req.user.id);
  }

  @Patch('brands/:id/business-contact-phone')
  @Header('Cache-Control', 'private, no-store')
  @UseGuards(JwtAuthGuard)
  @UseInterceptors(TransformInterceptor)
  async updateBusinessContactPhone(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: unknown,
    @Req() req: Request & { user: { id: string } },
  ) {
    return this.brandsService.updateBusinessContactPhone(id, req.user.id, dto);
  }

  @Patch('brands/:id')
  @UseGuards(JwtAuthGuard)
  @UseInterceptors(TransformInterceptor)
  async updateBrandProfile(
    @Param('id') id: string,
    @Body(ValidationPipe) dto: UpdateBrandProfileDto,
    @Req() req: Request & { user: { id: string } },
  ): Promise<AuthUserResponseDto> {
    if (!id) {
      throw new BadRequestException('Brand id is required');
    }
    await this.brandAccessService.assertCanUpdateBrandProfile(req.user.id, id);
    return this.brandsService.updateBrandProfile(id, dto);
  }

  @UseGuards(JwtAuthGuard, new UserTypeGuard(UserType.BRAND))
  @Get('brands/:id/private-access/requests')
  async listBrandAccessRequests(
    @Param('id') brandId: string,
    @Req() req: any,
    @Query('status') status?: 'pending' | 'approved',
    @Query('limit') limit?: string,
    @Query('cursor') cursor?: string,
    @Query('q') q?: string,
    @Query('page') page?: string,
    @Query('pageSize') pageSize?: string,
  ) {
    const { ownerId } =
      await this.brandAccessService.assertBrandOwnerAndResolve(
        req.user.id,
        brandId,
      );
    const take = pageSize
      ? parseInt(pageSize, 10)
      : limit
        ? parseInt(limit, 10)
        : 20;
    const pageNum = page ? parseInt(page, 10) : undefined;
    return this.collectionsService.listBrandAccessRequests(
      ownerId,
      status === 'approved' ? 'APPROVED' : 'PENDING',
      take,
      cursor,
      q,
      pageNum,
    );
  }

  @UseGuards(JwtAuthGuard)
  @Get('brands/:id/private-access/my-states')
  async myAccessStates(@Param('id') brandId: string, @Req() req: any) {
    const viewerId = req.user?.id;
    return this.collectionsService.listViewerAccessStatesForBrand(
      brandId,
      viewerId,
    );
  }

  @UseGuards(JwtAuthGuard, new UserTypeGuard(UserType.BRAND))
  @Patch('brands/:id/private-access/:collectionId/:userId')
  async brandUpdateAccess(
    @Param('id') brandId: string,
    @Param('collectionId') collectionId: string,
    @Param('userId') userId: string,
    @Body() body: AccessStateDto,
    @Req() req: any,
  ) {
    const { ownerId } =
      await this.brandAccessService.assertBrandOwnerAndResolve(
        req.user.id,
        brandId,
      );
    return this.collectionsService.updateAccessState(
      collectionId,
      ownerId,
      userId,
      body?.state === 'APPROVED' ? 'APPROVED' : 'REVOKED',
    );
  }

  @UseGuards(JwtAuthGuard, new UserTypeGuard(UserType.BRAND))
  @Patch('brands/:id/private-access/:collectionId/:userId/reject')
  async brandRejectAccess(
    @Param('id') brandId: string,
    @Param('collectionId') collectionId: string,
    @Param('userId') userId: string,
    @Req() req: any,
  ) {
    const { ownerId } =
      await this.brandAccessService.assertBrandOwnerAndResolve(
        req.user.id,
        brandId,
      );
    return this.collectionsService.rejectAccess(
      collectionId,
      ownerId,
      userId,
    );
  }

  @UseGuards(JwtAuthGuard, new UserTypeGuard(UserType.BRAND))
  @Patch('brands/:id/private-access/:collectionId/approve')
  async brandApproveBulk(
    @Param('id') brandId: string,
    @Param('collectionId') collectionId: string,
    @Body() body: ApproveUsersDto,
    @Req() req: any,
  ) {
    const { ownerId } =
      await this.brandAccessService.assertBrandOwnerAndResolve(
        req.user.id,
        brandId,
      );
    return this.collectionsService.approveAccessBulk(
      collectionId,
      ownerId,
      Array.isArray(body?.userIds) ? body.userIds : [],
    );
  }


  @UseGuards(JwtAuthGuard)
  @Get('users/me/private-access/requests')
  async listMyAccessRequests(
    @Req() req: any,
    @Query('status') status?: 'pending' | 'approved' | 'rejected',
    @Query('page') page?: string,
    @Query('pageSize') pageSize?: string,
  ) {
    const userId = req.user?.id;
    const take = queryLimit(pageSize, { name: 'pageSize' });
    const pageNum = queryPage(page);
    return this.collectionsService.listUserAccessRequests(
      userId,
      status,
      take,
      pageNum,
    );
  }

  @UseGuards(JwtAuthGuard)
  @Get('users/me/private-access/granted')
  async listMyGrantedAccesses(
    @Req() req: any,
    @Query('page') page?: string,
    @Query('pageSize') pageSize?: string,
  ) {
    const userId = req.user?.id;
    const take = queryLimit(pageSize, { name: 'pageSize' });
    const pageNum = queryPage(page);
    return this.collectionsService.listUserGrantedAccesses(
      userId,
      take,
      pageNum,
    );
  }

  @UseGuards(JwtAuthGuard)
  @Patch('users/me/private-access/requests/:requestId/cancel')
  async cancelMyAccessRequest(
    @Param('requestId') requestId: string,
    @Req() req: any,
  ) {
    const userId = req.user?.id;
    return this.collectionsService.cancelAccessRequest(requestId, userId);
  }

  @UseGuards(JwtAuthGuard)
  @Patch('users/me/private-access/granted/:accessId/revoke')
  async revokeMyAccess(@Param('accessId') accessId: string, @Req() req: any) {
    const userId = req.user?.id;
    return this.collectionsService.userRevokeOwnAccess(accessId, userId);
  }


  @UseGuards(JwtAuthGuard, new UserTypeGuard(UserType.BRAND))
  @Get('brands/:id/dashboard/overview')
  async getDashboardOverview(
    @Param('id') brandId: string,
    @Req() req: any,
    @Query('range') range = 'all',
  ) {
    const resolved =
      await this.brandAccessService.assertBrandOwnerAndResolve(
        req.user.id,
        brandId,
      );
    return this.brandsService.getDashboardOverview(resolved.ownerId, range);
  }

  @UseGuards(JwtAuthGuard, new UserTypeGuard(UserType.BRAND))
  @Get('brands/:id/dashboard/analytics')
  async getDashboardAnalytics(
    @Param('id') brandId: string,
    @Req() req: any,
    @Query('range') range: '7d' | '30d' | 'ytd' = '30d',
  ) {
    const resolved =
      await this.brandAccessService.assertBrandOwnerAndResolve(
        req.user.id,
        brandId,
      );
    return this.brandsService.getDashboardAnalytics(resolved.ownerId, range);
  }

  @UseGuards(JwtAuthGuard, new UserTypeGuard(UserType.BRAND))
  @Get('brands/:id/dashboard/activity-feed')
  async getDashboardActivityFeed(
    @Param('id') brandId: string,
    @Req() req: any,
    @Query('limit') limit?: string,
  ) {
    const resolved =
      await this.brandAccessService.assertBrandOwnerAndResolve(
        req.user.id,
        brandId,
      );

    return this.brandsService.getDashboardActivityFeed(
      resolved.ownerId,
      limit ? parseInt(limit, 10) : 12,
    );
  }


  @UseGuards(JwtAuthGuard, new UserTypeGuard(UserType.BRAND))
  @Post('brands/:id/verification/uploads/presign')
  async presignVerificationUpload(
    @Param('id') brandId: string,
    @Body(ValidationPipe) dto: PresignVerificationUploadDto,
    @Req() req: any,
  ) {
    const { ownerId } =
      await this.brandAccessService.assertBrandOwnerAndResolve(
        req.user.id,
        brandId,
      );
    return this.brandVerificationService.presignUpload(ownerId, dto);
  }

  @UseGuards(JwtAuthGuard, new UserTypeGuard(UserType.BRAND))
  @Post('brands/:id/verification/uploads/finalize')
  async finalizeVerificationUpload(
    @Param('id') brandId: string,
    @Body(ValidationPipe) dto: FinalizeVerificationUploadDto,
    @Req() req: any,
  ) {
    const { ownerId } =
      await this.brandAccessService.assertBrandOwnerAndResolve(
        req.user.id,
        brandId,
      );
    return this.brandVerificationService.finalizeUpload(ownerId, dto);
  }

  @UseGuards(JwtAuthGuard, new UserTypeGuard(UserType.BRAND))
  @Get('brands/:id/verification/draft')
  async getVerificationDraft(@Param('id') brandId: string, @Req() req: any) {
    const { ownerId } =
      await this.brandAccessService.assertBrandOwnerAndResolve(
        req.user.id,
        brandId,
      );
    return this.brandVerificationService.getDraft(ownerId);
  }

  @UseGuards(JwtAuthGuard, new UserTypeGuard(UserType.BRAND))
  @Patch('brands/:id/verification/draft')
  async saveVerificationDraft(
    @Param('id') brandId: string,
    @Body(ValidationPipe) dto: SaveVerificationDraftDto,
    @Req() req: any,
  ) {
    const { ownerId } =
      await this.brandAccessService.assertBrandOwnerAndResolve(
        req.user.id,
        brandId,
      );
    return this.brandVerificationService.saveDraft(ownerId, dto);
  }

  @UseGuards(JwtAuthGuard, new UserTypeGuard(UserType.BRAND))
  @Get('brands/:id/verification/letter')
  async getVerificationLetter(@Param('id') brandId: string, @Req() req: any) {
    const { ownerId } =
      await this.brandAccessService.assertBrandOwnerAndResolve(
        req.user.id,
        brandId,
      );
    return this.brandVerificationService.getLetter(ownerId);
  }

  @UseGuards(JwtAuthGuard, new UserTypeGuard(UserType.BRAND))
  @Post('brands/:id/verification/letter/sign')
  async signVerificationLetter(
    @Param('id') brandId: string,
    @Body(ValidationPipe) dto: SignVerificationLetterDto,
    @Req() req: any,
  ) {
    const { ownerId } =
      await this.brandAccessService.assertBrandOwnerAndResolve(
        req.user.id,
        brandId,
      );
    return this.brandVerificationService.signLetter(ownerId, dto, req);
  }

  @UseGuards(JwtAuthGuard)
  @Post('brands/:id/verification')
  async submitVerification(
    @Param('id') brandId: string,
    @Body(ValidationPipe) dto: SubmitBrandVerificationDto,
    @Req() req: any,
  ) {
    await this.brandAccessService.assertCanSubmitVerification(
      req.user.id,
      brandId,
    );
    const { ownerId } =
      await this.brandAccessService.resolveBrandContext(brandId);
    return this.brandVerificationService.submit(ownerId, dto);
  }

  @UseGuards(JwtAuthGuard, new UserTypeGuard(UserType.BRAND))
  @Get('brands/:id/verification')
  async getVerificationStatus(@Param('id') brandId: string, @Req() req: any) {
    const { ownerId } =
      await this.brandAccessService.assertBrandOwnerAndResolve(
        req.user.id,
        brandId,
      );
    return this.brandVerificationService.getStatus(ownerId);
  }

  @UseGuards(JwtAuthGuard, new UserTypeGuard(UserType.BRAND))
  @Post('brands/:id/verification/cancel')
  async cancelVerification(
    @Param('id') brandId: string,
    @Body(ValidationPipe) dto: VerificationVersionDto,
    @Req() req: any,
  ) {
    const { ownerId } =
      await this.brandAccessService.assertBrandOwnerAndResolve(
        req.user.id,
        brandId,
      );
    return this.brandVerificationService.cancel(ownerId, dto.expectedUpdatedAt);
  }

  @UseGuards(JwtAuthGuard, new UserTypeGuard(UserType.BRAND))
  @Delete('brands/:id/verification')
  async cancelVerificationLegacy(
    @Param('id') brandId: string,
    @Req() req: any,
  ) {
    const { ownerId } =
      await this.brandAccessService.assertBrandOwnerAndResolve(
        req.user.id,
        brandId,
      );
    return this.brandVerificationService.cancel(ownerId);
  }

  @UseGuards(JwtAuthGuard)
  @Post('brands/:id/verification/resubmit-info')
  async resubmitVerificationInfo(
    @Param('id') brandId: string,
    @Body(ValidationPipe) dto: ResubmitVerificationInfoDto,
    @Req() req: any,
  ) {
    await this.brandAccessService.assertCanSubmitVerification(
      req.user.id,
      brandId,
    );
    const { ownerId } =
      await this.brandAccessService.resolveBrandContext(brandId);
    return this.brandVerificationService.resubmitInfo(
      ownerId,
      dto,
      req.user.id,
    );
  }

  @UseGuards(JwtAuthGuard, new UserTypeGuard(UserType.BRAND))
  @Patch('brands/:id/verification/nudge-optout')
  async updateVerificationNudgeOptOut(
    @Param('id') brandId: string,
    @Body(ValidationPipe) dto: VerificationNudgePreferenceDto,
    @Req() req: any,
  ) {
    const { ownerId } =
      await this.brandAccessService.assertBrandOwnerAndResolve(
        req.user.id,
        brandId,
      );
    return this.brandVerificationService.setNudgeOptOut(
      ownerId,
      dto.nudgeOptOut,
    );
  }
}
