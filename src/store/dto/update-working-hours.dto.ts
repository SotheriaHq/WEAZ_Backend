import { IsNotEmpty, IsObject, IsString } from 'class-validator';

export class UpdateWorkingHoursDto {
  @IsObject()
  workingHours!: Record<string, unknown>;

  @IsString()
  @IsNotEmpty()
  timezone!: string;
}
