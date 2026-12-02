import { IsOptional, IsString, MaxLength } from 'class-validator';

export class OrderNoteDto {
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  note?: string;
}
