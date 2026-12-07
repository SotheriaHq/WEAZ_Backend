import {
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
} from 'class-validator';
import {
  PhysicalVerificationBrandResponse,
  PhysicalVerificationProofKind,
} from '@prisma/client';

export class AssignPhysicalVerificationDto {
  @IsUUID()
  agentId!: string;
}

export class ProposeVisitDto {
  @IsArray()
  @IsISO8601({ strict: false }, { each: true })
  slots!: string[];

  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;

  @IsOptional()
  @IsIn(['IN_PERSON', 'VIDEO_CALL'])
  mode?: 'IN_PERSON' | 'VIDEO_CALL';

  @IsOptional()
  @IsUrl({ protocols: ['https'], require_protocol: true })
  @MaxLength(500)
  meetingUrl?: string;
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
  @IsString()
  @MaxLength(500)
  note?: string;
}

export class RescheduleResponseDto {
  @IsEnum(['ACCEPTED', 'DECLINED'])
  decision!: 'ACCEPTED' | 'DECLINED';

  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}

export class AddPhysicalVerificationProofDto {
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
