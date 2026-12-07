import { IsIn, IsOptional, IsString, MaxLength } from 'class-validator';

export class ReportDesignPublishFailureDto {
  @IsOptional()
  @IsString()
  @MaxLength(200)
  title?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;

  @IsOptional()
  @IsIn(['initialize', 'upload', 'finalize'])
  stage?: 'initialize' | 'upload' | 'finalize';
}
