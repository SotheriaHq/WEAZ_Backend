import { Test, TestingModule } from '@nestjs/testing';
import {
  BadRequestException,
  ForbiddenException,
  UnauthorizedException,
} from '@nestjs/common';
import {
  BrandMemberRole,
  BrandMemberStatus,
  PasswordCredentialStatus,
  Role,
  UserStatus,
  UserType,
} from '@prisma/client';

import { AuthService } from './auth.service';
import { PrismaService } from 'src/prisma/prisma.service';
import { PasswordService } from './helper/password.service';
import { TokenService } from './helper/general.helper';
import { UserHelperService } from './helper/user-helper.service';
import { EmailVerificationHelperService } from './helper/email-verification-helper.service';
import { NotificationsService } from 'src/notifications/notifications.service';
import { EmailService } from 'src/email/email.service';
import { TrustedDeviceService } from './helper/trusted-device.service';
import { LoginLockoutService } from './helper/login-lockout.service';
import { toAuthUserResponse } from './helper/prisma-select.helper';
import { GoogleTokenVerifierService } from './helper/google-token-verifier.service';
import { LegalService } from 'src/legal/legal.service';

describe('AuthService', () => {
  let service: AuthService;

  const mockPasswordService = {
    hashPassword: jest.fn(),
    verifyPassword: jest.fn(),
    needsRehash: jest.fn(() => false),
  };

  const mockTokenService = {
    generateTokens: jest.fn(),
    revokeOtherRefreshTokens: jest.fn(),
  };

  const mockUserHelperService = {
    generateUniqueUsername: jest.fn(),
    generateUsernameFromBrand: jest.fn(),
    generateIndustriNumber: jest.fn(),
  };

  const mockEmailVerificationHelper = {
    issueVerificationToken: jest.fn(),
    generateVerificationLink: jest.fn(),
  };

  const mockNotifications = {
    create: jest.fn(),
    canSendScenarioEmail: jest.fn().mockResolvedValue(true),
  };

  const mockEmailService = {
    send: jest.fn().mockResolvedValue({ dispatchStatus: 'QUEUED' }),
    getAppName: jest.fn(() => 'ARU'),
  };

  const mockTrustedDeviceService = {
    listDevices: jest.fn(),
    revokeDevice: jest.fn(),
    captureSignals: jest.fn(),
    recordLoginDevice: jest.fn(),
  };

  const mockGoogleTokenVerifier = {
    verifyIdToken: jest.fn(),
  };

  const mockLegalService = {
    getRequiredSignupDocuments: jest.fn(() => []),
    assertRequiredCurrentAcceptances: jest.fn(),
    recordAcceptedDocuments: jest.fn(),
  };

  const identifierRows = new Map<string, any>();
  const fieldMatches = (value: any, condition: any): boolean => {
    if (condition === null) return value === null || value === undefined;
    if (condition instanceof Date)
      return value instanceof Date && value.getTime() === condition.getTime();
    if (typeof condition === 'object') {
      if ('lt' in condition)
        return value instanceof Date && value < condition.lt;
      if ('lte' in condition)
        return value instanceof Date && value <= condition.lte;
    }
    return value === condition;
  };
  const rowMatches = (row: any, where: any): boolean =>
    Object.entries(where).every(([key, condition]) =>
      key === 'OR'
        ? (condition as any[]).some((branch) => rowMatches(row, branch))
        : fieldMatches(row[key], condition),
    );
  const applyData = (row: any, data: any) => {
    for (const [key, value] of Object.entries(data)) {
      row[key] =
        value && typeof value === 'object' && 'increment' in (value as any)
          ? row[key] + (value as any).increment
          : value;
    }
    return row;
  };

  const mockPrisma: any = {
    user: {
      findFirst: jest.fn(),
      findUnique: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
    },
    loginIdentifierLockout: {
      findUnique: jest.fn(async ({ where }: any) => {
        const row = identifierRows.get(where.identifierHash);
        return row ? { ...row } : null;
      }),
      createMany: jest.fn(async ({ data }: any) => {
        let count = 0;
        for (const entry of data) {
          if (!identifierRows.has(entry.identifierHash)) {
            identifierRows.set(entry.identifierHash, {
              identifierHash: entry.identifierHash,
              failedAttempts: 0,
              lastFailedAt: null,
              lockedUntil: null,
              suspendedAt: null,
            });
            count += 1;
          }
        }
        return { count };
      }),
      updateMany: jest.fn(async ({ where, data }: any) => {
        let count = 0;
        for (const row of identifierRows.values()) {
          if (rowMatches(row, where)) {
            applyData(row, data);
            count += 1;
          }
        }
        return { count };
      }),
      update: jest.fn(async ({ where, data }: any) => {
        const row = identifierRows.get(where.identifierHash);
        if (!row) throw new Error('Record to update not found');
        return { ...applyData(row, data) };
      }),
    },
    userProfile: {
      upsert: jest.fn(),
    },
    fileUpload: {
      findFirst: jest.fn(),
    },
    brandMember: {
      create: jest.fn(),
    },
    refreshToken: {
      deleteMany: jest.fn(),
    },
    $transaction: jest.fn((arg) =>
      typeof arg === 'function' ? arg(mockPrisma) : Promise.all(arg),
    ),
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    identifierRows.clear();
    mockPrisma.user.findUnique.mockReset().mockResolvedValue(null);
    mockPrisma.user.findFirst.mockReset().mockResolvedValue(null);
    mockNotifications.create.mockReset().mockResolvedValue(null);
    mockPrisma.user.updateMany.mockReset().mockResolvedValue({ count: 1 });
    mockPrisma.user.findUnique.mockImplementation((args: any) =>
      args?.where?.id ? mockPrisma.user.findFirst(args) : Promise.resolve(null),
    );

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AuthService,
        { provide: PrismaService, useValue: mockPrisma },
        {
          provide: PasswordService,
          useValue: mockPasswordService,
        },
        { provide: TokenService, useValue: mockTokenService },
        { provide: UserHelperService, useValue: mockUserHelperService },
        {
          provide: EmailVerificationHelperService,
          useValue: mockEmailVerificationHelper,
        },
        { provide: NotificationsService, useValue: mockNotifications },
        { provide: EmailService, useValue: mockEmailService },
        { provide: TrustedDeviceService, useValue: mockTrustedDeviceService },
        {
          provide: LoginLockoutService,
          useValue: new LoginLockoutService(mockPrisma),
        },
        {
          provide: GoogleTokenVerifierService,
          useValue: mockGoogleTokenVerifier,
        },
        { provide: LegalService, useValue: mockLegalService },
      ],
    }).compile();

    service = module.get<AuthService>(AuthService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  it('login waits for device recording and durable notification enqueue before returning tokens', async () => {
    jest.spyOn(service, 'validateUser').mockResolvedValue({
      id: 'user-1',
      email: 'user@example.invalid',
      role: Role.User,
      type: UserType.REGULAR,
      status: UserStatus.ACTIVE,
      createdAt: new Date(),
      updatedAt: new Date(),
    } as any);
    mockTokenService.generateTokens.mockResolvedValue({
      accessToken: 'fixture-token',
    });
    mockTrustedDeviceService.captureSignals.mockReturnValue({
      ip: '203.0.113.42',
      userAgent: 'Fixture',
      platform: 'android',
      acceptLanguage: 'en',
    });
    mockTrustedDeviceService.recordLoginDevice.mockResolvedValue({
      isNewDevice: true,
    });
    let release!: () => void,
      reached!: () => void,
      finished = false;
    const ready = new Promise<void>((resolve) => {
      reached = resolve;
    });
    const queued = new Promise<void>((resolve) => {
      release = resolve;
    });
    mockNotifications.create.mockImplementationOnce(async () => {
      reached();
      await queued;
      return null;
    });
    const login = service
      .login(
        { email: 'user@example.invalid', password: 'fixture-password' },
        { headers: {}, socket: { remoteAddress: '203.0.113.42' } } as any,
        {} as any,
      )
      .then((result) => {
        finished = true;
        return result;
      });
    await ready;
    expect(finished).toBe(false);
    release();
    expect((await login).accessToken).toBe('fixture-token');
    expect(mockNotifications.create).toHaveBeenCalledWith(
      'user-1',
      'LOGIN',
      expect.objectContaining({
        payload: expect.objectContaining({ newDevice: true }),
      }),
    );
  });

  it('validateUser should normalize email before query', async () => {
    (mockPrisma.user.findFirst as jest.Mock).mockResolvedValue(null);
    (mockPasswordService.verifyPassword as jest.Mock).mockResolvedValue(false);

    await service.validateUser('  TEST@example.com  ', 'password');

    expect(mockPrisma.user.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          email: {
            equals: 'test@example.com',
            mode: 'insensitive',
          },
        },
      }),
    );
  });

  it('validateUser should reject with the generic error when password is invalid', async () => {
    (mockPrisma.user.findFirst as jest.Mock).mockResolvedValue({
      id: 'user-1',
      email: 'user@example.com',
      password: 'hashed-password',
      status: UserStatus.ACTIVE,
      failedLoginAttempts: 0,
      lastFailedLoginAt: null,
      loginLockedUntil: null,
    });
    (mockPasswordService.verifyPassword as jest.Mock).mockResolvedValue(false);
    (mockPrisma.user.update as jest.Mock).mockResolvedValue({
      failedLoginAttempts: 1,
    });

    const error = await service
      .validateUser('user@example.com', 'wrong-password')
      .catch((caught) => caught);
    expect(error.getStatus()).toBe(401);
    expect(error.getResponse()).toEqual({
      message: 'Invalid email or password',
      errors: { code: 'INVALID_CREDENTIALS' },
    });
  });

  it('validateUser applies a temporary lock on the third failed attempt', async () => {
    (mockPrisma.user.findFirst as jest.Mock).mockResolvedValue({
      id: 'user-1',
      email: 'user@example.com',
      password: 'hashed-password',
      status: UserStatus.ACTIVE,
      failedLoginAttempts: 2,
      lastFailedLoginAt: new Date(),
      loginLockedUntil: null,
    });
    (mockPasswordService.verifyPassword as jest.Mock).mockResolvedValue(false);
    (mockPrisma.user.update as jest.Mock).mockResolvedValue({
      failedLoginAttempts: 3,
    });

    await expect(
      service.validateUser('user@example.com', 'wrong-password'),
    ).rejects.toMatchObject({
      status: 429,
      response: expect.objectContaining({
        errors: expect.objectContaining({
          code: 'LOGIN_TEMPORARILY_LOCKED',
          retryAfterSeconds: 60,
        }),
      }),
    });
  });

  it('acknowledges reactivation uniformly without duplicating a staff review', async () => {
    const old = mockPrisma.accountReactivationRequest;
    const findFirst = jest.fn().mockResolvedValueOnce(null).mockResolvedValueOnce({ id: 'pending' });
    const create = jest.fn().mockResolvedValue({ id: 'pending' });
    mockPrisma.accountReactivationRequest = { findFirst, create };
    const email = 'shopper@example.com';
    const reason = 'Please review my account status.';
    mockPrisma.user.findUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: 'active', status: UserStatus.ACTIVE, email })
      .mockResolvedValueOnce({ id: 'review', status: UserStatus.SUSPENDED, email })
      .mockResolvedValueOnce({ id: 'review', status: UserStatus.SUSPENDED, email });
    try {
      const acknowledgements = [];
      for (let i = 0; i < 4; i++) {
        acknowledgements.push(await service.requestAccountReactivation(email, reason));
      }
      expect(acknowledgements).toHaveLength(4);
      expect(acknowledgements.every(({ message }) => message === acknowledgements[0].message)).toBe(true);
      expect(findFirst).toHaveBeenCalledTimes(2);
      expect(create).toHaveBeenCalledTimes(1);
    } finally {
      mockPrisma.accountReactivationRequest = old;
    }
  });

  describe('account existence is not disclosed by password sign-in (C04-03)', () => {
    const realAccount = (failedLoginAttempts: number) => ({
      id: 'user-1',
      email: 'user@example.com',
      password: 'hashed-password',
      status: UserStatus.ACTIVE,
      failedLoginAttempts,
      lastFailedLoginAt: failedLoginAttempts ? new Date() : null,
      loginLockedUntil: null,
    });

    const outcome = (error: any) => {
      const body = JSON.parse(JSON.stringify(error.getResponse()));
      if (body?.errors?.lockedUntil) body.errors.lockedUntil = '<time>';
      return { status: error.getStatus(), body };
    };

    const failReal = async (failedBefore: number) => {
      mockPrisma.user.findFirst.mockResolvedValueOnce(
        realAccount(failedBefore),
      );
      mockPrisma.user.findUnique.mockImplementation(async () =>
        realAccount(failedBefore),
      );
      mockPasswordService.verifyPassword.mockResolvedValue(false);
      mockPrisma.user.update.mockResolvedValueOnce({
        failedLoginAttempts: failedBefore + 1,
      });
      return signIn('user@example.com');
    };

    const signIn = (email: string) =>
      service
        .login({ email, password: 'wrong' } as any, {} as any, {} as any)
        .catch((e) => e);
    const failUnknown = () => signIn('nobody@example.com');

    beforeEach(() => {
      mockPasswordService.hashPassword.mockResolvedValue('decoy-hash');
      mockPasswordService.verifyPassword.mockResolvedValue(false);
    });

    it('answers an unknown address exactly like a wrong password, at the 1st, 3rd and last failure', async () => {
      const unknown: any[] = [];
      for (let attempt = 1; attempt <= 7; attempt += 1) {
        unknown.push(await failUnknown());
        for (const row of identifierRows.values()) row.lockedUntil = null;
      }

      for (const attempt of [1, 3, 7]) {
        mockPrisma.user.findUnique.mockReset();
        const real = await failReal(attempt - 1);
        expect(outcome(unknown[attempt - 1])).toEqual(outcome(real));
      }
      expect(outcome(unknown[0]).status).toBe(401);
      expect(outcome(unknown[2])).toEqual(outcome(unknown[0]));
      expect(outcome(unknown[6])).toEqual(outcome(unknown[0]));
    });

    it('keeps an unknown address locked without spending password work on it', async () => {
      for (let attempt = 1; attempt <= 3; attempt += 1) await failUnknown();
      mockPasswordService.verifyPassword.mockClear();

      const locked = await failUnknown();
      expect(outcome(locked).status).toBe(401);
      expect(outcome(locked).body.errors.code).toBe('INVALID_CREDENTIALS');
      expect(mockPasswordService.verifyPassword).not.toHaveBeenCalled();
    });

    it('spends the same password-hash work on an unknown address as on a real one', async () => {
      await failUnknown();
      expect(mockPasswordService.verifyPassword).toHaveBeenCalledTimes(1);
      expect(mockPasswordService.verifyPassword).toHaveBeenCalledWith(
        'decoy-hash',
        'wrong',
      );
    });

    it('treats an account without a password like an unknown address', async () => {
      mockPrisma.user.findFirst.mockResolvedValueOnce({
        ...realAccount(0),
        password: null,
        passwordCredentialStatus: 'NOT_SET',
      });
      const passwordless = await signIn('user@example.com');
      const unknown = await failUnknown();

      expect(outcome(passwordless)).toEqual(outcome(unknown));
      expect(mockPrisma.user.update).not.toHaveBeenCalled();
      expect(identifierRows.size).toBe(2);
    });

    it('stores no email or username in the identifier lockout table', async () => {
      await failUnknown();
      const [key] = [...identifierRows.keys()];
      expect(key).toMatch(/^[a-f0-9]{64}$/);
      expect(key).not.toContain('nobody');
    });

    it('answers login() for an unknown address with the shared invalid-credentials body', async () => {
      const error = await service
        .login(
          { email: 'nobody@example.com', password: 'wrong' } as any,
          {} as any,
          {} as any,
        )
        .catch((e) => e);
      expect(error.getStatus()).toBe(401);
      expect(error.getResponse()).toEqual({
        message: 'Invalid email or password',
        errors: { code: 'INVALID_CREDENTIALS' },
      });
    });
  });

  it('validateUser blocks a locked account without evaluating the password', async () => {
    (mockPrisma.user.findFirst as jest.Mock).mockResolvedValue({
      id: 'user-1',
      email: 'user@example.com',
      password: 'hashed-password',
      status: UserStatus.ACTIVE,
      failedLoginAttempts: 4,
      lastFailedLoginAt: new Date(),
      loginLockedUntil: new Date(Date.now() + 5 * 60 * 1000),
    });

    await expect(
      service.validateUser('user@example.com', 'any-password'),
    ).rejects.toMatchObject({
      status: 429,
      response: expect.objectContaining({
        errors: expect.objectContaining({ code: 'LOGIN_TEMPORARILY_LOCKED' }),
      }),
    });
    expect(mockPasswordService.verifyPassword).not.toHaveBeenCalled();
  });

  it('validateUser suspends the account on the seventh failed attempt', async () => {
    (mockPrisma.user.findFirst as jest.Mock).mockResolvedValue({
      id: 'user-1',
      email: 'user@example.com',
      password: 'hashed-password',
      status: UserStatus.ACTIVE,
      failedLoginAttempts: 6,
      lastFailedLoginAt: new Date(),
      loginLockedUntil: null,
    });
    (mockPasswordService.verifyPassword as jest.Mock).mockResolvedValue(false);
    (mockPrisma.user.update as jest.Mock).mockResolvedValue({
      failedLoginAttempts: 7,
    });
    const suspensionRow = {
      id: 'user-1',
      status: UserStatus.ACTIVE,
      password: 'hashed-password',
      failedLoginAttempts: 6,
      lastFailedLoginAt: new Date(),
    };
    (mockPrisma.user.findUnique as jest.Mock)
      .mockResolvedValueOnce(null) // exact-identifier lookup misses
      .mockResolvedValueOnce(suspensionRow) // re-read under the lease
      .mockResolvedValue({
        email: 'user@example.com',
        userProfile: { firstName: 'Ada' },
      });

    await expect(
      service.validateUser('user@example.com', 'wrong-password'),
    ).rejects.toMatchObject({
      status: 403,
      response: expect.objectContaining({
        errors: expect.objectContaining({
          code: 'ACCOUNT_SUSPENDED_LOGIN_LOCKOUT',
        }),
      }),
    });
    expect(mockPrisma.user.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'user-1', status: UserStatus.ACTIVE },
        data: expect.objectContaining({ status: UserStatus.SUSPENDED }),
      }),
    );
    expect(mockPrisma.refreshToken.deleteMany).toHaveBeenCalledWith({
      where: { userId: 'user-1' },
    });
  });

  it('validateUser blocks lockout-suspended accounts before password evaluation', async () => {
    (mockPrisma.user.findFirst as jest.Mock).mockResolvedValue({
      id: 'user-1',
      email: 'user@example.com',
      password: 'hashed-password',
      status: UserStatus.SUSPENDED,
      adminSuspendedReason:
        'Automatic security suspension: too many failed login attempts',
      failedLoginAttempts: 7,
      lastFailedLoginAt: new Date(),
      loginLockedUntil: null,
    });

    await expect(
      service.validateUser('user@example.com', 'any-password'),
    ).rejects.toMatchObject({
      status: 403,
      response: expect.objectContaining({
        errors: expect.objectContaining({
          code: 'ACCOUNT_SUSPENDED_LOGIN_LOCKOUT',
        }),
      }),
    });
    expect(mockPasswordService.verifyPassword).not.toHaveBeenCalled();
  });

  it('validateUser resets lockout counters after a successful login', async () => {
    (mockPrisma.user.findFirst as jest.Mock).mockResolvedValue({
      id: 'user-1',
      email: 'user@example.com',
      password: 'hashed-password',
      status: UserStatus.ACTIVE,
      failedLoginAttempts: 2,
      lastFailedLoginAt: new Date(),
      loginLockedUntil: null,
    });
    (mockPasswordService.verifyPassword as jest.Mock).mockResolvedValue(true);
    (mockPrisma.user.update as jest.Mock).mockResolvedValue({});

    const result = await service.validateUser(
      'user@example.com',
      'correct-password',
    );

    expect(result).not.toBeNull();
    expect(mockPrisma.user.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'user-1' },
        data: expect.objectContaining({
          failedLoginAttempts: 0,
          loginLockedUntil: null,
        }),
      }),
    );
  });

  it('validateUser should throw when account is not active', async () => {
    (mockPrisma.user.findFirst as jest.Mock).mockResolvedValue({
      id: 'user-1',
      email: 'user@example.com',
      password: 'hashed-password',
      status: UserStatus.SUSPENDED,
    });
    (mockPasswordService.verifyPassword as jest.Mock).mockResolvedValue(true);

    await expect(
      service.validateUser('user@example.com', 'correct-password'),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('validateUser should return user data when credentials are valid', async () => {
    (mockPrisma.user.findFirst as jest.Mock).mockResolvedValue({
      id: 'user-1',
      email: 'user@example.com',
      password: 'hashed-password',
      firstName: 'Alex',
      lastName: 'Doe',
      status: UserStatus.ACTIVE,
    });
    (mockPasswordService.verifyPassword as jest.Mock).mockResolvedValue(true);

    const result = await service.validateUser(
      'user@example.com',
      'correct-password',
    );

    expect(result).not.toBeNull();
    expect(result).toEqual(
      expect.objectContaining({
        id: 'user-1',
        email: 'user@example.com',
      }),
    );
    expect(result).not.toHaveProperty('password');
  });

  describe('transparent password hash upgrade', () => {
    it.each([false, true])('only updates the credential verified by that login (reset raced: %s)', async (resetRaced) => {
      let finishHash!: (hash: string) => void;
      const row = {
        id: 'rehash-fixture',
        password: 'old-fixture-hash',
        passwordCredentialStatus: PasswordCredentialStatus.ENABLED,
        status: UserStatus.ACTIVE,
      };
      mockPasswordService.needsRehash.mockReturnValueOnce(true);
      mockPasswordService.hashPassword.mockImplementationOnce(() => new Promise<string>((resolve) => { finishHash = resolve; }));
      mockPrisma.user.updateMany.mockImplementationOnce(async ({where, data}) => {
        if (!rowMatches(row, where)) return {count: 0};
        applyData(row, data);
        return {count: 1};
      });
      service['rehashPasswordIfStale'](row.id, row.password, 'synthetic-old-password');
      if (resetRaced) row.password = 'new-reset-hash';
      finishHash('upgrade-of-old-hash');
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(mockPrisma.user.updateMany).toHaveBeenCalledWith({
        where: {
          id: 'rehash-fixture',
          password: 'old-fixture-hash',
          passwordCredentialStatus: PasswordCredentialStatus.ENABLED,
          status: UserStatus.ACTIVE,
        },
        data: { password: 'upgrade-of-old-hash' },
      });
      expect(row.password).toBe(resetRaced ? 'new-reset-hash' : 'upgrade-of-old-hash');
      expect(mockPrisma.user.update).not.toHaveBeenCalled();
    });
  });

  describe('validateUser evaluation lease (concurrent sign-in attempts)', () => {
    const row = {
      id: 'user-1',
      email: 'user@example.com',
      password: 'hashed-password',
      status: UserStatus.ACTIVE,
      failedLoginAttempts: 0,
      lastFailedLoginAt: null,
      loginLockedUntil: null,
    };
    const leaseClaims = () =>
      mockPrisma.user.updateMany.mock.calls.filter(
        ([args]: any[]) => args?.data?.loginLockedUntil instanceof Date,
      );
    const leaseReleases = () =>
      mockPrisma.user.updateMany.mock.calls.filter(
        ([args]: any[]) =>
          args?.data?.loginLockedUntil === null &&
          args?.where?.loginLockedUntil instanceof Date,
      );

    it('never evaluates the password when another attempt holds the lease', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(row);
      mockPrisma.user.updateMany.mockResolvedValueOnce({ count: 0 });
      mockPrisma.user.findUnique.mockImplementation((args: any) =>
        Promise.resolve(
          args?.where?.id
            ? { loginLockedUntil: new Date(Date.now() + 9_000) }
            : null,
        ),
      );

      await expect(
        service.validateUser('user@example.com', 'guess'),
      ).rejects.toMatchObject({
        status: 429,
        response: expect.objectContaining({
          errors: expect.objectContaining({
            code: 'LOGIN_TEMPORARILY_LOCKED',
          }),
        }),
      });
      expect(mockPasswordService.verifyPassword).not.toHaveBeenCalled();
      expect(mockPrisma.user.update).not.toHaveBeenCalled();
    });

    it('honours a lockout suspension committed while the request was in flight', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(row);
      mockPrisma.user.findUnique.mockImplementation((args: any) =>
        Promise.resolve(
          args?.where?.id
            ? {
                ...row,
                status: UserStatus.SUSPENDED,
                adminSuspendedReason:
                  'Automatic security suspension: too many failed login attempts',
                failedLoginAttempts: 7,
              }
            : null,
        ),
      );

      await expect(
        service.validateUser('user@example.com', 'guess'),
      ).rejects.toMatchObject({ status: 403 });
      expect(mockPasswordService.verifyPassword).not.toHaveBeenCalled();
      expect(leaseReleases()).toHaveLength(1);
    });

    it('counts the failure from the fresh counter, not the stale snapshot', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(row);
      mockPrisma.user.findUnique.mockImplementation((args: any) =>
        Promise.resolve(
          args?.where?.id
            ? { ...row, failedLoginAttempts: 2, lastFailedLoginAt: new Date() }
            : null,
        ),
      );
      mockPasswordService.verifyPassword.mockResolvedValue(false);
      mockPrisma.user.update.mockResolvedValue({ failedLoginAttempts: 3 });

      await expect(
        service.validateUser('user@example.com', 'guess'),
      ).rejects.toMatchObject({ status: 429 });
      expect(mockPrisma.user.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            failedLoginAttempts: { increment: 1 },
          }),
        }),
      );
    });

    it('verifies against the hash read under the lease (a reset that just committed wins)', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(row);
      mockPrisma.user.findUnique.mockImplementation((args: any) =>
        Promise.resolve(
          args?.where?.id ? { ...row, password: 'hash-after-reset' } : null,
        ),
      );
      mockPasswordService.verifyPassword.mockResolvedValue(false);
      mockPrisma.user.update.mockResolvedValue({ failedLoginAttempts: 1 });

      await expect(
        service.validateUser('user@example.com', 'old-password'),
      ).rejects.toMatchObject({ status: 401 });
      expect(mockPasswordService.verifyPassword).toHaveBeenCalledWith(
        'hash-after-reset',
        'old-password',
      );
    });

    it('claims once and releases its own lease after success and after failure', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(row);
      mockPasswordService.verifyPassword.mockResolvedValueOnce(true);
      await service.validateUser('user@example.com', 'correct-password');
      expect(leaseClaims()).toHaveLength(1);
      expect(leaseReleases()).toHaveLength(1);
      expect(leaseReleases()[0][0].where.loginLockedUntil).toBe(
        leaseClaims()[0][0].data.loginLockedUntil,
      );

      mockPrisma.user.updateMany.mockClear();
      mockPasswordService.verifyPassword.mockResolvedValueOnce(false);
      mockPrisma.user.update.mockResolvedValue({ failedLoginAttempts: 1 });
      await expect(
        service.validateUser('user@example.com', 'wrong'),
      ).rejects.toMatchObject({ status: 401 });
      expect(leaseClaims()).toHaveLength(1);
      expect(leaseReleases()).toHaveLength(1);
    });
  });

  it('auth responses include themePreference without resolvedTheme', () => {
    const result = toAuthUserResponse({
      id: 'user-1',
      username: 'alex',
      role: Role.User,
      type: UserType.REGULAR,
      firstName: 'Alex',
      lastName: 'Doe',
      email: 'alex@example.com',
      status: UserStatus.ACTIVE,
      brand: null,
      adminPermissionGrants: [],
      phoneNumber: null,
      address: null,
      brandFullName: null,
      brandDescription: null,
      brandCountry: null,
      brandState: null,
      brandCity: null,
      brandTags: [],
      brandBusinessType: null,
      socialInstagram: null,
      socialFacebook: null,
      socialTwitter: null,
      socialWebsite: null,
      cacNumber: null,
      tin: null,
      ceoNin: null,
      ceoFirstName: null,
      ceoLastName: null,
      companyLocation: null,
      profileImage: null,
      profileImageId: null,
      bannerImage: null,
      bannerImageId: null,
      isEmailVerified: true,
      isActive: 'active',
      themePreference: 'dark',
      mustResetPassword: false,
      authVersion: 0,
      createdAt: new Date('2026-05-05T00:00:00.000Z'),
      updatedAt: new Date('2026-05-05T00:00:00.000Z'),
    } as any);

    expect(result.themePreference).toBe('dark');
    expect(result).not.toHaveProperty('resolvedTheme');
  });

  it('auth responses normalize legacy themePreference values to light', () => {
    const result = toAuthUserResponse({
      id: 'user-1',
      username: 'alex',
      role: Role.User,
      type: UserType.REGULAR,
      firstName: 'Alex',
      lastName: 'Doe',
      email: 'alex@example.com',
      status: UserStatus.ACTIVE,
      brand: null,
      adminPermissionGrants: [],
      phoneNumber: null,
      address: null,
      brandFullName: null,
      brandDescription: null,
      brandCountry: null,
      brandState: null,
      brandCity: null,
      brandTags: [],
      brandBusinessType: null,
      socialInstagram: null,
      socialFacebook: null,
      socialTwitter: null,
      socialWebsite: null,
      cacNumber: null,
      tin: null,
      ceoNin: null,
      ceoFirstName: null,
      ceoLastName: null,
      companyLocation: null,
      profileImage: null,
      profileImageId: null,
      bannerImage: null,
      bannerImageId: null,
      isEmailVerified: true,
      isActive: 'active',
      themePreference: 'auto',
      mustResetPassword: false,
      authVersion: 0,
      createdAt: new Date('2026-05-05T00:00:00.000Z'),
      updatedAt: new Date('2026-05-05T00:00:00.000Z'),
    } as any);

    expect(result.themePreference).toBe('light');
    expect(result).not.toHaveProperty('resolvedTheme');
  });

  it('auth responses use UserProfile fields and ignore divergent legacy User profile fields', () => {
    const result = toAuthUserResponse({
      id: 'user-1',
      username: 'alex',
      role: Role.User,
      type: UserType.REGULAR,
      firstName: 'Legacy',
      lastName: 'Name',
      email: 'alex@example.com',
      status: UserStatus.ACTIVE,
      brand: null,
      adminPermissionGrants: [],
      phoneNumber: 'legacy-phone',
      address: 'legacy-address',
      brandFullName: null,
      brandDescription: null,
      brandCountry: null,
      brandState: null,
      brandCity: null,
      brandTags: [],
      brandBusinessType: null,
      socialInstagram: null,
      socialFacebook: null,
      socialTwitter: null,
      socialWebsite: null,
      cacNumber: null,
      tin: null,
      ceoNin: null,
      ceoFirstName: null,
      ceoLastName: null,
      companyLocation: null,
      profileImage: 'legacy-avatar.jpg',
      profileImageId: null,
      bannerImage: 'legacy-banner.jpg',
      bannerImageId: null,
      isEmailVerified: true,
      isActive: 'active',
      themePreference: 'system',
      mustResetPassword: false,
      authVersion: 0,
      createdAt: new Date('2026-05-05T00:00:00.000Z'),
      updatedAt: new Date('2026-05-05T00:00:00.000Z'),
      userProfile: {
        firstName: 'Profile',
        lastName: 'Owner',
        phoneNumber: null,
        address: 'profile-address',
        profileImage: null,
        profileImageId: null,
        profileImageFile: null,
        bannerImage: 'profile-banner.jpg',
        bannerImageId: null,
        bannerImageFile: null,
        profileVisibility: 'UNLOCKED',
      },
    } as any);

    expect(result.firstName).toBe('Profile');
    expect(result.lastName).toBe('Owner');
    expect(result.phoneNumber).toBeNull();
    expect(result.address).toBe('profile-address');
    expect(result.profileImage).toBeNull();
    expect(result.bannerImage).toBe('profile-banner.jpg');
  });

  it('auth responses use Brand fields before legacy User brand fields', () => {
    const result = toAuthUserResponse({
      id: 'user-1',
      username: 'brand-owner',
      role: Role.User,
      type: UserType.BRAND,
      firstName: 'Ada',
      lastName: 'Owner',
      email: 'brand@example.com',
      status: UserStatus.ACTIVE,
      brand: {
        id: 'brand-1',
        name: 'Canonical Brand',
        description: 'Canonical description',
        country: 'Ghana',
        state: 'Greater Accra',
        city: 'Accra',
        tags: ['canonical'],
        businessType: 'Atelier',
        companyLocation: 'Accra, Ghana',
        socialInstagram: 'https://instagram.com/canonical',
        socialFacebook: 'https://facebook.com/canonical',
        socialTwitter: 'https://x.com/canonical',
        socialWebsite: 'https://canonical.example',
        cacNumber: 'CAC-CANON',
        tin: 'TIN-CANON',
        ceoNin: 'NIN-CANON',
        ceoFirstName: 'Canon',
        ceoLastName: 'Owner',
        isStoreOpen: true,
        verificationStatus: 'APPROVED',
      },
      adminPermissionGrants: [],
      phoneNumber: null,
      address: null,
      brandFullName: 'Legacy Brand',
      brandDescription: 'Legacy description',
      brandCountry: 'Nigeria',
      brandState: 'Lagos',
      brandCity: 'Ikeja',
      brandTags: ['legacy'],
      brandBusinessType: 'Legacy Type',
      socialInstagram: 'https://instagram.com/legacy',
      socialFacebook: 'https://facebook.com/legacy',
      socialTwitter: 'https://x.com/legacy',
      socialWebsite: 'https://legacy.example',
      cacNumber: 'CAC-LEGACY',
      tin: 'TIN-LEGACY',
      ceoNin: 'NIN-LEGACY',
      ceoFirstName: 'Legacy',
      ceoLastName: 'Owner',
      companyLocation: 'Lagos, Nigeria',
      profileImage: null,
      profileImageId: null,
      bannerImage: null,
      bannerImageId: null,
      isEmailVerified: true,
      isActive: 'Active',
      themePreference: 'system',
      mustResetPassword: false,
      authVersion: 0,
      createdAt: new Date('2026-05-05T00:00:00.000Z'),
      updatedAt: new Date('2026-05-05T00:00:00.000Z'),
      userProfile: null,
    } as any);

    expect(result.brandFullName).toBe('Canonical Brand');
    expect(result.brandDescription).toBe('Canonical description');
    expect(result.brandCountry).toBe('Ghana');
    expect(result.brandTags).toEqual(['canonical']);
    expect(result.socialFacebook).toBe('https://facebook.com/canonical');
    expect(result.cacNumber).toBe('CAC-CANON');
    expect(result.storeId).toBe('brand-1');
    expect(result.verificationStatus).toBe('APPROVED');
    expect(result.isVerifiedBrand).toBe(true);
  });

  it('auth responses include empty brand membership context for regular users', () => {
    const result = toAuthUserResponse({
      id: 'user-1',
      username: 'alex',
      role: Role.User,
      type: UserType.REGULAR,
      firstName: 'Alex',
      lastName: 'Doe',
      email: 'alex@example.com',
      status: UserStatus.ACTIVE,
      brand: null,
      brandMemberships: [],
      adminPermissionGrants: [],
      phoneNumber: null,
      address: null,
      brandFullName: null,
      brandDescription: null,
      brandCountry: null,
      brandState: null,
      brandCity: null,
      brandTags: [],
      brandBusinessType: null,
      socialInstagram: null,
      socialFacebook: null,
      socialTwitter: null,
      socialWebsite: null,
      cacNumber: null,
      tin: null,
      ceoNin: null,
      ceoFirstName: null,
      ceoLastName: null,
      companyLocation: null,
      profileImage: null,
      profileImageId: null,
      bannerImage: null,
      bannerImageId: null,
      isEmailVerified: true,
      isActive: 'active',
      themePreference: 'system',
      mustResetPassword: false,
      authVersion: 0,
      createdAt: new Date('2026-05-05T00:00:00.000Z'),
      updatedAt: new Date('2026-05-05T00:00:00.000Z'),
    } as any);

    expect(result.brandMemberships).toEqual([]);
    expect(result.activeBrandId).toBeNull();
  });

  it('auth responses include brand owner membership and keep legacy flat fields', () => {
    const result = toAuthUserResponse({
      id: 'user-1',
      username: 'brand-owner',
      role: Role.User,
      type: UserType.BRAND,
      firstName: 'Ada',
      lastName: 'Owner',
      email: 'brand@example.com',
      status: UserStatus.ACTIVE,
      brand: {
        id: 'brand-1',
        name: 'Canonical Brand',
        description: 'Canonical description',
        tags: ['canonical'],
        isStoreOpen: true,
        verificationStatus: 'APPROVED',
      },
      brandMemberships: [
        {
          brandId: 'brand-1',
          role: BrandMemberRole.OWNER,
          status: BrandMemberStatus.ACTIVE,
          brand: { id: 'brand-1', name: 'Canonical Brand' },
        },
      ],
      adminPermissionGrants: [],
      phoneNumber: null,
      address: null,
      brandFullName: 'Legacy Brand',
      brandDescription: 'Legacy description',
      brandCountry: null,
      brandState: null,
      brandCity: null,
      brandTags: ['legacy'],
      brandBusinessType: null,
      socialInstagram: null,
      socialFacebook: null,
      socialTwitter: null,
      socialWebsite: null,
      cacNumber: null,
      tin: null,
      ceoNin: null,
      ceoFirstName: null,
      ceoLastName: null,
      companyLocation: null,
      profileImage: null,
      profileImageId: null,
      bannerImage: null,
      bannerImageId: null,
      isEmailVerified: true,
      isActive: 'active',
      themePreference: 'system',
      mustResetPassword: false,
      authVersion: 0,
      createdAt: new Date('2026-05-05T00:00:00.000Z'),
      updatedAt: new Date('2026-05-05T00:00:00.000Z'),
    } as any);

    expect(result.storeId).toBe('brand-1');
    expect(result.activeBrandId).toBe('brand-1');
    expect(result.activeBrandId).not.toBe('user-1');
    expect(result.brandFullName).toBe('Canonical Brand');
    expect(result.brandDescription).toBe('Canonical description');
    expect(result.brandMemberships).toEqual([
      {
        brandId: 'brand-1',
        brandName: 'Canonical Brand',
        role: BrandMemberRole.OWNER,
        status: BrandMemberStatus.ACTIVE,
        isOwner: true,
      },
    ]);
  });

  it('auth responses include inactive memberships but choose activeBrandId from ACTIVE only', () => {
    const result = toAuthUserResponse({
      id: 'staff-1',
      username: 'staff',
      role: Role.User,
      type: UserType.REGULAR,
      firstName: 'Staff',
      lastName: 'Member',
      email: 'staff@example.com',
      status: UserStatus.ACTIVE,
      brand: null,
      brandMemberships: [
        {
          brandId: 'brand-invited',
          role: BrandMemberRole.MANAGER,
          status: BrandMemberStatus.INVITED,
          brand: { id: 'brand-invited', name: 'Invited Brand' },
        },
        {
          brandId: 'brand-active',
          role: BrandMemberRole.CATALOG_MANAGER,
          status: BrandMemberStatus.ACTIVE,
          brand: { id: 'brand-active', name: 'Active Brand' },
        },
      ],
      adminPermissionGrants: [],
      phoneNumber: null,
      address: null,
      brandFullName: null,
      brandDescription: null,
      brandCountry: null,
      brandState: null,
      brandCity: null,
      brandTags: [],
      brandBusinessType: null,
      socialInstagram: null,
      socialFacebook: null,
      socialTwitter: null,
      socialWebsite: null,
      cacNumber: null,
      tin: null,
      ceoNin: null,
      ceoFirstName: null,
      ceoLastName: null,
      companyLocation: null,
      profileImage: null,
      profileImageId: null,
      bannerImage: null,
      bannerImageId: null,
      isEmailVerified: true,
      isActive: 'active',
      themePreference: 'system',
      mustResetPassword: false,
      authVersion: 0,
      createdAt: new Date('2026-05-05T00:00:00.000Z'),
      updatedAt: new Date('2026-05-05T00:00:00.000Z'),
    } as any);

    expect(result.brandMemberships).toHaveLength(2);
    expect(result.activeBrandId).toBe('brand-active');
  });

  it('auth responses do not fall back to legacy User brand fields when Brand is incomplete', () => {
    const result = toAuthUserResponse({
      id: 'user-1',
      username: 'legacy-brand',
      role: Role.User,
      type: UserType.BRAND,
      firstName: 'Ada',
      lastName: 'Owner',
      email: 'legacy@example.com',
      status: UserStatus.ACTIVE,
      brand: {
        id: 'brand-1',
        name: '',
        description: null,
        tags: [],
        isStoreOpen: false,
        verificationStatus: 'NOT_SUBMITTED',
      },
      adminPermissionGrants: [],
      phoneNumber: null,
      address: null,
      brandFullName: 'Legacy Brand',
      brandDescription: 'Legacy description',
      brandCountry: 'Nigeria',
      brandState: 'Lagos',
      brandCity: 'Ikeja',
      brandTags: ['legacy'],
      brandBusinessType: 'Legacy Type',
      socialInstagram: 'https://instagram.com/legacy',
      socialFacebook: 'https://facebook.com/legacy',
      socialTwitter: 'https://x.com/legacy',
      socialWebsite: 'https://legacy.example',
      cacNumber: 'CAC-LEGACY',
      tin: 'TIN-LEGACY',
      ceoNin: 'NIN-LEGACY',
      ceoFirstName: 'Legacy',
      ceoLastName: 'Owner',
      companyLocation: 'Lagos, Nigeria',
      profileImage: null,
      profileImageId: null,
      bannerImage: null,
      bannerImageId: null,
      isEmailVerified: true,
      isActive: 'Active',
      themePreference: 'system',
      mustResetPassword: false,
      authVersion: 0,
      createdAt: new Date('2026-05-05T00:00:00.000Z'),
      updatedAt: new Date('2026-05-05T00:00:00.000Z'),
      userProfile: null,
    } as any);

    expect(result.brandFullName).toBeNull();
    expect(result.brandDescription).toBeNull();
    expect(result.brandTags).toEqual([]);
    expect(result.socialWebsite).toBeNull();
    expect(result.cacNumber).toBeNull();
  });

  it('/auth/profile returns UserProfile fields when UserProfile exists', async () => {
    const profileFileCreatedAt = new Date('2026-05-05T01:00:00.000Z');
    const profileFileUpdatedAt = new Date('2026-05-05T02:00:00.000Z');
    const bannerFileCreatedAt = new Date('2026-05-05T03:00:00.000Z');
    const bannerFileUpdatedAt = new Date('2026-05-05T04:00:00.000Z');

    mockPrisma.user.findUnique.mockResolvedValue({
      id: 'user-1',
      username: 'alex',
      role: Role.User,
      type: UserType.REGULAR,
      firstName: 'Legacy',
      lastName: 'Name',
      email: 'alex@example.com',
      status: UserStatus.ACTIVE,
      brand: null,
      adminPermissionGrants: [],
      phoneNumber: 'legacy-phone',
      address: 'legacy-address',
      brandFullName: null,
      brandDescription: null,
      brandCountry: null,
      brandState: null,
      brandCity: null,
      brandTags: [],
      brandBusinessType: null,
      socialInstagram: null,
      socialFacebook: null,
      socialTwitter: null,
      socialWebsite: null,
      cacNumber: null,
      tin: null,
      ceoNin: null,
      ceoFirstName: null,
      ceoLastName: null,
      companyLocation: null,
      profileImage: 'legacy-avatar.jpg',
      profileImageId: 'legacy-avatar-id',
      profileImageFile: {
        id: 'legacy-avatar-id',
        s3Url: 'legacy-avatar-s3.jpg',
        fileName: 'legacy-avatar.jpg',
        originalName: 'legacy-avatar.jpg',
        createdAt: profileFileCreatedAt,
        updatedAt: profileFileUpdatedAt,
      },
      bannerImage: 'legacy-banner.jpg',
      bannerImageId: 'legacy-banner-id',
      bannerImageFile: {
        id: 'legacy-banner-id',
        s3Url: 'legacy-banner-s3.jpg',
        fileName: 'legacy-banner.jpg',
        originalName: 'legacy-banner.jpg',
        createdAt: bannerFileCreatedAt,
        updatedAt: bannerFileUpdatedAt,
      },
      isEmailVerified: true,
      isActive: 'Active',
      themePreference: 'system',
      mustResetPassword: false,
      authVersion: 0,
      createdAt: new Date('2026-05-05T00:00:00.000Z'),
      updatedAt: new Date('2026-05-05T00:00:00.000Z'),
      userProfile: {
        firstName: 'Profile',
        lastName: 'Owner',
        phoneNumber: 'profile-phone',
        address: 'profile-address',
        profileImage: 'profile-avatar.jpg',
        profileImageId: 'profile-avatar-id',
        profileImageFile: {
          id: 'profile-avatar-id',
          s3Url: 'profile-avatar-s3.jpg',
          fileName: 'profile-avatar.jpg',
          originalName: 'profile-avatar-original.jpg',
          createdAt: profileFileCreatedAt,
          updatedAt: profileFileUpdatedAt,
        },
        bannerImage: 'profile-banner.jpg',
        bannerImageId: 'profile-banner-id',
        bannerImageFile: {
          id: 'profile-banner-id',
          s3Url: 'profile-banner-s3.jpg',
          fileName: 'profile-banner.jpg',
          originalName: 'profile-banner-original.jpg',
          createdAt: bannerFileCreatedAt,
          updatedAt: bannerFileUpdatedAt,
        },
        profileVisibility: 'UNLOCKED',
      },
    });

    const result = await service.getProfileWithImage('user-1');

    expect(result).toEqual(
      expect.objectContaining({
        firstName: 'Profile',
        lastName: 'Owner',
        phoneNumber: 'profile-phone',
        address: 'profile-address',
        profileImage: 'profile-avatar.jpg',
        profileImageId: 'profile-avatar-id',
        bannerImage: 'profile-banner.jpg',
        bannerImageId: 'profile-banner-id',
      }),
    );
    expect(result.profileImageFile).toEqual(
      expect.objectContaining({
        id: 'profile-avatar-id',
        s3Url: 'profile-avatar-s3.jpg',
        createdAt: profileFileCreatedAt.toISOString(),
        updatedAt: profileFileUpdatedAt.toISOString(),
      }),
    );
    expect(result.bannerImageFile).toEqual(
      expect.objectContaining({
        id: 'profile-banner-id',
        s3Url: 'profile-banner-s3.jpg',
        createdAt: bannerFileCreatedAt.toISOString(),
        updatedAt: bannerFileUpdatedAt.toISOString(),
      }),
    );
    expect(mockPrisma.user.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        select: expect.objectContaining({ userProfile: expect.any(Object) }),
      }),
    );
  });

  it('/auth/profile keeps flat fields null/empty when UserProfile is missing instead of using legacy User columns', async () => {
    mockPrisma.user.findUnique.mockResolvedValue({
      id: 'user-1',
      username: 'alex',
      role: Role.User,
      type: UserType.REGULAR,
      firstName: 'Legacy',
      lastName: 'User',
      email: 'alex@example.com',
      status: UserStatus.ACTIVE,
      brand: null,
      adminPermissionGrants: [],
      phoneNumber: 'legacy-phone',
      address: 'legacy-address',
      brandFullName: null,
      brandDescription: null,
      brandCountry: null,
      brandState: null,
      brandCity: null,
      brandTags: [],
      brandBusinessType: null,
      socialInstagram: null,
      socialFacebook: null,
      socialTwitter: null,
      socialWebsite: null,
      cacNumber: null,
      tin: null,
      ceoNin: null,
      ceoFirstName: null,
      ceoLastName: null,
      companyLocation: null,
      profileImage: 'legacy-avatar.jpg',
      profileImageId: 'legacy-avatar-id',
      profileImageFile: null,
      bannerImage: 'legacy-banner.jpg',
      bannerImageId: 'legacy-banner-id',
      bannerImageFile: null,
      isEmailVerified: true,
      isActive: 'Active',
      themePreference: 'system',
      mustResetPassword: false,
      authVersion: 0,
      createdAt: new Date('2026-05-05T00:00:00.000Z'),
      updatedAt: new Date('2026-05-05T00:00:00.000Z'),
      userProfile: null,
    });

    const result = await service.getProfileWithImage('user-1');

    expect(result).toEqual(
      expect.objectContaining({
        firstName: '',
        lastName: '',
        phoneNumber: null,
        address: null,
        profileImage: null,
        profileImageId: null,
        bannerImage: null,
        bannerImageId: null,
      }),
    );
  });

  it('auth responses do not expose password or auth internals', () => {
    const result = toAuthUserResponse({
      id: 'user-1',
      username: 'alex',
      role: Role.User,
      type: UserType.REGULAR,
      firstName: 'Alex',
      lastName: 'Doe',
      email: 'alex@example.com',
      password: 'hashed-password',
      status: UserStatus.ACTIVE,
      brand: null,
      adminPermissionGrants: [],
      phoneNumber: null,
      address: null,
      brandFullName: null,
      brandDescription: null,
      brandCountry: null,
      brandState: null,
      brandCity: null,
      brandTags: [],
      brandBusinessType: null,
      socialInstagram: null,
      socialFacebook: null,
      socialTwitter: null,
      socialWebsite: null,
      cacNumber: null,
      tin: null,
      ceoNin: null,
      ceoFirstName: null,
      ceoLastName: null,
      companyLocation: null,
      profileImage: null,
      profileImageId: null,
      bannerImage: null,
      bannerImageId: null,
      isEmailVerified: true,
      isActive: 'Active',
      themePreference: 'system',
      mustResetPassword: false,
      authVersion: 42,
      createdAt: new Date('2026-05-05T00:00:00.000Z'),
      updatedAt: new Date('2026-05-05T00:00:00.000Z'),
      userProfile: null,
    } as any);

    expect(result).not.toHaveProperty('password');
    expect(result).not.toHaveProperty('authVersion');
  });

  it('returns a public-safe error when the signup database lookup unexpectedly fails', async () => {
    const internal = 'internal-provider-marker';
    mockPrisma.user.findUnique.mockRejectedValueOnce(new Error(internal));
    const log = jest.spyOn((service as any).logger, 'error').mockImplementation(() => undefined);
    try {
      await expect(service.CreateUser(
        { email: 'alex@example.com' } as any,
        { headers: {}, socket: {} } as any,
        {} as any,
      )).rejects.toMatchObject({
        status: 503,
        response: {
          code: 'SIGNUP_UNAVAILABLE',
          message: 'We could not create your account right now. Please try again.',
          reference: expect.any(String),
        },
      });
      expect(JSON.stringify(log.mock.calls)).not.toContain(internal);
    } finally {
      log.mockRestore();
    }
  });

  it.each([
    [UserType.REGULAR, UserType.REGULAR],
    [UserType.REGULAR, UserType.BRAND],
    [UserType.BRAND, UserType.REGULAR],
    [UserType.BRAND, UserType.BRAND],
  ])('rejects a normalized duplicate email from %s to %s without account mutation', async (existingType, requestedType) => {
    mockPrisma.user.findUnique.mockResolvedValueOnce({
      id: 'existing-fixture-user',
      type: existingType,
      email: 'duplicate@example.invalid',
    });

    await expect(service.CreateUser({
      firstName: 'Synthetic',
      lastName: 'Person',
      brandFullName: requestedType === UserType.BRAND ? 'Synthetic Boutique' : undefined,
      email: '  Duplicate@Example.Invalid  ',
      password: 'Fixture9#Quartz58',
      type: requestedType,
    }, { headers: {}, socket: {} } as any, {} as any)).rejects.toMatchObject({
      status: 409,
      response: { code: 'EMAIL_ALREADY_EXISTS' },
    });

    expect(mockPrisma.user.findUnique).toHaveBeenCalledWith({ where: { email: 'duplicate@example.invalid' } });
    expect(mockPrisma.user.create).not.toHaveBeenCalled();
    expect(mockPrisma.brandMember.create).not.toHaveBeenCalled();
    expect(mockPasswordService.hashPassword).not.toHaveBeenCalled();
    expect(mockEmailVerificationHelper.issueVerificationToken).not.toHaveBeenCalled();
    expect(mockLegalService.recordAcceptedDocuments).not.toHaveBeenCalled();
    expect(mockEmailService.send).not.toHaveBeenCalled();
    expect(mockNotifications.create).not.toHaveBeenCalled();
    expect(mockTokenService.generateTokens).not.toHaveBeenCalled();
  });

  it('reports a safe conflict if the email is claimed after preflight but before insert', async () => {
    mockPrisma.user.findUnique.mockResolvedValueOnce(null);
    mockUserHelperService.generateUniqueUsername.mockResolvedValueOnce('synthetic-person');
    mockPasswordService.hashPassword.mockResolvedValueOnce('fixture-hash');
    mockEmailVerificationHelper.issueVerificationToken.mockReturnValueOnce({
      token: 'fixture-token', stored: 'fixture-proof', expiresAt: new Date(),
    });
    mockPrisma.user.create.mockRejectedValueOnce({ code: 'P2002', meta: { target: ['email'] } });

    await expect(service.CreateUser({
      firstName: 'Synthetic', lastName: 'Person', email: 'duplicate@example.invalid',
      type: UserType.REGULAR, password: 'Fixture9#Quartz58',
    }, { headers: {}, socket: {} } as any, {} as any)).rejects.toMatchObject({
      status: 409,
      response: { code: 'SIGNUP_CONFLICT' },
    });
    expect(mockPrisma.user.create).toHaveBeenCalledTimes(1);
    expect(mockPrisma.brandMember.create).not.toHaveBeenCalled();
    expect(mockLegalService.recordAcceptedDocuments).not.toHaveBeenCalled();
    expect(mockEmailService.send).not.toHaveBeenCalled();
    expect(mockNotifications.create).not.toHaveBeenCalled();
    expect(mockTokenService.generateTokens).not.toHaveBeenCalled();
  });

  it('signup creates a UserProfile for regular users', async () => {
    mockPrisma.user.findUnique.mockResolvedValue(null);
    mockUserHelperService.generateUniqueUsername.mockResolvedValue('alex-doe');
    mockPasswordService.hashPassword.mockResolvedValue('hashed-password');
    mockEmailVerificationHelper.issueVerificationToken.mockReturnValue({
      token: '123456',
      stored: 'digest-123456',
      expiresAt: new Date(),
    });
    mockEmailVerificationHelper.generateVerificationLink.mockReturnValue(
      'https://wiez.test/verify',
    );
    mockEmailService.send.mockResolvedValue({ dispatchStatus: 'QUEUED' });
    mockNotifications.create.mockResolvedValue({});
    mockTokenService.generateTokens.mockResolvedValue({
      accessToken: 'access-token',
    });
    mockPrisma.user.create.mockResolvedValue({
      id: 'user-1',
      username: 'alex-doe',
      role: Role.User,
      type: UserType.REGULAR,
      firstName: 'Legacy',
      lastName: 'User',
      email: 'alex@example.com',
      status: UserStatus.ACTIVE,
      brand: null,
      adminPermissionGrants: [],
      phoneNumber: null,
      address: null,
      brandFullName: null,
      brandDescription: null,
      brandCountry: null,
      brandState: null,
      brandCity: null,
      brandTags: [],
      brandBusinessType: null,
      socialInstagram: null,
      socialFacebook: null,
      socialTwitter: null,
      socialWebsite: null,
      cacNumber: null,
      tin: null,
      ceoNin: null,
      ceoFirstName: null,
      ceoLastName: null,
      companyLocation: null,
      profileImage: null,
      profileImageId: null,
      bannerImage: null,
      bannerImageId: null,
      isEmailVerified: false,
      isActive: 'Active',
      themePreference: 'system',
      mustResetPassword: false,
      authVersion: 0,
      createdAt: new Date('2026-05-05T00:00:00.000Z'),
      updatedAt: new Date('2026-05-05T00:00:00.000Z'),
      userProfile: {
        firstName: 'Alex',
        lastName: 'Doe',
        phoneNumber: null,
        address: null,
        profileImage: null,
        profileImageId: null,
        profileImageFile: null,
        bannerImage: null,
        bannerImageId: null,
        bannerImageFile: null,
        profileVisibility: 'UNLOCKED',
      },
    });

    const result = await service.CreateUser(
      {
        firstName: 'Alex',
        lastName: 'Doe',
        email: 'alex@example.com',
        password: 'StrongerPassword123!',
        type: UserType.REGULAR,
      },
      { headers: {}, socket: {} } as any,
      {} as any,
    );

    expect(mockPrisma.user.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          userProfile: {
            create: expect.objectContaining({
              firstName: 'Alex',
              lastName: 'Doe',
            }),
          },
        }),
      }),
    );
    expect(result.user.firstName).toBe('Alex');
    expect(result.user.lastName).toBe('Doe');
  });

  it('signup creates a UserProfile for brand users', async () => {
    const createdBrandUser = {
      id: 'user-1',
      username: 'ada-style',
      role: Role.User,
      type: UserType.BRAND,
      firstName: 'Ada',
      lastName: 'Okafor',
      email: 'ada@example.com',
      status: UserStatus.ACTIVE,
      brand: {
        id: 'brand-1',
        name: 'Ada Style',
        isStoreOpen: false,
        verificationStatus: 'NOT_SUBMITTED',
      },
      brandMemberships: [
        {
          brandId: 'brand-1',
          role: BrandMemberRole.OWNER,
          status: BrandMemberStatus.ACTIVE,
          brand: { id: 'brand-1', name: 'Ada Style' },
        },
      ],
      adminPermissionGrants: [],
      phoneNumber: null,
      address: null,
      brandFullName: 'Ada Style',
      brandDescription: null,
      brandCountry: null,
      brandState: null,
      brandCity: null,
      brandTags: [],
      brandBusinessType: null,
      socialInstagram: null,
      socialFacebook: null,
      socialTwitter: null,
      socialWebsite: null,
      cacNumber: null,
      tin: null,
      ceoNin: null,
      ceoFirstName: null,
      ceoLastName: null,
      companyLocation: null,
      profileImage: null,
      profileImageId: null,
      bannerImage: null,
      bannerImageId: null,
      isEmailVerified: false,
      isActive: 'Active',
      themePreference: 'system',
      mustResetPassword: false,
      authVersion: 0,
      createdAt: new Date('2026-05-05T00:00:00.000Z'),
      updatedAt: new Date('2026-05-05T00:00:00.000Z'),
      userProfile: {
        firstName: 'Ada',
        lastName: 'Okafor',
        phoneNumber: null,
        address: null,
        profileImage: null,
        profileImageId: null,
        profileImageFile: null,
        bannerImage: null,
        bannerImageId: null,
        bannerImageFile: null,
        profileVisibility: 'UNLOCKED',
      },
    };
    mockPrisma.user.findUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(createdBrandUser);
    mockUserHelperService.generateUsernameFromBrand.mockResolvedValue(
      'ada-style',
    );
    mockUserHelperService.generateIndustriNumber.mockResolvedValue('IND-123');
    mockPasswordService.hashPassword.mockResolvedValue('hashed-password');
    mockEmailVerificationHelper.issueVerificationToken.mockReturnValue({
      token: '123456',
      stored: 'digest-123456',
      expiresAt: new Date(),
    });
    mockEmailVerificationHelper.generateVerificationLink.mockReturnValue(
      'https://wiez.test/verify',
    );
    mockEmailService.send.mockResolvedValue({ dispatchStatus: 'QUEUED' });
    mockNotifications.create.mockResolvedValue({});
    mockTokenService.generateTokens.mockResolvedValue({
      accessToken: 'access-token',
    });
    mockPrisma.user.create.mockResolvedValue(createdBrandUser);

    await service.CreateUser(
      {
        firstName: 'Ada',
        lastName: 'Okafor',
        email: 'ada@example.com',
        password: 'StrongerPassword123!',
        type: UserType.BRAND,
        brandFullName: 'Ada Style',
      },
      { headers: {}, socket: {} } as any,
      {} as any,
    );

    expect(mockPrisma.user.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          brand: {
            create: expect.objectContaining({
              name: 'Ada Style',
              industriNumber: 'IND-123',
            }),
          },
          userProfile: {
            create: expect.objectContaining({
              firstName: 'Ada',
              lastName: 'Okafor',
            }),
          },
        }),
      }),
    );
    expect(mockPrisma.brandMember.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          brandId: expect.any(String),
          userId: 'user-1',
          role: 'OWNER',
          status: 'ACTIVE',
          joinedAt: expect.any(Date),
        }),
      }),
    );
  });

  it('profile update writes only whitelisted profile fields', async () => {
    mockPrisma.user.findUnique
      .mockResolvedValueOnce({
        id: 'user-1',
        firstName: 'Old',
        lastName: 'Name',
        phoneNumber: null,
        address: null,
        profileImage: null,
        profileImageId: null,
        bannerImage: null,
        bannerImageId: null,
        profileVisibility: 'UNLOCKED',
      })
      .mockResolvedValueOnce({
        id: 'user-1',
        username: 'alex',
        role: Role.User,
        type: UserType.REGULAR,
        firstName: 'Alex',
        lastName: 'Doe',
        email: 'alex@example.com',
        status: UserStatus.ACTIVE,
        brand: null,
        adminPermissionGrants: [],
        phoneNumber: null,
        address: 'Lagos',
        brandFullName: null,
        brandDescription: null,
        brandCountry: null,
        brandState: null,
        brandCity: null,
        brandTags: [],
        brandBusinessType: null,
        socialInstagram: null,
        socialFacebook: null,
        socialTwitter: null,
        socialWebsite: null,
        cacNumber: null,
        tin: null,
        ceoNin: null,
        ceoFirstName: null,
        ceoLastName: null,
        companyLocation: null,
        profileImage: null,
        profileImageId: null,
        bannerImage: null,
        bannerImageId: null,
        isEmailVerified: true,
        isActive: 'Active',
        themePreference: 'system',
        mustResetPassword: false,
        authVersion: 0,
        createdAt: new Date('2026-05-05T00:00:00.000Z'),
        updatedAt: new Date('2026-05-05T00:00:00.000Z'),
        userProfile: {
          firstName: 'Alex',
          lastName: 'Doe',
          phoneNumber: null,
          address: 'Lagos',
          profileImage: null,
          profileImageId: null,
          profileImageFile: null,
          bannerImage: null,
          bannerImageId: null,
          bannerImageFile: null,
          profileVisibility: 'UNLOCKED',
        },
      });
    mockPrisma.user.update.mockResolvedValue({});
    mockPrisma.userProfile.upsert.mockResolvedValue({});

    await service.updateProfile('user-1', {
      firstName: ' Alex ',
      lastName: ' Doe ',
      address: ' Lagos ',
      username: 'ignored',
    });

    expect(mockPrisma.userProfile.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        update: {
          firstName: 'Alex',
          lastName: 'Doe',
          address: 'Lagos',
        },
      }),
    );
    expect(mockPrisma.user.update).not.toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          firstName: 'Alex',
          lastName: 'Doe',
          address: 'Lagos',
        }),
      }),
    );
  });

  it.each([
    ['email', 'takeover@example.com'],
    ['password', 'new-password'],
    ['role', Role.SuperAdmin],
    ['type', UserType.BRAND],
    ['brandFullName', 'Hijacked Brand'],
    ['socialInstagram', 'https://instagram.com/hijack'],
    ['cacNumber', 'CAC-HIJACK'],
    ['tin', 'TIN-HIJACK'],
    ['ceoNin', 'NIN-HIJACK'],
    ['industriNumber', 'IND-HIJACK'],
  ])('profile update rejects sensitive field %s', async (field, value) => {
    await expect(
      service.updateProfile('user-1', {
        firstName: 'Alex',
        [field]: value,
      } as any),
    ).rejects.toBeInstanceOf(BadRequestException);

    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
    expect(mockPrisma.user.update).not.toHaveBeenCalled();
    expect(mockPrisma.userProfile.upsert).not.toHaveBeenCalled();
  });

  it('profile update rejects foreign profileImageId', async () => {
    mockPrisma.fileUpload.findFirst.mockResolvedValue(null);

    await expect(
      service.updateProfile('user-1', {
        profileImageId: 'other-users-file',
      } as any),
    ).rejects.toBeInstanceOf(ForbiddenException);

    expect(mockPrisma.fileUpload.findFirst).toHaveBeenCalledWith({
      where: { id: 'other-users-file', userId: 'user-1' },
      select: { id: true },
    });
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
  });

  it('profile update accepts owned profileImageId', async () => {
    mockPrisma.fileUpload.findFirst.mockResolvedValue({ id: 'owned-file' });
    const profileUser = {
      id: 'user-1',
      username: 'alex',
      email: 'alex@example.com',
      type: UserType.REGULAR,
      role: Role.User,
      status: UserStatus.ACTIVE,
      isEmailVerified: true,
      isActive: 'Active',
      themePreference: 'system',
      mustResetPassword: false,
      authVersion: 0,
      createdAt: new Date('2026-05-05T00:00:00.000Z'),
      updatedAt: new Date('2026-05-05T00:00:00.000Z'),
      brand: null,
      userProfile: {
        firstName: 'Alex',
        lastName: 'Doe',
        phoneNumber: null,
        address: null,
        profileImage: null,
        profileImageId: 'owned-file',
        profileImageFile: null,
        profilePhotoUpdatedAt: null,
        updatedAt: new Date('2026-05-05T00:00:00.000Z'),
        bannerImage: null,
        bannerImageId: null,
        bannerImageFile: null,
        profileVisibility: 'UNLOCKED',
      },
    };
    mockPrisma.user.findUnique
      .mockResolvedValueOnce({
        id: 'user-1',
        userProfile: {
          firstName: 'Alex',
          lastName: 'Doe',
          profileVisibility: 'UNLOCKED',
        },
      })
      .mockResolvedValueOnce(profileUser);
    mockPrisma.userProfile.upsert.mockResolvedValue({});

    await service.updateProfile('user-1', {
      profileImageId: 'owned-file',
    } as any);

    expect(mockPrisma.fileUpload.findFirst).toHaveBeenCalledWith({
      where: { id: 'owned-file', userId: 'user-1' },
      select: { id: true },
    });
    expect(mockPrisma.userProfile.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        update: expect.objectContaining({
          profileImageId: 'owned-file',
        }),
      }),
    );
  });
});
