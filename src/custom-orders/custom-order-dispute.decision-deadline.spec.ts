import { CustomOrderDisputeStatus } from '@prisma/client';
import {
  DISPUTE_DECISION_POLICY,
  disputeDecisionDeadline,
  resolveDecisionDueAt,
} from './custom-order-dispute-resolution.policy';
import { CustomOrderDisputeService } from './custom-order-dispute.service';

// 2026-12-25 is a Friday; Lagos is UTC+1.
const fridayClaim = new Date('2026-12-25T10:00:00+01:00');
const dueAfterWeekends = new Date('2027-01-05T10:00:00+01:00');

describe('custom order dispute decision deadline', () => {
  it('gives ARU 7 business days from the claim, skipping weekends', () => {
    expect(DISPUTE_DECISION_POLICY.decideWithinBusinessDays).toBe(7);
    expect(resolveDecisionDueAt(fridayClaim).toISOString()).toBe(
      dueAfterWeekends.toISOString(),
    );
  });

  it('is overdue only after the due date while the dispute is still open', () => {
    const claimed = {
      status: CustomOrderDisputeStatus.ADMIN_REVIEW,
      claimedByAdminId: 'admin-a',
      claimedAt: fridayClaim,
      decisionDueAt: dueAfterWeekends,
    };
    const justBefore = new Date(dueAfterWeekends.getTime() - 1);
    const justAfter = new Date(dueAfterWeekends.getTime() + 1);

    expect(disputeDecisionDeadline(claimed, justBefore)).toEqual({
      decisionDueAt: dueAfterWeekends,
      decisionOverdue: false,
    });
    expect(disputeDecisionDeadline(claimed, justAfter).decisionOverdue).toBe(
      true,
    );
    expect(
      disputeDecisionDeadline(
        { ...claimed, status: CustomOrderDisputeStatus.AWAITING_PARTY_CONSENT },
        justAfter,
      ).decisionOverdue,
    ).toBe(true);
    expect(
      disputeDecisionDeadline(
        { ...claimed, status: CustomOrderDisputeStatus.RESOLVED },
        justAfter,
      ).decisionOverdue,
    ).toBe(false);
  });

  it('works out the date from claimedAt for disputes claimed before it was stored', () => {
    expect(
      disputeDecisionDeadline(
        {
          status: CustomOrderDisputeStatus.ADMIN_REVIEW,
          claimedByAdminId: 'admin-a',
          claimedAt: fridayClaim,
          decisionDueAt: null,
        },
        new Date('2027-01-06T09:00:00+01:00'),
      ),
    ).toEqual({ decisionDueAt: dueAfterWeekends, decisionOverdue: true });
  });

  it('has no due date before a dispute is claimed', () => {
    expect(
      disputeDecisionDeadline(
        {
          status: CustomOrderDisputeStatus.OPEN,
          claimedByAdminId: null,
          claimedAt: null,
          decisionDueAt: null,
        },
        new Date('2030-01-01T00:00:00Z'),
      ),
    ).toEqual({ decisionDueAt: null, decisionOverdue: false });
  });

  function claimSetup(row: Record<string, unknown>) {
    const prisma: any = {
      customOrderDispute: {
        findUnique: jest.fn(async () => ({
          id: 'synthetic-dispute',
          customOrderId: 'synthetic-order',
          status: CustomOrderDisputeStatus.OPEN,
          claimedByAdminId: null,
          decisionDueAt: null,
          ...row,
        })),
        updateMany: jest.fn(async () => ({ count: 1 })),
      },
      customOrder: { findUnique: jest.fn(async () => null) },
      adminAuditLog: { create: jest.fn(async () => ({})) },
    };
    prisma.$transaction = jest.fn(async (fn: (tx: unknown) => unknown) =>
      fn(prisma),
    );
    const service = new CustomOrderDisputeService(
      prisma,
      {} as never,
      { enqueueNotification: jest.fn() } as never,
    );
    jest.spyOn(service, 'getDispute').mockResolvedValue({} as never);
    return { prisma, service };
  }

  afterEach(() => jest.useRealTimers());

  it('stores the due date when an admin claims the dispute', async () => {
    jest.useFakeTimers({ now: fridayClaim });
    const { prisma, service } = claimSetup({});

    await service.claim('synthetic-dispute', 'admin-a');

    const { data } = prisma.customOrderDispute.updateMany.mock.calls[0][0];
    expect(data.claimedAt).toEqual(fridayClaim);
    expect(data.decisionDueAt).toEqual(dueAfterWeekends);
  });

  it('keeps an existing due date when the dispute is claimed again', async () => {
    jest.useFakeTimers({ now: new Date('2027-01-04T12:00:00+01:00') });
    const { prisma, service } = claimSetup({ decisionDueAt: dueAfterWeekends });

    await service.claim('synthetic-dispute', 'admin-b');

    const { data } = prisma.customOrderDispute.updateMany.mock.calls[0][0];
    expect(data.decisionDueAt).toEqual(dueAfterWeekends);
  });

  it('returns the due date and overdue flag in the admin queue', async () => {
    jest.useFakeTimers({ now: new Date('2027-01-06T09:00:00+01:00') });
    const row = {
      id: 'd1',
      status: 'ADMIN_REVIEW',
      reasonType: 'QUALITY',
      openedAt: new Date('2026-12-24T10:00:00+01:00'),
      claimedByAdminId: null as string | null,
      claimedAt: null as Date | null,
      claimDueAt: new Date('2026-12-24T15:00:00+01:00'),
      decisionDueAt: null as Date | null,
      escalationCount: 0,
      handoverRequestedAt: null,
      customOrder: null,
    };
    const prisma: any = {
      customOrderDispute: { findMany: jest.fn(), count: jest.fn() },
      user: { findMany: jest.fn().mockResolvedValue([]) },
      $transaction: jest.fn().mockResolvedValue([
        [
          { ...row, claimedByAdminId: 'admin-a', claimedAt: fridayClaim },
          { ...row, id: 'd2' },
        ],
        2,
        1,
        1,
        0,
      ]),
    };
    const service = new CustomOrderDisputeService(prisma, {} as any, {} as any);

    const result = await service.listQueue({}, 'admin-a');
    const [claimed, unclaimed] = result.data.items as any[];

    expect(claimed.decisionDueAt).toEqual(dueAfterWeekends);
    expect(claimed.decisionOverdue).toBe(true);
    expect(unclaimed.decisionDueAt).toBeNull();
    expect(unclaimed.decisionOverdue).toBe(false);
  });
});
