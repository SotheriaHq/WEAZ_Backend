import { ForbiddenException } from '@nestjs/common';
import { SizeFitService } from './size-fit.service';

describe('SizeFitService re-share respects the owner’s revocation (CYCLE-D-D06-01)', () => {
  const build = (targetShare: { status: string } | null) => {
    const prisma = {
      user: {
        findUnique: jest.fn(({ where }) => Promise.resolve({ id: where.id })),
      },
      userSizeFitProfile: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'profile-1',
          userId: 'owner',
          visibility: 'PUBLIC',
          sharePolicy: 'ALLOW_ANYONE',
          notifyOnShare: false,
        }),
      },
      userSizeFitShare: {
        findUnique: jest.fn(({ where }) =>
          Promise.resolve(
            where.profileId_viewerId.viewerId === 'target' ? targetShare : null,
          ),
        ),
        upsert: jest
          .fn()
          .mockResolvedValue({ id: 'share-1', status: 'APPROVED' }),
      },
    };
    const service = Object.assign(Object.create(SizeFitService.prototype), {
      prisma,
      notifications: { create: jest.fn() },
    }) as SizeFitService;
    return { service, prisma };
  };
  const dto = { profileUserId: 'owner', targetUserId: 'target' } as never;

  it.each(['REVOKED', 'REJECTED'])(
    'a third party cannot re-approve a %s viewer',
    async (status) => {
      const { service, prisma } = build({ status });
      await expect(
        service.shareSizeFit('resharer', dto),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(prisma.userSizeFitShare.upsert).not.toHaveBeenCalled();
    },
  );

  it.each([null, { status: 'PENDING' }, { status: 'APPROVED' }])(
    're-sharing still works when the owner made no refusal (%p)',
    async (existing) => {
      const { service, prisma } = build(existing);
      await expect(
        service.shareSizeFit('resharer', dto),
      ).resolves.toMatchObject({ status: 'APPROVED' });
      expect(prisma.userSizeFitShare.upsert).toHaveBeenCalledTimes(1);
    },
  );
});
