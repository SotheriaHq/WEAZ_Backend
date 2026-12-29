const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { MessagingService } = require('../src/messaging/messaging.service');
const { MessagingAccessService } = require('../src/messaging/messaging-access.service');
const { MessagingAttachmentService } = require('../src/messaging/messaging-attachment.service');
const { MessagingPolicyService } = require('../src/messaging/messaging-policy.service');
const { MessagingQueryService } = require('../src/messaging/messaging-query.service');
const { BrandPermissionService } = require('../src/brands/permissions/brand-permission.service');

module.exports = async ({ prisma }) => {
  // Called only by the existing loopback fresh-database harness.
  const source = new URL(process.env.DATABASE_URL || '');
  assert(['localhost', '127.0.0.1', '[::1]'].includes(source.hostname), 'Loopback only');
  const [{ database }] = await prisma.$queryRaw`SELECT current_database() AS database`;
  assert(/^wiez_checkout_media_[a-f0-9]{32}$/.test(database), 'Fresh checkout-media fixture only');

  const [buyer, owner, unrelatedBuyer, unrelatedOwner, brand, otherBrand] = Array.from({ length: 6 }, () => randomUUID());
  await prisma.user.createMany({
    data: [buyer, owner, unrelatedBuyer, unrelatedOwner].map(id => ({
      id, username: id, email: `${id}@example.invalid`,
      type: [owner, unrelatedOwner].includes(id) ? 'BRAND' : 'REGULAR',
    })),
  });
  await prisma.brand.createMany({ data: [
    { id: brand, ownerId: owner, name: 'Synthetic message recipient' },
    { id: otherBrand, ownerId: unrelatedOwner, name: 'Synthetic unrelated brand' },
  ] });
  const policy = new MessagingPolicyService();
  const query = new MessagingQueryService(prisma);
  const access = new MessagingAccessService(prisma, new BrandPermissionService(prisma), policy);
  const emitted = [], dispatches = [];
  // Persistent messages/outbox/access use the real service and database.
  // Only transport/realtime are inert recording boundaries, never actual delivery.
  const effects = {
    dispatchMessageOutboxForMessage: async id => { dispatches.push(id); },
    emitMessageCreated: (thread, recipients, message) => { emitted.push({ thread: thread.id, recipients: [...recipients], message: message.id }); },
    emitThreadInvalidation: () => {},
    emitMessageDelivered: () => {},
    getConnectedRecipientIds: async () => [],
  };
  const config = { getBoolean: async key => { assert.equal(key, 'messaging.brandToBrand.enabled'); return false; } };
  const service = new MessagingService(prisma, {}, new MessagingAttachmentService(prisma, config), access, policy, query, effects, config, {});
  const cases = [];
  const pairKey = `BUYER_BRAND:${buyer}:${brand}`;
  const status = code => error => error && typeof error.getStatus === 'function' && error.getStatus() === code;
  await assert.rejects(service.resolveConversationForActor(buyer, { brandId: brand }), status(404));
  assert.equal(await prisma.messageThread.count({ where: { pairKey } }), 0, 'Resolve alone cannot create a conversation');
  const firstKey = randomUUID();
  const firstDto = { brandId: brand, clientMessageId: firstKey, bodyText: 'Synthetic first inquiry' };
  const first = await service.startConversationForActor(buyer, firstDto, firstKey);
  assert.equal(first.statusCode, 201);
  assert.equal(first.replay, false);
  const threadId = first.thread.id;
  const thread = await prisma.messageThread.findUniqueOrThrow({ where: { id: threadId }, include: { participants: true } });
  assert.equal(thread.pairKey, pairKey);
  assert.equal(thread.contextType, 'INQUIRY');
  assert.equal(thread.conversationType, 'BUYER_BRAND');
  assert.equal(thread.brandId, brand);
  assert.equal(thread.buyerUserId, buyer);
  assert.equal(thread.brandOwnerUserId, owner);
  assert.equal(thread.orderId, null);
  assert.equal(thread.customOrderId, null);
  assert.equal(await prisma.messageThreadOrderLink.count({ where: { threadId } }), 0);
  assert.deepEqual(thread.participants.map(p => p.userId + ':' + p.role).sort(), [buyer + ':BUYER', owner + ':BRAND_OWNER'].sort());
  assert.equal(await prisma.messageThread.count({ where: { pairKey } }), 1);
  const replay = await service.startConversationForActor(buyer, { ...firstDto, brandId: owner }, firstKey);
  assert.equal(replay.replay, true);
  assert.equal(replay.thread.id, threadId);
  assert.equal(replay.message.id, first.message.id);
  assert.equal(await prisma.message.count({ where: { threadId } }), 1);
  assert.equal(emitted.length, 1);
  cases.push('Actual non-order shopper inquiry creates one pair; owner alias replay keeps one message and one thread');

  const buyerRoute = await service.resolveConversationForActor(buyer, { brandId: brand });
  const aliasRoute = await service.resolveConversationForActor(buyer, { brandId: owner });
  const ownerRoute = await service.resolveConversationForActor(owner, { customerId: buyer });
  for (const route of [buyerRoute, aliasRoute, ownerRoute]) {
    assert.equal(route.threadId, threadId);
    assert.equal(route.contextType, 'INQUIRY');
    assert.equal(route.orderId, null);
    assert.equal(route.customOrderId, null);
  }
  assert.equal(buyerRoute.targetUrl, `/messages?thread=${threadId}`);
  assert.equal(aliasRoute.targetUrl, buyerRoute.targetUrl);
  assert.equal(ownerRoute.targetUrl, `/studio/messages?thread=${threadId}`);
  assert((await service.listThreadMessagesForActor(owner, threadId, { limit: 10 })).items.some(m => m.id === first.message.id && m.bodyText === firstDto.bodyText));
  cases.push('Actual intended recipient reads the inquiry and each authorized actor resolves its exact route');

  const replyKey = randomUUID();
  const reply = await service.sendMessageToThread(owner, threadId, { clientMessageId: replyKey, bodyText: 'Synthetic reply' }, replyKey);
  assert.equal(reply.statusCode, 201);
  const buyerItems = (await service.listThreadMessagesForActor(buyer, threadId, { limit: 10 })).items;
  assert(buyerItems.some(m => m.id === reply.message.id && m.bodyText === 'Synthetic reply'));
  for (const actor of [unrelatedBuyer, unrelatedOwner]) {
    assert.equal(await access.canReadThread(actor, threadId), false);
    assert.equal(await access.canSendMessage(actor, threadId), false);
    await assert.rejects(service.resolveConversationForActor(actor, { threadId }), status(403));
    await assert.rejects(service.listThreadMessagesForActor(actor, threadId, { limit: 10 }), status(403));
    const key = randomUUID();
    await assert.rejects(service.sendMessageToThread(actor, threadId, { clientMessageId: key, bodyText: 'Must never persist' }, key), status(403));
  }
  await assert.rejects(service.resolveConversationForActor(buyer, { brandId: otherBrand }), status(404));
  const outbox = await prisma.messageNotificationOutbox.findMany({ where: { threadId } });
  assert.deepEqual(outbox.map(r => [r.messageId, r.recipientId, r.notificationType].join(':')).sort(), [
    [first.message.id, owner, 'MESSAGE_RECEIVED'].join(':'),
    [reply.message.id, buyer, 'MESSAGE_RECEIVED'].join(':'),
  ].sort());
  assert(outbox.every(row => row.status === 'PENDING'));
  for (const row of outbox) {
    const route = row.recipientId === owner ? '/studio/messages' : '/messages';
    assert.equal(row.payloadJson.targetUrl, `${route}?thread=${threadId}&messageId=${row.messageId}`);
    assert.equal(row.payloadJson.contextType, 'INQUIRY');
    assert.equal(row.payloadJson.orderId, null);
    assert.equal(row.payloadJson.customOrderId, null);
    assert.equal(row.payloadJson.threadId, threadId);
  }
  assert.equal(await prisma.message.count({ where: { threadId } }), 2);
  assert.equal(await prisma.messageThread.count({ where: { brandId: otherBrand, buyerId: buyer } }), 0);
  assert.equal(emitted.length, 2);
  assert(emitted.every(event => event.thread === threadId && event.recipients.length === 2 && event.recipients.includes(owner) && event.recipients.includes(buyer)));
  assert.deepEqual([...new Set(dispatches)].sort(), [first.message.id, reply.message.id].sort());
  cases.push('Actual owner reply reaches only the intended shopper; unrelated shopper/brand cannot resolve, read or send; two recipient outbox rows, no transport');
  return { cases, providerCalls: 0 };
};
