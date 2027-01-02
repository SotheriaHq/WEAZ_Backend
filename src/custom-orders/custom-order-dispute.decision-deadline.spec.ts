import { CustomOrderDisputeStatus } from '@prisma/client';
import {
  DISPUTE_DECISION_POLICY,
  disputeDecisionDeadline,
  legacyDecisionOverdueClaimRanges,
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

  it('matches the exact forward Lagos business-day deadline at weekday and weekend boundaries', () => {
    const nowDates = [
      '2027-01-05T10:00:00+01:00', // Tuesday, same-time boundary for Friday/Sat/Sun claims
      '2027-01-05T10:00:00.001+01:00',
      '2027-01-09T00:00:00+01:00', // Saturday midnight, no due on weekend
      '2027-01-11T00:00:00+01:00',
    ].map(value => new Date(value));
    for (const now of nowDates) {
      const ranges = legacyDecisionOverdueClaimRanges(now);
      const matches = (claim: Date) => ranges.some(range =>
        (!range.gte || claim >= range.gte) && claim < range.lt);
      // Cover 30 calendar days at multiple times, including exact milliseconds.
      for (let days = 0; days <= 30; days++) {
        const localStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) - 3600000 - days * 86400000;
        for (const ms of [0, 1, 9 * 3600000 + 3599999, 10 * 3600000, 10 * 3600000 + 1, 86399999]) {
          const claim = new Date(localStart + ms);
          expect(matches(claim)).toBe(resolveDecisionDueAt(claim) < now);
        }
      }
    }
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

  it('includes overdue claimed decision deadlines in the overdue list and count without confusing them with claim deadlines', async () => {
    const now = new Date('2027-01-06T09:00:00+01:00');
    jest.useFakeTimers({ now });
    const base = {
      id: 'fixture',
      status: CustomOrderDisputeStatus.ADMIN_REVIEW,
      reasonType: 'QUALITY',
      openedAt: new Date('2026-12-24T10:00:00+01:00'),
      claimedByAdminId: 'admin-a' as string | null,
      claimedAt: fridayClaim as Date | null,
      claimDueAt: new Date('2026-12-24T15:00:00+01:00'),
      decisionDueAt: dueAfterWeekends as Date | null,
      escalationCount: 0,
      handoverRequestedAt: null,
      customOrder: null,
    };
    const rows = [
      { ...base, id: 'stored-decision-overdue' },
      { ...base, id: 'legacy-decision-overdue', decisionDueAt: null },
      { ...base, id: 'claimed-not-due', decisionDueAt: new Date('2027-01-07T09:00:00+01:00') },
      { ...base, id: 'unclaimed-overdue', claimedByAdminId: null,
        claimedAt: null, decisionDueAt: null, status: CustomOrderDisputeStatus.OPEN },
      { ...base, id: 'unclaimed-not-due', claimedByAdminId: null,
        claimedAt: null, decisionDueAt: null, status: CustomOrderDisputeStatus.OPEN,
        claimDueAt: new Date('2027-01-07T09:00:00+01:00') },
      { ...base, id: 'resolved', status: CustomOrderDisputeStatus.RESOLVED },
      { ...base, id: 'resolved-unclaimed', status: CustomOrderDisputeStatus.RESOLVED,
        claimedByAdminId: null, claimedAt: null, decisionDueAt: null },
    ];
    // Execute the query predicate against a small synthetic data set. No
    // existing dispute or admin account is used by this unit fixture.
    const matches = (row: any, where: any): boolean =>
      Object.entries(where ?? {}).every(([key, value]: [string, any]) => {
        if (key === 'OR') return value.some((part: any) => matches(row, part));
        if (key === 'AND') return (Array.isArray(value) ? value : [value])
          .every((part: any) => matches(row, part));
        const actual = row[key];
        if (value === null || typeof value !== 'object') return actual === value;
        if (value instanceof Date) {
          return actual instanceof Date && actual.getTime() === value.getTime();
        }
        if ('in' in value && !value.in.includes(actual)) return false;
        if ('notIn' in value && value.notIn.includes(actual)) return false;
        if ('not' in value && actual === value.not) return false;
        if ('lt' in value && !(actual instanceof Date && actual < value.lt)) return false;
        if ('lte' in value && !(actual instanceof Date && actual <= value.lte)) return false;
        if ('gt' in value && !(actual instanceof Date && actual > value.gt)) return false;
        if ('gte' in value && !(actual instanceof Date && actual >= value.gte)) return false;
        return true;
      });
    const prisma: any = {
      customOrderDispute: {
        findMany: jest.fn(async ({ where }) => rows.filter(row => matches(row, where))),
        count: jest.fn(async ({ where }) => rows.filter(row => matches(row, where)).length),
      },
      user: { findMany: jest.fn().mockResolvedValue([]) },
      $transaction: jest.fn(async (operations: Promise<unknown>[]) => Promise.all(operations)),
    };
    const service = new CustomOrderDisputeService(prisma, {} as any, {} as any);
    const result = await service.listQueue({ ownership: 'overdue' }, 'admin-a');
    expect(result.data.items.map(({ id }) => id).sort()).toEqual([
      'legacy-decision-overdue', 'stored-decision-overdue', 'unclaimed-overdue',
    ]);
    expect(result.data.total).toBe(3);
    expect(result.data.counts.overdue).toBe(3);

    const resolved = await service.listQueue({
      ownership: 'overdue', status: CustomOrderDisputeStatus.RESOLVED,
    }, 'admin-a');
    expect(resolved.data.items).toEqual([]);
    expect(resolved.data.total).toBe(0);
  });

  it('filters assigned active disputes before pagination with deterministic tied ordering', async () => {
    const activeStatus = CustomOrderDisputeStatus.ADMIN_REVIEW;
    const rows = Array.from({ length: 53 }, (_, index) => ({
      id: String(index).padStart(3, '0'),
      status: index === 52 ? CustomOrderDisputeStatus.RESOLVED : activeStatus,
      reasonType: 'QUALITY',
      openedAt: fridayClaim,
      claimedByAdminId: index < 25 ? null : index % 2 ? 'admin-a' : 'admin-b',
      claimedAt: fridayClaim,
      claimDueAt: fridayClaim,
      decisionDueAt: dueAfterWeekends,
      customOrder: null,
      handoverRequestedAt: null,
    }));
    const matches = (row: typeof rows[number], where: any) =>
      (!where.status?.in || where.status.in.includes(row.status)) &&
      (where.claimedByAdminId === undefined ||
        (where.claimedByAdminId?.not === null
          ? row.claimedByAdminId !== null
          : row.claimedByAdminId === where.claimedByAdminId));
    const prisma: any = {
      customOrderDispute: {
        findMany: jest.fn(async ({ where, skip, take }) =>
          rows.filter(row => matches(row, where)).slice(skip, skip + take)),
        count: jest.fn(async ({ where }) => rows.filter(row => matches(row, where)).length),
      },
      user: { findMany: jest.fn().mockResolvedValue([]) },
      $transaction: jest.fn(async (operations: Promise<unknown>[]) => Promise.all(operations)),
    };
    const service = new CustomOrderDisputeService(prisma, {} as any, {} as any);
    const first = await service.listQueue({ ownership: 'assigned', activeOnly: true, page: 1, limit: 20 }, 'admin-a');
    const second = await service.listQueue({ ownership: 'assigned', activeOnly: true, page: 2, limit: 20 }, 'admin-a');
    expect(first.data.total).toBe(27);
    expect(second.data.total).toBe(27);
    expect([...first.data.items, ...second.data.items].map(row => row.id))
      .toEqual(rows.slice(25, 52).map(row => row.id));
    expect(prisma.customOrderDispute.findMany).toHaveBeenNthCalledWith(1, expect.objectContaining({
      where: expect.objectContaining({ claimedByAdminId: { not: null } }),
      orderBy: [{ claimDueAt: 'asc' }, { openedAt: 'asc' }, { id: 'asc' }],
      skip: 0, take: 20,
    }));
    expect(prisma.customOrderDispute.findMany).toHaveBeenNthCalledWith(2, expect.objectContaining({ skip: 20, take: 20 }));
  });

  it.each([dueAfterWeekends, null])(
    'preserves the original decision due date after reassignment (stored: %s)',
    async (decisionDueAt) => {
      const now = new Date('2027-01-04T12:00:00+01:00');
      jest.useFakeTimers({ now });
      const row = {
        id: 'synthetic-dispute',
        customOrderId: 'synthetic-order',
        status: CustomOrderDisputeStatus.ADMIN_REVIEW,
        claimedByAdminId: 'admin-a',
        claimedAt: fridayClaim,
        decisionDueAt,
      };
      const prisma: any = {
        customOrderDispute: {
          findUnique: jest.fn(async () => ({ ...row })),
          update: jest.fn(async ({ data }) => Object.assign(row, data)),
          updateMany: jest.fn(async ({ where, data }) => {
            if (where.id !== row.id || row.decisionDueAt !== null) return { count: 0 };
            Object.assign(row, data);
            return { count: 1 };
          }),
        },
        user: { findUnique: jest.fn().mockResolvedValue({ id: 'admin-b', role: 'ADMIN' }) },
        customOrder: { findUnique: jest.fn().mockResolvedValue(null) },
        adminAuditLog: { create: jest.fn().mockResolvedValue({}) },
      };
      prisma.$transaction = jest.fn(async (work: (tx: unknown) => unknown) => work(prisma));
      const service = new CustomOrderDisputeService(prisma, {} as never, {} as never);
      jest.spyOn(service, 'getDispute').mockResolvedValue({} as never);
      await service.reassign('synthetic-dispute', 'admin-admin', 'admin-b', 'Synthetic handover');
      expect(row.claimedByAdminId).toBe('admin-b');
      expect(disputeDecisionDeadline(row, now).decisionDueAt).toEqual(dueAfterWeekends);
    },
  );

  it.each([true, false])(
    'approved handover preserves the legacy first-claim SLA; rejection changes no due date (%s)',
    async approve => {
      const now = new Date('2027-01-04T12:00:00+01:00');
      jest.useFakeTimers({ now });
      const row = {
        id: 'synthetic-dispute',
        customOrderId: 'synthetic-order',
        status: CustomOrderDisputeStatus.ADMIN_REVIEW,
        claimedByAdminId: 'admin-a',
        claimedAt: fridayClaim,
        decisionDueAt: null as Date | null,
        handoverToAdminId: 'admin-b',
        handoverRequestedAt: fridayClaim,
      };
      const prisma: any = {
        customOrderDispute: {
          findUnique: jest.fn(async () => ({ ...row })),
          update: jest.fn(async ({ data }) => Object.assign(row, data)),
          updateMany: jest.fn(async ({ where, data }) => {
            if (where.id !== row.id || row.decisionDueAt !== null) return { count: 0 };
            Object.assign(row, data);
            return { count: 1 };
          }),
        },
        adminAuditLog: { create: jest.fn().mockResolvedValue({}) },
      };
      prisma.$transaction = jest.fn(async (work: (tx: unknown) => unknown) => work(prisma));
      const service = new CustomOrderDisputeService(prisma, {} as never, {} as never);
      jest.spyOn(service, 'getDispute').mockResolvedValue({} as never);
      await service.decideHandover('synthetic-dispute', 'admin-c', { approve });
      expect(row.claimedByAdminId).toBe(approve ? 'admin-b' : 'admin-a');
      expect(row.decisionDueAt).toEqual(approve ? dueAfterWeekends : null);
      expect(prisma.customOrderDispute.updateMany).toHaveBeenCalledTimes(approve ? 1 : 0);
      expect(disputeDecisionDeadline(row, now).decisionDueAt).toEqual(dueAfterWeekends);
    },
  );

  it('does not overwrite a decision due date already stored by a concurrent writer', async () => {
    const now = new Date('2027-01-04T12:00:00+01:00');
    jest.useFakeTimers({ now });
    const alreadyStored = new Date('2027-01-05T09:00:00+01:00');
    const row = { id: 'synthetic-dispute', customOrderId: 'synthetic-order', status: CustomOrderDisputeStatus.ADMIN_REVIEW,
      claimedByAdminId: 'admin-a', claimedAt: fridayClaim, decisionDueAt: null as Date | null };
    const prisma: any = {
      customOrderDispute: {
        findUnique: jest.fn(async () => ({ ...row })),
        update: jest.fn(async ({ data }) => Object.assign(row, data)),
        updateMany: jest.fn(async ({ where }) => {
          expect(where).toEqual({ id: row.id, decisionDueAt: null });
          row.decisionDueAt = alreadyStored;
          return { count: 0 };
        }),
      },
      user: { findUnique: jest.fn().mockResolvedValue({ id: 'admin-b', role: 'ADMIN' }) },
      customOrder: { findUnique: jest.fn().mockResolvedValue(null) },
      adminAuditLog: { create: jest.fn().mockResolvedValue({}) },
    };
    prisma.$transaction = jest.fn(async (work: (tx: unknown) => unknown) => work(prisma));
    const service = new CustomOrderDisputeService(prisma, {} as never, {} as never);
    jest.spyOn(service, 'getDispute').mockResolvedValue({} as never);
    await service.reassign('synthetic-dispute', 'admin-c', 'admin-b', 'Synthetic concurrent handover');
    expect(row.decisionDueAt).toEqual(alreadyStored);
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
