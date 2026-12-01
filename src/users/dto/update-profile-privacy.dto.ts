import { IsBoolean, IsOptional } from 'class-validator';
import { RequestBoolean } from '../../common/decorators/request-scalar';

export class UpdateProfilePrivacyDto {
  @IsBoolean()
  @RequestBoolean()
  @IsOptional()
  showUsername?: boolean;

  @IsBoolean()
  @RequestBoolean()
  @IsOptional()
  showLocation?: boolean;
}
