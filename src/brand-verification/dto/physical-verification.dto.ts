import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsEnum,
  IsIn,
  IsUrl,
  IsISO8601,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import {
  PhysicalVerificationBrandResponse,
  PhysicalVerificationProofKind,
} from '@prisma/client';
import { MAX_BRAND_ALTERNATIVES, MAX_OFFERED_WINDOWS } from '../visit-windows';

export class VisitWindowDto {
  @IsISO8601(
    { strict: false },
    { message: 'Each option needs a valid start date and time' },
  )
  startAt!: string;

  @IsOptional()
  @IsISO8601(
    { strict: false },
    { message: 'Each end time must be a valid time' },
  )
  endAt?: string | null;
}

export class AssignPhysicalVerificationDto {
  @IsUUID('all', { message: 'Choose an administrator from the list' })
  agentId!: string;

  @IsOptional()
  @IsUUID()
  expectedAgentId?: string | null;
}

export class UnassignPhysicalVerificationDto {
  @IsOptional()
  @IsUUID()
  expectedAgentId?: string | null;
}

export class ProposeVisitDto {
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(MAX_OFFERED_WINDOWS)
  @IsISO8601({ strict: false }, { each: true })
  slots?: string[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(MAX_OFFERED_WINDOWS, {
    message: `Offer at most ${MAX_OFFERED_WINDOWS} times`,
  })
  @ValidateNested({ each: true })
  @Type(() => VisitWindowDto)
  windows?: VisitWindowDto[];

  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;

  @IsOptional()
  @IsIn(['IN_PERSON', 'VIDEO_CALL'])
  mode?: 'IN_PERSON' | 'VIDEO_CALL';

  @IsOptional()
  @IsUrl(
    { protocols: ['https'], require_protocol: true },
    { message: 'Enter a valid video call link beginning with https://' },
  )
  @MaxLength(500)
  meetingUrl?: string;
}

export class WithdrawVisitDto {
  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}

export class RequestVideoCallDto {
  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}

export class BrandVisitReplyDto {
  @IsEnum(PhysicalVerificationBrandResponse)
  response!: PhysicalVerificationBrandResponse;

  @IsOptional()
  @IsISO8601({ strict: false })
  selectedSlot?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(MAX_BRAND_ALTERNATIVES, {
    message: `Suggest at most ${MAX_BRAND_ALTERNATIVES} times`,
  })
  @ValidateNested({ each: true })
  @Type(() => VisitWindowDto)
  alternatives?: VisitWindowDto[];

  @IsOptional()
  @IsISO8601({ strict: false })
  offerVersion?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}

export class RescheduleResponseDto {
  @IsEnum(['ACCEPTED', 'DECLINED'])
  decision!: 'ACCEPTED' | 'DECLINED';

  @IsOptional()
  @IsISO8601({ strict: false })
  selectedSlot?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}

export class PresignProofUploadDto {
  @IsString()
  @MaxLength(255)
  fileName!: string;

  @IsString()
  @MaxLength(128)
  contentType!: string;
}

export class FinalizeProofUploadDto {
  @IsUUID()
  fileId!: string;

  @IsString()
  @MaxLength(512)
  key!: string;

  @IsString()
  @MaxLength(128)
  actualMimeType!: string;

  @IsInt()
  @Min(1)
  actualSize!: number;
}

export class AddPhysicalVerificationProofDto {
  @IsOptional()
  @IsUUID()
  replaceProofId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(512)
  expectedFileKey?: string;

  @IsOptional()
  @IsEnum(PhysicalVerificationProofKind)
  kind?: PhysicalVerificationProofKind;

  @IsString()
  @MaxLength(512)
  fileKey!: string;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  fileName?: string;

  @IsOptional()
  @IsString()
  @MaxLength(128)
  mimeType?: string;

  @IsOptional()
  @IsInt()
  @Min(0)
  sizeBytes?: number;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  caption?: string;
}

export class DecidePhysicalVerificationDto {
  @IsEnum(['PASSED', 'FAILED'])
  outcome!: 'PASSED' | 'FAILED';

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  notes?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  failureReason?: string;
}
