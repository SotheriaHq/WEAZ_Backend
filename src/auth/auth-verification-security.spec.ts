import { BadRequestException, ConflictException } from '@nestjs/common';
import { NotificationType, Role, UserStatus } from '@prisma/client';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { AuthService } from './auth.service';
import { VerifyEmailCodeDto } from './dto/verify-email-code.dto';
import {
  EMAIL_LINK_TTL_MS,
  digestEmailToken,
  emailTokenExpired,
  issueExpiringEmailToken,
} from './email-link-policy';

describe('Email verification boundary', () => {
  const issued = issueExpiringEmailToken();
  const token = issued.token;
  const account = {
    id: 'shopper',
    email: 'shopper@example.com',
    status: UserStatus.ACTIVE,
    authVersion: 7,
    isEmailVerified: false,
    emailVerificationCode: issued.stored,
    emailVerificationFallbackCode: null,
    emailVerificationProofAuthVersion: null,
  };
  let service: AuthService;
  let prisma: { user: { findUnique: jest.Mock; findFirst: jest.Mock; updateMany: jest.Mock } };
  let notify: jest.Mock;
  let send: jest.Mock;

  beforeEach(() => {
    prisma = {
      user: {
        findUnique: jest.fn().mockResolvedValue(account),
        findFirst: jest.fn().mockResolvedValue(null),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
    };
    notify = jest.fn().mockResolvedValue({});
    send = jest.fn();
    service = Object.create(AuthService.prototype) as AuthService;
    Object.assign(service, {
      prisma,
      logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() },
      notifications: { create: notify },
      emailService: { send, getAppName: () => 'ARu' },
      emailVerificationHelper: {
        issueVerificationToken: issueExpiringEmailToken,
        generateVerificationLink: () => 'https://app.example.com/email/verify',
      },
    });
  });

  it.each([null, undefined, '', ' ', [], {}, 123, 'x'.repeat(257), issued.stored])(
    'rejects malformed verification proof before a database lookup',
    async (proof) => {
      await expect(service.verifyEmailByCode(account.email, proof as string))
        .rejects.toBeInstanceOf(BadRequestException);
      expect(prisma.user.findUnique).not.toHaveBeenCalled();
      expect(prisma.user.updateMany).not.toHaveBeenCalled();
    },
  );

  it.each([Role.Admin, Role.SuperAdmin])('uses browser-only proof links and security copy for %s', async (role) => {
    prisma.user.findUnique.mockResolvedValue({ ...account, role });
    send.mockResolvedValue({ dispatchStatus: 'SENT' });
    await service.resendVerificationEmail(account.id);
    expect(send).toHaveBeenCalledWith(account.email, expect.stringMatching(/Admin email/i),
      expect.stringContaining('/admin/verify-email#token='), expect.stringContaining('does not sign you in'), expect.any(Object));
    expect(String(send.mock.calls[0][2])).not.toContain('create designs');
    expect(prisma.user.updateMany.mock.calls[0][0].where).toMatchObject({ role });
  });

  it.each([Role.Admin, Role.SuperAdmin])('returns coarse browser hint and authorized notification target for %s', async (role) => {
    prisma.user.findUnique.mockResolvedValue({ ...account, role });
    await expect(service.verifyEmailByToken(token)).resolves.toEqual({
      message: 'Email verified successfully', browserContinuation: '/admin',
    });
    expect(prisma.user.updateMany.mock.calls[0][0].where).toMatchObject({ role });
    expect(notify).toHaveBeenCalledWith(account.id, NotificationType.SIGNUP, { payload: { action: 'EMAIL_VERIFIED', targetUrl: '/admin' } });
    prisma.user.findUnique.mockResolvedValue(null);
    await expect(service.verifyEmailByToken(token)).rejects.toThrow('Invalid or expired verification link');
  });

  it('binds the write to current proof, identity, status and lifecycle', async () => {
    await expect(service.verifyEmailByToken(token))
      .resolves.toEqual({ message: 'Email verified successfully' });
    expect(prisma.user.findUnique).toHaveBeenCalledWith(expect.objectContaining({
      where: { emailVerificationCode: issued.stored },
    }));
    expect(prisma.user.updateMany).toHaveBeenCalledWith({
      where: {
        id: account.id,
        email: account.email,
        status: UserStatus.ACTIVE,
        authVersion: account.authVersion,
        emailVerificationCode: issued.stored,
        emailVerificationProofAuthVersion: null,
        isEmailVerified: false,
      },
      data: { isEmailVerified: true, emailVerificationCode: null, emailVerificationFallbackCode: null, emailVerificationProofAuthVersion: null },
    });
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith(account.id, NotificationType.SIGNUP, { payload: { action:'EMAIL_VERIFIED', targetUrl:'/settings?tab=account-security' } });
    expect(send).not.toHaveBeenCalled();
  });

  it('requires a matching normalized email for code confirmation and consumes the proof', async () => {
    await expect(service.verifyEmailByCode('  Shopper@Example.COM ', token))
      .resolves.toEqual({ message: 'Email verified successfully' });
    expect(prisma.user.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ email: account.email, emailVerificationCode: issued.stored }),
      data: { isEmailVerified: true, emailVerificationCode: null, emailVerificationFallbackCode: null, emailVerificationProofAuthVersion: null },
    }));
    expect(notify).toHaveBeenCalledWith(account.id, NotificationType.SIGNUP, { payload: { action:'EMAIL_VERIFIED', targetUrl:'/settings?tab=account-security' } });
  });

  it('answers unknown proof, unrelated email and suspended account uniformly', async () => {
    prisma.user.findUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ ...account, isEmailVerified: true })
      .mockResolvedValueOnce({ ...account, status: UserStatus.SUSPENDED });
    for (const email of [account.email, 'unrelated@example.com', account.email]) {
      await expect(service.verifyEmailByCode(email, token))
        .rejects.toThrow('Invalid verification code');
    }
    expect(prisma.user.updateMany).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });

  it('rejects a confirmation that loses the conditional write to a resend or identity change', async () => {
    prisma.user.updateMany.mockResolvedValue({ count: 0 });
    await expect(service.verifyEmailByToken(token)).rejects.toThrow('Invalid or expired verification link');
    expect(prisma.user.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        email: account.email,
        authVersion: account.authVersion,
        emailVerificationCode: issued.stored,
        isEmailVerified: true,
      }),
    }));
    expect(notify).not.toHaveBeenCalled();
  });

  it('acknowledges a live retry only for the same retained proof without repeating side effects', async () => {
    prisma.user.updateMany.mockResolvedValue({ count: 0 });
    prisma.user.findFirst.mockResolvedValue({ id: account.id });
    await expect(service.verifyEmailByToken(token)).resolves.toEqual({ message: 'Email already verified' });
    expect(notify).not.toHaveBeenCalled();
  });

  it('never accepts an expired link even after verification was recorded', async () => {
    const expired = issueExpiringEmailToken(Date.now() - EMAIL_LINK_TTL_MS - 1);
    prisma.user.findUnique.mockResolvedValue({ ...account, isEmailVerified: true });
    await expect(service.verifyEmailByToken(expired.token)).rejects.toThrow(/expired/);
    expect(prisma.user.findUnique).toHaveBeenCalledWith(expect.objectContaining({
      where: { emailVerificationCode: digestEmailToken(expired.token) },
    }));
    expect(prisma.user.updateMany).not.toHaveBeenCalled();
  });

  it('does not send a replacement email when the known proof or account state is stale', async () => {
    prisma.user.updateMany.mockResolvedValue({ count: 0 });
    await expect(service.resendVerificationEmail(account.id)).rejects.toBeInstanceOf(ConflictException);
    expect(send).not.toHaveBeenCalled();
  });

  it('restores the prior proof on a failed resend only if the replacement still belongs to the same account state', async () => {
    send.mockResolvedValue({ dispatchStatus: 'FAILED' });
    await expect(service.resendVerificationEmail(account.id)).rejects.toThrow(/Unable to send/);
    const replacement = prisma.user.updateMany.mock.calls[0][0].data.emailVerificationCode;
    expect(prisma.user.updateMany).toHaveBeenNthCalledWith(2, {
      where: {
        id: account.id, email: account.email, authVersion: account.authVersion,
        status: UserStatus.ACTIVE, isEmailVerified: false, emailVerificationCode: replacement,
        emailVerificationFallbackCode: account.emailVerificationCode,
        emailVerificationProofAuthVersion: account.authVersion,
      },
      data: { emailVerificationCode: account.emailVerificationCode, emailVerificationFallbackCode: null, emailVerificationProofAuthVersion: account.authVersion },
    });
  });

  it('can consume the original proof during a pending resend and clears both proofs', async () => {
    prisma.user.findUnique.mockResolvedValueOnce(null).mockResolvedValueOnce({
      ...account, emailVerificationProofAuthVersion: account.authVersion,
    });
    await expect(service.verifyEmailByToken(token)).resolves.toEqual({ message: 'Email verified successfully' });
    expect(prisma.user.updateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({ emailVerificationFallbackCode: issued.stored, isEmailVerified: false }),
      data: { isEmailVerified: true, emailVerificationCode: null, emailVerificationFallbackCode: null, emailVerificationProofAuthVersion: null },
    });
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it('rejects the fallback after a security-version change', async () => {
    prisma.user.findUnique.mockResolvedValueOnce(null).mockResolvedValueOnce({
      ...account, emailVerificationProofAuthVersion: account.authVersion - 1,
    });
    await expect(service.verifyEmailByToken(token)).rejects.toThrow('Invalid or expired verification link');
    expect(prisma.user.updateMany).not.toHaveBeenCalled();
  });

  it('does not clobber the newer proof when an earlier resend result arrives late', async () => {
    prisma.user.updateMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });
    send.mockResolvedValue({ dispatchStatus: 'SENT' });
    await service.resendVerificationEmail(account.id);
    const initial = prisma.user.updateMany.mock.calls[0][0];
    const completion = prisma.user.updateMany.mock.calls[1][0];
    expect(initial.data.emailVerificationFallbackCode).toBe(issued.stored);
    expect(completion.where.emailVerificationCode).toBe(initial.data.emailVerificationCode);
    expect(completion.where.emailVerificationFallbackCode).toBe(issued.stored);
    expect(prisma.user.updateMany).toHaveBeenCalledTimes(2);
  });

  it('treats tokens issued before expiry existed as expired', () => {
    expect(emailTokenExpired('a'.repeat(48))).toBe(true);
    expect(emailTokenExpired(token)).toBe(false);
  });

  it.each([
    {},
    { email: 'shopper@example.com', code: null },
    { email: [], code: token },
    { email: 'bad', code: token },
  ])('rejects malformed HTTP verification payload', async (payload) => {
    expect(await validate(plainToInstance(VerifyEmailCodeDto, payload))).not.toHaveLength(0);
  });
});
