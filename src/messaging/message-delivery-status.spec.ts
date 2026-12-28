import { resolveOutgoingDeliveryStatus } from './message-delivery-status';

describe('resolveOutgoingDeliveryStatus', () => {
  const at = new Date('2026-12-14T10:00:00.000Z');
  const base = {
    actorId: 'me',
    senderUserId: 'me',
    participantIds: ['me', 'them'],
    receipts: [] as Array<{
      recipientId: string;
      deliveredAt: Date | null;
      readAt: Date | null;
    }>,
    privacy: new Map<
      string,
      { readReceipts: boolean; deliveryReceipts: boolean }
    >(),
  };


  it.each([
    [true, true, true, true, 'READ'],
    [false, true, true, true, 'DELIVERED'],
    [true, true, false, true, 'DELIVERED'],
    [true, false, true, true, 'SENT'],
    [true, true, true, false, 'SENT'],
    [false, false, false, false, 'SENT'],
  ] as const)('applies sender and recipient read/delivery settings independently', (
    senderRead, senderDelivery, recipientRead, recipientDelivery, expected,
  ) => {
    expect(resolveOutgoingDeliveryStatus({
      ...base,
      receipts: [{ recipientId: 'them', deliveredAt: at, readAt: at }],
      privacy: new Map([
        ['me', { readReceipts: senderRead, deliveryReceipts: senderDelivery }],
        ['them', { readReceipts: recipientRead, deliveryReceipts: recipientDelivery }],
      ]),
    })).toBe(expected);
  });

  it('is SENT for a message nobody has received yet', () => {
    expect(resolveOutgoingDeliveryStatus(base)).toBe('SENT');
  });

  it('is DELIVERED once every other participant has it', () => {
    expect(
      resolveOutgoingDeliveryStatus({
        ...base,
        receipts: [{ recipientId: 'them', deliveredAt: at, readAt: null }],
      }),
    ).toBe('DELIVERED');
  });

  it('is READ once every other participant has read it', () => {
    expect(
      resolveOutgoingDeliveryStatus({
        ...base,
        receipts: [{ recipientId: 'them', deliveredAt: at, readAt: at }],
      }),
    ).toBe('READ');
  });

  it('stays SENT when another participant has not received it', () => {
    expect(
      resolveOutgoingDeliveryStatus({
        ...base,
        participantIds: ['me', 'them', 'staff'],
        receipts: [{ recipientId: 'them', deliveredAt: at, readAt: at }],
      }),
    ).toBe('SENT');
  });

  it('never reports a status for someone else’s message', () => {
    expect(
      resolveOutgoingDeliveryStatus({
        ...base,
        senderUserId: 'them',
        receipts: [{ recipientId: 'me', deliveredAt: at, readAt: at }],
      }),
    ).toBe('SENT');
  });

  it('hides read receipts when the recipient turned them off', () => {
    expect(
      resolveOutgoingDeliveryStatus({
        ...base,
        receipts: [{ recipientId: 'them', deliveredAt: at, readAt: at }],
        privacy: new Map([
          ['them', { readReceipts: false, deliveryReceipts: true }],
        ]),
      }),
    ).toBe('DELIVERED');
  });

  it('hides every receipt when the sender turned delivery receipts off', () => {
    expect(
      resolveOutgoingDeliveryStatus({
        ...base,
        receipts: [{ recipientId: 'them', deliveredAt: at, readAt: at }],
        privacy: new Map([
          ['me', { readReceipts: true, deliveryReceipts: false }],
        ]),
      }),
    ).toBe('SENT');
  });
});
