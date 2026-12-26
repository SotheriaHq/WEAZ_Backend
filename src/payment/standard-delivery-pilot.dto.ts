import { Equals, IsString, IsUUID, MaxLength, MinLength } from 'class-validator';

export class StandardDeliveryPilotScopeDto {
  @IsUUID() shopperId!: string;
  @IsUUID() sellerId!: string;
  @IsUUID() variantId!: string;
  @Equals('ng-la') destinationId!: 'ng-la';
}
export class StandardDeliveryPilotIssueDto extends StandardDeliveryPilotScopeDto {
  @Equals(true) approved!: true;
  @IsString() @MinLength(8) @MaxLength(500) reason!: string;
}
