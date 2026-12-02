import { NotFoundException } from '@nestjs/common';

const canViewContent = jest.fn();
jest.mock('src/common/content-audience', () => ({
  canViewContent: (...args: unknown[]) => canViewContent(...args),
}));

import { CommentsV2Service } from './commentsv2.service';

describe('CommentsV2Service target visibility on like and stats (CYCLE-D-D01-02)', () => {
  const comment = {
    id: 'c1',
    targetType: 'DESIGN',
    targetId: 'd1',
    threadsCount: 3,
    replyCount: 1,
  };
  let prisma: { commentV2: { findUnique: jest.Mock }; $transaction: jest.Mock };
  let service: CommentsV2Service;

  beforeEach(() => {
    canViewContent.mockReset();
    prisma = {
      commentV2: { findUnique: jest.fn().mockResolvedValue(comment) },
      $transaction: jest.fn(),
    };
    service = Object.assign(Object.create(CommentsV2Service.prototype), {
      prisma,
      events: { emitAuthorized: jest.fn() },
    });
  });

  it('refuses to like a comment on content the caller cannot see, before any write', async () => {
    canViewContent.mockResolvedValue(false);
    await expect(service.toggleThread('c1', 'stranger')).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(canViewContent).toHaveBeenCalledWith(
      prisma,
      'DESIGN',
      'd1',
      'stranger',
    );
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('hides counts for comments on hidden content and shows them otherwise', async () => {
    canViewContent.mockResolvedValue(false);
    await expect(service.getStats('c1', undefined)).rejects.toBeInstanceOf(
      NotFoundException,
    );
    canViewContent.mockResolvedValue(true);
    await expect(service.getStats('c1', 'viewer')).resolves.toEqual({
      threadCount: 3,
      replyCount: 1,
    });
  });

  it('leaves public post comments unchecked', async () => {
    prisma.commentV2.findUnique.mockResolvedValue({
      ...comment,
      targetType: 'POST',
    });
    await expect(service.getStats('c1')).resolves.toEqual({
      threadCount: 3,
      replyCount: 1,
    });
    expect(canViewContent).not.toHaveBeenCalled();
  });
});
