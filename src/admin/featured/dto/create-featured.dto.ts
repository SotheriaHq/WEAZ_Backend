import {
  IsString,
  IsUUID,
  IsIn,
  IsOptional,
  IsDateString,
  IsArray,
  IsBoolean,
  IsInt,
  Matches,
  Max,
  Min,
} from 'class-validator';
import {
  MAX_CURATED_DURATION_DAYS,
  MAX_PLACEMENT_POSITION,
  PLACEMENT_KEY_PATTERN,
} from '../featured-placements';

export class CreateFeaturedDto {
  @IsString()
  @IsIn(['PRODUCT', 'DESIGN'])
  entityType: string;

  @IsUUID()
  entityId: string;

  @IsOptional()
  @IsDateString()
  startsAt?: string;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  displayImages?: string[];

  @IsOptional()
  @IsBoolean()
  useCoverOnly?: boolean;

  /** HOME_FEATURED (default) or a curated Market section's placement key. */
  @IsOptional()
  @IsString()
  @Matches(PLACEMENT_KEY_PATTERN)
  placementKey?: string;

  /** Order inside a curated placement; appended last when omitted. */
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(MAX_PLACEMENT_POSITION)
  position?: number;

  /** Curated placements only; home featuring always runs 7 days. */
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(MAX_CURATED_DURATION_DAYS)
  durationDays?: number;
}

export class UpdateFeaturedPositionDto {
  @IsInt()
  @Min(0)
  @Max(MAX_PLACEMENT_POSITION)
  position: number;
}
