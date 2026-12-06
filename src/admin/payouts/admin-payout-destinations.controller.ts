import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { Role } from '@prisma/client';
import { Type } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { Request } from 'express';
import { JwtAuthGuard } from 'src/auth/guard/jwt-auth.guard';
import { RolesGuard } from 'src/auth/guard/role.guard';
import { Roles } from 'src/auth/decorator/roles.decorator';
import { PrismaService } from 'src/prisma/prisma.service';
import {
  assignDestinationReviewer,
  decideDestinationOwnership,
  listDestinationReviews,
} from 'src/payout/destination-ownership/destination-ownership.store';
import { AdminPermissionGuard } from '../guards/admin-permission.guard';
import { RequirePermissions } from '../decorators/require-permissions.decorator';
import { ADMIN_PERMISSIONS } from '../constants/permissions';

export class DestinationReviewListQuery {
  @IsOptional()
  @IsIn(['REVIEW_REQUIRED', 'PENDING'])
  status?: 'REVIEW_REQUIRED' | 'PENDING';

  @IsOptional()
  @IsUUID()
  cursor?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(50)
  take?: number;
}

export class DestinationAssignDto {
  @Type(() => Number)
  @IsInt()
  @Min(1)
  destinationRevision!: number;

  @IsUUID()
  reviewerId!: string;
}

export class DestinationDecisionDto {
  @Type(() => Number)
  @IsInt()
  @Min(1)
  destinationRevision!: number;

  @IsIn(['APPROVE', 'REJECT'])
  decision!: 'APPROVE' | 'REJECT';

  @IsIn(['PERSON', 'LEGAL_ENTITY'])
  subjectKind!: 'PERSON' | 'LEGAL_ENTITY';

  @IsString()
  @Length(10, 500)
  reason!: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  reviewedLegalName?: string;
}

const actorOf = (req: Request) => (req as any).user.id ?? (req as any).user.sub;

/**
 * Review of payout destination ownership, part of brand verification administration.
 * Every decision is bound to one exact destination revision and refused once stale.
 * Responses carry outcomes and safe reason codes only, never bank values or evidence.
 */
@Controller('admin/payout-destinations')
@UseGuards(JwtAuthGuard, RolesGuard, AdminPermissionGuard)
@Roles(Role.SuperAdmin, Role.Admin)
export class AdminPayoutDestinationsController {
  constructor(private readonly prisma: PrismaService) {}

  @Get('reviews')
  @RequirePermissions(ADMIN_PERMISSIONS.BRANDS_VERIFY)
  list(@Query() query: DestinationReviewListQuery) {
    return listDestinationReviews(this.prisma, query);
  }

  @Post(':brandId/assign')
  @RequirePermissions(ADMIN_PERMISSIONS.BRANDS_VERIFY)
  @Throttle({ default: { limit: 20, ttl: 60000 } })
  assign(
    @Param('brandId', new ParseUUIDPipe()) brandId: string,
    @Body() dto: DestinationAssignDto,
    @Req() req: Request,
  ) {
    return this.prisma.$transaction((tx) =>
      assignDestinationReviewer(tx, {
        actorId: actorOf(req),
        brandId,
        destinationRevision: dto.destinationRevision,
        reviewerId: dto.reviewerId,
        ip: req.socket?.remoteAddress ?? null,
        userAgent: req.headers['user-agent'] ?? null,
      }),
    );
  }

  @Post(':brandId/decision')
  @RequirePermissions(ADMIN_PERMISSIONS.BRANDS_VERIFY)
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  decide(
    @Param('brandId', new ParseUUIDPipe()) brandId: string,
    @Body() dto: DestinationDecisionDto,
    @Req() req: Request,
  ) {
    return this.prisma.$transaction((tx) =>
      decideDestinationOwnership(tx, {
        reviewerId: actorOf(req),
        brandId,
        destinationRevision: dto.destinationRevision,
        decision: dto.decision,
        subjectKind: dto.subjectKind,
        reason: dto.reason,
        reviewedLegalName: dto.reviewedLegalName ?? null,
        ip: req.socket?.remoteAddress ?? null,
        userAgent: req.headers['user-agent'] ?? null,
      }),
    );
  }
}
