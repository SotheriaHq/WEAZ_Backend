import { CustomOrderDisputeService } from './custom-order-dispute.service';

describe('CustomOrderDisputeService.listQueue', () => {
  const dispute = (id: string, claimedByAdminId: string | null) => ({
    id,
    status: 'ADMIN_REVIEW',
    reasonType: 'QUALITY',
    buyerStatement: null,
    brandResponse: null,
    openedAt: new Date('2026-12-20T10:00:00.000Z'),
    resolvedAt: null,
    resolution: null,
    claimedByAdminId,
    claimedAt: claimedByAdminId ? new Date('2026-12-20T11:00:00.000Z') : null,
    claimDueAt: new Date('2026-12-20T15:00:00.000Z'),
    escalatedAt: null,
    escalationCount: 0,
    handoverRequestedAt: null,
    customOrder: null,
  });

  it('names the admin who claimed each dispute', async () => {
    const prisma: any = {
      customOrderDispute: { findMany: jest.fn(), count: jest.fn() },
      user: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'admin_1',
            username: 'sysadmin',
            userProfile: { firstName: 'Ada', lastName: 'Obi' },
          },
          { id: 'admin_2', username: 'opsdesk', userProfile: null },
        ]),
      },
      $transaction: jest.fn(),
    };
    prisma.$transaction.mockResolvedValue([
      [dispute('d1', 'admin_1'), dispute('d2', 'admin_2'), dispute('d3', null)],
      3,
      1,
      0,
      0,
    ]);
    const service = new CustomOrderDisputeService(prisma, {} as any, {} as any);

    const result = await service.listQueue({}, 'admin_1');

    expect(prisma.user.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: { in: ['admin_1', 'admin_2'] } },
      }),
    );
    expect(
      result.data.items.map((item: any) => item.claimedByAdminName),
    ).toEqual(['Ada Obi', 'opsdesk', null]);
  });
});
