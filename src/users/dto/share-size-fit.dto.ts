import { IsBoolean, IsOptional, IsString, IsUUID } from 'class-validator';
import { RequestBoolean } from '../../common/decorators/request-scalar';

export class ShareSizeFitDto {
  @IsOptional()
  @IsUUID()
  profileUserId?: string;

  @IsOptional()
  @IsUUID()
  targetUserId?: string;

  @IsOptional()
  @IsString()
  targetUserIdentifier?: string;

  @IsOptional()
  @IsBoolean()
  @RequestBoolean()
  canReshare?: boolean;

  @IsOptional()
  @IsString()
  note?: string;
}
