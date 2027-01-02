import {
  CustomOrderDisputeResolution,
  CustomOrderDisputeStatus,
} from '@prisma/client';
import { Type } from 'class-transformer';
import { RequestBoolean } from 'src/common/decorators/request-scalar';
import {
  IsBoolean,
  IsEnum,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';

export class QueryDisputeQueueDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;

  @IsOptional()
  @IsEnum(CustomOrderDisputeStatus)
  status?: CustomOrderDisputeStatus;

  @IsOptional()
  @RequestBoolean()
  @IsBoolean()
  activeOnly?: boolean;

  @IsOptional()
  @IsEnum(['unclaimed', 'mine', 'others', 'assigned', 'overdue'] as never)
  ownership?: 'unclaimed' | 'mine' | 'others' | 'assigned' | 'overdue';

  @IsOptional()
  @IsString()
  reasonType?: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  search?: string;
}

export class RequestDisputeHandoverDto {
  @IsUUID()
  successorAdminId!: string;

  @IsString()
  @MinLength(10)
  @MaxLength(1000)
  reason!: string;
}

export class DecideDisputeHandoverDto {
  @IsBoolean()
  approve!: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  reason?: string;
}

export class ProposeDisputeResolutionDto {
  @IsEnum(CustomOrderDisputeResolution)
  resolution!: CustomOrderDisputeResolution;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  note?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(3)
  extraDays?: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  refundAmount?: number;
}

export class RespondToDisputeProposalDto {
  @IsBoolean()
  accept!: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  note?: string;
}
