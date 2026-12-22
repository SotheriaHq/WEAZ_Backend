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

describe('fitting owner approval for recipient-initiated re-sharing', () => {
  it('denies view-only recipients, requires owner approval for a re-share, and grants only the approved recipient', async () => {
    const profile = { id: 'fit-1', userId: 'owner', visibility: 'PRIVATE', sharePolicy: 'REQUIRE_PERMISSION', measurements: { waist: 70 } };
    type Share = { id: string; viewerId: string; ownerId: string; status: string; canReshare: boolean };
    const rows = new Map<string, Share>([
      ['view-only', { id: 'view-only-1', viewerId: 'view-only', ownerId: 'owner', status: 'APPROVED', canReshare: false }],
      ['resharer', { id: 'resharer-1', viewerId: 'resharer', ownerId: 'owner', status: 'APPROVED', canReshare: true }],
    ]);
    const grants = {
      findUnique: jest.fn(({ where }) => Promise.resolve(where.id
        ? [...rows.values()].find((row) => row.id === where.id)
        : rows.get(where.profileId_viewerId.viewerId))),
      upsert: jest.fn(({ create }) => { rows.set(create.viewerId, create); return Promise.resolve(create); }),
      update: jest.fn(({ where, data }) => {
        const record = [...rows.values()].find((row) => row.id === where.id)!;
        const next = { ...record, ...data };
        rows.set(record.viewerId, next);
        return Promise.resolve(next);
      }),
    };
    const notifications = { create: jest.fn().mockResolvedValue(undefined) };
    const service = Object.assign(Object.create(SizeFitService.prototype), {
      prisma: {
        user: { findUnique: jest.fn(({ where }) => Promise.resolve({ id: where.id })) },
        userSizeFitProfile: { findUnique: jest.fn().mockResolvedValue(profile) },
        userSizeFitShare: grants,
      }, notifications,
    }) as SizeFitService;

    const requested = { profileUserId: 'owner', targetUserId: 'second-brand' };
    await expect(service.shareSizeFit('view-only', requested)).rejects.toBeInstanceOf(ForbiddenException);
    expect(grants.upsert).not.toHaveBeenCalled();
    const pending = await service.shareSizeFit('resharer', requested);
    expect(pending).toMatchObject({ status: 'PENDING', requiresApproval: true });
    expect(notifications.create).toHaveBeenLastCalledWith('owner', 'SIZE_FIT_SHARE_REQUEST', expect.objectContaining({
      payload: expect.objectContaining({ requestedViewerId: 'second-brand' }),
    }));
    await expect(service.getSizeFitForViewer('owner', 'second-brand')).rejects.toBeInstanceOf(ForbiddenException);
    await expect(service.respondToShareRequest('resharer', pending.shareId, { decision: SizeFitShareDecision.APPROVE })).rejects.toBeInstanceOf(ForbiddenException);
    await expect(service.respondToShareRequest('owner', pending.shareId, { decision: SizeFitShareDecision.APPROVE })).resolves.toMatchObject({ status: 'APPROVED' });
    await expect(service.getSizeFitForViewer('owner', 'second-brand')).resolves.toMatchObject({ access: { byShare: true } });
    await expect(service.getSizeFitForViewer('owner', 'other-brand')).rejects.toBeInstanceOf(ForbiddenException);
    expect(rows.get('second-brand')?.canReshare).toBe(false);
  });
});

describe('fitting reminder due boundary', () => {
  afterEach(() => jest.useRealTimers());

  it('sends at the configured 14-day deadline, not one millisecond early, and schedules the next 14 days', async () => {
    jest.useFakeTimers();
    const day = 86400000;
    const lastUpdated = Date.parse('2026-12-01T01:00:00Z');
    let next = new Date(lastUpdated + 14 * day);
    const profiles = {
      findMany: jest.fn(({ where }) => Promise.resolve(next <= where.OR[0].nextReminderAt.lte
        ? [{ id: 'profile', userId: 'shopper', requireUpdateEveryDays: 14 }] : [])),
      updateMany: jest.fn(({ data }) => { next = data.nextReminderAt; return Promise.resolve({ count: 1 }); }),
    };
    const createEvents = jest.fn().mockResolvedValue([{ status: 'fulfilled', value: undefined }]);
    const service = Object.assign(Object.create(SizeFitService.prototype), {
      prisma: { userSizeFitProfile: profiles }, notifications: { createEvents },
    }) as SizeFitService;
    jest.setSystemTime(new Date(lastUpdated + 14 * day - 1));
    await expect(service.sendDueUpdateReminders()).resolves.toBe(0);
    expect(createEvents).not.toHaveBeenCalled();
    jest.setSystemTime(new Date(lastUpdated + 14 * day));
    await expect(service.sendDueUpdateReminders()).resolves.toBe(1);
    expect(createEvents).toHaveBeenCalledWith([expect.objectContaining({
      recipientId: 'shopper', type: 'SIZE_FIT_UPDATE_REMINDER',
      opts: expect.objectContaining({ payload: expect.objectContaining({ targetUrl: '/profile?tab=fits' }) }),
    })]);
    expect(profiles.updateMany).toHaveBeenCalledWith({ where: { id: { in: ['profile'] } }, data: { nextReminderAt: new Date(lastUpdated + 28 * day) } });
    await expect(service.sendDueUpdateReminders()).resolves.toBe(0);
    expect(createEvents).toHaveBeenCalledTimes(1);
  });
});
