const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { SizeFitService } = require('../src/users/size-fit.service');
const { MeasurementNormalizationService } = require('../src/sizing/measurement-normalization.service');

// Disposable database only; all profile values and actors are synthetic.
module.exports = async function runSizeFitAccessScenarios({ prisma }) {
  const source = new URL(process.env.DATABASE_URL || '');
  assert(['localhost', '127.0.0.1', '[::1]'].includes(source.hostname));
  const [db] = await prisma.$queryRaw`SELECT current_database() AS name`;
  assert(/^wiez_checkout_media_[a-f0-9]{32}$/.test(db.name));
  assert.equal(await prisma.userSizeFitProfile.count(), 0,
    'Fitting reminder scenario requires a disposable DB with no unrelated profiles');
  const owner = randomUUID(), designated = randomUUID(), onward = randomUUID(), foreign = randomUUID();
  const actors = [owner, designated, onward, foreign];
  await prisma.user.createMany({ data: actors.map(id => ({
    id, username: id, email: id + '@example.invalid',
    type: id === owner ? 'REGULAR' : 'BRAND',
  })) });
  const profileId = randomUUID();
  const day = 86400000;
  const lastUpdate = new Date(Date.now() - 14 * day);
  const deadline = new Date(lastUpdate.getTime() + 14 * day);
  const marker = 'synthetic-fitting-note-not-an-identity';
  const measurements = { WOMEN_WAIST: 71 }; // invented fixture value; never exported
  await prisma.userSizeFitProfile.create({ data: {
    id: profileId, userId: owner, visibility: 'PRIVATE',
    sharePolicy: 'REQUIRE_PERMISSION', notifyOnShare: true, requireUpdateEveryDays: 14,
    measurements, notes: marker, lastUpdatedAt: lastUpdate, nextReminderAt: deadline,
  }});

  const events = [], reminders = [];
  const notifications = {
    async create(recipientId, type, opts) {
      assert(actors.includes(recipientId));
      events.push({ recipientId, type, opts });
    },
    async createEvents(batch) {
      for (const event of batch) assert.equal(event.recipientId, owner);
      reminders.push(...batch);
      return batch.map(() => ({status:'fulfilled', value:undefined}));
    },
  };
  const service = new SizeFitService(prisma, notifications, new MeasurementNormalizationService());
  const denied = promise => assert.rejects(promise, err => err.getStatus?.() === 403);
  const read = viewer => service.getSizeFitForViewer(owner, viewer);
  const expectRead = async viewer => {
    const result = await read(viewer);
    assert.deepEqual(result.measurements, measurements);
    assert.equal(result.notes, marker);
    assert.deepEqual(result.access, {byPublicVisibility:false, byShare:true});
  };
  const row = viewerId => prisma.userSizeFitShare.findUnique({
    where: {profileId_viewerId:{profileId,viewerId}},
  });
  await denied(read(undefined)); await denied(read(designated)); await denied(read(foreign));
  const grant = await service.shareSizeFit(owner, {targetUserId:designated});
  assert.equal(grant.status, 'APPROVED'); assert.equal(grant.requiresApproval, false);
  assert.equal((await row(designated)).canReshare, false);
  await expectRead(designated); await denied(read(foreign)); await denied(read(onward));
  await denied(service.shareSizeFit(designated, {profileUserId: owner,targetUserId:onward}));
  assert.equal(await row(onward), null);

  // Explicit owner permission enables a request, never direct onward access.
  const allowed = await service.shareSizeFit(owner,{targetUserId:designated,canReshare:true});
  assert.equal(allowed.shareId,grant.shareId);
  const pending = await service.shareSizeFit(designated,{profileUserId:owner,targetUserId:onward});
  assert.equal(pending.status,'PENDING'); assert.equal(pending.requiresApproval,true);
  assert.equal((await row(onward)).status,'PENDING');
  await denied(read(onward));
  await denied(service.respondToShareRequest(designated,pending.shareId,{decision:'APPROVE'}));
  await denied(service.respondToShareRequest(foreign,pending.shareId,{decision:'APPROVE'}));
  assert.equal((await row(onward)).status,'PENDING');
  const approved = await service.respondToShareRequest(owner,pending.shareId,{decision:'APPROVE'});
  assert.equal(approved.status,'APPROVED');
  assert.equal((await row(onward)).canReshare,false);
  await expectRead(onward); await denied(read(foreign));

  const revoked = await service.respondToShareRequest(owner,grant.shareId,{decision:'REVOKE'});
  assert.equal(revoked.status,'REVOKED'); assert.equal((await row(designated)).status,'REVOKED');
  await denied(read(designated)); await denied(read(foreign));
  await denied(service.shareSizeFit(designated,{profileUserId:owner,targetUserId:foreign}));
  await expectRead(onward); // separate grant explicitly approved by owner
  await service.respondToShareRequest(owner,pending.shareId,{decision:'REVOKE'});
  await denied(read(onward)); await denied(read(undefined));
  assert.equal(await row(foreign),null);
  assert.equal(await prisma.userSizeFitShare.count({where:{profileId}}),2);
  assert.deepEqual(events.map(({recipientId,type})=>[recipientId,type]),[
    [designated,'SIZE_FIT_SHARED'], [designated,'SIZE_FIT_SHARED'],
    [owner,'SIZE_FIT_SHARE_REQUEST'], [onward,'SIZE_FIT_SHARE_APPROVED'],
    [designated,'SIZE_FIT_SHARE_REJECTED'], [onward,'SIZE_FIT_SHARE_REJECTED'],
  ]);
  assert.equal(events[2].opts.payload.requestedViewerId,onward);
  assert.equal(events[4].opts.payload.message,'Your fitting access was revoked');
  assert(events.every(event=>!JSON.stringify(event).includes(marker) &&
    !Object.hasOwn(event.opts.payload,'measurements')));

  // Frozen application-clock only for this sequential isolated service call.
  // The real database comparison and actual updateMany execute unmocked.
  const RealDate = Date;
  let clock = deadline.getTime() - 1;
  try {
    global.Date = class extends RealDate {
      constructor(...args){super(...(args.length ? args : [clock]));}
      static now(){return clock;}
    };
    assert.equal(await service.sendDueUpdateReminders(),0);
    assert.equal(reminders.length,0);
    clock += 1;
    assert.equal(await service.sendDueUpdateReminders(),1);
    assert.equal(reminders.length,1);
    assert.equal(reminders[0].type,'SIZE_FIT_UPDATE_REMINDER');
    assert.equal(reminders[0].recipientId,owner);
    assert.equal(reminders[0].opts.payload.targetUrl,'/profile?tab=fits');
    const stored = await prisma.userSizeFitProfile.findUniqueOrThrow({where:{id:profileId}});
    assert.equal(stored.nextReminderAt.getTime(),deadline.getTime()+14*day);
    assert.equal(await service.sendDueUpdateReminders(),0);
    assert.equal(reminders.length,1);
  } finally { global.Date = RealDate; }

  return { cases: [
    'real PostgreSQL private fitting grant permits only designated viewer, denies guests/unrelated and view-only onward access',
    'real PostgreSQL onward request requires explicit owner approval, independent recipient grant remains isolated, owner revocations persist and prevent reads/re-sharing',
    'real PostgreSQL 14-day reminder due comparison and next date, not one millisecond early, no repeated delivery attempt; notification transport inert',
  ], syntheticFixtures: true, transportCalls: 0 };
};
