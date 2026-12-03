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

  /**
   * Publish `contactEmail` on the public brand profile.
   *
   * Only the brand can set this — there is deliberately no admin path. It is
   * accepted on the owner-authenticated store-profile update and nowhere else.
   */
  @IsOptional()
  @IsBoolean()
  contactEmailPublic?: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(60)
  @IsSafeSocialLink('Instagram')
  socialInstagram?: string;

  @IsOptional()
  @IsString()
  @MaxLength(60)
  @IsSafeSocialLink('Facebook')
  socialFacebook?: string;

  @IsOptional()
  @IsString()
  @MaxLength(60)
  @IsSafeSocialLink('Twitter')
  socialTwitter?: string;

  @IsOptional()
  @IsString()
  @MaxLength(60)
  @IsSafeSocialLink('TikTok')
  socialTiktok?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  @IsSafeSocialLink('Website')
  socialWebsite?: string;
}
