import {
  IsString,
  IsEmail,
  IsOptional,
  IsEnum,
  MinLength,
  MaxLength,
  Matches,
  IsNotEmpty,
  IsArray,
  ArrayMaxSize,
  ValidateNested,
} from 'class-validator';
import { Transform, Type } from 'class-transformer';
import { UserType } from '@prisma/client';
import { PASSWORD_POLICY_MAX_LENGTH, PASSWORD_POLICY_MIN_LENGTH } from '../helper/password-policy.helper';
import { LegalAcceptanceInputDto } from 'src/legal/dto/legal-acceptance.dto';
import { IsNotReservedName } from '../../common/decorators/is-not-reserved-name.decorator';

const SIGNUP_NAME = /^\p{L}[\p{L}\p{M}'’\p{Pd} ]*$/u;
const trimSignupName = ({ value }: { value: unknown }): unknown =>
  typeof value === 'string' ? value.trim().normalize('NFC') : value;

export class CreateUserDto {
  @Transform(trimSignupName)
  @IsNotEmpty({ message: 'First name is required' })
  @IsString({ message: 'First name must be a string' })
  @MaxLength(100, { message: 'First name must be at most 100 characters' })
  @Matches(SIGNUP_NAME, {
    message: 'First name can only contain letters, spaces, apostrophes, or hyphens',
  })
  firstName?: string;

  @Transform(trimSignupName)
  @IsNotEmpty({ message: 'Last name is required' })
  @IsString({ message: 'Last name must be a string' })
  @MaxLength(100, { message: 'Last name must be at most 100 characters' })
  @Matches(SIGNUP_NAME, {
    message: 'Last name can only contain letters, spaces, apostrophes, or hyphens',
  })
  lastName?: string;

  @IsNotEmpty({ message: 'Email is required' })
  @IsEmail({}, { message: 'Please provide a valid email address' })
  email: string;

  @IsNotEmpty({ message: 'Password is required' })
  @IsString({ message: 'Password must be a string' })
  @MinLength(PASSWORD_POLICY_MIN_LENGTH, {
    message: `Password must be at least ${PASSWORD_POLICY_MIN_LENGTH} characters long`,
  })
  @MaxLength(PASSWORD_POLICY_MAX_LENGTH, {
    message: `Password must be at most ${PASSWORD_POLICY_MAX_LENGTH} characters long`,
  })
  password: string;


  @IsOptional()
  @IsString({ message: 'Brand full name must be a string' })
  @MaxLength(120)
  @IsNotReservedName()
  brandFullName?: string;

  profileImage?: string;

  @IsOptional()
  @IsEnum(UserType, { message: 'User type must be either BRAND or REGULAR' })
  type?: UserType;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(16, { message: 'At most 16 legal acceptances are allowed' })
  @ValidateNested({ each: true })
  @Type(() => LegalAcceptanceInputDto)
  legalAcceptances?: LegalAcceptanceInputDto[];
}
