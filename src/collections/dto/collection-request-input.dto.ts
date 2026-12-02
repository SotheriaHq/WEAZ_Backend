import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

const INT4_MAX = 2_147_483_647;

/** Stored in an integer column; the handler defaults it to 1. */
export class CollectionCollabDto {
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(INT4_MAX)
  weight?: number;
}

/** Owner decision (1 December): an invite link stays valid for at most 14 days. */
export const COLLECTION_INVITE_MAX_TTL_SECONDS = 14 * 24 * 60 * 60;

/** The service never issues a link shorter than a minute or longer than 14 days. */
export class CollectionInviteLinkDto {
  @IsOptional()
  @IsInt()
  @Min(60)
  @Max(COLLECTION_INVITE_MAX_TTL_SECONDS)
  ttlSeconds?: number;
}

/** Same rule the service applies: up to 1000 one-based row numbers. */
export class RetryBulkUploadRowsDto {
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(1000)
  @IsInt({ each: true })
  @Min(1, { each: true })
  rowIndices?: number[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(1000)
  @IsInt({ each: true })
  @Min(1, { each: true })
  rows?: number[];
}

export class DraftSessionDto {
  @IsOptional()
  @IsString()
  @MaxLength(120)
  deviceName?: string;

  @IsOptional()
  @IsBoolean()
  forceNew?: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(512)
  existingToken?: string;
}

/** Free text a person writes (reasons, notes, messages). */
export class OptionalReasonDto {
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  reason?: string;
}

export class AccessStateDto {
  @IsIn(['APPROVED', 'REVOKED'])
  state!: 'APPROVED' | 'REVOKED';
}

export class RespondStatusDto {
  @IsIn(['ACCEPTED', 'REJECTED'])
  status!: 'ACCEPTED' | 'REJECTED';
}

export class ApproveUsersDto {
  @IsArray()
  @ArrayMaxSize(500)
  @IsUUID('all', { each: true })
  userIds!: string[];
}

export class AcceptInviteDto {
  @IsString()
  @MaxLength(4096)
  token!: string;
}

export class ContributionRequestDto {
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  message?: string;
}

export class CustomFitInquiryDto {
  @IsOptional()
  @IsUUID()
  productId?: string;

  @IsString()
  @MaxLength(4000)
  message!: string;

  @IsOptional()
  @IsString()
  @MaxLength(4000)
  measurements?: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  preferredSize?: string;
}

export class BulkUploadInitDto {
  @IsOptional()
  @IsIn(['csv', 'images', 'mixed'])
  mode?: 'csv' | 'images' | 'mixed';
}
