import {
  BadRequestException,
  ConflictException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import {
  AuthProvider,
  EmailPriority,
  LoginCodePurpose,
  NotificationType,
  PasswordCredentialStatus,
  Role,
  UserStatus,
  UserType,
} from '@prisma/client';

import { AuthService } from './auth.service';
import { classifyAdaptiveAction } from './access/adaptive-action-policy';

describe('AuthService Google auth foundation', () => {
  let service: AuthService;
  let mockPrisma: any;
  let mockPasswordService: any;
  let mockTokenService: any;
  let mockEmailVerificationHelper: any;
  let mockEmailService: any;
  let mockNotifications: any;
  let mockGoogleTokenVerifier: any;
  let mockTrustedDeviceService: any;
  let mockLegalService: any;

  const baseAuthUser = {
    id: 'user-1',
    username: 'ada',
    role: Role.User,
    type: UserType.REGULAR,
    email: 'ada@example.com',
    status: UserStatus.ACTIVE,
    passwordCredentialStatus: PasswordCredentialStatus.ENABLED,
    brand: null,
    brandMemberships: [],
    adminPermissionGrants: [],
    isEmailVerified: true,
    isActive: 'Active',
    themePreference: 'system',
    mustResetPassword: false,
    authVersion: 0,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    userProfile: {
      firstName: 'Ada',
      lastName: 'Okafor',
      profileImage: null,
      profileImageFile: null,
      bannerImage: null,
      bannerImageFile: null,
      phoneNumber: null,
      address: null,
    },
  };

  const googleIdentity = {
    providerSubject: 'google-sub-123',
    email: 'ada@example.com',
    emailVerified: true,
    name: 'Ada Okafor',
    givenName: 'Ada',
    familyName: 'Okafor',
    picture: null,
    audience: 'web-client-id',
  };

  const createService = () => {
    mockPrisma = {
      $queryRaw: jest.fn().mockResolvedValue([]),
      user: {
        findUnique: jest.fn(),
        findUniqueOrThrow: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
      },
      authIdentity: {
        findUnique: jest.fn(),
        create: jest.fn(),
        createMany: jest.fn().mockResolvedValue({ count: 1 }),
        update: jest.fn(),
      },
      emailLoginCode: {
        findFirst: jest.fn(),
        update: jest.fn(),
        updateMany: jest.fn(),
        create: jest.fn(),
        count: jest.fn().mockResolvedValue(0),
      },
      passwordSetupToken: {
        findFirst: jest.fn(),
        updateMany: jest.fn(),
        create: jest.fn(),
      },
      refreshToken: {
        deleteMany: jest.fn(),
      },
      brandMember: {
        create: jest.fn(),
      },
      $transaction: jest.fn((callback: (tx: any) => unknown) =>
        callback(mockPrisma),
      ),
    };
    mockPasswordService = {
      hashPassword: jest.fn(),
      verifyPassword: jest.fn(),
    };
    mockTokenService = {
      generateTokens: jest.fn().mockResolvedValue({
        accessToken: 'access-token',
        refreshToken: 'refresh-token',
      }),
      revokeOtherRefreshTokens: jest.fn(),
    };
    mockEmailVerificationHelper = {
      issueVerificationToken: jest.fn(() => ({
        token: 'verify-token',
        stored: 'verify-token-digest',
        expiresAt: new Date(),
      })),
      generateVerificationLink: jest.fn(() => 'https://§WIEZ_ME§/verify-email?token=verify-token'),
    };
    mockEmailService = {
      send: jest.fn().mockResolvedValue({ dispatchStatus: 'QUEUED' }),
      getAppName: jest.fn(() => 'ARU'),
    };
    mockNotifications = {
      create: jest.fn().mockResolvedValue({}),
      canSendScenarioEmail: jest.fn().mockResolvedValue(true),
    };
    mockGoogleTokenVerifier = {
      verifyIdToken: jest.fn().mockResolvedValue(googleIdentity),
    };
    mockTrustedDeviceService = {
      listDevices: jest.fn(),
      revokeDevice: jest.fn(),
      recordLoginDevice: jest.fn().mockResolvedValue({ isNewDevice: false }),
    };
    mockLegalService = {
      getRequiredSignupDocuments: jest.fn(() => [
        'TERMS_OF_SERVICE',
        'PRIVACY_POLICY',
      ]),
      assertRequiredCurrentAcceptances: jest.fn(),
      recordAcceptedDocuments: jest.fn().mockResolvedValue(undefined),
    };

    service = new AuthService(
      mockPrisma,
      mockPasswordService,
      mockTokenService,
      {
        generateUniqueUsername: jest.fn().mockResolvedValue('ada-okafor'),
        generateUsernameFromBrand: jest.fn().mockResolvedValue('ada-brand'),
        generateIndustriNumber: jest.fn().mockResolvedValue('IND-001'),
      } as any,
      mockEmailVerificationHelper,
      mockNotifications,
      mockEmailService,
      mockTrustedDeviceService,
      {
        isEnabled: jest.fn(() => true),
        isAutoLockoutSuspension: jest.fn(() => false),
        assertLoginAllowed: jest.fn(),
        registerSuccessfulLogin: jest.fn().mockResolvedValue(undefined),
        getPasswordResetClearData: jest.fn(() => ({
          failedLoginAttempts: 0,
          lastFailedLoginAt: null,
          loginLockedUntil: null,
        })),
      } as any,
      mockGoogleTokenVerifier,
      mockLegalService,
    );
  };

  beforeEach(() => {
    jest.clearAllMocks();
    createService();
  });

  it('retries a generated username collision before Google signup queues a single verification', async () => {
    mockPrisma.authIdentity.findUnique.mockResolvedValue(null);
    mockPrisma.user.findUnique.mockResolvedValue(null);
    mockPrisma.user.create
      .mockRejectedValueOnce({ code: 'P2002', meta: { target: ['username'] } })
      .mockResolvedValueOnce({ ...baseAuthUser, isEmailVerified: false });
    await expect(service.googleAuth(
      { idToken: 'id-token', intent: 'SIGNUP', type: UserType.REGULAR, legalAcceptances: [] },
      { headers: {}, get: jest.fn(), protocol: 'https' } as any, {} as any,
    )).resolves.toMatchObject({ verificationEmail: { status: 'QUEUED' } });
    expect(mockPrisma.user.create).toHaveBeenCalledTimes(2);
    expect(mockEmailService.send).toHaveBeenCalledTimes(1);
    expect(mockTokenService.generateTokens).toHaveBeenCalledTimes(1);
  });

  it('creates a Google-only user with AuthIdentity and no local password', async () => {
    mockPrisma.authIdentity.findUnique.mockResolvedValue(null);
    mockPrisma.user.findUnique.mockResolvedValue(null);
    mockPrisma.user.create.mockResolvedValue({
      ...baseAuthUser,
      passwordCredentialStatus: PasswordCredentialStatus.NOT_SET,
      isEmailVerified: false,
    });

    await expect(
      service.googleAuth(
        {
          idToken: 'id-token',
          intent: 'SIGNUP',
          type: UserType.REGULAR,
          legalAcceptances: [],
        },
        { headers: {}, get: jest.fn(), protocol: 'https' } as any,
        {} as any,
      ),
    ).resolves.toEqual(
      expect.objectContaining({
        accessToken: 'access-token',
        refreshToken: 'refresh-token',
        message: expect.stringContaining('Verification email queued'),
        verificationEmail: expect.objectContaining({ status: 'QUEUED' }),
      }),
    );

    expect(mockPrisma.user.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          email: 'ada@example.com',
          password: null,
          passwordCredentialStatus: PasswordCredentialStatus.NOT_SET,
          isEmailVerified: false,
          emailVerificationCode: 'verify-token-digest',
          authIdentities: {
            create: expect.objectContaining({
              provider: AuthProvider.GOOGLE,
              providerSubject: 'google-sub-123',
              emailVerified: true,
            }),
          },
        }),
      }),
    );
    expect(mockEmailService.send).toHaveBeenCalledWith(
      'ada@example.com',
      expect.any(String),
      expect.any(String),
      expect.any(String),
      expect.objectContaining({
        scenarioKey: 'auth.email_verification',
        priority: EmailPriority.P1_TRANSACTIONAL,
      }),
      mockPrisma,
    );
    expect(mockNotifications.create).toHaveBeenCalledWith(
      'user-1',
      NotificationType.SIGNUP,
      expect.objectContaining({
        payload: expect.objectContaining({
          action: 'SIGNUP',
          method: 'GOOGLE',
          targetUrl: '/profile',
        }),
      }),
    );
    expect(mockNotifications.create).toHaveBeenCalledWith(
      'user-1',
      NotificationType.SIGNUP,
      expect.objectContaining({
        payload: expect.objectContaining({ action: 'VERIFY_EMAIL', targetUrl: '/verify-email' }),
        suppressEmail: true,
      }),
    );
    expect(mockTokenService.generateTokens).toHaveBeenCalled();
  });

  it.each([true, false])(
    'does not bind a new Google identity or issue tokens solely from matching email (verified=%s)',
    async (isEmailVerified) => {
      mockPrisma.authIdentity.findUnique.mockResolvedValue(null);
      mockPrisma.user.findUnique.mockResolvedValue({ ...baseAuthUser, isEmailVerified });

      await expect(service.googleAuth({ idToken: 'id-token' }, {} as any, {} as any))
        .rejects.toMatchObject({ status: 409, response: { code: 'GOOGLE_LINK_REQUIRED' } });

      expect(mockPrisma.user.findUnique).not.toHaveBeenCalled();
      expect(mockPrisma.authIdentity.create).not.toHaveBeenCalled();
      expect(mockPrisma.user.update).not.toHaveBeenCalled();
      expect(mockPrisma.refreshToken.deleteMany).not.toHaveBeenCalled();
      expect(mockTokenService.generateTokens).not.toHaveBeenCalled();
    },
  );

  it('returns a created account with sign-in guidance when signup cannot start a session', async () => {
    mockPrisma.authIdentity.findUnique.mockResolvedValue(null);
    mockPrisma.user.findUnique.mockResolvedValue(null);
    mockPrisma.user.create.mockResolvedValue({ ...baseAuthUser, isEmailVerified: false });
    mockTokenService.generateTokens.mockRejectedValueOnce(new Error('session unavailable'));
    const result = await service.googleAuth(
      { idToken: 'id-token', intent: 'SIGNUP', type: UserType.REGULAR, legalAcceptances: [] },
      { headers: { accept: 'application/json, application/vnd.aru.signup-outcome-v1+json;q=0.9' }, get: jest.fn(), protocol: 'https' } as any, {} as any,
    );
    expect(result).toMatchObject({
      sessionStatus: 'SIGN_IN_REQUIRED', verificationEmail: { status: 'QUEUED' },
    });
    expect(result).not.toHaveProperty('accessToken');
  });

  it('keeps legacy signup clients out of a successful response without a session', async () => {
    mockPrisma.authIdentity.findUnique.mockResolvedValue(null);
    mockPrisma.user.findUnique.mockResolvedValue(null);
    mockPrisma.user.create.mockResolvedValue({ ...baseAuthUser, isEmailVerified: false });
    mockTokenService.generateTokens.mockRejectedValueOnce(new Error('session unavailable'));
    await expect(service.googleAuth(
      { idToken: 'id-token', intent: 'SIGNUP', type: UserType.REGULAR, legalAcceptances: [] },
      { headers: { accept: 'application/json' }, get: jest.fn(), protocol: 'https' } as any, {} as any,
    )).rejects.toThrow('Your account was created. Please sign in to continue.');
    expect(mockEmailService.send).toHaveBeenCalled();
  });

  it('keeps an already linked subject able to sign in', async () => {
    mockPrisma.authIdentity.findUnique.mockResolvedValue({
      id: 'identity-1',
      email: baseAuthUser.email,
      emailVerified: true,
      user: baseAuthUser,
    });
    await expect(service.googleAuth({ idToken: 'id-token' }, { headers: {} } as any, {} as any))
      .resolves.toMatchObject({ user: { id: baseAuthUser.id }, accessToken: 'access-token' });
    expect(mockPrisma.authIdentity.create).not.toHaveBeenCalled();
  });

  it('keeps explicit Google linking in the existing exact-action step-up policy', () => {
    expect(classifyAdaptiveAction('POST', '/auth/google/link')).toEqual({
      sensitivity: 'CRITICAL_CHANGE',
      action: 'account.security.change',
      scope: 'SELF',
    });
  });

  it('only attaches a Google identity to an active, verified account with current authentication', async () => {
    mockPrisma.user.findUnique.mockResolvedValue(baseAuthUser);
    mockPrisma.authIdentity.findUnique.mockResolvedValue({ userId: baseAuthUser.id });

    await expect(service.linkGoogle(baseAuthUser.id, baseAuthUser.authVersion, 'id-token'))
      .resolves.toEqual({ message: 'Google sign-in linked.' });
    expect(mockPrisma.authIdentity.createMany).toHaveBeenCalledWith(expect.objectContaining({
      data: [expect.objectContaining({ userId: baseAuthUser.id, providerSubject: googleIdentity.providerSubject })],
    }));
  });

  it('does not link Google through a stale authenticated version or an unverified account', async () => {
    mockPrisma.user.findUnique
      .mockResolvedValueOnce({ ...baseAuthUser, authVersion: 2 })
      .mockResolvedValueOnce({ ...baseAuthUser, isEmailVerified: false });
    await expect(service.linkGoogle(baseAuthUser.id, baseAuthUser.authVersion, 'id-token'))
      .rejects.toBeInstanceOf(UnauthorizedException);
    await expect(service.linkGoogle(baseAuthUser.id, baseAuthUser.authVersion, 'id-token'))
      .rejects.toBeInstanceOf(BadRequestException);
    expect(mockPrisma.authIdentity.createMany).not.toHaveBeenCalled();
  });

  it('blocks a Google SIGNUP when the email already has a linked Google account', async () => {
    mockPrisma.authIdentity.findUnique.mockResolvedValue({
      id: 'identity-1',
      email: 'ada@example.com',
      emailVerified: true,
      user: baseAuthUser,
    });

    await expect(
      service.googleAuth(
        {
          idToken: 'id-token',
          intent: 'SIGNUP',
          type: UserType.REGULAR,
          legalAcceptances: [],
        },
        { headers: {}, get: jest.fn(), protocol: 'https' } as any,
        {} as any,
      ),
    ).rejects.toBeInstanceOf(ConflictException);

    expect(mockPrisma.user.create).not.toHaveBeenCalled();
    expect(mockTokenService.generateTokens).not.toHaveBeenCalled();
  });

  it('blocks a Google SIGNUP when the email already has a password account (no silent link/login)', async () => {
    mockPrisma.authIdentity.findUnique.mockResolvedValue(null);
    mockPrisma.user.findUnique.mockResolvedValue(baseAuthUser);

    await expect(
      service.googleAuth(
        {
          idToken: 'id-token',
          intent: 'SIGNUP',
          type: UserType.REGULAR,
          legalAcceptances: [],
        },
        { headers: {}, get: jest.fn(), protocol: 'https' } as any,
        {} as any,
      ),
    ).rejects.toBeInstanceOf(ConflictException);

    expect(mockPrisma.authIdentity.create).not.toHaveBeenCalled();
    expect(mockPrisma.user.create).not.toHaveBeenCalled();
    expect(mockTokenService.generateTokens).not.toHaveBeenCalled();
  });

  it('keeps an already linked but suspended account from signing in', async () => {
    mockPrisma.authIdentity.findUnique.mockResolvedValue({
      id: 'identity-1',
      email: baseAuthUser.email,
      emailVerified: true,
      user: { ...baseAuthUser, status: UserStatus.SUSPENDED },
    });

    await expect(
      service.googleAuth({ idToken: 'id-token' }, {} as any, {} as any),
    ).rejects.toBeInstanceOf(UnauthorizedException);

    expect(mockPrisma.authIdentity.create).not.toHaveBeenCalled();
    expect(mockPrisma.user.create).not.toHaveBeenCalled();
    expect(mockTokenService.generateTokens).not.toHaveBeenCalled();
  });

  it('rejects invalid Google ID tokens before account lookup', async () => {
    mockGoogleTokenVerifier.verifyIdToken.mockRejectedValue(
      new BadRequestException('Invalid Google ID token'),
    );

    await expect(
      service.googleAuth({ idToken: 'bad-token' }, {} as any, {} as any),
    ).rejects.toBeInstanceOf(BadRequestException);

    expect(mockPrisma.authIdentity.findUnique).not.toHaveBeenCalled();
    expect(mockPrisma.user.findUnique).not.toHaveBeenCalled();
  });

  it('returns one login-options answer for every address without reading any account (C04-03)', async () => {
    mockPrisma.user.findUnique.mockResolvedValue({
      id: 'user-1',
      status: UserStatus.ACTIVE,
      password: null,
      passwordCredentialStatus: PasswordCredentialStatus.NOT_SET,
      authIdentities: [{ provider: AuthProvider.GOOGLE }],
    });
    const uniform = {
      requestId: expect.any(String),
      methods: {
        password: true,
        google: true,
        passwordSetupAvailable: false,
      },
      message: 'Continue with an available sign-in method.',
    };

    // Public preflight must be indistinguishable for eligible, inactive,
    // unknown, password-created and Google-only accounts. These are synthetic
    // address classes; no account can be read before ownership is proved.
    const addresses = [
      'ADA@example.com',
      'nobody@example.test',
      'inactive@example.test',
      'password-created@example.test',
      'google-only@example.test',
    ];
    const actual = await Promise.all(addresses.map(address => service.getLoginOptions(address)));
    for (const answer of actual) expect(answer).toEqual(uniform);
    expect(new Set(actual.map(answer => answer.requestId)).size).toBe(addresses.length);
    expect(mockPrisma.user.findUnique).not.toHaveBeenCalled();
    expect(mockPrisma.authIdentity.findUnique).not.toHaveBeenCalled();
    expect(mockEmailService.send).not.toHaveBeenCalled();
    expect(mockTokenService.generateTokens).not.toHaveBeenCalled();
  });

  it('stores email login codes hashed and returns a generic response', async () => {
    mockPrisma.user.findUnique.mockResolvedValue({
      id: 'user-1',
      email: 'ada@example.com',
      status: UserStatus.ACTIVE,
      password: null,
      passwordCredentialStatus: PasswordCredentialStatus.NOT_SET,
      authIdentities: [{ provider: AuthProvider.GOOGLE }],
    });
    mockPasswordService.hashPassword.mockResolvedValue('hashed-code');
    mockEmailService.send.mockResolvedValue({ dispatchStatus: 'QUEUED' });

    await expect(
      service.requestEmailLoginCode('ada@example.com'),
    ).resolves.toEqual({
      message:
        'If this account can set up a password, a verification code has been sent.',
    });

    expect(mockPrisma.emailLoginCode.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          userId: 'user-1',
          codeHash: 'hashed-code',
        }),
      }),
    );
    expect(
      mockPrisma.emailLoginCode.create.mock.calls[0][0].data.codeHash,
    ).not.toEqual(expect.stringMatching(/^\d{8}$/));
    expect(mockEmailService.send).toHaveBeenCalledWith(
      'ada@example.com',
      expect.any(String),
      expect.any(String),
      expect.any(String),
      expect.objectContaining({
        recipientUserId: 'user-1',
        scenarioKey: 'auth.email_login_code.password_setup',
        priority: EmailPriority.P0_SECURITY,
      }),
      mockPrisma,
    );
  });

  it('stops issuing codes to one account at the per-account budget, with the same response', async () => {
    mockPrisma.user.findUnique.mockResolvedValue({
      id: 'user-1',
      email: 'ada@example.com',
      status: UserStatus.ACTIVE,
      password: null,
      passwordCredentialStatus: PasswordCredentialStatus.NOT_SET,
      authIdentities: [{ provider: AuthProvider.GOOGLE }],
    });
    mockPasswordService.hashPassword.mockResolvedValue('hashed-code');
    mockPrisma.emailLoginCode.count.mockResolvedValue(3);

    await expect(
      service.requestEmailLoginCode('ada@example.com'),
    ).resolves.toEqual({
      message:
        'If this account can set up a password, a verification code has been sent.',
    });

    expect(mockPrisma.$queryRaw).toHaveBeenCalled();
    expect(mockPrisma.emailLoginCode.count).toHaveBeenCalledWith({
      where: expect.objectContaining({
        userId: 'user-1',
        createdAt: { gt: expect.any(Date) },
      }),
    });
    expect(mockPrisma.emailLoginCode.create).not.toHaveBeenCalled();
    expect(mockPrisma.emailLoginCode.updateMany).not.toHaveBeenCalled();
    expect(mockEmailService.send).not.toHaveBeenCalled();
  });

  it('issues and emails a direct sign-in code to a password-only account', async () => {
    mockPrisma.user.findUnique.mockResolvedValue({
      id: 'user-1',
      email: 'ada@example.com',
      authVersion: 0,
      status: UserStatus.ACTIVE,
      password: 'password-hash',
      passwordCredentialStatus: PasswordCredentialStatus.ENABLED,
      authIdentities: [],
    });
    mockPasswordService.hashPassword.mockResolvedValue('hashed-code');
    mockEmailService.send.mockResolvedValue({ dispatchStatus: 'QUEUED' });
    mockNotifications.canSendScenarioEmail.mockResolvedValue(false);

    await expect(
      service.requestEmailLoginCode(
        'ada@example.com',
        LoginCodePurpose.DIRECT_LOGIN,
      ),
    ).resolves.toEqual({
      message: 'If this account exists, a sign-in code has been sent.',
    });

    expect(mockPrisma.emailLoginCode.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          userId: 'user-1',
          purpose: LoginCodePurpose.DIRECT_LOGIN,
        }),
      }),
    );
    expect(mockEmailService.send).toHaveBeenCalledWith(
      'ada@example.com',
      expect.any(String),
      expect.any(String),
      expect.any(String),
      expect.objectContaining({
        recipientUserId: 'user-1',
        scenarioKey: 'auth.email_login_code.direct_login',
        priority: EmailPriority.P0_SECURITY,
      }),
      mockPrisma,
    );
  });

  it('does not claim a direct sign-in code was sent when the email cannot be queued', async () => {
    mockPrisma.user.findUnique.mockResolvedValue({
      id: 'user-1',
      email: 'ada@example.com',
      authVersion: 0,
      status: UserStatus.ACTIVE,
      password: 'password-hash',
      passwordCredentialStatus: PasswordCredentialStatus.ENABLED,
      authIdentities: [],
    });
    mockPasswordService.hashPassword.mockResolvedValue('hashed-code');
    mockPrisma.emailLoginCode.updateMany.mockResolvedValue({ count: 1 });
    mockEmailService.send.mockResolvedValue({
      outboxId: null,
      dispatchStatus: 'FAILED',
      providerMessageId: null,
      errorMessage: 'database unavailable',
    });

    await expect(
      service.requestEmailLoginCode(
        'ada@example.com',
        LoginCodePurpose.DIRECT_LOGIN,
      ),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);

    expect(mockEmailService.send.mock.calls[0][5]).toBe(mockPrisma);
    await expect(mockPrisma.$transaction.mock.results[0].value).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('keeps the generic direct sign-in reply for an unknown email without sending', async () => {
    mockPrisma.user.findUnique.mockResolvedValue(null);

    await expect(
      service.requestEmailLoginCode(
        'nobody@example.com',
        LoginCodePurpose.DIRECT_LOGIN,
      ),
    ).resolves.toEqual({
      message: 'If this account exists, a sign-in code has been sent.',
    });
    expect(mockPrisma.emailLoginCode.create).not.toHaveBeenCalled();
    expect(mockEmailService.send).not.toHaveBeenCalled();
  });

  it('signs a password-only account in with a valid direct sign-in code', async () => {
    mockPrisma.user.findUnique.mockResolvedValue({ ...baseAuthUser, authIdentities: [] });
    mockPrisma.emailLoginCode.findFirst.mockResolvedValue({
      id: 'code-1',
      codeHash: 'hashed-code',
      attempts: 0,
    });
    mockPasswordService.verifyPassword.mockResolvedValue(true);
    mockPrisma.emailLoginCode.updateMany.mockResolvedValue({ count: 1 });

    const result: any = await service.confirmEmailLoginCode(
      'ada@example.com',
      '12345678',
      LoginCodePurpose.DIRECT_LOGIN,
      { headers: {}, socket: {} } as any,
      {} as any,
    );

    expect(mockPasswordService.verifyPassword).toHaveBeenCalledWith('hashed-code', JSON.stringify(['aru-direct-email-login-v1', 'user-1', 'ada@example.com', 0, '12345678']));
    expect(mockTokenService.generateTokens).toHaveBeenCalledWith(expect.objectContaining({ id: 'user-1' }), expect.anything(), expect.anything(), 'ada@example.com');
    expect(result.accessToken).toBeDefined();
    expect(mockPrisma.passwordSetupToken.create).not.toHaveBeenCalled();
  });

  it.each([
    ['changed auth state', { authVersion: 1 }, /Invalid or expired/],
    ['changed email', { email: 'other@example.com' }, /Invalid or expired/],
    ['admin password reset', { role: Role.Admin, mustResetPassword: true }, /Password reset required/],
  ])('does not start a direct sign-in session after %s', async (_label, changes, expected) => {
    mockPrisma.user.findUnique
      .mockResolvedValueOnce({ ...baseAuthUser })
      .mockResolvedValueOnce({ ...baseAuthUser, ...changes });
    mockPrisma.emailLoginCode.findFirst.mockResolvedValue({ id: 'code-1', codeHash: 'hashed-code', attempts: 0 });
    mockPrisma.emailLoginCode.updateMany.mockResolvedValue({ count: 1 });
    mockPasswordService.verifyPassword.mockResolvedValue(true);
    await expect(service.confirmEmailLoginCode('ada@example.com', '12345678', LoginCodePurpose.DIRECT_LOGIN, {} as any, {} as any)).rejects.toThrow(expected);
    expect(mockTokenService.generateTokens).not.toHaveBeenCalled();
  });

  it('confirms an email code, marks it used, and returns a setup token without logging in', async () => {
    mockPrisma.user.findUnique.mockResolvedValue({
      id: 'user-1',
      status: UserStatus.ACTIVE,
      password: null,
      passwordCredentialStatus: PasswordCredentialStatus.NOT_SET,
      authIdentities: [{ provider: AuthProvider.GOOGLE }],
    });
    mockPrisma.emailLoginCode.findFirst.mockResolvedValue({
      id: 'code-1',
      codeHash: 'hashed-code',
      attempts: 0,
    });
    mockPasswordService.verifyPassword.mockResolvedValue(true);
    mockPrisma.emailLoginCode.updateMany.mockResolvedValue({ count: 1 });

    const result = await service.confirmEmailLoginCode(
      'ada@example.com',
      '12345678',
    );

    expect(result.passwordSetupToken).toEqual(
      expect.stringMatching(/^[a-f0-9]{64}$/),
    );
    expect(mockPrisma.passwordSetupToken.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          userId: 'user-1',
          tokenHash: expect.stringMatching(/^[a-f0-9]{64}$/),
        }),
      }),
    );
    expect(mockTokenService.generateTokens).not.toHaveBeenCalled();
  });

  it('sets the first local password without issuing a login session', async () => {
    mockPrisma.passwordSetupToken.findFirst.mockResolvedValue({
      id: 'setup-1',
      userId: 'user-1',
      user: {
        ...baseAuthUser,
        password: null,
        passwordCredentialStatus: PasswordCredentialStatus.NOT_SET,
        authIdentities: [{ provider: AuthProvider.GOOGLE }],
      },
    });
    mockPasswordService.hashPassword.mockResolvedValue('new-password-hash');
    mockPrisma.passwordSetupToken.updateMany.mockResolvedValue({ count: 1 });
    mockPrisma.refreshToken.deleteMany.mockResolvedValue({ count: 1 });
    mockPrisma.user.update.mockResolvedValue({});

    await expect(
      service.setupPassword('raw-setup-token', 'BetterPassword123!'),
    ).resolves.toEqual({
      message: 'Password set successfully. Sign in with your new password.',
    });

    expect(mockPrisma.user.update).toHaveBeenCalledWith({
      where: { id: 'user-1' },
      data: {
        password: 'new-password-hash',
        passwordCredentialStatus: PasswordCredentialStatus.ENABLED,
        mustResetPassword: false,
        authVersion: { increment: 1 },
      },
    });
    expect(mockPrisma.refreshToken.deleteMany).toHaveBeenCalledWith({
      where: { userId: 'user-1' },
    });
    expect(mockTokenService.generateTokens).not.toHaveBeenCalled();
  });
});
