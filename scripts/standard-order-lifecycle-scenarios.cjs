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
const { AdminFinanceService } = require('../src/admin/finance/admin-finance.service');
const { ReviewEligibilityService } = require('../src/reviews/review-eligibility.service');
const { ReviewsService } = require('../src/reviews/reviews.service');
const { ReviewLifecycleController } = require('../src/reviews/review-lifecycle.controller');
const { REVIEW_FEATURE_FLAGS } = require('../src/reviews/review.constants');

module.exports = async function verifyStandardOrderLifecycle({
  prisma, escrow, sync, refunds, simulator, paid, only, refundRow, posts,
  settledJournals, buyer, ownerId, brandId, adminId, foreignId, foreignBrandId,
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
  let captureReviews = true;
  const flags = { isEnabled: async (key) => key === REVIEW_FEATURE_FLAGS.CAPTURE ? captureReviews : [REVIEW_FEATURE_FLAGS.PROMPT_AFTER_COMPLETION, REVIEW_FEATURE_FLAGS.MODERATION_REQUIRED].includes(key) };
  const reviewEligibility = new ReviewEligibilityService(prisma, flags);
  const reviews = new ReviewsService(prisma, null, flags, notifications, null, { recordWrite: () => undefined }, { getNumber: async () => 24 }, reviewEligibility, null);
  const reviewController = new ReviewLifecycleController(reviews);
  const store = Object.assign(Object.create(StoreService.prototype), {
    prisma, notifications, standardOrderEscrowService: escrow,
    standardOrderFinanceSyncService: sync, reviewEligibilityService: reviewEligibility,
  });
  const finance = Object.assign(Object.create(AdminFinanceService.prototype), { prisma, standardOrderEscrowService: escrow });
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
  const buyerRequest = { user: { id: buyer } };
  const foreignRequest = { user: { id: foreignId } };
  const standardReview = { targetType: 'BRAND', orderId: standard.order.id, brandId, rating: 4, satisfaction: 'HAPPY', reviewText: 'Synthetic verified-purchase review' };
  const errorText = error => [error?.message, error?.response?.message, error?.code].flat().join(' ');
  const rejects = (promise, pattern) => assert.rejects(promise, error => { assert.match(errorText(error), pattern); return true; });
  const finalJournalCount = id => prisma.ledgerTransaction.count({ where: { idempotencyKey: `ledger:order:${id}:final_release` } });
  await rejects(orders.updateStatus(brandId, standard.order.id, 'SHIPPED', ownerId), /ORDER_INVALID_STATUS_TRANSITION/);
  await rejects(orders.updateStatus(brandId, standard.order.id, 'PROCESSING', foreignId), /permission/);
  await rejects(orders.updateStatus(foreignBrandId, standard.order.id, 'PROCESSING', foreignId), /Order not found/);
  await rejects(store.confirmOrderDelivery(buyer, standard.order.id), /Only shipped or delivered/);
  await rejects(store.cancelMyOrder(buyer, standard.order.id), /ORDER_CANCEL_BLOCKED_SUPER_ADMIN_ONLY/);
  await rejects(orders.updateStatus(brandId, standard.order.id, 'CANCELLED', ownerId), /ORDER_CANCEL_BLOCKED_SUPER_ADMIN_ONLY/);
  assert.equal((await reviewController.getEligibility(buyerRequest, standard.order.id)).targets.some(t => t.eligible), false);
  await rejects(reviewController.createReview(buyerRequest, standardReview), /REVIEW_NOT_ELIGIBLE/);
  await rejects(reviewController.getEligibility(foreignRequest, standard.order.id), /Order not found/);
  assert.equal((await order(standard.order.id)).status, 'PENDING');
  await ship(standard.order.id);
  await rejects(store.confirmOrderDelivery(foreignId, standard.order.id), /Order not found/);
  await rejects(orders.updateStatus(brandId, standard.order.id, 'DELIVERED', ownerId), /ORDER_INVALID_STATUS_TRANSITION/);
  await store.confirmOrderDelivery(buyer, standard.order.id);
  await rejects(store.confirmOrderDelivery(buyer, standard.order.id), /already been confirmed/);
  assert(notice(standard.order.id, 'ORDER_STATUS_UPDATED', ownerId));
  const prompt = await prisma.reviewPrompt.findFirstOrThrow({ where: { orderId: standard.order.id, buyerId: buyer, targetType: 'BRAND' } });
  await reviewEligibility.createPromptsForCompletedStandardOrder(standard.order.id);
  assert.equal(await prisma.reviewPrompt.count({ where: { orderId: standard.order.id, buyerId: buyer, targetType: 'BRAND' } }), 1);
  assert.equal((await reviewController.getEligibility(buyerRequest, standard.order.id)).targets.find(t => t.targetType === 'BRAND').eligible, true);
  await rejects(reviewController.createReview(foreignRequest, { ...standardReview, promptId: prompt.id }), /Review prompt not found/);
  captureReviews = false;
  await rejects(reviewController.createReview(buyerRequest, standardReview), /REVIEW_FEATURE_DISABLED/);
  captureReviews = true;
  const review = await reviewController.createReview(buyerRequest, { ...standardReview, promptId: prompt.id });
  assert.equal(review.verifiedPurchase, true); assert.equal(review.status, 'PENDING_MODERATION');
  await rejects(reviewController.createReview(buyerRequest, { ...standardReview, promptId: prompt.id }), /REVIEW_ALREADY_EXISTS/);
  assert.equal(await prisma.review.count({ where: { orderId: standard.order.id, reviewerId: buyer, targetType: 'BRAND' } }), 1);
  assert.equal((await reviewController.getEligibility(buyerRequest, standard.order.id)).targets.find(t => t.targetType === 'BRAND').eligible, false);
  assert.equal((await order(standard.order.id)).status, 'DELIVERED');
  assert((await order(standard.order.id)).buyerConfirmedDeliveryAt);
  assert((await hold(standard.order.id)).secondReleaseEligibleAt > new Date());
  await orders.releaseStandardOrderEscrowBackground();
  assert.equal((await hold(standard.order.id)).secondReleasedAt, null);
  assert.equal(await finalJournalCount(standard.order.id), 0);
  await setDue(standard.order.id);
  await orders.releaseStandardOrderEscrowBackground();
  await orders.releaseStandardOrderEscrowBackground();
  assert.equal((await hold(standard.order.id)).status, 'RELEASED');
  assert.equal(await finalJournalCount(standard.order.id), 1);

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

  const manual = await paid({ brandId, status: 'PROCESSING' });
  await setPaidAt(manual.order.id, 73);
  await rejects(orders.cancelOverdueOrderByAdmin(shipped.order.id, adminId), /Only an unshipped/);
  const cancellation = await orders.cancelOverdueOrderByAdmin(manual.order.id, adminId);
  assert.equal(cancellation.data.cancelled, true);
  assert.equal(cancellation.data.refundStatus, 'PENDING');
  await rejects(orders.cancelOverdueOrderByAdmin(manual.order.id, adminId), /Only an unshipped/);
  assert.equal(await prisma.standardOrderRefund.count({ where: { orderId: manual.order.id } }), 1);
  assert.equal(posts(manual.reference), 0, 'Admin cancellation reserves, not sends, a refund');
  await store.confirmOrderDelivery(buyer, shipped.order.id);
  const report = await disputes.create({
    type: 'ORDER', reporterId: buyer, targetType: 'ORDER', targetId: shipped.order.id,
    description: 'Synthetic delivery dispute',
  }, adminId, { headers: {} });
  assert.equal(report.status, 'OPEN');
  const genericComplaintFroze = (await hold(shipped.order.id)).status === 'FROZEN';
  await finance.freezeEscrowHold(shipped.hold.id, adminId, requestContext, 'Synthetic order dispute');
  assert.equal(await prisma.adminAuditLog.count({ where: { targetId: shipped.hold.id, actorUserId: adminId, action: 'ADMIN_FINANCE_RECONCILIATION_CLAIM' } }), 1);
  await setDue(shipped.order.id);
  await orders.releaseStandardOrderEscrowBackground();
  assert.equal((await hold(shipped.order.id)).status, 'FROZEN');
  assert.equal((await hold(shipped.order.id)).secondReleasedAt, null);
  assert.equal(await finalJournalCount(shipped.order.id), 0);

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
    'RTW moves PENDING → PROCESSING → SHIPPED → buyer-confirmed DELIVERED; wrong brand/actor, premature or repeated confirmation, self-cancellation and brand cancellation fail closed; final settlement journal posts once and never early',
    'Actual lifecycle review controller/service permits one owned completed paid brand review with a single prompt, rejects premature, foreign, disabled and duplicate submissions; pending moderation not approved',
    'Scoped paidAt fixtures drive unshipped dispatch reminder, escalation and optional cancellation into refund pending; SHIPPED receives no automatic delivery-overdue escalation',
    genericComplaintFroze ? 'Generic dispute registration froze escrow on this revision' : 'KNOWN GAP: generic ORDER complaint registration alone does not freeze escrow; explicit Finance freeze remains required',
    'Explicit audited Finance freeze blocks due final release, and return then reconciles one synthetic provider refund and settlement journal. Aged admin cancellation reserves one pending refund with zero provider submissions; shipped/repeated cancellation refused',
    'Synthetic shopper and brand suspension revoke ordinary access while preserving pending and in-transit orders, the open dispute, and provider refund settlement; reactivation restores current authority without reviving old sessions or changing obligations',
  ];
};
