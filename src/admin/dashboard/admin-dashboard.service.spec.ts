import {
  BrandVerificationStatus,
  CustomOrderDisputeStatus,
  PayoutStatus,
} from '@prisma/client';
import { AdminDashboardService } from './admin-dashboard.service';

describe('AdminDashboardService', () => {
  const createService = () => {
    const prisma = {
      user: {
        count: jest.fn().mockResolvedValue(0),
        findMany: jest.fn().mockResolvedValue([]),
      },
      brand: {
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
      },
      payout: {
        count: jest.fn().mockResolvedValue(0),
      },
      dispute: {
        count: jest.fn().mockResolvedValue(0),
      },
      customOrderDispute: {
        count: jest.fn().mockResolvedValue(0),
      },
      order: {
        count: jest.fn().mockResolvedValue(0),
      },
      customOrder: {
        count: jest.fn().mockResolvedValue(0),
      },
      design: {
        count: jest.fn().mockResolvedValue(0),
      },
      adminAuditLog: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      collection: {
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
      },
      product: {
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
      },
    };
    const systemConfigService = {
      getBoolean: jest.fn().mockResolvedValue(false),
    };

    return {
      prisma,
      service: new AdminDashboardService(
        prisma as any,
        systemConfigService as any,
      ),
    };
  };

  it('counts pending payouts using only valid PayoutStatus enum values', async () => {
    const { prisma, service } = createService();

    await service.getStats();

    expect(prisma.payout.count).toHaveBeenCalledWith({
      where: {
        status: {
          in: [
            PayoutStatus.PENDING_APPROVAL,
            PayoutStatus.APPROVED,
            PayoutStatus.PROCESSING,
            PayoutStatus.ON_HOLD,
            PayoutStatus.RECONCILIATION_REVIEW,
          ],
        },
      },
    });
  });

  it('projects event-time verification outcome without exposing audit state or current-state drift', async () => {
    const { prisma, service } = createService();
    const base = { action: 'ADMIN_BRAND_VERIFY', actorUserId: 'admin', createdAt: new Date() };
    prisma.adminAuditLog.findMany.mockResolvedValue([
      { ...base, id: 'doc', targetType: 'Brand', targetId: 'brand', newState: { verificationStatus: 'PHYSICAL_PENDING', privateReason: 'not exposed' } },
      { ...base, id: 'visit', targetType: 'BrandPhysicalVerification', targetId: 'visit-id', newState: { status: 'PASSED' } },
      { ...base, id: 'replacement', targetType: 'BrandPhysicalVerification', targetId: 'visit-id', newState: { operation: 'EVIDENCE_REPLACED' } },
    ]);
    prisma.brand.findMany.mockResolvedValue([{ id: 'brand', name: 'Brand', verificationStatus: 'APPROVED' }]);
    const result = await service.getStats();
    expect(result.recentLogs.find((log) => log.id === 'doc')).toMatchObject({
      verificationDecisionStatus: 'PHYSICAL_PENDING', targetStatus: 'APPROVED',
    });
    expect(result.recentLogs.find((log) => log.id === 'visit')).toMatchObject({
      verificationDecisionStatus: 'PASSED', targetRoute: '/admin/verification/visits/visit-id',
    });
    expect(result.recentLogs.find((log) => log.id === 'replacement')).toMatchObject({ verificationDecisionStatus: 'EVIDENCE_REPLACED' });
    expect(JSON.stringify(result.recentLogs)).not.toContain('privateReason');
  });

  it('returns a cheap live-badges payload without full stats fan-out', async () => {
    const { prisma, service } = createService();
    prisma.customOrder.count.mockResolvedValue(3);
    prisma.dispute.count.mockResolvedValue(2);
    prisma.payout.count.mockResolvedValue(1);
    prisma.brand.count.mockResolvedValue(4);
    prisma.order.count.mockResolvedValue(5);

    const badges = await service.getLiveBadges();

    expect(badges).toEqual({
      attentionCountVersion: 2,
      customOrdersNeedingAttention: 3,
      openDisputes: 2,
      pendingPayouts: 1,
      pendingVerifications: 4,
      verificationQueueCount: 4,
      ordersNeedingAttention: 5,
    });
    expect(prisma.user.count).not.toHaveBeenCalled();
  });
  it('distinguishes unavailable attention and payout counts from confirmed zero', async () => {
    const { prisma, service } = createService();
    prisma.customOrder.count.mockRejectedValue(new Error('fixture unavailable'));
    prisma.payout.count.mockRejectedValue(new Error('fixture unavailable'));
    await expect(service.getLiveBadges()).resolves.toMatchObject({
      customOrdersNeedingAttention: null, pendingPayouts: null, openDisputes: 0,
    });
    await expect(service.getStats()).resolves.toMatchObject({
      customOrdersNeedingAttention: null, pendingPayouts: null, totalUsers: 0,
      activeUsersMetric: 'USER_RECORD_UPDATED_30D', attentionCountVersion: 2,
      signupDayTimezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    });
  });

  it('distinguishes new pending verification from full document review queue and includes reopened disputes', async () => {
    const { prisma, service } = createService();
    const pending = { where: { verificationStatus: BrandVerificationStatus.PENDING } };
    const open = { where: { verificationStatus: { in: [BrandVerificationStatus.PENDING,
      BrandVerificationStatus.IN_REVIEW, BrandVerificationStatus.ADDITIONAL_INFO_REQUESTED] } } };
    await service.getLiveBadges();
    await service.getStats();
    expect(prisma.brand.count).toHaveBeenCalledWith(pending);
    expect(prisma.brand.count).toHaveBeenCalledWith(open);
    expect(prisma.dispute.count).toHaveBeenCalledWith({
      where: { status: { in: ['OPEN', 'ASSIGNED', 'IN_PROGRESS', 'REOPENED'] } },
    });
  });

  it('counts active custom-order disputes, including consent-pending, in open disputes', async () => {
    const { prisma, service } = createService();
    prisma.dispute.count.mockResolvedValue(1);
    prisma.customOrderDispute.count.mockResolvedValue(2);

    await expect(service.getLiveBadges()).resolves.toMatchObject({ openDisputes: 3 });
    await expect(service.getStats()).resolves.toMatchObject({ openDisputes: 3 });

    expect(prisma.customOrderDispute.count).toHaveBeenCalledWith({
      where: {
        status: {
          in: expect.arrayContaining([
            CustomOrderDisputeStatus.OPEN,
            CustomOrderDisputeStatus.BRAND_RESPONDED,
            CustomOrderDisputeStatus.ADMIN_REVIEW,
            CustomOrderDisputeStatus.AWAITING_PARTY_CONSENT,
          ]),
        },
      },
    });
    const [{ where }] = prisma.customOrderDispute.count.mock.calls[0];
    expect(where.status.in).not.toContain(CustomOrderDisputeStatus.RESOLVED);
    expect(where.status.in).not.toContain(CustomOrderDisputeStatus.CLOSED);
  });
});
