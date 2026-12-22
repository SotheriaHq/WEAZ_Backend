import { ForbiddenException } from '@nestjs/common';
import { SizeFitReminderService } from './size-fit-reminder.service';
import { SizeFitService } from './size-fit.service';

const DAY = 24 * 60 * 60 * 1000;

const fixture = () => {
  const now = Date.now();
  const profile = {
    id: 'fit-1',
    userId: 'owner',
    visibility: 'PRIVATE',
    sharePolicy: 'REQUIRE_PERMISSION',
    notifyOnShare: true,
    requireUpdateEveryDays: 14,
    lastUpdatedAt: new Date(now - 7 * DAY),
    nextReminderAt: new Date(now + 7 * DAY),
    measurements: { CHEST: 92 },
  };
  const shares = new Map<string, any>([
    ['delegate', { id: 'share-delegate', status: 'APPROVED', canReshare: true }],
  ]);
  const prisma = {
    user: { findUnique: jest.fn(async ({ where }) => ({ id: where.id })) },
    userSizeFitProfile: {
      findUnique: jest.fn(async () => ({ ...profile })),
      update: jest.fn(async ({ data }) => Object.assign(profile, data)),
      findMany: jest.fn(async ({ where }) =>
        profile.nextReminderAt <= where.OR[0].nextReminderAt.lte ? [{ ...profile }] : [],
      ),
      updateMany: jest.fn(async ({ where, data }) => {
        if (profile.nextReminderAt <= where.OR[0].nextReminderAt.lte) {
          Object.assign(profile, data);
          return { count: 1 };
        }
        return { count: 0 };
      }),
    },
    userSizeFitShare: {
      findUnique: jest.fn(async ({ where }) => where.id
        ? [...shares.values()].find((share) => share.id === where.id)
        : shares.get(where.profileId_viewerId.viewerId)),
      upsert: jest.fn(async ({ where, create, update }) => {
        const id = where.profileId_viewerId.viewerId;
        const row = shares.has(id) ? { ...shares.get(id), ...update } : create;
        shares.set(id, row);
        return row;
      }),
      update: jest.fn(async ({ where, data }) => {
        const row = [...shares.values()].find((share) => share.id === where.id);
        return Object.assign(row, data);
      }),
    },
  };
  const notifications = {
    create: jest.fn(async (_recipient: string, _type: string, _opts: unknown) => null),
    createEvents: jest.fn(async (_events: unknown[]) => [
      { status: 'fulfilled', value: { id: 'reminder' } },
    ]),
  };
  const service = new SizeFitService(prisma as never, notifications as never, {} as never);
  return { profile, shares, notifications, service, prisma, now };
};

describe('fitting settings affect downstream reminders and sharing', () => {
  it('recalculates an established due date at a 14→30 change, then sends and schedules the saved cadence', async () => {
    const { profile, notifications, service, now } = fixture();
    const job = new SizeFitReminderService(service);
    const original = profile.nextReminderAt.getTime();
    await service.updateMySizeFitSettings('owner', { requireUpdateEveryDays: 30 });
    expect(profile.nextReminderAt.getTime()).toBe(now + 23 * DAY);
    await job.processDueSizeFitReminders();
    expect(notifications.createEvents).not.toHaveBeenCalled();

    await service.updateMySizeFitSettings('owner', { requireUpdateEveryDays: 14 });
    expect(profile.nextReminderAt.getTime()).toBe(original);
    await service.updateMySizeFitSettings('owner', { requireUpdateEveryDays: 30 });
    profile.nextReminderAt = new Date(now - 1000);
    await job.processDueSizeFitReminders();
    expect(notifications.createEvents).toHaveBeenCalledWith([
      expect.objectContaining({
        recipientId: 'owner',
        type: 'SIZE_FIT_UPDATE_REMINDER',
        opts: expect.objectContaining({
          payload: expect.objectContaining({ message: expect.stringContaining('every 30 days') }),
        }),
      }),
    ]);
    expect(profile.nextReminderAt.getTime()).toBeGreaterThanOrEqual(now + 30 * DAY);
    await job.processDueSizeFitReminders();
    expect(notifications.createEvents).toHaveBeenCalledTimes(1);
  });

  it('keeps an unchanged cadence and avoids immediate sends if a changed cadence is already overdue', async () => {
    const { profile, service, notifications, now } = fixture();
    const original = profile.nextReminderAt.getTime();
    await service.updateMySizeFitSettings('owner', { visibility: 'PRIVATE' });
    expect(profile.nextReminderAt.getTime()).toBe(original);
    profile.nextReminderAt = new Date(now - DAY);
    profile.lastUpdatedAt = new Date(now - 50 * DAY);
    await service.updateMySizeFitSettings('owner', { requireUpdateEveryDays: 30 });
    expect(profile.nextReminderAt.getTime()).toBeGreaterThanOrEqual(now + 30 * DAY);
    await new SizeFitReminderService(service).processDueSizeFitReminders();
    expect(notifications.createEvents).not.toHaveBeenCalled();
  });

  it('gates access on owner approval and preserves an existing grant under owner-only re-sharing', async () => {
    const { service, notifications, shares } = fixture();
    const dto = { profileUserId: 'owner', targetUserId: 'viewer' } as never;
    await expect(service.getSizeFitForViewer('owner', 'viewer')).rejects.toBeInstanceOf(ForbiddenException);
    const request = await service.shareSizeFit('delegate', dto);
    expect(request).toMatchObject({ status: 'PENDING', requiresApproval: true });
    expect(notifications.create).toHaveBeenCalledWith('owner', 'SIZE_FIT_SHARE_REQUEST', expect.any(Object));
    await expect(service.getSizeFitForViewer('owner', 'viewer')).rejects.toBeInstanceOf(ForbiddenException);
    await expect(service.respondToShareRequest('delegate', request.shareId, { decision: 'APPROVE' } as never))
      .rejects.toBeInstanceOf(ForbiddenException);
    await service.respondToShareRequest('owner', request.shareId, { decision: 'APPROVE' } as never);
    await expect(service.getSizeFitForViewer('owner', 'viewer')).resolves.toMatchObject({
      measurements: { CHEST: 92 },
      access: { byPublicVisibility: false, byShare: true },
    });

    await service.updateMySizeFitSettings('owner', { sharePolicy: 'OWNER_ONLY' } as never);
    await expect(service.shareSizeFit('delegate', { profileUserId: 'owner', targetUserId: 'new-viewer' } as never))
      .rejects.toBeInstanceOf(ForbiddenException);
    expect(shares.has('new-viewer')).toBe(false);
    await expect(service.getSizeFitForViewer('owner', 'viewer')).resolves.toMatchObject({
      access: { byShare: true },
    });
    await service.respondToShareRequest('owner', request.shareId, { decision: 'REVOKE' } as never);
    await expect(service.getSizeFitForViewer('owner', 'viewer')).rejects.toBeInstanceOf(ForbiddenException);
  });

  it.each([false, true])('respects re-share owner notification preference %s', async (enabled) => {
    const { service, notifications } = fixture();
    await service.updateMySizeFitSettings('owner', { sharePolicy: 'ALLOW_ANYONE', notifyOnShare: enabled } as never);
    const result = await service.shareSizeFit('delegate', { profileUserId: 'owner', targetUserId: 'viewer' } as never);
    expect(result.status).toBe('APPROVED');
    expect(notifications.create).toHaveBeenCalledWith('viewer', 'SIZE_FIT_SHARED', expect.any(Object));
    expect(notifications.create.mock.calls.some(([recipient, type]) =>
      recipient === 'owner' && type === 'SIZE_FIT_RESHARED',
    )).toBe(enabled);
  });
});
