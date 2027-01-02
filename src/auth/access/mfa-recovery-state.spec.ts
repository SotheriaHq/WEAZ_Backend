import { ConfigService } from '@nestjs/config';
import type { Prisma } from '@prisma/client';
import { ADMIN_PERMISSIONS, DEFAULT_ADMIN_PERMISSIONS } from 'src/admin/constants/permissions';
import { classifyAdaptiveAction } from './adaptive-action-policy';
import { completeMfaRecovery, recoveryApprovalIsLive, recoveryEmailProofDigest } from './mfa-recovery-state';

describe('independent MFA recovery approval', () => {
  const reviewer = { id: 'reviewer', authVersion: 4, status: 'ACTIVE', role: 'Admin', mustResetPassword: false, selectedSitSuperAdminBinding: null,
    adminPermissionGrants: [{ permissionCode: ADMIN_PERMISSIONS.USERS_MFA_RECOVER }] };
  const vote = () => ({ reviewerId: reviewer.id, reviewerAuthVersion: 4, reviewer: { ...reviewer } });
  it('requires an active independent reviewer with explicit recovery authority', () => {
    expect(recoveryApprovalIsLive(vote(), 'owner')).toBe(true);
    expect(recoveryApprovalIsLive(vote(), 'reviewer')).toBe(false);
    expect(recoveryApprovalIsLive({ ...vote(), reviewer: null }, 'owner')).toBe(false);
    expect(recoveryApprovalIsLive({ ...vote(), reviewer: { ...reviewer, adminPermissionGrants: [] } }, 'owner')).toBe(false);
  });
  it.each([
    { authVersion: 5 }, { status: 'SUSPENDED' }, { role: 'User' }, { mustResetPassword: true },
  ])('invalidates approval when reviewer authority changes: %j', change => {
    expect(recoveryApprovalIsLive({ ...vote(), reviewer: { ...reviewer, ...change } }, 'owner')).toBe(false);
  });
  it('does not automatically grant recovery to newly created administrators', () => {
    expect(DEFAULT_ADMIN_PERMISSIONS).not.toContain(ADMIN_PERMISSIONS.USERS_MFA_RECOVER);
  });
  it('requires an exact one-use approval for reviewer decisions and keeps applicant recovery reachable', () => {
    expect(classifyAdaptiveAction('POST', '/admin/security/mfa-recovery/:id/review').sensitivity).toBe('CRITICAL_CHANGE');
    expect(classifyAdaptiveAction('POST', '/auth/security/mfa/recovery/:id/totp/begin').sensitivity).toBe('ACCOUNT');
  });
});

describe('recovery completion and mailbox binding', () => {
  const config = new ConfigService({ SECURITY_FACTOR_ENCRYPTION_KEY: Buffer.alloc(32, 8).toString('base64') });
  it('binds each emailed proof to its verified mailbox, revision, and request', () => {
    const digest = recoveryEmailProofDigest(config, 'request', 1, 'old@example.com');
    expect(digest).toMatch(/^RECOVERY:/);
    expect(digest).not.toContain('old@example.com');
    expect(digest).not.toBe(recoveryEmailProofDigest(config, 'request', 1, 'new@example.com'));
    expect(digest).not.toBe(recoveryEmailProofDigest(config, 'request', 2, 'old@example.com'));
    expect(digest).not.toBe(recoveryEmailProofDigest(config, 'other', 1, 'old@example.com'));
  });
  it('locks reviewer authority before the fresh check and preserves the active recovery lineage', async () => {
    const reviewer = (id: string) => ({ revision: 1, reviewerId: id, reviewerAuthVersion: 4,
      reviewer: { id, authVersion: 4, role: 'Admin', status: 'ACTIVE', mustResetPassword: false, selectedSitSuperAdminBinding: null,
        adminPermissionGrants: [{ permissionCode: ADMIN_PERMISSIONS.USERS_MFA_RECOVER }] } });
    const request = { authVersion: 1, revision: 1, status: 'APPROVED',
      expiresAt: new Date(Date.now() + 60_000), approvedUntil: new Date(Date.now() + 60_000),
      user: { role: 'User', status: 'ACTIVE', authVersion: 1, isEmailVerified: true },
      reviews: [reviewer('reviewer-one'), reviewer('reviewer-two')] };
    const find = jest.fn().mockResolvedValue(request);
    const tx = { $queryRaw: jest.fn().mockResolvedValue([]),
      securityMfaRecoveryRequest: { findFirst: find, updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      securityFactor: { updateMany: jest.fn() }, securityRecoveryCode: { deleteMany: jest.fn() },
      refreshToken: { updateMany: jest.fn() } };
    await completeMfaRecovery(tx as unknown as Prisma.TransactionClient,
      { id: 'owner', role: 'User', authVersion: 1, sid: 'session' }, 'request', 'replacement', 'parent');
    expect(tx.$queryRaw).toHaveBeenCalledTimes(2);
    expect(find.mock.invocationCallOrder[1]).toBeGreaterThan(tx.$queryRaw.mock.invocationCallOrder[1]);
    expect(tx.refreshToken.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { userId: 'owner', id: { notIn: ['session', 'parent'] } },
    }));
  });
});
