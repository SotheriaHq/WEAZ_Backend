import { IsEmail, Matches, MaxLength } from 'class-validator';
import { PROFILE_UID_PATTERN } from '../profile-uid';

export class ReissueTempPasswordDto {
  @IsEmail()
  @MaxLength(254)
  actorEmail!: string;

  @Matches(PROFILE_UID_PATTERN)
  actorProfileUid!: string;

  @Matches(PROFILE_UID_PATTERN)
  targetProfileUid!: string;
}
