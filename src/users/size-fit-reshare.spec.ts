import { ForbiddenException } from '@nestjs/common';
import { SizeFitShareDecision } from './dto/respond-size-fit-share.dto';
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

describe('size fitting private access lifecycle', () => {
  it('shares with one designated viewer, then revokes that viewer and declines a pending request', async () => {
    const privateProfile = { id: 'fit-1', userId: 'owner', visibility: 'PRIVATE', sharePolicy: 'REQUIRE_PERMISSION', measurements: { waist: 70 } };
    const rows = new Map<string, { id: string; ownerId: string; viewerId: string; status: string; note?: string }>();
    rows.set('pending-brand', { id: 'pending-1', ownerId: 'owner', viewerId: 'pending-brand', status: 'PENDING' });
    const prisma = {
      user: { findUnique: jest.fn(({ where }) => Promise.resolve({ id: where.id })) },
      userSizeFitProfile: { findUnique: jest.fn().mockResolvedValue(privateProfile) },
      userSizeFitShare: {
        upsert: jest.fn(({ create }) => { rows.set(create.viewerId, create); return Promise.resolve(create); }),
        findUnique: jest.fn(({ where }) => Promise.resolve(where.id
          ? [...rows.values()].find(row => row.id === where.id)
          : rows.get(where.profileId_viewerId.viewerId))),
        update: jest.fn(({ where, data }) => {
          const record = [...rows.values()].find(row => row.id === where.id)!;
          const next = { ...record, ...data };
          rows.set(record.viewerId, next);
          return Promise.resolve(next);
        }),
      },
    };
    const notifications = { create: jest.fn().mockResolvedValue(undefined) };
    const service = Object.assign(Object.create(SizeFitService.prototype), {
      prisma, notifications, ensureProfile: jest.fn().mockResolvedValue(privateProfile),
    }) as SizeFitService;

    const grant = await service.shareSizeFit('owner', { targetUserId: 'designated-brand' });
    expect(grant).toMatchObject({ status: 'APPROVED', requiresApproval: false });
    expect(notifications.create).toHaveBeenLastCalledWith('designated-brand', expect.anything(), expect.anything());
    await expect(service.getSizeFitForViewer('owner', 'designated-brand')).resolves.toMatchObject({ measurements: { waist: 70 }, access: { byShare: true } });
    await expect(service.getSizeFitForViewer('owner', 'another-brand')).rejects.toBeInstanceOf(ForbiddenException);

    await expect(service.respondToShareRequest('owner', 'pending-1', { decision: SizeFitShareDecision.REJECT })).resolves.toMatchObject({ status: 'REJECTED' });
    await expect(service.getSizeFitForViewer('owner', 'pending-brand')).rejects.toBeInstanceOf(ForbiddenException);
    await expect(service.respondToShareRequest('owner', grant.shareId, { decision: SizeFitShareDecision.REVOKE })).resolves.toMatchObject({ status: 'REVOKED' });
    await expect(service.getSizeFitForViewer('owner', 'designated-brand')).rejects.toBeInstanceOf(ForbiddenException);
    expect(notifications.create).toHaveBeenLastCalledWith('designated-brand', expect.anything(), expect.objectContaining({ payload: expect.objectContaining({ message: 'Your fitting access was revoked' }) }));
  });
});
