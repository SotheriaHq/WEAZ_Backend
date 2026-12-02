import {
  IsBoolean,
  IsEnum,
  IsInt,
  IsOptional,
  Max,
  Min,
} from 'class-validator';
import { RequestBoolean } from '../../common/decorators/request-scalar';
import {
  AutoSizeRecommendationModeDto,
  FitPreferenceDto,
  LengthUnitDto,
  SizingRegionDto,
  WeightUnitDto,
} from './update-size-fit.dto';

export enum SizeFitVisibilityDto {
  PUBLIC = 'PUBLIC',
  PRIVATE = 'PRIVATE',
}

export enum SizeFitSharePolicyDto {
  OWNER_ONLY = 'OWNER_ONLY',
  REQUIRE_PERMISSION = 'REQUIRE_PERMISSION',
  ALLOW_ANYONE = 'ALLOW_ANYONE',
}

export class UpdateSizeFitSettingsDto {
  @IsOptional()
  @IsEnum(SizeFitVisibilityDto)
  visibility?: SizeFitVisibilityDto;

  @IsOptional()
  @IsEnum(SizeFitSharePolicyDto)
  sharePolicy?: SizeFitSharePolicyDto;

  @IsOptional()
  @IsBoolean()
  @RequestBoolean()
  notifyOnShare?: boolean;

  @IsOptional()
  @IsInt()
  @Min(14)
  @Max(90)
  requireUpdateEveryDays?: number;

  @IsOptional()
  @IsEnum(LengthUnitDto)
  preferredLengthUnit?: LengthUnitDto;

  @IsOptional()
  @IsEnum(WeightUnitDto)
  preferredWeightUnit?: WeightUnitDto;

  @IsOptional()
  @IsEnum(FitPreferenceDto)
  fitPreference?: FitPreferenceDto;

  @IsOptional()
  @IsEnum(SizingRegionDto)
  preferredSizingRegion?: SizingRegionDto;

  @IsOptional()
  @IsEnum(AutoSizeRecommendationModeDto)
  autoSizeRecommendation?: AutoSizeRecommendationModeDto;
}
