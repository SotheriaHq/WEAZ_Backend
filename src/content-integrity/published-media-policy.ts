import { ConflictException } from '@nestjs/common';
import { CollectionStatus } from '@prisma/client';

export function assertMediaAdditionAllowed(status: string | null | undefined) {
  if (status === CollectionStatus.PUBLISHED) {
    throw new ConflictException({
      code: 'PUBLISHED_MEDIA_CHANGE_REQUIRES_REVIEW',
      message: 'Current media was kept. Save this item as a draft before changing its media, then submit it again.',
    });
  }
}
