import { canDeliverMessageNotification } from './message-delivery-access';

describe('delayed message delivery authorization', () => {
  const userId = '00000000-0000-4000-8000-000000000001';
  const threadId = '00000000-0000-4000-8000-000000000002';
  it('suppresses a queued message after its recipient loses live thread access', async () => {
    const db: any = { $queryRaw: jest.fn().mockResolvedValue([]) };
    await expect(canDeliverMessageNotification(db, userId, 'MESSAGE_RECEIVED', { threadId })).resolves.toBe(false);
    expect(db.$queryRaw).toHaveBeenCalledTimes(1);
  });
  it('allows a current recipient and leaves unrelated notifications unchanged', async () => {
    const db: any = { $queryRaw: jest.fn().mockResolvedValue([{ id: threadId }]) };
    await expect(canDeliverMessageNotification(db, userId, 'MESSAGE_RECEIVED', { threadId })).resolves.toBe(true);
    await expect(canDeliverMessageNotification(db, userId, 'ORDER_SHIPPED', {})).resolves.toBe(true);
    expect(db.$queryRaw).toHaveBeenCalledTimes(1);
  });
});
