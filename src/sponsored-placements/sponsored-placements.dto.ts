import { IsEnum, IsIn, IsISO8601, IsOptional, IsString, IsUUID, Length, Matches } from 'class-validator';

const ZONED_DATE = /T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;
const PLAIN_TEXT = /^[^<>\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]+$/u;

export enum SponsoredEvent {
  IMPRESSION = 'IMPRESSION',
  CLICK = 'CLICK',
}

export class SponsoredContextDto {
  @IsUUID()
  categoryId: string;

  @IsIn(['NG'])
  market: 'NG';
}

export class SponsoredEventDto extends SponsoredContextDto {
  @IsEnum(SponsoredEvent)
  event: SponsoredEvent;
}

export class CreateSponsoredPlacementDto {
  @IsUUID()
  productId: string;

  @IsUUID()
  categoryId: string;

  @IsUUID()
  mediaId: string;

  @IsString()
  @Length(1, 100)
  @Matches(PLAIN_TEXT)
  headline: string;

  @IsISO8601({ strict: true })
  @Matches(ZONED_DATE)
  startsAt: string;

  @IsISO8601({ strict: true })
  @Matches(ZONED_DATE)
  endsAt: string;
}

export class ApproveSponsoredPlacementDto {
  @IsString()
  @Matches(/^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$/)
  approvalReference: string;

  @IsISO8601({ strict: true })
  @Matches(ZONED_DATE)
  approvalExpiresAt: string;
}

export class RevokeSponsoredPlacementDto {
  @IsString()
  @Length(1, 240)
  @Matches(PLAIN_TEXT)
  reason: string;
}

export class ListSponsoredPlacementsDto {
  @IsOptional()
  @IsUUID()
  cursor?: string;
}
