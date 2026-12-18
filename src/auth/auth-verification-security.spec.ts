import { BadRequestException, ConflictException } from '@nestjs/common';
import { UserStatus } from '@prisma/client';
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
        isEmailVerified: false,
      },
      data: { isEmailVerified: true },
    });
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it('requires a matching normalized email for code confirmation and consumes the proof', async () => {
    await expect(service.verifyEmailByCode('  Shopper@Example.COM ', token))
      .resolves.toEqual({ message: 'Email verified successfully' });
    expect(prisma.user.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ email: account.email, emailVerificationCode: issued.stored }),
      data: { isEmailVerified: true, emailVerificationCode: null },
    }));
  });

  it('answers unknown proof, unrelated email and suspended account uniformly', async () => {
    prisma.user.findUnique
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
      },
      data: { emailVerificationCode: account.emailVerificationCode },
    });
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
