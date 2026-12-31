import { ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { createHash } from 'crypto';
import { EmailPriority, PasswordResetPurpose, PasswordCredentialStatus, Role, UserStatus } from '@prisma/client';

import { AuthService } from './auth.service';
import { LoginLockoutService } from './helper/login-lockout.service';

describe('AuthService password reset hardening', () => {
  const ORIGINAL_ENV = process.env;
  const genericPasswordResetResponse = {
    message:
      'If the account is eligible, we’ll send a password reset link.',
  };

  let service: AuthService;
  let mockPrisma: any;
  let mockPasswordService: any;
  let mockTokenService: any;
  let mockEmailService: any;
  let mockNotifications: any;
  let loggerLogSpy: jest.SpyInstance;

  const activeResetUser = {
    id: 'user-1',
    role: Role.User,
    authVersion: 7,
    status: UserStatus.ACTIVE,
    password: 'old-password-hash',
    email: 'user@example.com',
    username: 'owner',
    userProfile: {
      firstName: 'Ada',
      lastName: 'Okafor',
    },
    brand: null,
  };

  const boundProof = (user: Omit<typeof activeResetUser, 'role'> & { role: Role } = activeResetUser, purpose: PasswordResetPurpose = PasswordResetPurpose.REGULAR, id = 'reset-token-1') => ({
    id, userId: user.id, purpose, issuedRole: user.role, issuedAuthVersion: user.authVersion,
    issuedEmailDigest: createHash('sha256').update(user.email).digest('hex'), user,
  });

  const createService = () => {
    mockPrisma = {
      securityMfaRecoveryRequest: { updateMany: jest.fn() },
      securityStepUpChallenge: { deleteMany: jest.fn() },
      securityFactor: { deleteMany: jest.fn() },
      $queryRaw: jest.fn().mockResolvedValue([]),
      user: {
        findUnique: jest.fn().mockResolvedValue(activeResetUser),
        findFirst: jest.fn(),
        updateMany: jest.fn(),
        update: jest.fn(),
      },
      passwordResetToken: {
        findFirst: jest.fn(),
        updateMany: jest.fn(),
        create: jest.fn(),
      },
      authIdentity: {deleteMany: jest.fn()},
      refreshToken: {
        deleteMany: jest.fn(),
      },
      studioHandoffCode: {deleteMany: jest.fn()},
      emailLoginCode: {updateMany: jest.fn()},
      passwordSetupToken: {updateMany: jest.fn()},
      $transaction: jest.fn((callback: (tx: any) => unknown) =>
        callback(mockPrisma),
      ),
    };

    mockPasswordService = {
      hashPassword: jest.fn(),
      verifyPassword: jest.fn(),
    };
    mockTokenService = {
      generateTokens: jest.fn(),
      revokeOtherRefreshTokens: jest.fn(),
    };
    mockEmailService = {
      send: jest.fn().mockResolvedValue({ dispatchStatus: 'QUEUED' }),
      getAppName: jest.fn(() => 'ARU'),
    };
    mockNotifications = {
      create: jest.fn(),
      canSendScenarioEmail: jest.fn().mockResolvedValue(true),
    };

    service = new AuthService(
      mockPrisma,
      mockPasswordService,
      mockTokenService,
      {} as any,
      {} as any,
      mockNotifications,
      mockEmailService,
      {} as any,
      new LoginLockoutService(mockPrisma),
      {} as any,
      {} as any,
    );
    loggerLogSpy = jest
      .spyOn((service as any).logger, 'log')
      .mockImplementation(() => undefined);
  };

  beforeEach(() => {
    jest.clearAllMocks();
    process.env = {
      ...ORIGINAL_ENV,
      APP_ENV: undefined,
      DEPLOY_ENV: undefined,
      NODE_ENV: 'test',
      WEB_APP_URL: 'https://web.wiez.test/',
      FRONTEND_URL: undefined,
    };
    createService();
  });

  afterEach(() => {
    loggerLogSpy.mockRestore();
  });

  afterAll(() => {
    process.env = ORIGINAL_ENV;
  });


  describe('selected seed identity uses no generic password reset', () => {
    const selected = { ...activeResetUser, role: Role.SuperAdmin, email: 'selected@example.invalid',
      mustResetPassword: true, passwordCredentialStatus: PasswordCredentialStatus.ENABLED,
      selectedSitSuperAdminBinding: { id: 'synthetic-binding' } };

    const noResetWrites = () => {
      expect(mockPrisma.passwordResetToken.updateMany).not.toHaveBeenCalled();
      expect(mockPrisma.passwordResetToken.create).not.toHaveBeenCalled();
      expect(mockPrisma.user.update).not.toHaveBeenCalled();
      expect(mockPrisma.refreshToken.deleteMany).not.toHaveBeenCalled();
      expect(mockEmailService.send).not.toHaveBeenCalled();
    };

    it('returns the identical neutral request response for a selected active SuperAdmin; no reset or mail', async () => {
      mockPrisma.user.findUnique.mockResolvedValue(selected);
      await expect(service.requestAdminPasswordReset(selected.email)).resolves.toEqual(genericPasswordResetResponse);
      expect(mockPrisma.user.findUnique.mock.calls[1][0].select.selectedSitSuperAdminBinding).toEqual({ select: { id: true } });
      expect(mockPasswordService.hashPassword).not.toHaveBeenCalled();
      noResetWrites();
    });

    it('rejects a previously valid selected admin reset proof before password checks or writes', async () => {
      mockPrisma.passwordResetToken.findFirst.mockResolvedValue(boundProof(selected, PasswordResetPurpose.ADMIN));
      await expect(service.resetAdminPassword('fixture-token', 'BetterVault93!')).rejects.toThrow('Invalid or expired reset token');
      expect(mockPasswordService.verifyPassword).not.toHaveBeenCalled();
      expect(mockPasswordService.hashPassword).not.toHaveBeenCalled();
      noResetWrites();
    });

    it('rechecks the marker under the identity lock before consuming a previously unmarked proof', async () => {
      const unmarked = { ...selected, selectedSitSuperAdminBinding: null };
      mockPrisma.passwordResetToken.findFirst.mockResolvedValue(boundProof(unmarked, PasswordResetPurpose.ADMIN));
      mockPrisma.user.findUnique.mockResolvedValue(selected);
      mockPasswordService.verifyPassword.mockResolvedValue(false);
      mockPasswordService.hashPassword.mockResolvedValue('synthetic-new-hash');
      await expect(service.resetAdminPassword('fixture-token', 'BetterVault93!')).rejects.toThrow('Invalid or expired reset token');
      expect(mockPrisma.$queryRaw).toHaveBeenCalledTimes(1);
      noResetWrites();
    });

    it('rejects generic first-login temporary password rotation for a selected principal', async () => {
      mockPrisma.user.findUnique.mockResolvedValue(selected);
      await expect(service.completeAdminFirstLoginReset(selected.email, 'FixtureTemporary_8', 'BetterVault93!'))
        .rejects.toThrow('Invalid account or credentials');
      expect(mockPasswordService.verifyPassword).not.toHaveBeenCalled();
      expect(mockPasswordService.hashPassword).not.toHaveBeenCalled();
      noResetWrites();
    });

    it('rejects a selected marker even if a malformed fixture has an ordinary User role', async () => {
      mockPrisma.passwordResetToken.findFirst.mockResolvedValue(boundProof({ ...selected, role: Role.User }));
      await expect(service.checkPasswordReset('fixture-token')).resolves.toEqual({ usable: false });
      noResetWrites();
    });
  });

  describe('checking a link before a new password is typed', () => {
    it('takes a live link and changes nothing', async () => {
      mockPrisma.passwordResetToken.findFirst.mockResolvedValue(boundProof());

      await expect(service.checkPasswordReset('raw-token')).resolves.toEqual({ usable: true });
      expect(mockPrisma.passwordResetToken.findFirst.mock.calls[0][0].where).toEqual({
        tokenHash: expect.stringMatching(/^[a-f0-9]{64}$/),
        purpose: PasswordResetPurpose.REGULAR,
        usedAt: null,
        expiresAt: { gt: expect.any(Date) },
      });
      expect(mockPrisma.passwordResetToken.updateMany).not.toHaveBeenCalled();
      expect(mockPrisma.user.update).not.toHaveBeenCalled();
    });

    it.each([
      ['is unknown, used or expired', null],
      ['was issued before the account changed', boundProof({ ...activeResetUser, authVersion: 8 })],
      ['went to an old email address', boundProof({ ...activeResetUser, email: 'new@example.com' })],
      ['belongs to an account that cannot reset', { ...boundProof(), user: { ...activeResetUser, status: UserStatus.DEACTIVATED } }],
    ])('gives the same bare no when the link %s', async (_reason, proof) => {
      const issued = boundProof();
      mockPrisma.passwordResetToken.findFirst.mockResolvedValue(proof && {
        ...proof, issuedAuthVersion: issued.issuedAuthVersion, issuedEmailDigest: issued.issuedEmailDigest,
      });
      await expect(service.checkPasswordReset('raw-token')).resolves.toEqual({ usable: false });
    });

    it('asks the database nothing for an empty link', async () => {
      await expect(service.checkPasswordReset('')).resolves.toEqual({ usable: false });
      expect(mockPrisma.passwordResetToken.findFirst).not.toHaveBeenCalled();
    });
  });

  it('returns a generic reset response and masks unknown or inactive emails in logs', async () => {
    mockPrisma.user.findUnique.mockResolvedValue(null);

    await expect(
      service.requestPasswordReset('  Missing.User@example.com  '),
    ).resolves.toEqual(genericPasswordResetResponse);

    expect(mockPrisma.user.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { email: 'missing.user@example.com' },
      }),
    );
    expect(loggerLogSpy).toHaveBeenCalledWith(
      expect.stringMatching(
        /^Password reset requested for unavailable account email_fingerprint=[a-f0-9]{12}$/,
      ),
    );
    expect(loggerLogSpy.mock.calls[0][0]).not.toContain(
      'missing.user@example.com',
    );
  });

  it('creates a reset token and sends a web reset link using WEB_APP_URL', async () => {
    mockPrisma.user.findUnique.mockResolvedValue(activeResetUser);
    mockPrisma.passwordResetToken.findFirst.mockResolvedValue(null);
    mockPrisma.passwordResetToken.updateMany.mockResolvedValue({ count: 1 });
    mockPrisma.passwordResetToken.create.mockResolvedValue({});

    await expect(
      service.requestPasswordReset('USER@example.com'),
    ).resolves.toEqual(genericPasswordResetResponse);

    expect(mockPrisma.passwordResetToken.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          userId: 'user-1',
          tokenHash: expect.stringMatching(/^[a-f0-9]{64}$/),
          expiresAt: expect.any(Date),
          purpose: PasswordResetPurpose.REGULAR,
          issuedAuthVersion: 7,
          issuedRole: Role.User,
        }),
      }),
    );
    expect(mockEmailService.send).toHaveBeenCalledWith(
      'user@example.com',
      expect.any(String),
      expect.stringContaining('https://web.wiez.test/email/reset#token='),
      expect.stringContaining('https://web.wiez.test/email/reset#token='),
      expect.objectContaining({
        recipientUserId: 'user-1',
        scenarioKey: 'auth.password_reset',
        priority: EmailPriority.P0_SECURITY,
        idempotencyKey: expect.stringMatching(
          /^auth.password_reset:user-1:[a-f0-9]{64}$/,
        ),
        payloadJson: { passwordResetExpiresAtMs: expect.any(Number) },
      }),
      mockPrisma,
    );
  });

  it('rejects an expired or unknown reset token', async () => {
    mockPrisma.passwordResetToken.findFirst.mockResolvedValue(null);

    await expect(
      service.confirmPasswordReset('expired-token', 'BetterVault93!'),
    ).rejects.toBeInstanceOf(UnauthorizedException);

    expect(mockPrisma.user.update).not.toHaveBeenCalled();
    expect(mockPrisma.refreshToken.deleteMany).not.toHaveBeenCalled();
  });

  it('prevents reset token reuse when the single-use claim fails', async () => {
    mockPrisma.passwordResetToken.findFirst.mockResolvedValue(boundProof());
    mockPasswordService.verifyPassword.mockResolvedValue(false);
    mockPasswordService.hashPassword.mockResolvedValue('new-password-hash');
    mockPrisma.passwordResetToken.updateMany.mockResolvedValue({ count: 0 });

    await expect(
      service.confirmPasswordReset('used-token', 'BetterVault93!'),
    ).rejects.toBeInstanceOf(UnauthorizedException);

    expect(mockPrisma.user.update).not.toHaveBeenCalled();
    expect(mockPrisma.refreshToken.deleteMany).not.toHaveBeenCalled();
    expect(mockEmailService.send).not.toHaveBeenCalled();
  });

  it('confirms a regular password reset, revokes sessions, increments authVersion, and sends a security alert', async () => {
    mockPrisma.passwordResetToken.findFirst.mockResolvedValue(boundProof());
    mockPasswordService.verifyPassword.mockResolvedValue(false);
    mockPasswordService.hashPassword.mockResolvedValue('new-password-hash');
    mockPrisma.passwordResetToken.updateMany.mockResolvedValue({ count: 1 });
    mockPrisma.refreshToken.deleteMany.mockResolvedValue({ count: 2 });
    mockPrisma.user.update.mockResolvedValue({});

    await expect(
      service.confirmPasswordReset('valid-token', 'BetterVault93!'),
    ).resolves.toEqual({ message: 'Password reset successful' });

    expect(mockPrisma.passwordResetToken.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: 'reset-token-1',
          usedAt: null,
          expiresAt: expect.any(Object),
        }),
        data: { usedAt: expect.any(Date) },
      }),
    );
    expect(mockPrisma.refreshToken.deleteMany).toHaveBeenCalledWith({
      where: { userId: 'user-1' },
    });
    expect(mockPrisma.user.update).toHaveBeenCalledWith({
      where: { id: 'user-1' },
      data: {
        password: 'new-password-hash',
        passwordCredentialStatus: 'ENABLED',
        authVersion: { increment: 1 },
        failedLoginAttempts: 0,
        lastFailedLoginAt: null,
        loginLockedUntil: null,
      },
    });
    expect(mockNotifications.canSendScenarioEmail).toHaveBeenCalledWith(
      'user-1',
      'auth.password.changed',
    );
    expect(mockEmailService.send).toHaveBeenCalledWith(
      'user@example.com',
      expect.stringContaining('security alert'),
      expect.stringContaining('Password Changed'),
      expect.stringContaining('password was changed'),
      expect.objectContaining({
        recipientUserId: 'user-1',
        scenarioKey: 'auth.password.changed',
        priority: EmailPriority.P0_SECURITY,
        idempotencyKey: 'auth:password-reset-confirmed:user-1:reset-token-1',
      }),
    );
  });

  it('confirms an admin password reset and sends the same password-changed security alert', async () => {
    const adminUser = { ...activeResetUser, id: 'admin-1', role: Role.Admin, email: 'admin@example.com' };
    mockPrisma.user.findUnique.mockResolvedValue(adminUser);
    mockPrisma.passwordResetToken.findFirst.mockResolvedValue(boundProof(adminUser, PasswordResetPurpose.ADMIN, 'admin-reset-token-1'));
    mockPasswordService.verifyPassword.mockResolvedValue(false);
    mockPasswordService.hashPassword.mockResolvedValue('admin-password-hash');
    mockPrisma.passwordResetToken.updateMany.mockResolvedValue({ count: 1 });
    mockPrisma.refreshToken.deleteMany.mockResolvedValue({ count: 1 });
    mockPrisma.user.update.mockResolvedValue({});

    await expect(
      service.resetAdminPassword('admin-token', 'BetterVault93!'),
    ).resolves.toEqual({ message: 'Password reset successful' });

    expect(mockPrisma.user.update).toHaveBeenCalledWith({
      where: { id: 'admin-1' },
      data: {
        password: 'admin-password-hash',
        passwordCredentialStatus: 'ENABLED',
        mustResetPassword: false,
        authVersion: { increment: 1 },
      },
    });
    expect(mockEmailService.send).toHaveBeenCalledWith(
      'admin@example.com',
      expect.stringContaining('security alert'),
      expect.any(String),
      expect.stringContaining('password was changed'),
      expect.objectContaining({
        recipientUserId: 'admin-1',
        scenarioKey: 'auth.password.changed',
        priority: EmailPriority.P0_SECURITY,
        idempotencyKey:
          'auth:admin-password-reset-confirmed:admin-1:admin-reset-token-1',
      }),
    );
  });

  it('keeps the request neutral and rolls back the staged replacement if the outbox cannot queue it', async () => {
    mockPrisma.passwordResetToken.findFirst.mockResolvedValue(null);
    mockEmailService.send.mockResolvedValue({ dispatchStatus: 'FAILED' });
    await expect(service.requestPasswordReset(activeResetUser.email)).resolves.toEqual(genericPasswordResetResponse);
    await expect(mockPrisma.$transaction.mock.results[0].value).rejects.toThrow('Could not queue password reset');
    expect(mockEmailService.send.mock.calls[0][5]).toBe(mockPrisma);
  });

  it('keeps the regular reset request neutral when the current role is administrative', async () => {
    mockPrisma.user.findUnique.mockResolvedValue({ ...activeResetUser, role: Role.Admin });
    await expect(service.requestPasswordReset(activeResetUser.email)).resolves.toEqual(genericPasswordResetResponse);
    expect(mockPrisma.passwordResetToken.create).not.toHaveBeenCalled();
    expect(mockEmailService.send).not.toHaveBeenCalled();
  });

  it('requires fresh recovery mail for older unbound links', async () => {
    mockPrisma.passwordResetToken.findFirst.mockResolvedValue({
      ...boundProof(), purpose: null, issuedAuthVersion: null,
    });
    await expect(service.confirmPasswordReset('legacy', 'BetterVault93!')).rejects.toBeInstanceOf(UnauthorizedException);
    expect(mockPrisma.passwordResetToken.updateMany).not.toHaveBeenCalled();
    expect(mockPrisma.user.update).not.toHaveBeenCalled();
  });

  it.each([
    { email: 'new@example.com' },
    { authVersion: 8 },
    { role: Role.Admin },
    { status: UserStatus.SUSPENDED, adminSuspendedReason: 'Staff decision' },
  ])('rechecks current recovery eligibility before consuming the proof: %j', async (changes) => {
    mockPrisma.passwordResetToken.findFirst.mockResolvedValue(boundProof());
    mockPrisma.user.findUnique.mockResolvedValue({ ...activeResetUser, ...changes });
    mockPasswordService.hashPassword.mockResolvedValue('new-password-hash');
    await expect(service.confirmPasswordReset('synthetic', 'BetterVault93!')).rejects.toBeInstanceOf(UnauthorizedException);
    expect(mockPrisma.passwordResetToken.updateMany).not.toHaveBeenCalled();
    expect(mockPrisma.refreshToken.deleteMany).not.toHaveBeenCalled();
    expect(mockPrisma.user.update).not.toHaveBeenCalled();
  });

  it('retires reset proofs in the same transaction as a successful email change', async () => {
    mockPrisma.user.findFirst.mockResolvedValue({
      id: activeResetUser.id, email: activeResetUser.email, pendingEmail: 'new@example.com',
    });
    mockPrisma.user.updateMany.mockResolvedValue({ count: 1 });
    mockPrisma.passwordResetToken.updateMany.mockResolvedValue({ count: 1 });

    await expect(service.confirmEmailChange('a'.repeat(64) + '.7')).resolves.toEqual({
      message: 'Email updated successfully',
    });
    expect(mockPrisma.securityMfaRecoveryRequest.updateMany).toHaveBeenCalledWith({
      where: { userId: activeResetUser.id, status: { in: ['PENDING_REVIEW', 'NEEDS_INFORMATION', 'APPROVED'] } },
      data: { status: 'EXPIRED', approvedUntil: null },
    });
    expect(mockPrisma.securityStepUpChallenge.deleteMany).toHaveBeenCalledWith({
      where: { userId: activeResetUser.id, route: 'mfa-reviewed-recovery' },
    });
    expect(mockPrisma.securityFactor.deleteMany).toHaveBeenCalledWith({
      where: { userId: activeResetUser.id, verifiedAt: null, recoveryRequestId: { not: null } },
    });
    expect(mockPrisma.$transaction).toHaveBeenCalledTimes(1);
    expect(mockPrisma.passwordResetToken.updateMany).toHaveBeenCalledWith({
      where: { userId: activeResetUser.id, usedAt: null },
      data: { usedAt: expect.any(Date) },
    });
  });

  it('does not mutate a password without the bound session and exact-action approval', async () => {
    mockPrisma.user.findUnique.mockResolvedValue(activeResetUser);
    mockPasswordService.verifyPassword
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false);
    mockPasswordService.hashPassword.mockResolvedValue('changed-password-hash');
    mockPrisma.user.update.mockResolvedValue({});

    await expect(
      service.changePasswordForAuthenticatedUser(
        'user-1',
        'CurrentPassword123!',
        'BetterVault93!',
        'refresh-session.current-secret',
      ),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    mockPasswordService.verifyPassword.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await expect(service.changePasswordForAuthenticatedUser('user-1', 'CurrentPassword123!', 'BetterVault93!',
      'refresh-session', { headers: {} } as any, { cookie: jest.fn() } as any)).rejects.toBeInstanceOf(ForbiddenException);
    expect(mockPrisma.user.update).not.toHaveBeenCalled();
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
    expect(mockTokenService.revokeOtherRefreshTokens).not.toHaveBeenCalled();
    expect(mockEmailService.send).not.toHaveBeenCalled();
  });
  describe('admin first-login proof binding', () => {
    const admin = {
      ...activeResetUser, id: 'fixture-admin', role: Role.Admin,
      email: 'admin@example.com', username: 'fixture-admin',
      password: 'fixture-temporary-hash', passwordCredentialStatus: PasswordCredentialStatus.ENABLED,
      mustResetPassword: true,
    };
    const temporary = 'FixtureTemporary_8';
    const replacement = 'BetterVault93!';

    function prepareProof() {
      mockPrisma.user.findUnique.mockResolvedValue(admin);
      mockPasswordService.verifyPassword.mockImplementation(async (_hash, value) => value === temporary);
      mockPasswordService.hashPassword.mockResolvedValue('replacement-hash');
    }

    it('locks and rechecks the current proof before revoking sessions or rotating the password', async () => {
      prepareProof();
      await expect(service.completeAdminFirstLoginReset(admin.email, temporary, replacement))
        .resolves.toEqual({ message: 'Password reset complete. You can now sign in.' });
      expect(mockPrisma.$queryRaw).toHaveBeenCalledTimes(1);
      expect(mockPrisma.user.findUnique).toHaveBeenCalledTimes(2);
      expect(mockPrisma.user.findUnique.mock.invocationCallOrder[1]).toBeGreaterThan(mockPrisma.$queryRaw.mock.invocationCallOrder[0]);
      expect(mockPrisma.user.update.mock.invocationCallOrder[0]).toBeGreaterThan(mockPrisma.user.findUnique.mock.invocationCallOrder[1]);
      expect(mockPrisma.refreshToken.deleteMany).toHaveBeenCalledWith({ where: { userId: admin.id } });
      expect(mockPrisma.user.update).toHaveBeenCalledWith({
        where: { id: admin.id }, data: {
          password: 'replacement-hash', passwordCredentialStatus: PasswordCredentialStatus.ENABLED,
          mustResetPassword: false, authVersion: { increment: 1 },
        },
      });
    });

    it.each<[string, Record<string, unknown>]>([
      ['reissued credential', { password: 'new-temporary-hash', authVersion: admin.authVersion + 1 }],
      ['already rotated', { password: 'replacement-hash', mustResetPassword: false, authVersion: admin.authVersion + 1 }],
      ['security version changed', { authVersion: admin.authVersion + 1 }],
      ['password changed', { password: 'different-hash' }],
      ['suspended', { status: UserStatus.SUSPENDED }],
      ['deactivated', { status: UserStatus.DEACTIVATED }],
      ['role changed', { role: Role.User }],
      ['promoted', { role: Role.SuperAdmin }],
      ['email changed', { email: 'changed@example.com' }],
      ['credential removed', { password: null }],
      ['credential disabled', { passwordCredentialStatus: PasswordCredentialStatus.DISABLED }],
    ])('rejects a stale proof after %s before any write', async (_name, changes) => {
      prepareProof();
      mockPrisma.user.findUnique.mockResolvedValueOnce(admin).mockResolvedValueOnce({ ...admin, ...changes });
      await expect(service.completeAdminFirstLoginReset(admin.email, temporary, replacement))
        .rejects.toThrow('Invalid account or credentials');
      expect(mockPrisma.$queryRaw).toHaveBeenCalledTimes(1);
      expect(mockPrisma.user.update).not.toHaveBeenCalled();
      expect(mockPrisma.refreshToken.deleteMany).not.toHaveBeenCalled();
    });

    it('serializes two concurrently verified temporary-password attempts so only one can rotate', async () => {
      prepareProof();
      let stored = { ...admin };
      mockPrisma.user.findUnique.mockImplementation(async () => ({ ...stored }));
      let hashed = 0;
      let releaseHashes!: () => void;
      const bothReady = new Promise<void>(resolve => { releaseHashes = resolve; });
      mockPasswordService.hashPassword.mockImplementation(async () => {
        hashed++;
        if (hashed === 2) releaseHashes();
        await bothReady;
        return 'replacement-hash';
      });
      let transactionTail = Promise.resolve();
      mockPrisma.$transaction.mockImplementation((callback: (tx: any) => Promise<unknown>) => {
        const result = transactionTail.then(() => callback(mockPrisma));
        transactionTail = result.then(() => undefined, () => undefined);
        return result;
      });
      mockPrisma.user.update.mockImplementation(async ({ data }) => {
        stored = { ...stored, password: data.password, mustResetPassword: data.mustResetPassword, authVersion: stored.authVersion + 1 };
        return stored;
      });
      const results = await Promise.allSettled([
        service.completeAdminFirstLoginReset(admin.email, temporary, replacement),
        service.completeAdminFirstLoginReset(admin.email, temporary, 'OtherVault94!'),
      ]);
      expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
      const failure = results.find(result => result.status === 'rejected') as PromiseRejectedResult;
      expect(failure.reason).toBeInstanceOf(UnauthorizedException);
      expect(mockPrisma.user.update).toHaveBeenCalledTimes(1);
      expect(mockPrisma.refreshToken.deleteMany).toHaveBeenCalledTimes(1);
      expect(stored.mustResetPassword).toBe(false);
    });
  });

});
