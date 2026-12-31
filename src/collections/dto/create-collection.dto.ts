import {
  FileType,
  CollectionVisibility,
  CollectionType,
  ContentMediaViewSlot,
} from '@prisma/client';
import { Type, Transform } from 'class-transformer';
import {
  IsString,
  IsOptional,
  IsArray,
  ValidateNested,
  IsNotEmpty,
  IsNumber,
  IsEnum,
  ArrayMaxSize,
  IsBoolean,
  Min,
  IsUUID,
  IsIn,
  IsInt,
  ArrayUnique,
  ValidateBy,
  type ValidationArguments,
} from 'class-validator';

const normalizeSizingMode = ({ value }: { value: unknown }) =>
  value === 'RTW_PLUS_CUSTOM' ? 'RTW_PLUS_FITTINGS' : value;

export const DESIGN_REQUIRED_MEDIA_COUNT = 4;
export const DESIGN_MAX_MEDIA_COUNT = 6;

export class FileSpecDto {
  @IsString()
  @IsNotEmpty()
  name: string;

  @IsString()
  @IsNotEmpty()
  type: string; // MIME type

  @IsNumber()
  size: number;

  @IsOptional()
  @IsEnum(FileType)
  fileType?: FileType; // POST_IMAGE, POST_VIDEO, etc.

  @IsOptional()
  @IsEnum(ContentMediaViewSlot)
  viewSlot?: ContentMediaViewSlot;
}

export class CreateCollectionDto {
  @IsOptional()
  @IsString()
  mode?: 'existing' | 'new-individual' | 'new-template' | 'bulk';

  @IsOptional()
  @IsBoolean()
  draftOnly?: boolean;

  @IsString()
  @IsOptional()
  title?: string;

  @IsString()
  @IsOptional()
  description?: string;

  @IsOptional()
  @IsNumber()
  @Min(0)
  minPrice?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  maxPrice?: number;

  @IsOptional()
  @IsBoolean()
  isAvailableInStore?: boolean;

  @IsOptional()
  @IsEnum(CollectionVisibility)
  visibility?: CollectionVisibility;

  @IsOptional()
  @IsUUID('4')
  categoryId?: string;

  @IsOptional()
  @IsUUID('4')
  pendingCategorySuggestionId?: string | null;

  @IsOptional()
  @IsUUID('4')
  @Transform(({ value, obj }) => value ?? obj?.subCategoryId)
  categoryTypeId?: string;

  @IsOptional()
  @IsUUID('4')
  subCategoryId?: string;

  @IsOptional()
  @IsEnum(CollectionType)
  type?: CollectionType;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @IsString({ each: true })
  @Type(() => String)
  tags?: string[];

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => FileSpecDto)
  files?: FileSpecDto[];

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  filterValueIds?: string[];

  @IsOptional()
  @Transform(normalizeSizingMode)
  @IsIn(['NONE', 'RTW', 'CUSTOM', 'RTW_PLUS_FITTINGS'])
  sizingMode?: 'NONE' | 'RTW' | 'CUSTOM' | 'RTW_PLUS_FITTINGS';

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  rtwSizes?: string[];

  @IsOptional()
  @IsString()
  rtwSizeSystem?: string;

  @IsOptional()
  @IsIn(['PREDEFINED', 'FREEFORM', 'MIXED'])
  rtwSizeType?: 'PREDEFINED' | 'FREEFORM' | 'MIXED';

  @IsOptional()
  @IsIn(['MEN', 'WOMEN', 'UNISEX'])
  customGender?: 'MEN' | 'WOMEN' | 'UNISEX';

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  customMeasurementKeys?: string[];

  @IsOptional()
  @IsBoolean()
  customOrderEnabled?: boolean;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  customFreeformPointIds?: string[];

  @IsOptional()
  @IsIn(['SLIM', 'REGULAR', 'LOOSE', 'OVERSIZED'])
  fitPreference?: 'SLIM' | 'REGULAR' | 'LOOSE' | 'OVERSIZED';

  @IsOptional()
  @IsIn(['ADULT', 'CHILD'])
  targetAgeGroup?: 'ADULT' | 'CHILD';
}

export class CompleteUploadDto {
  @IsString()
  @IsNotEmpty()
  fileId: string;

  @IsString()
  @IsNotEmpty()
  s3Key: string;

  @IsNumber()
  actualSize: number;

  @IsString()
  @IsNotEmpty()
  actualMimeType: string;

  @IsOptional()
  @IsEnum(ContentMediaViewSlot)
  viewSlot?: ContentMediaViewSlot;
}

export class CollectionMetadataDto {
  @IsOptional()
  @IsString()
  title?: string;

  @IsOptional()
  @IsString()
  description?: string;

  @IsOptional()
  @IsEnum(CollectionVisibility)
  visibility?: CollectionVisibility;

  @IsOptional()
  @IsEnum(CollectionType)
  type?: CollectionType;

  @IsOptional()
  @IsUUID('4')
  categoryId?: string;

  @IsOptional()
  @IsUUID('4')
  pendingCategorySuggestionId?: string | null;

  @IsOptional()
  @IsUUID('4')
  @Transform(({ value, obj }) => value ?? obj?.subCategoryId)
  categoryTypeId?: string;

  @IsOptional()
  @IsUUID('4')
  subCategoryId?: string;

  @IsOptional()
  @IsString()
  coverMediaId?: string;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  tags?: string[];

  @IsOptional()
  @IsBoolean()
  isAvailableInStore?: boolean;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  filterValueIds?: string[];

  @IsOptional()
  @Transform(normalizeSizingMode)
  @IsIn(['NONE', 'RTW', 'CUSTOM', 'RTW_PLUS_FITTINGS'])
  sizingMode?: 'NONE' | 'RTW' | 'CUSTOM' | 'RTW_PLUS_FITTINGS';

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  rtwSizes?: string[];

  @IsOptional()
  @IsString()
  rtwSizeSystem?: string;

  @IsOptional()
  @IsIn(['PREDEFINED', 'FREEFORM', 'MIXED'])
  rtwSizeType?: 'PREDEFINED' | 'FREEFORM' | 'MIXED';

  @IsOptional()
  @IsIn(['MEN', 'WOMEN', 'UNISEX'])
  customGender?: 'MEN' | 'WOMEN' | 'UNISEX';

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  customMeasurementKeys?: string[];

  @IsOptional()
  @IsBoolean()
  customOrderEnabled?: boolean;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  customFreeformPointIds?: string[];

  @IsOptional()
  @IsIn(['SLIM', 'REGULAR', 'LOOSE', 'OVERSIZED'])
  fitPreference?: 'SLIM' | 'REGULAR' | 'LOOSE' | 'OVERSIZED';

  @IsOptional()
  @IsIn(['ADULT', 'CHILD'])
  targetAgeGroup?: 'ADULT' | 'CHILD';
}

/** Explicit at-cap replacement opt-in; existing append uploads are unchanged. */
export class DesignMediaEditDto {
  @IsArray()
  @ArrayMaxSize(DESIGN_MAX_MEDIA_COUNT)
  @ArrayUnique()
  @IsUUID('4', { each: true })
  baseMediaIds!: string[];

  @IsArray()
  @ArrayMaxSize(DESIGN_MAX_MEDIA_COUNT)
  @ArrayUnique()
  @IsUUID('4', { each: true })
  retainedMediaIds!: string[];

  @IsInt()
  @Min(0)
  draftVersion!: number;

  @IsOptional()
  @IsUUID('4')
  draftSessionToken?: string;
}

export class DesignMediaManifestItemDto {
  @IsOptional()
  @IsUUID('4')
  mediaId?: string;

  @IsOptional()
  @IsUUID('4')
  uploadId?: string;

  @IsEnum(ContentMediaViewSlot)
  viewSlot!: ContentMediaViewSlot;
}

export class DesignMediaManifestDto {
  @IsOptional()
  @IsIn(['EMPTY_DRAFT_METADATA_ONLY'])
  mode?: 'EMPTY_DRAFT_METADATA_ONLY';

  @IsArray()
  @ArrayMaxSize(DESIGN_MAX_MEDIA_COUNT)
  @ArrayUnique()
  @IsUUID('4', { each: true })
  baseMediaIds!: string[];

  @IsArray()
  @ValidateBy({
    name: 'designManifestItemsModeMinimum',
    validator: {
      validate: (value: unknown, args?: ValidationArguments) =>
        Array.isArray(value) && ((args?.object as DesignMediaManifestDto | undefined)?.mode === 'EMPTY_DRAFT_METADATA_ONLY'
          ? value.length === 0 : value.length >= 1),
      defaultMessage: () => 'Manifest items must be nonempty unless explicitly saving metadata on an empty draft.',
    },
  })
  @ArrayMaxSize(DESIGN_MAX_MEDIA_COUNT)
  @ValidateNested({ each: true })
  @Type(() => DesignMediaManifestItemDto)
  items!: DesignMediaManifestItemDto[];
}

export class FinalizeCollectionDto {
  @IsOptional()
  @ValidateNested()
  @Type(() => DesignMediaManifestDto)
  mediaManifest?: DesignMediaManifestDto;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(DESIGN_MAX_MEDIA_COUNT)
  @ValidateNested({ each: true })
  @Type(() => CompleteUploadDto)
  completions?: CompleteUploadDto[];

  @IsOptional()
  @IsBoolean()
  shouldPublish?: boolean;

  @IsOptional()
  @IsString()
  action?: 'publish' | 'draft';

  @IsOptional()
  @ValidateNested()
  @Type(() => CollectionMetadataDto)
  collectionMetadata?: CollectionMetadataDto;

  @IsOptional()
  @IsString()
  coverMediaId?: string;

  @IsOptional()
  @IsString()
  draftSessionToken?: string;

  @IsOptional()
  @IsNumber()
  @Min(0)
  draftVersion?: number;

  @IsOptional()
  @IsNumber()
  coverIndex?: number;
}
