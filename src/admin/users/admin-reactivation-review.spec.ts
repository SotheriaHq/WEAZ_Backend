import { Role, UserStatus, ReactivationRequestStatus } from '@prisma/client';
import { AdminUsersService } from './admin-users.service';

function fixture(claimCount = 1, status: UserStatus = UserStatus.SUSPENDED) {
  const request = {
    id: 'review-1', userId: 'user-1', status: ReactivationRequestStatus.PENDING,
    user: { id: 'user-1', role: Role.User, status, email: 'shopper@example.com' },
  };
  const tx = {
    $queryRaw: jest.fn().mockResolvedValue([]),
    accountReactivationRequest: {
      findUnique: jest.fn().mockResolvedValue(request),
      updateMany: jest.fn().mockResolvedValue({ count: claimCount }),
      findUniqueOrThrow: jest.fn().mockResolvedValue(request),
    },
    user: { update: jest.fn().mockResolvedValue({ id: request.userId, status: UserStatus.ACTIVE }) },
    adminAuditLog: { create: jest.fn().mockResolvedValue({}) },
  };
  const prisma = {
    accountReactivationRequest: { findUnique: jest.fn().mockResolvedValue({ userId: request.userId }) },
    $transaction: jest.fn().mockImplementation(async (fn) => fn(tx)),
  };
  const email = { getAppName: () => 'ARu', send: jest.fn().mockResolvedValue({}) };
  const token = { revokeAllRefreshTokens: jest.fn().mockResolvedValue(undefined) };
  const service = new AdminUsersService(prisma as any, {} as any, {} as any, token as any, {} as any, email as any);
  const review = (decision: 'APPROVE' | 'REJECT') => service.reviewReactivationRequest(
    request.id, { decision, adminNote: 'Staff-only details' }, 'reviewer', Role.Admin,
    { headers: {}, socket: {} } as any,
  );
  return { review, tx, email, token };
}

describe('Staff account reactivation review', () => {
  it('persists exactly one winning decision and notifies the owner without staff-only details', async () => {
    const { review, tx, email, token } = fixture();
    tx.accountReactivationRequest.updateMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });
    const [first, second] = await Promise.allSettled([review('REJECT'), review('REJECT')]);
    expect([first.status, second.status].sort()).toEqual(['fulfilled', 'rejected']);
    expect(tx.accountReactivationRequest.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'review-1', userId: 'user-1', status: ReactivationRequestStatus.PENDING },
    }));
    expect(tx.adminAuditLog.create).toHaveBeenCalledTimes(1);
    expect(email.send).toHaveBeenCalledTimes(1);
    expect(email.send).toHaveBeenCalledWith('shopper@example.com', expect.any(String), expect.any(String),
      expect.stringContaining('could not approve'), expect.objectContaining({ idempotencyKey: 'auth:reactivation-review:review-1' }));
    expect(JSON.stringify(email.send.mock.calls)).not.toContain('Staff-only details');
    expect(tx.user.update).not.toHaveBeenCalled();
    expect(token.revokeAllRefreshTokens).not.toHaveBeenCalled();
  });

  it('refuses approval for a currently deactivated account without SuperAdmin authority', async () => {
    const { review, tx, email } = fixture(1, UserStatus.DEACTIVATED);
    await expect(review('APPROVE')).rejects.toThrow('Only SuperAdmin');
    expect(tx.accountReactivationRequest.updateMany).not.toHaveBeenCalled();
    expect(email.send).not.toHaveBeenCalled();
  });

  it('preserves approval status, auth version invalidation and owner notice', async () => {
    const { review, tx, token, email } = fixture();
    await review('APPROVE');
    expect(tx.user.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: UserStatus.ACTIVE, authVersion: { increment: 1 } }),
    }));
    expect(token.revokeAllRefreshTokens).toHaveBeenCalledWith('user-1');
    expect(email.send).toHaveBeenCalledTimes(1);
  });
});
