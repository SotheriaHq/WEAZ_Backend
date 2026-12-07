import {
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  MinLength,
} from 'class-validator';

export class RecordSavedCardDto {
  @IsString()
  @Matches(/^[0-9]{4}$/, {
    message: 'last4 must be exactly the last four digits of the card',
  })
  last4!: string;

  @IsString()
  @Matches(/^(0[1-9]|1[0-2])$/, { message: 'expMonth must be 01-12' })
  expMonth!: string;

  @IsString()
  @Matches(/^[0-9]{4}$/, { message: 'expYear must be a four-digit year' })
  expYear!: string;

  @IsOptional()
  @IsString()
  @MaxLength(32)
  brand?: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  bank?: string;

  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(80)
  holderName?: string;
}
