import { CustomOrderQueueService } from './custom-order-queue.service';
import { MessagingQueryService } from 'src/messaging/messaging-query.service';

describe('custom-order queue notices speak to each reader', () => {
  it('sends the shopper and the brand their own words for one event', async () => {
    const service = Object.create(CustomOrderQueueService.prototype);
    const outbox: any[] = [];
    const timeline: any[] = [];
    const tx: any = {
      customOrderTimelineEvent: {
        create: jest.fn(async (args) => timeline.push(args.data)),
      },
      brand: { findUnique: jest.fn() },
      customOrderNotificationOutbox: {
        createMany: jest.fn(async (args) => outbox.push(...args.data)),
      },
    };
    await (service as any).record(
      tx,
      { id: 'order-1', buyerId: 'shopper', brandId: 'brand-1' },
      'ORDER_REFUND_REQUESTED',
      { buyer: 'For you.', brand: 'For the brand.' },
      'SYSTEM',
      undefined,
      'brand-owner',
    );
    const byRecipient = Object.fromEntries(
      outbox.map((row) => [row.recipientId, row.payloadJson.message]),
    );
    expect(byRecipient).toEqual({
      shopper: 'For you.',
      'brand-owner': 'For the brand.',
    });
    expect(timeline[0].payloadJson).toEqual({
      kind: 'ORDER_REFUND_REQUESTED',
      message: 'For you.',
      brandMessage: 'For the brand.',
    });
  });
});

describe('order conversation shows the shopper their own placed notice', () => {
  const placed = {
    id: 'm1',
    threadId: 't1',
    kind: 'SYSTEM',
    senderRole: 'SYSTEM',
    senderUserId: null,
    visibilityState: 'VISIBLE',
    bodyText: 'A new order for The 02 Liners has been placed by Dean Daniels.',
    metadataJson: { eventType: 'STANDARD_ORDER_PLACED' },
    createdAt: new Date('2026-12-27T10:00:00Z'),
    sender: null,
    attachments: [],
    replyTo: null,
    deliveryReceipts: [],
  };
  const prisma: any = {
    message: { findMany: jest.fn(async () => [placed]) },
    messageThreadParticipant: { findMany: jest.fn(async () => []) },
    messageThread: {
      findUnique: jest.fn(async () => ({
        buyerUserId: 'shopper',
        buyerId: 'shopper',
      })),
    },
    user: { findMany: jest.fn(async () => []) },
  };
  const query = new MessagingQueryService(prisma);

  it('rewrites it for the shopper', async () => {
    const result = await query.getMessages('t1', { actorId: 'shopper' });
    expect(result.items[0].bodyText).toBe(
      'You placed an order with The 02 Liners.',
    );
  });

  it('keeps the brand wording for the brand', async () => {
    const result = await query.getMessages('t1', { actorId: 'brand-owner' });
    expect(result.items[0].bodyText).toBe(placed.bodyText);
  });
});
