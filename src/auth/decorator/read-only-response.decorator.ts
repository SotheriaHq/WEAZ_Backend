import { SetMetadata } from '@nestjs/common';

export const READ_ONLY_RESPONSE_KEY = 'wiez.readOnlyResponse';

export const ReadOnlyResponse = () => SetMetadata(READ_ONLY_RESPONSE_KEY, true);
