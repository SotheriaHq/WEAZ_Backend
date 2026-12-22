import { canDeliverFollowedBrandLaunch, dispatchFollowedBrandLaunches, followedBrandLaunchId } from '../notifications/followed-brand-launch';

const product = 'a8308c27-4245-47aa-8956-583912b84cc1';
const design = '1b53402b-32a0-4468-aaad-030468ad3076';
const owner = 'b7f2c0f0-399e-4fae-8614-cf35b9d51f2d';
const shopper = '734e613f-94c3-4e79-b820-f32d0b9568ff';
const now = new Date('2026-12-22T09:00:00Z');
const row = (kind: 'PRODUCT' | 'DESIGN', entityId: string, title: string | null) =>
  ({ kind, entityId, title, ownerId: owner, brandName: title ? 'Verified Studio' : null });

describe('followed-brand publication events', () => {
  it('sends canonical Product and Design links only to selected qualifying recipients', async () => {
    const db = {
      $queryRaw: jest.fn().mockResolvedValueOnce([
        row('PRODUCT', product, 'Kaftan'),
        row('DESIGN', design, 'Ceremony'),
        row('DESIGN', 'ineligible', null),
      ]).mockResolvedValue([{ id: 'patch', recipientId: shopper }]),
      $executeRaw: jest.fn(),
    };
    const createEvents = jest.fn().mockResolvedValue([{ status: 'fulfilled' }]);
    await dispatchFollowedBrandLaunches(db, { createEvents }, now);
    expect(createEvents.mock.calls).toHaveLength(2);
    expect(createEvents.mock.calls.map(([events]) => events[0].opts.payload.targetUrl))
      .toEqual([`/products/${product}`, `/designs/${design}`]);
    for (const [events] of createEvents.mock.calls) {
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ recipientId: shopper, type: 'FOLLOWED_BRAND_LAUNCH' });
      expect(events[0].opts.suppressEmail).toBe(true);
    }
    expect(db.$executeRaw).toHaveBeenCalledTimes(3);
    const audienceSql = db.$queryRaw.mock.calls[1][0].text;
    expect(audienceSql).toContain("pc.status = 'ACCEPTED'");
    expect(audienceSql).toContain("pc.mode = 'USER_TO_BRAND'");
    expect(audienceSql).toContain("'true'::jsonb");
    expect(audienceSql).toContain('followedBrandLaunches');
  });

  it('does not finalize a failed handoff and derives stable notification identity', async () => {
    const db = {
      $queryRaw: jest.fn().mockResolvedValueOnce([row('DESIGN', design, 'Ceremony')])
        .mockResolvedValue([{ id: 'patch', recipientId: shopper }]),
      $executeRaw: jest.fn(),
    };
    const createEvents = jest.fn().mockResolvedValue([{ status: 'rejected', reason: new Error('retry') }]);
    await dispatchFollowedBrandLaunches(db, { createEvents }, now);
    expect(db.$executeRaw).not.toHaveBeenCalled();
    expect(createEvents.mock.calls[0][0][0].opts.notificationId).toBe(followedBrandLaunchId('DESIGN', design, shopper));
    expect(followedBrandLaunchId('DESIGN', design, shopper)).not.toBe(followedBrandLaunchId('PRODUCT', design, shopper));
  });

  it.each([false, true])('uses live preference/visibility/patch authority at delivery (%s)', async (allowed) => {
    const db = { $queryRaw: jest.fn().mockResolvedValue([{ allowed }]), $executeRaw: jest.fn() };
    await expect(canDeliverFollowedBrandLaunch(db, shopper, { kind: 'DESIGN', entityId: design })).resolves.toBe(allowed);
    const query = db.$queryRaw.mock.calls[0][0].text;
    expect(query).toContain('followerLaunchNotificationsEnabled');
    expect(query).toContain('followedBrandLaunches');
    expect(query).toContain("c.visibility = 'PUBLIC'");
    expect(query).toContain("pc.status = 'ACCEPTED'");
  });
});
