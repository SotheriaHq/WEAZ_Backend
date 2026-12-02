import {
  BadRequestException,
  ConflictException,
  UnauthorizedException,
} from '@nestjs/common';
import {
  AuthProvider,
  EmailPriority,
  NotificationType,
  PasswordCredentialStatus,
  Role,
  UserStatus,
  UserType,
} from '@prisma/client';

import { AuthService } from './auth.service';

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
        create: jest.fn(),
        update: jest.fn(),
      },
      authIdentity: {
        findUnique: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
      },
      emailLoginCode: {
        findFirst: jest.fn(),
        update: jest.fn(),
        updateMany: jest.fn(),
        create: jest.fn(),
        // Codes issued to the account inside the issuance window.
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
      send: jest.fn().mockResolvedValue({ dispatchStatus: 'SENT' }),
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
        message: expect.stringContaining('Verification email sent'),
        verificationEmail: expect.objectContaining({ status: 'SENT' }),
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
    // Unverified email -> a separate "verify your email" push/in-app item. The
    // verification email was already sent above, so this one must not email.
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

  it('links Google to an existing active password user by verified matching email', async () => {
    mockPrisma.authIdentity.findUnique.mockResolvedValue(null);
    mockPrisma.user.findUnique.mockResolvedValue(baseAuthUser);

    await service.googleAuth({ idToken: 'id-token' }, {} as any, {} as any);

    expect(mockPrisma.authIdentity.create).toHaveBeenCalledWith({
      data: {
        userId: 'user-1',
        provider: AuthProvider.GOOGLE,
        providerSubject: 'google-sub-123',
        email: 'ada@example.com',
        emailVerified: true,
      },
    });
    expect(mockPrisma.user.create).not.toHaveBeenCalled();
    // A verified owner keeps their password and sessions.
    expect(mockPrisma.user.update).not.toHaveBeenCalled();
    expect(mockPrisma.refreshToken.deleteMany).not.toHaveBeenCalled();
  });

  it('strips an unproven password and its sessions when Google proves the email owner', async () => {
    // Someone signed up with this email and a password but never confirmed
    // it. The real owner now arrives through Google.
    const squatted = {
      ...baseAuthUser,
      isEmailVerified: false,
      passwordCredentialStatus: PasswordCredentialStatus.ENABLED,
      authVersion: 3,
    };
    const cleaned = {
      ...squatted,
      passwordCredentialStatus: PasswordCredentialStatus.NOT_SET,
      authVersion: 4,
    };
    mockPrisma.authIdentity.findUnique.mockResolvedValue(null);
    mockPrisma.user.findUnique.mockResolvedValue(squatted);
    mockPrisma.user.update.mockResolvedValue(cleaned);
    mockPrisma.refreshToken.deleteMany.mockResolvedValue({ count: 2 });

    await service.googleAuth({ idToken: 'id-token' }, {} as any, {} as any);

    expect(mockPrisma.authIdentity.create).toHaveBeenCalled();
    expect(mockPrisma.refreshToken.deleteMany).toHaveBeenCalledWith({
      where: { userId: 'user-1' },
    });
    expect(mockPrisma.user.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'user-1' },
        data: expect.objectContaining({
          password: null,
          passwordCredentialStatus: PasswordCredentialStatus.NOT_SET,
          authVersion: { increment: 1 },
        }),
      }),
    );
    // The new session is minted for the cleaned account, so it carries the
    // bumped authVersion rather than one the bump just invalidated.
    expect(mockTokenService.generateTokens).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'user-1', authVersion: 4 }),
      expect.anything(),
      expect.anything(),
    );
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

  it('does not duplicate or bypass suspended matching accounts', async () => {
    mockPrisma.authIdentity.findUnique.mockResolvedValue(null);
    mockPrisma.user.findUnique.mockResolvedValue({
      ...baseAuthUser,
      status: UserStatus.SUSPENDED,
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
    // A Google-only account used to get its real methods here and an unknown
    // address got none: one request revealed whether an address had an account.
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

    await expect(service.getLoginOptions('ADA@example.com')).resolves.toEqual(
      uniform,
    );
    await expect(
      service.getLoginOptions('nobody@example.com'),
    ).resolves.toEqual(uniform);
    expect(mockPrisma.user.findUnique).not.toHaveBeenCalled();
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

    // Issuers are serialised on the account row, so the count is exact.
    expect(mockPrisma.$queryRaw).toHaveBeenCalled();
    expect(mockPrisma.emailLoginCode.count).toHaveBeenCalledWith({
      where: expect.objectContaining({
        userId: 'user-1',
        createdAt: { gt: expect.any(Date) },
      }),
    });
    // No new code (so no fresh attempt budget), the live one is not revoked,
    // and no mail is sent.
    expect(mockPrisma.emailLoginCode.create).not.toHaveBeenCalled();
    expect(mockPrisma.emailLoginCode.updateMany).not.toHaveBeenCalled();
    expect(mockEmailService.send).not.toHaveBeenCalled();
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
