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

  @IsOptional()
  @IsString()
  @Matches(PLACEMENT_KEY_PATTERN)
  placementKey?: string;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(MAX_PLACEMENT_POSITION)
  position?: number;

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
