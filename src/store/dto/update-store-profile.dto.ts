import {
  IsArray,
  IsBoolean,
  IsOptional,
  IsString,
  MaxLength,
} from 'class-validator';
import { IsSafeSocialLink } from '../../common/decorators/is-safe-social-link.decorator';

export class UpdateStoreProfileDto {
  @IsOptional()
  @IsString()
  @MaxLength(500)
  description?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  tagline?: string;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  tags?: string[];

  @IsOptional()
  @IsString()
  @MaxLength(254)
  contactEmail?: string;

  @IsOptional()
  @IsBoolean()
  contactEmailPublic?: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(2048)
  @IsSafeSocialLink('instagram')
  socialInstagram?: string;

  @IsOptional()
  @IsString()
  @MaxLength(60)
  @IsSafeSocialLink('facebook')
  socialFacebook?: string;

  @IsOptional()
  @IsString()
  @MaxLength(2048)
  @IsSafeSocialLink('twitter')
  socialTwitter?: string;

  @IsOptional()
  @IsString()
  @MaxLength(2048)
  @IsSafeSocialLink('tiktok')
  socialTiktok?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  @IsSafeSocialLink('website')
  socialWebsite?: string;
}
