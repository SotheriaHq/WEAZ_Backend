import { ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
} from 'class-validator';
import {
  IsPhoneNumberField,
  ToE164Phone,
} from '../../common/decorators/is-phone-number.decorator';
import { PHONE_E164_MAX_LENGTH } from '../../common/utils/phone-number';
import { IsSafeSocialLink } from '../../common/decorators/is-safe-social-link.decorator';
import { IsNotReservedName } from '../../common/decorators/is-not-reserved-name.decorator';

const NAME_REGEX = /^[\p{L}\p{M}\s'.-]+$/u;
export const BRAND_PROFILE_TAG_LIMIT = 7;
const trimToUndefined = ({ value }: { value: unknown }) => {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
};

export class UpdateBrandProfileDto {
  @ApiPropertyOptional({
    description: 'Brand display name',
    maxLength: 120,
  })
  @IsOptional()
  @IsString()
  @MaxLength(120)
  @IsNotReservedName()
  brandFullName?: string;

  @ApiPropertyOptional({
    description: 'Short description about the brand',
  })
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  brandDescription?: string;

  @ApiPropertyOptional({ type: String, nullable: true })
  @IsOptional()
  @Transform(trimToUndefined)
  @IsString()
  @Matches(NAME_REGEX, {
    message:
      'Country can only contain letters, spaces, apostrophes, dots, or hyphens',
  })
  brandCountry?: string | null;

  @ApiPropertyOptional({ type: String, nullable: true })
  @IsOptional()
  @Transform(trimToUndefined)
  @IsString()
  @Matches(NAME_REGEX, {
    message:
      'State can only contain letters, spaces, apostrophes, dots, or hyphens',
  })
  brandState?: string | null;

  @ApiPropertyOptional({ type: String, nullable: true })
  @IsOptional()
  @Transform(trimToUndefined)
  @IsString()
  @Matches(NAME_REGEX, {
    message:
      'City can only contain letters, spaces, apostrophes, dots, or hyphens',
  })
  brandCity?: string | null;

  @ApiPropertyOptional({
    description: 'Exact street address, e.g. "12 Adeola Odeku St, Victoria Island"',
  })
  @IsOptional()
  @Transform(trimToUndefined)
  @IsString()
  @MaxLength(255, { message: 'Address must be 255 characters or fewer' })
  brandStreetAddress?: string;

  @ApiPropertyOptional({
    isArray: true,
    type: String,
    description: `Selected brand tags (up to ${BRAND_PROFILE_TAG_LIMIT})`,
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(BRAND_PROFILE_TAG_LIMIT)
  @IsString({ each: true })
  brandTags?: string[];

  @ApiPropertyOptional({
    description: 'Instagram profile URL',
  })
  @IsOptional()
  @MaxLength(2048)
  @IsSafeSocialLink('instagram')
  socialInstagram?: string;

  @ApiPropertyOptional({
    description: 'Facebook page URL',
  })
  @IsOptional()
  @MaxLength(2048)
  @IsSafeSocialLink('facebook')
  socialFacebook?: string;

  @ApiPropertyOptional({
    description: 'Twitter/X profile URL',
  })
  @IsOptional()
  @MaxLength(2048)
  @IsSafeSocialLink('twitter')
  socialTwitter?: string;

  @ApiPropertyOptional({
    description: 'Website URL',
  })
  @IsOptional()
  @MaxLength(2048)
  @IsSafeSocialLink('website')
  socialWebsite?: string;

  @ApiPropertyOptional({
    description: 'Primary contact phone number (E.164 after normalize)',
  })
  @IsOptional()
  @ToE164Phone()
  @IsString()
  @IsPhoneNumberField()
  @MaxLength(PHONE_E164_MAX_LENGTH)
  phoneNumber?: string;

  @ApiPropertyOptional({
    description: 'Business type label',
  })
  @IsOptional()
  @IsString()
  @MaxLength(120)
  businessType?: string;
}
