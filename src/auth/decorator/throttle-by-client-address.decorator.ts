import { SetMetadata } from '@nestjs/common';

export const THROTTLE_BY_CLIENT_ADDRESS_KEY = 'throttleByClientAddress';

export const ThrottleByClientAddress = () =>
  SetMetadata(THROTTLE_BY_CLIENT_ADDRESS_KEY, true);
