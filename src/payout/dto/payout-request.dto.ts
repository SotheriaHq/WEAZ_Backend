import { IsNumber, IsString, Max, MaxLength, Min } from 'class-validator';
import { MAX_COMMERCE_AMOUNT } from '../../common/pricing/commerce-amount';

/** NGN with kobo precision; the service applies the minimum and the balance. */
export class RequestPayoutDto {
  @IsNumber({ allowNaN: false, allowInfinity: false, maxDecimalPlaces: 2 })
  @Min(0.01)
  @Max(MAX_COMMERCE_AMOUNT)
  amount!: number;
}

export class ConfirmPayoutRequestDto {
  @IsString()
  @MaxLength(32)
  code!: string;
}
