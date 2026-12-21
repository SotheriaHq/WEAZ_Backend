import { Throttle } from '@nestjs/throttler';
import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { PhysicalVerificationStatus, Role } from '@prisma/client';
import type { Request } from 'express';

import { JwtAuthGuard } from '../auth/guard/jwt-auth.guard';
import { RolesGuard } from '../auth/guard/role.guard';
import { Roles } from '../auth/decorator/roles.decorator';
import { AdminPermissionGuard } from '../admin/guards/admin-permission.guard';
import { RequirePermissions } from '../admin/decorators/require-permissions.decorator';
import { ADMIN_PERMISSIONS } from '../admin/constants/permissions';
import { PhysicalVerificationService } from './physical-verification.service';
import {
  AddPhysicalVerificationProofDto,
  FinalizeProofUploadDto,
  PresignProofUploadDto,
  AssignPhysicalVerificationDto,
  BrandVisitReplyDto,
  DecidePhysicalVerificationDto,
  ProposeVisitDto,
  RequestVideoCallDto,
  RescheduleResponseDto,
  UnassignPhysicalVerificationDto,
  WithdrawVisitDto,
} from './dto/physical-verification.dto';
import { OptionalEnumPipe } from '../common/pipes/optional-enum.pipe';

type AuthedRequest = Request & { user?: { id?: string } };

const actorId = (req: AuthedRequest): string => String(req.user?.id ?? '');

const actionContext = (req: AuthedRequest) => ({
  ipAddress: req.ip || req.socket?.remoteAddress || null,
  userAgent:
    typeof req.headers?.['user-agent'] === 'string'
      ? req.headers['user-agent'].slice(0, 512)
      : null,
});

@ApiTags('verification/physical')
@ApiBearerAuth()
@Controller('verification/physical')
@UseGuards(JwtAuthGuard, RolesGuard, AdminPermissionGuard)
@Roles(Role.SuperAdmin, Role.Admin)
export class PhysicalVerificationAdminController {
  constructor(private readonly service: PhysicalVerificationService) {}

  @Get()
  @RequirePermissions(ADMIN_PERMISSIONS.VERIFICATION_PHYSICAL_READ)
  @ApiOperation({ summary: 'The visit queue, and an agent’s own workload' })
  async list(
    @Query('status', new OptionalEnumPipe(PhysicalVerificationStatus)) status?: PhysicalVerificationStatus,
    @Query('assignedAgentId') assignedAgentId?: string,
    @Query('mine') mine?: string,
    @Req() req?: AuthedRequest,
  ) {
    return this.service.listQueue({
      status,
      assignedAgentId:
        mine === 'true' ? actorId(req as AuthedRequest) : assignedAgentId,
    });
  }

  @Get('agents')
  @RequirePermissions(
    ADMIN_PERMISSIONS.VERIFICATION_PHYSICAL_READ,
    ADMIN_PERMISSIONS.VERIFICATION_PHYSICAL_ASSIGN,
  )
  @ApiOperation({
    summary: 'Administrators who can be given a verification visit',
  })
  async agents() {
    return this.service.listEligibleAgents();
  }

  @Get(':id')
  @RequirePermissions(ADMIN_PERMISSIONS.VERIFICATION_PHYSICAL_READ)
  async detail(@Param('id') id: string) {
    return this.service.getDetail(id);
  }

  @Post(':id/assign')
  @Roles(Role.SuperAdmin)
  @RequirePermissions(ADMIN_PERMISSIONS.VERIFICATION_PHYSICAL_ASSIGN)
  @ApiOperation({ summary: 'Assign or reassign a visit to an administrator' })
  async assign(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: AssignPhysicalVerificationDto,
    @Req() req: AuthedRequest,
  ) {
    return this.service.assign(id, dto.agentId, actorId(req), {
      expectedAgentId: dto.expectedAgentId,
      context: actionContext(req),
    });
  }

  @Post(':id/unassign')
  @Roles(Role.SuperAdmin)
  @RequirePermissions(ADMIN_PERMISSIONS.VERIFICATION_PHYSICAL_ASSIGN)
  @ApiOperation({ summary: 'Remove the administrator from a visit' })
  async unassign(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: UnassignPhysicalVerificationDto,
    @Req() req: AuthedRequest,
  ) {
    return this.service.unassign(id, actorId(req), {
      expectedAgentId: dto.expectedAgentId,
      context: actionContext(req),
    });
  }

  @Post(':id/claim')
  @RequirePermissions(ADMIN_PERMISSIONS.VERIFICATION_PHYSICAL_CLAIM)
  @ApiOperation({ summary: 'Claim an unassigned visit' })
  async claim(@Param('id') id: string, @Req() req: Request) {
    return this.service.claim(id, actorId(req));
  }

  @Post(':id/propose')
  @RequirePermissions(ADMIN_PERMISSIONS.VERIFICATION_PHYSICAL_SCHEDULE)
  @ApiOperation({ summary: 'Offer the brand times for the visit' })
  async propose(
    @Param('id') id: string,
    @Body() dto: ProposeVisitDto,
    @Req() req: AuthedRequest,
  ) {
    return this.service.proposeVisit(id, actorId(req), {
      slots: dto.slots,
      windows: dto.windows,
      note: dto.note,
      mode: dto.mode,
      meetingUrl: dto.meetingUrl,
    });
  }

  @Post(':id/withdraw')
  @RequirePermissions(ADMIN_PERMISSIONS.VERIFICATION_PHYSICAL_SCHEDULE)
  @ApiOperation({
    summary: 'Withdraw the offered or booked time; the visit waits for new times',
  })
  async withdraw(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: WithdrawVisitDto,
    @Req() req: AuthedRequest,
  ) {
    return this.service.withdrawSchedule(id, actorId(req), dto.note);
  }

  @Post(':id/reschedule-response')
  @RequirePermissions(ADMIN_PERMISSIONS.VERIFICATION_PHYSICAL_SCHEDULE)
  @ApiOperation({
    summary: 'Answer a reschedule request: accept it, or postpone with no date',
  })
  async respondToReschedule(
    @Param('id') id: string,
    @Body() dto: RescheduleResponseDto,
    @Req() req: AuthedRequest,
  ) {
    return this.service.respondToReschedule(id, actorId(req), {
      decision: dto.decision,
      selectedSlot: dto.selectedSlot,
      note: dto.note,
    });
  }

  @Post(':id/proofs/uploads/presign')
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @RequirePermissions(ADMIN_PERMISSIONS.VERIFICATION_PHYSICAL_DECIDE)
  @ApiOperation({ summary: 'Start an evidence file upload for this visit' })
  async presignProofUpload(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: PresignProofUploadDto,
    @Req() req: AuthedRequest,
  ) {
    return this.service.presignProofUpload(id, actorId(req), dto);
  }

  @Post(':id/proofs/uploads/finalize')
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @RequirePermissions(ADMIN_PERMISSIONS.VERIFICATION_PHYSICAL_DECIDE)
  @ApiOperation({ summary: 'Finish an evidence file upload for this visit' })
  async finalizeProofUpload(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: FinalizeProofUploadDto,
    @Req() req: AuthedRequest,
  ) {
    return this.service.finalizeProofUpload(id, actorId(req), dto);
  }

  @Post(':id/proofs')
  @RequirePermissions(ADMIN_PERMISSIONS.VERIFICATION_PHYSICAL_DECIDE)
  @ApiOperation({ summary: 'Attach evidence from the visit' })
  async addProof(
    @Param('id') id: string,
    @Body() dto: AddPhysicalVerificationProofDto,
    @Req() req: AuthedRequest,
  ) {
    return this.service.addProof(id, actorId(req), dto, actionContext(req));
  }

  @Delete(':id/proofs/:proofId')
  @RequirePermissions(ADMIN_PERMISSIONS.VERIFICATION_PHYSICAL_DECIDE)
  async removeProof(
    @Param('id') id: string,
    @Param('proofId') proofId: string,
    @Req() req: AuthedRequest,
  ) {
    return this.service.removeProof(id, proofId, actorId(req));
  }

  @Post(':id/decision')
  @RequirePermissions(ADMIN_PERMISSIONS.VERIFICATION_PHYSICAL_DECIDE)
  @ApiOperation({ summary: 'Record the verdict (evidence floor enforced)' })
  async decide(
    @Param('id') id: string,
    @Body() dto: DecidePhysicalVerificationDto,
    @Req() req: AuthedRequest,
  ) {
    return this.service.decide(id, actorId(req), dto);
  }
}

@ApiTags('verification/physical')
@ApiBearerAuth()
@Controller('brand/verification/physical')
@UseGuards(JwtAuthGuard)
export class PhysicalVerificationBrandController {
  constructor(private readonly service: PhysicalVerificationService) {}

  @Get()
  @ApiOperation({ summary: 'This brand’s visit, if one is open' })
  async mine(@Req() req: Request) {
    return this.service.getForBrandOwner(actorId(req));
  }

  @Post(':id/reply')
  @ApiOperation({ summary: 'Agree, ask for another offered time, or decline' })
  async reply(
    @Param('id') id: string,
    @Body() dto: BrandVisitReplyDto,
    @Req() req: AuthedRequest,
  ) {
    return this.service.submitBrandReply(actorId(req), id, {
      response: dto.response,
      selectedSlot: dto.selectedSlot,
      alternatives: dto.alternatives,
      offerVersion: dto.offerVersion,
      note: dto.note,
    });
  }

  @Post(':id/video-call')
  @ApiOperation({
    summary: 'Free plan: ask for a live video call instead of a visit',
  })
  async requestVideoCall(
    @Param('id') id: string,
    @Body() dto: RequestVideoCallDto,
    @Req() req: AuthedRequest,
  ) {
    return this.service.requestVideoCall(actorId(req), id, dto.note);
  }
}
