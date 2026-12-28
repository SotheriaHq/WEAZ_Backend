import {
  AdminAuditAction,
  CustomOrderDisputeResolution,
  CustomOrderDisputeStatus,
} from '@prisma/client';
import { CustomOrderDisputeService } from './custom-order-dispute.service';

const disputeId = 'synthetic-dispute';
const customOrderId = 'synthetic-order';

function setup(row: Record<string, unknown>, updateCount = 1) {
  const prisma: any = {
    customOrderDispute: {
      findUnique: jest.fn(async () => ({
        id: disputeId,
        customOrderId,
        customOrder: { brandId: 'synthetic-brand' },
        ...row,
      })),
      findUniqueOrThrow: jest.fn(async () => ({
        status: CustomOrderDisputeStatus.ADMIN_REVIEW,
        proposedAt: null,
      })),
      updateMany: jest.fn(async () => ({ count: updateCount })),
      update: jest.fn(async () => ({})),
      count: jest.fn(async () => 0),
    },
    customOrder: {
      findUnique: jest.fn(async () => null),
      update: jest.fn(async () => ({})),
    },
    user: {
      findUnique: jest.fn(async () => ({ id: 'admin-b', role: 'ADMIN' })),
    },
    adminAuditLog: { create: jest.fn(async () => ({})) },
    $queryRaw: jest.fn(async () => []),
  };
  prisma.$transaction = jest.fn(async (fn: (tx: unknown) => unknown) =>
    fn(prisma),
  );
  const service = new CustomOrderDisputeService(
    prisma,
    { initiateRefund: jest.fn() } as never,
    { enqueueNotification: jest.fn() } as never,
  );
  jest.spyOn(service, 'getDispute').mockResolvedValue({} as never);
  return { prisma, service };
}

const auditRow = (prisma: any) =>
  prisma.adminAuditLog.create.mock.calls[0][0].data;

describe('custom-order dispute admin audit', () => {
  it('records who claimed which dispute and order', async () => {
    const { prisma, service } = setup({
      status: CustomOrderDisputeStatus.OPEN,
      claimedByAdminId: null,
    });

    await service.claim(disputeId, 'admin-a');

    expect(prisma.adminAuditLog.create).toHaveBeenCalledTimes(1);
    expect(auditRow(prisma)).toEqual(
      expect.objectContaining({
        actorUserId: 'admin-a',
        action: AdminAuditAction.ADMIN_DISPUTE_CLAIM,
        targetType: 'CustomOrderDispute',
        targetId: disputeId,
        metadata: { customOrderId, step: 'CLAIMED' },
        newState: {
          claimedByAdminId: 'admin-a',
          status: CustomOrderDisputeStatus.ADMIN_REVIEW,
        },
      }),
    );
  });

  it('writes no claim row when another admin won the claim', async () => {
    const { prisma, service } = setup(
      { status: CustomOrderDisputeStatus.OPEN, claimedByAdminId: null },
      0,
    );

    await expect(service.claim(disputeId, 'admin-a')).rejects.toThrow(
      'CUSTOM_ORDER_DISPUTE_CLAIMED_BY_ANOTHER_ADMIN',
    );
    expect(prisma.adminAuditLog.create).not.toHaveBeenCalled();
  });

  it('records a reassignment with its reason', async () => {
    const { prisma, service } = setup({
      status: CustomOrderDisputeStatus.ADMIN_REVIEW,
      claimedByAdminId: 'admin-a',
    });

    await service.reassign(disputeId, 'super-admin', 'admin-b', 'Leave cover');

    expect(auditRow(prisma)).toEqual(
      expect.objectContaining({
        actorUserId: 'super-admin',
        action: AdminAuditAction.ADMIN_DISPUTE_ASSIGN,
        targetId: disputeId,
        metadata: { customOrderId, step: 'REASSIGNED', reason: 'Leave cover' },
        previousState: { claimedByAdminId: 'admin-a' },
        newState: { claimedByAdminId: 'admin-b' },
      }),
    );
  });

  it('records a rejected handover decision', async () => {
    const { prisma, service } = setup({
      status: CustomOrderDisputeStatus.ADMIN_REVIEW,
      claimedByAdminId: 'admin-a',
      handoverToAdminId: 'admin-b',
      handoverRequestedAt: new Date(),
    });

    await service.decideHandover(disputeId, 'super-admin', {
      approve: false,
      reason: 'Keep owner',
    });

    expect(auditRow(prisma)).toEqual(
      expect.objectContaining({
        actorUserId: 'super-admin',
        action: AdminAuditAction.ADMIN_DISPUTE_ASSIGN,
        metadata: {
          customOrderId,
          step: 'HANDOVER_REJECTED',
          reason: 'Keep owner',
        },
      }),
    );
  });

  it('records the admin decision inside the resolution transaction', async () => {
    const { prisma, service } = setup({});

    await (service as any).applyResolution(
      disputeId,
      'admin-a',
      { resolution: CustomOrderDisputeResolution.NO_ACTION },
      new Date(),
    );

    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(auditRow(prisma)).toEqual(
      expect.objectContaining({
        actorUserId: 'admin-a',
        action: AdminAuditAction.ADMIN_DISPUTE_RESOLVE,
        targetId: disputeId,
        metadata: { customOrderId, step: 'RESOLVED' },
        newState: {
          status: CustomOrderDisputeStatus.RESOLVED,
          resolution: CustomOrderDisputeResolution.NO_ACTION,
        },
      }),
    );
  });
});
