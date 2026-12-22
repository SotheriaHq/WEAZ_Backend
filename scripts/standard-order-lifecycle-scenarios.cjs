const assert = require('node:assert/strict');
const { OrderService } = require('../src/order/order.service');
const { OrderRefundService } = require('../src/order/order-refund.service');
const { OrderSlaCronService } = require('../src/order/order-sla.cron.service');
const { StoreService } = require('../src/store/store.service');
const { AdminUsersService } = require('../src/admin/users/admin-users.service');
const { evaluatePrincipalPolicy } = require('../src/auth/access/principal-policy');
const { delegatePermissionsUnderOwner, ownerInGoodStanding } = require('../src/brands/permissions/owner-standing');
const { BRAND_PERMISSIONS } = require('../src/brands/permissions/brand-permissions');
const { AdminDisputesService } = require('../src/admin/disputes/admin-disputes.service');

module.exports = async function verifyStandardOrderLifecycle({
  prisma, escrow, sync, refunds, simulator, paid, only, refundRow, posts,
  settledJournals, buyer, ownerId, brandId, adminId,
}) {
  const events = [];
  const notifications = {
    create: async (recipientId, type, opts) => events.push({ recipientId, type, opts }),
    createEvents: async (batch) => batch.map((event) => {
      events.push(event);
      return { status: 'fulfilled' };
    }),
    emitOrderUpdated: async () => undefined,
  };
  const refundService = new OrderRefundService(refunds);
  const orders = new OrderService(prisma, notifications, refundService, escrow, sync);
  const sla = new OrderSlaCronService(prisma, notifications, refundService);
  const store = Object.assign(Object.create(StoreService.prototype), {
    prisma, notifications, standardOrderEscrowService: escrow,
  });
  const disputes = new AdminDisputesService(prisma);
  await prisma.user.update({ where: { id: adminId }, data: { role: 'Admin', status: 'ACTIVE' } });
  const revocations = [];
  const adminUsers = new AdminUsersService(prisma, null, null, {
    revokeAllRefreshTokens: async (id) => revocations.push(id),
  }, null, {
    getAppName: () => 'Order fixture',
    send: async () => undefined,
  });
  const requestContext = { headers: {} };
  const account = (id) => prisma.user.findUniqueOrThrow({ where: { id } });
  const hold = (id) => prisma.escrowHold.findUniqueOrThrow({ where: { orderId: id } });
  const order = (id) => prisma.order.findUniqueOrThrow({ where: { id } });
  const ago = (hours) => new Date(Date.now() - hours * 3600000);
  const setPaidAt = (id, hours) => prisma.order.update({ where: { id }, data: { paidAt: ago(hours) } });
  const setDue = (id) => prisma.escrowHold.update({ where: { orderId: id }, data: { secondReleaseEligibleAt: ago(1) } });
  const ship = async (id) => {
    await orders.updateStatus(brandId, id, 'PROCESSING', ownerId);
    return orders.updateStatus(brandId, id, 'SHIPPED', ownerId);
  };
  const notice = (id, type, recipientId) => events.some((event) =>
    event.type === type && event.opts?.payload?.orderId === id &&
    (!recipientId || event.recipientId === recipientId));

  const standard = await paid({ brandId, status: 'PENDING' });
  await ship(standard.order.id);
  await store.confirmOrderDelivery(buyer, standard.order.id);
  assert.equal((await order(standard.order.id)).status, 'DELIVERED');
  assert((await order(standard.order.id)).buyerConfirmedDeliveryAt);
  assert((await hold(standard.order.id)).secondReleaseEligibleAt > new Date());
  await orders.releaseStandardOrderEscrowBackground();
  assert.equal((await hold(standard.order.id)).secondReleasedAt, null);
  await setDue(standard.order.id);
  await orders.releaseStandardOrderEscrowBackground();
  await orders.releaseStandardOrderEscrowBackground();
  assert.equal((await hold(standard.order.id)).status, 'RELEASED');

  const late = await paid({ brandId, status: 'PROCESSING' });
  const shipped = await paid({ brandId, status: 'PENDING' });
  await ship(shipped.order.id);
  await setPaidAt(shipped.order.id, 73);
  const controls = {
    ORDER_SLA_ENABLED: 'true',
    ORDER_SLA_AUTO_CANCEL_ENABLED: 'false',
    ORDER_SLA_DISPATCH_HOURS: '24',
    ORDER_SLA_HARD_CLOSE_HOURS: '72',
  };
  const former = Object.fromEntries(Object.keys(controls).map((key) => [key, process.env[key]]));
  Object.assign(process.env, controls);
  try {
    await setPaidAt(late.order.id, 12.1);
    await sla.remindBrandFulfilment();
    assert(notice(late.order.id, 'ORDER_FULFILLMENT_REMINDER', ownerId));
    await setPaidAt(late.order.id, 72.1);
    await sla.escalateOrCloseOverdue();
    assert(notice(late.order.id, 'ORDER_FULFILLMENT_OVERDUE', ownerId));
    assert(notice(late.order.id, 'ORDER_FULFILLMENT_OVERDUE', adminId));
    assert.equal((await order(late.order.id)).status, 'PROCESSING');
    assert(!notice(shipped.order.id, 'ORDER_FULFILLMENT_OVERDUE'));
    process.env.ORDER_SLA_AUTO_CANCEL_ENABLED = 'true';
    await sla.escalateOrCloseOverdue();
    assert.equal((await order(late.order.id)).status, 'CANCELLED');
    assert.equal((await hold(late.order.id)).status, 'REFUND_PENDING');
    assert.equal((await order(shipped.order.id)).status, 'SHIPPED');
  } finally {
    for (const [key, value] of Object.entries(former)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }

  await store.confirmOrderDelivery(buyer, shipped.order.id);
  const report = await disputes.create({
    type: 'ORDER', reporterId: buyer, targetType: 'ORDER', targetId: shipped.order.id,
    description: 'Synthetic delivery dispute',
  }, adminId, { headers: {} });
  assert.equal(report.status, 'OPEN');
  assert.notEqual((await hold(shipped.order.id)).status, 'FROZEN');
  await prisma.$transaction((tx) => escrow.freezeHold(tx, shipped.order.id, adminId, 'Synthetic order dispute'));
  await setDue(shipped.order.id);
  await orders.releaseStandardOrderEscrowBackground();
  assert.equal((await hold(shipped.order.id)).status, 'FROZEN');
  assert.equal((await hold(shipped.order.id)).secondReleasedAt, null);

  await orders.updateStatus(brandId, shipped.order.id, 'RETURNED', ownerId);
  const returnRefund = await prisma.standardOrderRefund.findUniqueOrThrow({ where: { orderId: shipped.order.id } });
  const pending = await paid({ brandId, status: 'PENDING' });
  const inDelivery = await paid({ brandId, status: 'PENDING' });
  await ship(inDelivery.order.id);
  const oldVersions = new Map();
  for (const id of [ownerId, buyer]) {
    oldVersions.set(id, (await account(id)).authVersion);
    await adminUsers.updateStatus(id, 'SUSPENDED', 'Synthetic order obligations', adminId, 'Admin', requestContext);
    const state = await account(id);
    assert.equal(evaluatePrincipalPolicy(state, { sub: id, authVersion: state.authVersion }).reason, 'INACTIVE_ACCOUNT');
    assert.equal(state.authVersion, oldVersions.get(id) + 1);
  }
  assert.deepEqual(revocations, [ownerId, buyer]);
  const ownerStanding = await account(ownerId);
  assert.equal(ownerInGoodStanding(ownerStanding), false);
  assert.deepEqual(delegatePermissionsUnderOwner([
    BRAND_PERMISSIONS.ORDERS_READ, BRAND_PERMISSIONS.ORDERS_UPDATE,
    BRAND_PERMISSIONS.MESSAGES_REPLY, BRAND_PERMISSIONS.CATALOG_WRITE,
  ], ownerStanding), [
    BRAND_PERMISSIONS.ORDERS_READ, BRAND_PERMISSIONS.ORDERS_UPDATE,
    BRAND_PERMISSIONS.MESSAGES_REPLY,
  ]);
  assert.equal((await order(pending.order.id)).status, 'PENDING');
  assert.equal((await order(inDelivery.order.id)).status, 'SHIPPED');
  assert.equal((await hold(inDelivery.order.id)).secondReleasedAt, null);
  assert.equal((await prisma.dispute.findUniqueOrThrow({ where: { id: report.id } })).status, 'OPEN');
  assert.equal((await hold(shipped.order.id)).status, 'REFUND_PENDING');
  await only([returnRefund.id]);
  await refunds.processPending();
  const submitted = await refundRow(returnRefund.id);
  assert.equal(submitted.status, 'PROCESSING');
  const providerRefund = simulator.state.refunds.get(submitted.providerRefundId);
  assert(providerRefund);
  providerRefund.status = 'processed';
  await only([returnRefund.id]);
  await refunds.processPending();
  await refunds.processPending();
  assert.equal((await refundRow(returnRefund.id)).status, 'SETTLED');
  assert.equal((await hold(shipped.order.id)).status, 'REFUNDED');
  assert.equal(await settledJournals(returnRefund.id), 1);
  assert.equal(posts(shipped.reference), 1);
  for (const id of [ownerId, buyer]) {
    await adminUsers.updateStatus(id, 'ACTIVE', undefined, adminId, 'Admin', requestContext);
    const state = await account(id);
    assert.equal(evaluatePrincipalPolicy(state, { sub: id, authVersion: oldVersions.get(id) }).reason, 'REVOKED_AUTHORITY');
    assert.equal(evaluatePrincipalPolicy(state, { sub: id, authVersion: state.authVersion }).outcome, 'allow');
  }
  assert.equal(ownerInGoodStanding(await account(ownerId)), true);
  assert.equal((await order(pending.order.id)).status, 'PENDING');
  assert.equal((await order(inDelivery.order.id)).status, 'SHIPPED');
  assert.equal((await hold(inDelivery.order.id)).secondReleasedAt, null);
  assert.equal((await refundRow(returnRefund.id)).status, 'SETTLED');

  return [
    'RTW moves PENDING → PROCESSING → SHIPPED → buyer-confirmed DELIVERED; settlement does not release early and the due release job is repeatable',
    'Scoped paidAt fixtures drive unshipped dispatch reminder, escalation and optional cancellation into refund pending; SHIPPED receives no automatic delivery-overdue escalation',
    'Generic dispute registration alone does not freeze escrow. Explicit freeze blocks due release, and a return then reconciles one synthetic provider refund and one settlement journal',
    'Synthetic shopper and brand suspension revoke ordinary access while preserving pending and in-transit orders, the open dispute, and provider refund settlement; reactivation restores current authority without reviving old sessions or changing obligations',
  ];
};
