'use strict';
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { AdminDisputesService } = require('../src/admin/disputes/admin-disputes.service');
const { MessagingService } = require('../src/messaging/messaging.service');

module.exports = async ({ prisma, record, make, snapshot, remove, auth, deferred, backendPid, waitBlocked }) => {
  const adminId = randomUUID();
  await prisma.user.create({ data: { id: adminId, username: 'case-admin-' + adminId, email: adminId + '@example.invalid', role: 'SuperAdmin', status: 'ACTIVE' } });
  const req = { socket: { remoteAddress: '127.0.0.1' }, headers: { 'user-agent': 'disposable-fixture' } };
  const order = async (buyer, seller) => prisma.order.create({ data: {
    id: randomUUID(), buyerId: buyer.id, brandId: seller.brandId, customerName: 'Synthetic historical case',
    items: [], totalAmount: 1, status: 'DELIVERED', paymentStatus: 'PAID', deliveredAt: new Date(Date.now() - 7 * 86400000),
  } });
  const createCase = (buyer, target, client = prisma) => new AdminDisputesService(client).create({
    type: 'ORDER', reporterId: buyer.id, targetType: 'ORDER', targetId: target.id, description: 'Synthetic retained order support case',
  }, adminId, req);
  const blocked = error => error.getStatus?.() === 409 && error.getResponse?.().code === 'ACCOUNT_DELETION_BLOCKED' &&
    error.getResponse().blockers.some(blocker => blocker.code === 'OPEN_DISPUTES');
  const actorAndOrder = async (brand) => {
    const buyer = await make(false), seller = await make(true);
    return { buyer, seller, actor: brand ? seller : buyer, target: await order(buyer, seller) };
  };
  for (const brand of [false, true]) {
    for (const status of ['OPEN', 'IN_PROGRESS']) {
      const { buyer, seller, actor, target } = await actorAndOrder(brand);
      const product = await prisma.product.create({ data: { id: randomUUID(), brandId: seller.brandId, name: 'Synthetic case product', price: 1 } });
      const item = await prisma.orderItem.create({ data: { id: randomUUID(), orderId: target.id, productId: product.id,
        brandId: seller.brandId, buyerId: buyer.id, unitPrice: 1, totalPrice: 1 } });
      const sizing = await prisma.sizingDispute.create({ data: { orderItemId: item.id, buyerId: buyer.id, brandId: seller.brandId, status } });
      const before = await snapshot(actor);
      await assert.rejects(remove(actor), blocked);
      assert.deepEqual(await snapshot(actor), before);
      await prisma.sizingDispute.update({ where: { id: sizing.id }, data: { status: 'RESOLVED' } });
      assert.equal((await remove(actor)).message, 'Your account has been deleted.');
      assert.equal((await prisma.sizingDispute.findUniqueOrThrow({ where: { id: sizing.id } })).status, 'RESOLVED');
      record('PRIV01 actual historical sizing ' + status + ' blocks ' + (brand ? 'brand' : 'buyer') + '; resolved permits deletion, order retained');
    }
  }
  for (const brand of [false, true]) {
    const { buyer, actor, target } = await actorAndOrder(brand);
    const foreignBuyer = await make(false), foreignSeller = await make(true);
    await createCase(foreignBuyer, await order(foreignBuyer, foreignSeller));
    const disputed = await createCase(buyer, target);
    const before = await snapshot(actor);
    await assert.rejects(remove(actor), blocked);
    assert.deepEqual(await snapshot(actor), before);
    await new AdminDisputesService(prisma).update(disputed.id, { status: 'RESOLVED' }, adminId, 'SuperAdmin', req);
    assert.equal((await remove(actor)).message, 'Your account has been deleted.');
    record('PRIV01 actual Admin order case blocks ' + (brand ? 'brand' : 'buyer') + '; foreign open and resolved own case do not block');
  }

  for (const brand of [false, true]) {
    const buyer = await make(false), seller = await make(true), actor = brand ? seller : buyer;
    const source = await prisma.product.create({ data: { id: randomUUID(), brandId: seller.brandId, name: 'Synthetic retained custom case', price: 1 } });
    const basis = await prisma.customFabricRuleBasis.create({ data: { label: 'Synthetic case basis', brandId: seller.brandId } });
    const config = await prisma.customOrderConfiguration.create({ data: {
      brandId: seller.brandId, sourceType: 'PRODUCT', sourceId: source.id, title: 'Synthetic retained custom case',
      fabricRuleBasisId: basis.id, baseProductionCharge: 1, fabricCostPerYard: 1, productionLeadDays: 1,
      deliveryMinDays: 1, deliveryMaxDays: 2, deliveryScope: 'Lagos', revisionPolicy: 'Fixture',
      returnPolicy: 'Fixture', defectPolicy: 'Fixture', fabricSourcingMode: 'BRAND_SOURCED',
    } });
    const version = await prisma.customOrderConfigurationVersion.create({ data: { configurationId: config.id, version: 1, snapshotJson: {}, createdById: seller.id } });
    const custom = await prisma.customOrder.create({ data: {
      brandId: seller.brandId, buyerId: buyer.id, sourceType: 'PRODUCT', sourceId: source.id,
      sourceTitleSnapshot: source.name, configurationId: config.id, configurationVersionId: version.id,
      status: 'CLOSED', baseProductionChargeSnapshot: 1, fabricCostPerYardSnapshot: 1, computedYards: 1,
      internalPriceBreakdownJson: {}, buyerPriceSummaryJson: {}, measurementSnapshotJson: {},
      measurementConfirmedAt: new Date(), productionLeadDaysSnapshot: 1, deliveryMinDaysSnapshot: 1, deliveryMaxDaysSnapshot: 2,
    } });
    const report = await new AdminDisputesService(prisma).create({
      type: 'ORDER', reporterId: buyer.id, targetType: 'CUSTOM_ORDER', targetId: custom.id,
      description: 'Synthetic retained custom support case',
    }, adminId, req);
    const before = await snapshot(actor);
    await assert.rejects(remove(actor), blocked);
    assert.deepEqual(await snapshot(actor), before);
    await new AdminDisputesService(prisma).update(report.id, { status: 'CLOSED' }, adminId, 'SuperAdmin', req);
    assert.equal((await remove(actor)).message, 'Your account has been deleted.');
    record('PRIV01 actual generic Admin custom support case blocks ' + (brand ? 'brand' : 'buyer') + '; closed support case permits deletion');
  }

  // Instrument existing transaction entry points without replacing their SQL.
  // Pause after a real write while holding the actual database row locks.
  function instrument(started, ready, release, model, method, fail = false) {
    return new Proxy(prisma, { get(source, name) {
      if (name === '$transaction') return (callback, opts) => source.$transaction(async tx => {
        started?.resolve(await backendPid(tx));
        return callback(new Proxy(tx, { get(transaction, field) {
          if (field === model) return new Proxy(transaction[field], { get(delegate, key) {
            if (key === method) return async args => {
              if (fail) throw new Error('fixture case audit rollback');
              const result = await delegate[key](args);
              if (ready) { ready.resolve(); await release.promise; }
              return result;
            };
            const value = Reflect.get(delegate, key);
            return typeof value === 'function' ? value.bind(delegate) : value;
          } });
          const value = Reflect.get(transaction, field);
          return typeof value === 'function' ? value.bind(transaction) : value;
        } }));
      }, opts);
      const value = Reflect.get(source, name);
      return typeof value === 'function' ? value.bind(source) : value;
    } });
  }
  for (const mode of ['admin-create-first', 'admin-reopen-first', 'admin-create-after-delete', 'buyer-report-after-delete']) {
    const { buyer, actor, target } = await actorAndOrder(false);
    let existing;
    if (mode === 'admin-reopen-first') {
      existing = await createCase(buyer, target);
      await new AdminDisputesService(prisma).update(existing.id, { status: 'RESOLVED' }, adminId, 'SuperAdmin', req);
    }
    const caseFirst = mode.endsWith('-first');
    const caseStarted = deferred(), deletionStarted = deferred(), ready = deferred(), release = deferred();
    const caseClient = instrument(caseStarted, caseFirst ? ready : null, release, 'dispute', mode === 'admin-reopen-first' ? 'update' : 'create');
    const deletionClient = instrument(deletionStarted, caseFirst ? null : ready, release, 'userProfile', 'updateMany');
    let caseTask, deletionTask, failure;
    const beginCase = () => {
      if (mode === 'admin-reopen-first') {
        caseTask = new AdminDisputesService(caseClient).reopen(existing.id, 'Synthetic renewed support', adminId, 'SuperAdmin', req);
      } else if (mode === 'buyer-report-after-delete') {
        const service = Object.assign(Object.create(MessagingService.prototype), {
          prisma: caseClient, logger: { warn() {} },
          policy: { resolveThreadStatusForOrder: () => 'ACTIVE' },
          // Only post-commit message transport is stubbed; admission is real.
          createActionMessageForContext: async () => { throw Error('Deleted actor must not reach messaging'); },
        });
        caseTask = service.openOrderDisputeForBuyer(buyer.id, target.id, { description: 'Synthetic stale buyer report' });
      } else caseTask = createCase(buyer, target, caseClient);
      caseTask.catch(() => {});
    };
    const beginDeletion = () => { deletionTask = remove(actor, auth(deletionClient)); deletionTask.catch(() => {}); };
    try {
      if (caseFirst) {
        beginCase();
        await Promise.race([ready.promise, caseTask.then(() => { throw Error('case did not hold locks'); })]);
        beginDeletion();
        await Promise.race([deletionStarted.promise, deletionTask.then(() => { throw Error('deletion did not enter transaction'); })]);
        await waitBlocked(await deletionStarted.promise, await caseStarted.promise);
      } else {
        beginDeletion();
        await Promise.race([ready.promise, deletionTask.then(() => { throw Error('deletion did not hold locks'); })]);
        beginCase();
        await Promise.race([caseStarted.promise, caseTask.then(() => { throw Error('case did not enter transaction'); })]);
        await waitBlocked(await caseStarted.promise, await deletionStarted.promise);
      }
    } catch (error) { failure = error; }
    finally { release.resolve(); }
    const [caseResult, deletionResult] = await Promise.allSettled([caseTask, deletionTask]);
    if (failure) throw failure;
    if (caseFirst) {
      assert.equal(caseResult.status, 'fulfilled');
      assert.equal(deletionResult.status, 'rejected');
      assert(blocked(deletionResult.reason));
      assert.equal((await snapshot(actor)).user.status, 'ACTIVE');
    } else {
      assert.equal(deletionResult.status, 'fulfilled');
      assert.equal((await snapshot(actor)).user.status, 'DEACTIVATED');
      if (mode === 'buyer-report-after-delete') {
        assert.equal(caseResult.status, 'rejected');
        assert.equal(caseResult.reason.getStatus?.(), 403);
        assert.equal(await prisma.dispute.count({ where: { targetId: target.id } }), 0);
      } else {
        assert.equal(caseResult.status, 'fulfilled');
        assert.equal((await prisma.dispute.findUniqueOrThrow({ where: { id: caseResult.value.id } })).status, 'OPEN');
      }
    }
    record('PRIV01 actual case/delete race ' + mode + ' exact blocker observed; no stale participant write; Admin historical support preserved');
  }
  for (const change of ['role-downgrade', 'grant-revocation', 'grant-revocation-same-version']) {
    const { buyer, target } = await actorAndOrder(false);
    const assigned = await createCase(buyer, target);
    const staleActorId = randomUUID();
    const claimedRole = change === 'role-downgrade' ? 'SuperAdmin' : 'Admin';
    const stale = await prisma.user.create({ data: { id: staleActorId, username: 'stale-case-' + staleActorId,
      email: staleActorId + '@example.invalid', role: claimedRole, status: 'ACTIVE' } });
    await prisma.adminPermissionGrant.create({ data: { id: randomUUID(), userId: staleActorId,
      grantedById: adminId, permissionCode: 'disputes.resolve' } });
    await new AdminDisputesService(prisma).update(assigned.id, {
      status: 'RESOLVED', assignedToId: change === 'role-downgrade' ? adminId : staleActorId,
    }, adminId, 'SuperAdmin', req);
    const before = await prisma.dispute.findUniqueOrThrow({ where: { id: assigned.id } });
    const ownerReady = deferred(), releaseOwner = deferred(), ownerStarted = deferred(), caseStarted = deferred();
    let ownerTask, caseTask, failure;
    try {
      ownerTask = prisma.$transaction(async tx => {
        ownerStarted.resolve(await backendPid(tx));
        if (change === 'role-downgrade') await tx.user.update({ where: { id: staleActorId },
          data: { role: 'Admin', authVersion: { increment: 1 } } });
        else {
          await tx.adminPermissionGrant.deleteMany({ where: { userId: staleActorId, permissionCode: 'disputes.resolve' } });
          await tx.user.update({ where: { id: staleActorId }, data: {
            // The unchanged-version fixture isolates the live-grant check itself.
            ...(change === 'grant-revocation' ? { authVersion: { increment: 1 } } : { status: 'ACTIVE' }),
          } });
        }
        ownerReady.resolve(); await releaseOwner.promise;
      }, { isolationLevel: 'ReadCommitted', maxWait: 2000, timeout: 10000 });
      ownerTask.catch(() => {});
      await Promise.race([ownerReady.promise, ownerTask.then(() => { throw Error('authority writer did not hold actor lock'); })]);
      const client = instrument(caseStarted, null, null, 'dispute', 'update');
      const staleReq = { ...req, user: { id: staleActorId, role: claimedRole, authVersion: stale.authVersion } };
      caseTask = new AdminDisputesService(client).reopen(assigned.id, 'Synthetic stale authorization', staleActorId, claimedRole, staleReq);
      caseTask.catch(() => {});
      await Promise.race([caseStarted.promise, caseTask.then(() => { throw Error('case did not enter transaction'); })]);
      await waitBlocked(await caseStarted.promise, await ownerStarted.promise);
    } catch (error) { failure = error; }
    finally { releaseOwner.resolve(); }
    const [ownerResult, caseResult] = await Promise.allSettled([ownerTask, caseTask]);
    if (failure) throw failure;
    assert.equal(ownerResult.status, 'fulfilled');
    assert.equal(caseResult.status, 'rejected');
    assert.equal(caseResult.reason.getStatus?.(), 403);
    assert.deepEqual(await prisma.dispute.findUniqueOrThrow({ where: { id: assigned.id } }), before);
    assert.equal(await prisma.adminAuditLog.count({ where: { actorUserId: staleActorId, targetId: assigned.id } }), 0);
    record('PRIV01 actual ' + change + ' while case waits on actor lock denies stale reopen with no case/audit write');
  }
  const { buyer, actor, target } = await actorAndOrder(false);
  const rollbackClient = instrument(null, null, null, 'adminAuditLog', 'create', true);
  await assert.rejects(createCase(buyer, target, rollbackClient), /fixture case audit rollback/);
  assert.equal(await prisma.dispute.count({ where: { targetId: target.id } }), 0);
  assert.equal((await remove(actor)).message, 'Your account has been deleted.');
  record('PRIV01 actual case audit rollback leaves no blocker; deletion and retained order remain legitimate');
};
