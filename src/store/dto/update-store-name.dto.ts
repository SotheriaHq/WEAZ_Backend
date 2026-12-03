import { IsString, MinLength, MaxLength } from 'class-validator';
import { IsNotReservedName } from '../../common/decorators/is-not-reserved-name.decorator';

export class UpdateStoreNameDto {
  @IsString()
  @MinLength(2)
  @MaxLength(60)
  @IsNotReservedName()
  newName: string;

  @IsString()
  @MinLength(6)
  @MaxLength(200)
  currentPassword: string;
}
