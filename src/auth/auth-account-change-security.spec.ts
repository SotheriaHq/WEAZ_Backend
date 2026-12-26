import {
  BadRequestException,
  ConflictException,
  UnauthorizedException,
} from '@nestjs/common';
import {
  LoginCodePurpose,
  PasswordCredentialStatus,
  Role,
  UserStatus,
} from '@prisma/client';
import { createHash } from 'crypto';
import { AuthService } from './auth.service';

describe('AuthService account-change security', () => {
  let service: AuthService;
  let prisma: any;
  let passwordService: { verifyPassword: jest.Mock; hashPassword: jest.Mock };
  let emailService: { send: jest.Mock; getAppName: jest.Mock };

  const sha256 = (value: string) =>
    createHash('sha256').update(value).digest('hex');

  beforeEach(() => {
    prisma = {
      user: {
        findUnique: jest.fn(),
        findFirst: jest.fn(),
        update: jest.fn(),
        updateMany: jest.fn(),
      },
      userProfile: { update: jest.fn() },
      authIdentity: { deleteMany: jest.fn() },
      refreshToken: { deleteMany: jest.fn() },
      studioHandoffCode: { deleteMany: jest.fn() },
      passwordSetupToken: { updateMany: jest.fn() },
      emailLoginCode: {
        findFirst: jest.fn(),
        updateMany: jest.fn(),
      },
      passwordResetToken: { updateMany: jest.fn() },
      securityMfaRecoveryRequest: { updateMany: jest.fn() },
      securityStepUpChallenge: { deleteMany: jest.fn() },
      securityFactor: { deleteMany: jest.fn() },
      $queryRaw: jest.fn().mockResolvedValue([]),
      $transaction: jest.fn((callback: (tx: any) => unknown) =>
        callback(prisma),
      ),
    };
    passwordService = {
      verifyPassword: jest.fn(),
      hashPassword: jest.fn().mockResolvedValue('new-hash'),
    };
    emailService = {
      send: jest.fn().mockResolvedValue({ dispatchStatus: 'SENT' }),
      getAppName: jest.fn(() => 'ARU'),
    };
    service = Object.create(AuthService.prototype) as AuthService;
    Object.assign(service, {
      prisma,
      passwordService,
      emailService,
      notifications: {
        canSendScenarioEmail: jest.fn().mockResolvedValue(true),
        create: jest.fn().mockResolvedValue({}),
      },
      logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() },
    });
  });

  describe('email change request notifies the current address (D-3)', () => {
    const account = {
      id: 'user-1',
      email: 'old@example.com',
      password: 'hash',
      passwordCredentialStatus: PasswordCredentialStatus.ENABLED,
      authVersion: 4,
      status: UserStatus.ACTIVE,
    };

    const arrange = () => {
      prisma.user.findUnique.mockResolvedValue(account);
      prisma.user.findFirst.mockResolvedValue(null);
      prisma.user.updateMany.mockResolvedValue({ count: 1 });
      passwordService.verifyPassword.mockResolvedValue(true);
    };

    it('queues the notice to the address on the account, inside the transaction that records the change', async () => {
      arrange();
      await service.requestEmailChange('user-1', 'new@example.com', 'pw');

      const notice = emailService.send.mock.calls.find(
        (call) => call[0] === 'old@example.com',
      );
      expect(notice).toBeDefined();
      const [to, subject, html, text, options, tx] = notice!;
      expect(to).toBe('old@example.com');
      expect(subject).toContain('email change requested');
      expect(options).toEqual(
        expect.objectContaining({
          recipientUserId: 'user-1',
          scenarioKey: 'auth.email_change.requested',
          priority: 'P0_SECURITY',
        }),
      );
      expect(tx).toBe(prisma);
      expect(text).toContain('Your email has not changed');
      expect(text).toContain('new@example.com');
      const confirmation = emailService.send.mock.calls.find(
        (call) => call[0] === 'new@example.com',
      )!;
      const token = decodeURIComponent(
        /token=([^\s"&<]+)/.exec(String(confirmation[3]))?.[1] ?? '',
      );
      expect(token).toMatch(/^[a-f0-9]{64}\.4$/);
      for (const body of [html, text]) {
        expect(body).not.toContain(token);
        expect(body).not.toContain(token.split('.')[0]);
        expect(body).not.toMatch(/token=/i);
      }
    });

    it('releases only expired reservations for the requested address before recording the new claim', async () => {
      arrange();
      await service.requestEmailChange('user-1', 'new@example.com', 'pw');
      expect(prisma.user.findFirst).toHaveBeenCalledWith({
        where: {id:{not:'user-1'}, OR:[{email:'new@example.com'}, {pendingEmail:'new@example.com',pendingEmailExpiresAt:{gt:expect.any(Date)}}]},
        select:{id:true},
      });
      expect(prisma.user.updateMany).toHaveBeenNthCalledWith(1, {
        where:{id:{not:'user-1'},pendingEmail:'new@example.com',OR:[{pendingEmailExpiresAt:{lte:expect.any(Date)}},{pendingEmailExpiresAt:null}]},
        data:{pendingEmail:null,pendingEmailTokenHash:null,pendingEmailExpiresAt:null},
      });
      expect(prisma.user.updateMany).toHaveBeenNthCalledWith(2, expect.objectContaining({
        data: expect.objectContaining({pendingEmail:'new@example.com'}),
      }));
    });

    it('keeps a claim acquired concurrently and sends no email on a unique conflict', async () => {
      arrange();
      prisma.user.updateMany.mockResolvedValueOnce({count:0}).mockRejectedValueOnce(Object.assign(new Error('conflict'), {code:'P2002'}));
      await expect(service.requestEmailChange('user-1','new@example.com','pw')).rejects.toBeInstanceOf(ConflictException);
      expect(emailService.send).not.toHaveBeenCalled();
    });

    it('records the change only at the account state the password was checked against', async () => {
      arrange();
      await service.requestEmailChange('user-1', 'new@example.com', 'pw');
      expect(prisma.user.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            id: 'user-1',
            email: 'old@example.com',
            authVersion: 4,
            status: UserStatus.ACTIVE,
          },
        }),
      );
    });

    it('sends nothing when the account changed in between (reset, suspension or completed change)', async () => {
      arrange();
      prisma.user.updateMany.mockResolvedValue({ count: 0 });
      await expect(
        service.requestEmailChange('user-1', 'new@example.com', 'pw'),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(emailService.send).not.toHaveBeenCalled();
    });

    it('fails the request, and sends no confirmation link, when the notice cannot be queued', async () => {
      arrange();
      emailService.send.mockRejectedValueOnce(new Error('outbox unavailable'));
      await expect(
        service.requestEmailChange('user-1', 'new@example.com', 'pw'),
      ).rejects.toThrow('outbox unavailable');
      expect(emailService.send).toHaveBeenCalledTimes(1);
      expect(emailService.send.mock.calls[0][0]).toBe('old@example.com');
    });

    it.each([
      [
        'a wrong password',
        () => passwordService.verifyPassword.mockResolvedValue(false),
        UnauthorizedException,
      ],
      [
        'an account without a password',
        () =>
          prisma.user.findUnique.mockResolvedValue({
            ...account,
            password: null,
            passwordCredentialStatus: PasswordCredentialStatus.NOT_SET,
          }),
        BadRequestException,
      ],
      [
        'an address already in use',
        () => prisma.user.findFirst.mockResolvedValue({ id: 'other' }),
        BadRequestException,
      ],
    ])('notifies nobody for %s', async (_label, breakIt, errorType) => {
      arrange();
      breakIt();
      await expect(
        service.requestEmailChange('user-1', 'new@example.com', 'pw'),
      ).rejects.toBeInstanceOf(errorType);
      expect(emailService.send).not.toHaveBeenCalled();
      expect(prisma.user.updateMany).not.toHaveBeenCalled();
    });
  });

  describe('email change is bound to the authority revision', () => {
    const account = {
      id: 'user-1',
      email: 'old@example.com',
      password: 'hash',
      passwordCredentialStatus: PasswordCredentialStatus.ENABLED,
      authVersion: 4,
      status: UserStatus.ACTIVE,
    };

    const requestLink = async () => {
      prisma.user.findUnique.mockResolvedValue(account);
      prisma.user.findFirst.mockResolvedValue(null);
      prisma.user.updateMany.mockResolvedValue({ count: 1 });
      passwordService.verifyPassword.mockResolvedValue(true);
      await service.requestEmailChange('user-1', 'new@example.com', 'pw');
      const stored = prisma.user.updateMany.mock.calls.find(([arg]) => arg.data.pendingEmail === 'new@example.com')![0].data;
      const confirmation = emailService.send.mock.calls.find(
        (call) => call[0] === 'new@example.com',
      )!;
      const text = String(confirmation[3]);
      const token = decodeURIComponent(
        /token=([^\s"&<]+)/.exec(text)?.[1] ?? '',
      );
      return { stored, token };
    };

    it('embeds the current revision in the hashed token', async () => {
      const { stored, token } = await requestLink();
      expect(token).toMatch(/^[a-f0-9]{64}\.4$/);
      expect(stored.pendingEmailTokenHash).toBe(sha256(token));
      expect(stored.pendingEmail).toBe('new@example.com');
    });

    it('refuses to start a change for an account that is not active', async () => {
      prisma.user.findUnique.mockResolvedValue({
        ...account,
        status: UserStatus.SUSPENDED,
      });
      await expect(
        service.requestEmailChange('user-1', 'new@example.com', 'pw'),
      ).rejects.toBeInstanceOf(UnauthorizedException);
      expect(prisma.user.update).not.toHaveBeenCalled();
      expect(prisma.user.updateMany).not.toHaveBeenCalled();
      expect(emailService.send).not.toHaveBeenCalled();
    });

    it('looks the link up and applies it only at the bound revision, active, unexpired', async () => {
      const token = `${'a'.repeat(64)}.4`;
      prisma.user.findUnique.mockResolvedValue(account);
      prisma.user.findFirst.mockResolvedValue({
        id: 'user-1',
        email: 'old@example.com',
        pendingEmail: 'new@example.com',
      });
      prisma.user.updateMany.mockResolvedValue({ count: 1 });

      await expect(service.confirmEmailChange(token)).resolves.toEqual({
        message: 'Email updated successfully',
      });

      const guard = {
        pendingEmailTokenHash: sha256(token),
        pendingEmailExpiresAt: { gt: expect.any(Date) },
        authVersion: 4,
        status: UserStatus.ACTIVE,
      };
      expect(prisma.user.findFirst.mock.calls[0][0].where).toEqual(guard);
      expect(prisma.user.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            id: 'user-1',
            pendingEmail: 'new@example.com',
            ...guard,
          },
          data: expect.objectContaining({
            email: 'new@example.com',
            pendingEmail: null,
            pendingEmailTokenHash: null,
            emailVerificationCode: null,
            authVersion: { increment: 1 },
          }),
        }),
      );
      expect(prisma.authIdentity.deleteMany).toHaveBeenCalledWith({
        where:{userId:'user-1',provider:'GOOGLE',OR:[
          {email:null},{email:{not:'new@example.com',mode:'insensitive'}},{emailVerified:false},
        ]},
      });
      expect(prisma.refreshToken.deleteMany).toHaveBeenCalledWith({where: {userId: 'user-1'}});
      expect(prisma.studioHandoffCode.deleteMany).toHaveBeenCalledWith({where: {userId: 'user-1'}});
      expect(prisma.emailLoginCode.updateMany).toHaveBeenCalledWith({where: {userId: 'user-1', usedAt: null}, data: {usedAt: expect.any(Date)}});
      expect(prisma.passwordSetupToken.updateMany).toHaveBeenCalledWith({where: {userId: 'user-1', usedAt: null}, data: {usedAt: expect.any(Date)}});
      expect(emailService.send).toHaveBeenCalledTimes(2);
    });

    it('keeps the current email and Google method when no usable local password remains', async () => {
      prisma.user.findFirst.mockResolvedValue({id:'user-1',email:'old@example.com',pendingEmail:'new@example.com'});
      prisma.user.findUnique.mockResolvedValue({...account,password:null,passwordCredentialStatus:PasswordCredentialStatus.NOT_SET});
      await expect(service.confirmEmailChange(`${'a'.repeat(64)}.4`)).rejects.toThrow('Invalid or expired email change link');
      expect(prisma.user.updateMany).not.toHaveBeenCalled();
      expect(prisma.authIdentity.deleteMany).not.toHaveBeenCalled();
      expect(prisma.refreshToken.deleteMany).not.toHaveBeenCalled();
      expect(emailService.send).not.toHaveBeenCalled();
    });

    it('a password reset after the request retires the link (no row at the old revision)', async () => {
      prisma.user.findFirst.mockResolvedValue(null);
      await expect(
        service.confirmEmailChange(`${'a'.repeat(64)}.4`),
      ).rejects.toThrow('Invalid or expired email change link');
      expect(prisma.user.updateMany).not.toHaveBeenCalled();
      expect(emailService.send).not.toHaveBeenCalled();
    });

    it('a reset that lands between the read and the write still wins', async () => {
      prisma.user.findUnique.mockResolvedValue(account);
      prisma.user.findFirst.mockResolvedValue({
        id: 'user-1',
        email: 'old@example.com',
        pendingEmail: 'new@example.com',
      });
      prisma.user.updateMany.mockResolvedValue({ count: 0 });
      await expect(
        service.confirmEmailChange(`${'a'.repeat(64)}.4`),
      ).rejects.toThrow('Invalid or expired email change link');
      expect(prisma.refreshToken.deleteMany).not.toHaveBeenCalled();
      expect(prisma.studioHandoffCode.deleteMany).not.toHaveBeenCalled();
      expect(emailService.send).not.toHaveBeenCalled();
    });

    it.each([
      'a'.repeat(64),
      `${'a'.repeat(64)}.`,
      `${'a'.repeat(64)}.-1`,
      `${'a'.repeat(64)}.4.4`,
      `${'A'.repeat(64)}.4`,
      `${'a'.repeat(64)}.99999999999`,
      '',
      null,
    ])(
      'refuses a malformed or revision-less token %p before any lookup',
      async (token) => {
        await expect(
          service.confirmEmailChange(token as unknown as string),
        ).rejects.toBeInstanceOf(BadRequestException);
        expect(prisma.user.findFirst).not.toHaveBeenCalled();
      },
    );

    it('reports an address taken meanwhile as a conflict, not a server error', async () => {
      prisma.user.findUnique.mockResolvedValue(account);
      prisma.user.findFirst.mockResolvedValue({
        id: 'user-1',
        email: 'old@example.com',
        pendingEmail: 'new@example.com',
      });
      prisma.user.updateMany.mockRejectedValue(
        Object.assign(new Error('unique'), { code: 'P2002' }),
      );
      await expect(
        service.confirmEmailChange(`${'a'.repeat(64)}.4`),
      ).rejects.toBeInstanceOf(ConflictException);
    });
  });

  describe('emailed codes reserve the attempt before comparing', () => {
    const phoneCode = {
      id: 'code-1',
      codeHash: 'code-hash',
      attempts: 4,
      pendingValue: '+2348000000000',
    };

    it('never compares a phone-change code whose budget another request took', async () => {
      prisma.emailLoginCode.findFirst.mockResolvedValue(phoneCode);
      prisma.emailLoginCode.updateMany.mockResolvedValue({ count: 0 });

      await expect(
        service.confirmPhoneChange('user-1', '12345678'),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(passwordService.verifyPassword).not.toHaveBeenCalled();
      expect(prisma.userProfile.update).not.toHaveBeenCalled();
    });

    it('burns a phone-change code on the wrong guess that spends the budget', async () => {
      prisma.emailLoginCode.findFirst.mockResolvedValue(phoneCode);
      prisma.emailLoginCode.updateMany.mockResolvedValue({ count: 1 });
      passwordService.verifyPassword.mockResolvedValue(false);

      await expect(
        service.confirmPhoneChange('user-1', '00000000'),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(prisma.emailLoginCode.updateMany).toHaveBeenNthCalledWith(1, {
        where: {
          id: 'code-1',
          usedAt: null,
          expiresAt: { gt: expect.any(Date) },
          attempts: { lt: 5 },
        },
        data: { attempts: { increment: 1 } },
      });
      expect(prisma.emailLoginCode.updateMany).toHaveBeenNthCalledWith(2, {
        where: { id: 'code-1', usedAt: null, attempts: { gte: 5 } },
        data: { usedAt: expect.any(Date) },
      });
      expect(prisma.userProfile.update).not.toHaveBeenCalled();
    });

    it('never compares a sign-in code whose budget is spent', async () => {
      prisma.user.findUnique.mockResolvedValue({
        id: 'user-1',
        status: UserStatus.ACTIVE,
        password: null,
        passwordCredentialStatus: PasswordCredentialStatus.NOT_SET,
        authIdentities: [{ provider: 'GOOGLE' }],
      });
      prisma.emailLoginCode.findFirst.mockResolvedValue({
        id: 'code-2',
        codeHash: 'code-hash',
        attempts: 5,
      });
      prisma.emailLoginCode.updateMany.mockResolvedValue({ count: 0 });

      await expect(
        service.confirmEmailLoginCode(
          'ada@example.com',
          '12345678',
          LoginCodePurpose.PASSWORD_SETUP,
        ),
      ).rejects.toThrow('Invalid or expired verification code');
      expect(passwordService.verifyPassword).not.toHaveBeenCalled();
    });
  });

  describe('admin first-login reset does not enumerate or act as an oracle', () => {
    const admin = (over: Record<string, unknown> = {}) => ({
      id: 'admin-1',
      role: Role.Admin,
      password: 'temp-hash',
      passwordCredentialStatus: PasswordCredentialStatus.ENABLED,
      mustResetPassword: true,
      status: UserStatus.ACTIVE,
      email: 'admin@example.com',
      username: 'admin',
      userProfile: null,
      brand: null,
      ...over,
    });
    const attempt = () =>
      service
        .completeAdminFirstLoginReset(
          'admin@example.com',
          'temporary-password',
          'A-new-long-passphrase-2026',
        )
        .then(
          () => 'resolved',
          (error: any) => `${error?.constructor?.name}:${error?.message}`,
        );

    it.each([
      ['unknown account', null],
      ['not an admin', admin({ role: Role.User })],
      ['suspended admin', admin({ status: UserStatus.SUSPENDED })],
      ['admin not in first-login state', admin({ mustResetPassword: false })],
      ['admin without a local password', admin({ password: null })],
    ])('%s: same answer, password never evaluated', async (_label, row) => {
      prisma.user.findUnique.mockResolvedValue(row);
      passwordService.verifyPassword.mockResolvedValue(true);

      await expect(attempt()).resolves.toBe(
        'UnauthorizedException:Invalid account or credentials',
      );
      expect(passwordService.verifyPassword).not.toHaveBeenCalled();
      expect(prisma.user.update).not.toHaveBeenCalled();
    });

    it('wrong temporary password: same answer', async () => {
      prisma.user.findUnique.mockResolvedValue(admin());
      passwordService.verifyPassword.mockResolvedValue(false);

      await expect(attempt()).resolves.toBe(
        'UnauthorizedException:Invalid account or credentials',
      );
      expect(prisma.user.update).not.toHaveBeenCalled();
    });

    it('first-login admin with the right temporary password completes the reset', async () => {
      prisma.user.findUnique.mockResolvedValue(admin());
      passwordService.verifyPassword
        .mockResolvedValueOnce(true) // temporary password
        .mockResolvedValueOnce(false); // new password differs
      prisma.user.update.mockResolvedValue({});

      await expect(attempt()).resolves.toBe('resolved');
      expect(prisma.refreshToken.deleteMany).toHaveBeenCalledWith({
        where: { userId: 'admin-1' },
      });
      expect(prisma.user.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'admin-1' },
          data: expect.objectContaining({
            mustResetPassword: false,
            authVersion: { increment: 1 },
          }),
        }),
      );
    });
  });
});
