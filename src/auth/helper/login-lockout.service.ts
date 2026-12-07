import {
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import { UserStatus } from '@prisma/client';
import { createHmac } from 'crypto';
import { PrismaService } from 'src/prisma/prisma.service';
import {
  AUTO_LOCKOUT_REASON_MARKER,
  LOGIN_LOCKOUT_SUSPENSION_REASON,
} from './login-lockout.constants';


export { LOGIN_LOCKOUT_SUSPENSION_REASON };

const DEFAULT_MAX_ATTEMPTS = 7;
const DEFAULT_ATTEMPT_WINDOW_HOURS = 24;

export const PASSWORD_EVALUATION_LEASE_MS = 10_000;

export const SHADOW_SUSPENSION_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

const LOCK_SCHEDULE_SECONDS: Record<number, number> = {
  3: 60,
  4: 5 * 60,
  5: 15 * 60,
  6: 30 * 60,
};

export interface LoginLockoutUserState {
  id: string;
  status: UserStatus;
  adminSuspendedReason?: string | null;
  failedLoginAttempts: number;
  lastFailedLoginAt: Date | null;
  loginLockedUntil: Date | null;
}

export interface FailedLoginAttemptResult {
  attempts: number;
  attemptsRemaining: number;
  lockSeconds: number | null;
  lockedUntil: Date | null;
  suspended: boolean;
}

@Injectable()
export class LoginLockoutService {
  private readonly logger = new Logger(LoginLockoutService.name);

  constructor(private readonly prisma: PrismaService) {}

  isEnabled(): boolean {
    return (
      String(process.env.LOGIN_LOCKOUT_ENABLED ?? 'true')
        .trim()
        .toLowerCase() !== 'false'
    );
  }

  getMaxAttempts(): number {
    const configured = Number(process.env.LOGIN_LOCKOUT_MAX_ATTEMPTS ?? '');
    if (Number.isInteger(configured) && configured >= 3 && configured <= 20) {
      return configured;
    }
    return DEFAULT_MAX_ATTEMPTS;
  }

  private getAttemptWindowMs(): number {
    const configured = Number(
      process.env.LOGIN_LOCKOUT_ATTEMPT_WINDOW_HOURS ?? '',
    );
    const hours =
      Number.isFinite(configured) && configured > 0
        ? configured
        : DEFAULT_ATTEMPT_WINDOW_HOURS;
    return hours * 60 * 60 * 1000;
  }

  getLockSecondsForAttempts(attempts: number): number | null {
    if (attempts < 3) {
      return null;
    }
    return LOCK_SCHEDULE_SECONDS[attempts] ?? LOCK_SCHEDULE_SECONDS[6];
  }

  isAutoLockoutSuspension(reason: string | null | undefined): boolean {
    return String(reason ?? '').startsWith(AUTO_LOCKOUT_REASON_MARKER);
  }

  describeWait(totalSeconds: number): string {
    if (totalSeconds < 90) {
      return `${Math.max(1, Math.round(totalSeconds))} seconds`;
    }
    const minutes = Math.ceil(totalSeconds / 60);
    return `${minutes} minutes`;
  }

  assertLoginAllowed(user: LoginLockoutUserState): void {
    if (!this.isEnabled()) {
      return;
    }

    if (
      user.status === UserStatus.SUSPENDED &&
      this.isAutoLockoutSuspension(user.adminSuspendedReason)
    ) {
      throw this.buildSuspendedException();
    }

    const lockedUntil = user.loginLockedUntil;
    if (lockedUntil && lockedUntil.getTime() > Date.now()) {
      throw this.buildTemporaryLockException(lockedUntil);
    }
  }

  private buildTemporaryLockException(lockedUntil: Date): HttpException {
    const retryAfterSeconds = Math.max(
      1,
      Math.ceil((lockedUntil.getTime() - Date.now()) / 1000),
    );
    const evaluationInProgress =
      retryAfterSeconds * 1000 <= PASSWORD_EVALUATION_LEASE_MS;
    return new HttpException(
      {
        message: evaluationInProgress
          ? 'Another sign-in attempt for this account is in progress. Try again in a moment.'
          : `Too many failed sign-in attempts. Try again in ${this.describeWait(retryAfterSeconds)}.`,
        errors: {
          code: 'LOGIN_TEMPORARILY_LOCKED',
          retryAfterSeconds,
          lockedUntil: lockedUntil.toISOString(),
        },
      },
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }

  async claimPasswordEvaluation(userId: string): Promise<Date | null> {
    if (!this.isEnabled()) {
      return null;
    }

    const now = new Date();
    const leaseUntil = new Date(now.getTime() + PASSWORD_EVALUATION_LEASE_MS);
    const claimed = await this.prisma.user.updateMany({
      where: {
        id: userId,
        OR: [{ loginLockedUntil: null }, { loginLockedUntil: { lte: now } }],
      },
      data: { loginLockedUntil: leaseUntil },
    });
    if (claimed.count === 1) {
      return leaseUntil;
    }

    const current = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { loginLockedUntil: true },
    });
    throw this.buildTemporaryLockException(
      current?.loginLockedUntil ?? leaseUntil,
    );
  }

  async releasePasswordEvaluation(
    userId: string,
    leaseUntil: Date | null,
  ): Promise<void> {
    if (!leaseUntil) {
      return;
    }
    await this.prisma.user
      .updateMany({
        where: { id: userId, loginLockedUntil: leaseUntil },
        data: { loginLockedUntil: null },
      })
      .catch((error) => {
        this.logger.warn(
          `Login evaluation lease release failed for ${userId}: ${error?.message ?? error}`,
        );
      });
  }

  async registerFailedPasswordAttempt(
    user: LoginLockoutUserState,
  ): Promise<FailedLoginAttemptResult> {
    const now = new Date();
    const maxAttempts = this.getMaxAttempts();
    const windowExpired =
      !!user.lastFailedLoginAt &&
      now.getTime() - user.lastFailedLoginAt.getTime() >
        this.getAttemptWindowMs();

    const updated = await this.prisma.user.update({
      where: { id: user.id },
      data: windowExpired
        ? { failedLoginAttempts: 1, lastFailedLoginAt: now }
        : {
            failedLoginAttempts: { increment: 1 },
            lastFailedLoginAt: now,
          },
      select: { failedLoginAttempts: true },
    });

    const attempts = updated.failedLoginAttempts;
    const attemptsRemaining = Math.max(0, maxAttempts - attempts);

    if (attempts >= maxAttempts) {
      await this.prisma.$transaction([
        this.prisma.user.updateMany({
          where: { id: user.id, status: UserStatus.ACTIVE },
          data: {
            status: UserStatus.SUSPENDED,
            adminSuspendedAt: now,
            adminSuspendedReason: LOGIN_LOCKOUT_SUSPENSION_REASON,
            loginLockedUntil: null,
          },
        }),
        this.prisma.refreshToken.deleteMany({ where: { userId: user.id } }),
      ]);

      this.logger.warn(
        `Account ${user.id} suspended after ${attempts} failed login attempts`,
      );

      return {
        attempts,
        attemptsRemaining: 0,
        lockSeconds: null,
        lockedUntil: null,
        suspended: true,
      };
    }

    const lockSeconds = this.getLockSecondsForAttempts(attempts);
    let lockedUntil: Date | null = null;
    if (lockSeconds) {
      lockedUntil = new Date(now.getTime() + lockSeconds * 1000);
      await this.prisma.user.update({
        where: { id: user.id },
        data: { loginLockedUntil: lockedUntil },
      });
    }

    return {
      attempts,
      attemptsRemaining,
      lockSeconds,
      lockedUntil,
      suspended: false,
    };
  }

  async registerSuccessfulLogin(user: {
    id: string;
    failedLoginAttempts: number;
    loginLockedUntil: Date | null;
  }): Promise<void> {
    if (!user.failedLoginAttempts && !user.loginLockedUntil) {
      return;
    }

    await this.prisma.user
      .update({
        where: { id: user.id },
        data: {
          failedLoginAttempts: 0,
          lastFailedLoginAt: null,
          loginLockedUntil: null,
        },
      })
      .catch((error) => {
        this.logger.error('Failed to reset login lockout counters', error);
      });
  }

  getPasswordResetClearData(wasAutoLockoutSuspended: boolean): Record<
    string,
    unknown
  > {
    return {
      failedLoginAttempts: 0,
      lastFailedLoginAt: null,
      loginLockedUntil: null,
      ...(wasAutoLockoutSuspended
        ? {
            status: UserStatus.ACTIVE,
            adminSuspendedAt: null,
            adminSuspendedReason: null,
          }
        : {}),
    };
  }

  buildSuspendedException(): HttpException {
    return new HttpException(
      {
        message:
          'This account has been suspended after too many failed sign-in attempts. Reset your password to restore access, or submit a reactivation request.',
        errors: { code: 'ACCOUNT_SUSPENDED_LOGIN_LOCKOUT' },
      },
      HttpStatus.FORBIDDEN,
    );
  }

  buildJustLockedException(result: FailedLoginAttemptResult): HttpException {
    const retryAfterSeconds = result.lockSeconds ?? 60;
    return new HttpException(
      {
        message: `Invalid email or password. Sign-in is paused for ${this.describeWait(retryAfterSeconds)} after ${result.attempts} failed attempts.`,
        errors: {
          code: 'LOGIN_TEMPORARILY_LOCKED',
          retryAfterSeconds,
          lockedUntil: result.lockedUntil?.toISOString() ?? null,
        },
      },
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }

  buildInvalidCredentialsException(): UnauthorizedException {
    return new UnauthorizedException({
      message: 'Invalid email or password',
      errors: { code: 'INVALID_CREDENTIALS' },
    });
  }


  private identifierKey(identifier: string): string {
    const secret =
      process.env.REFRESH_TOKEN_HASH_SECRET?.trim() ||
      process.env.JWT_ACCESS_SECRET?.trim() ||
      'aru-local-login-identifier';
    return createHmac('sha256', secret)
      .update(
        `aru.login-identifier.v1|${identifier.normalize('NFKC').trim().toLowerCase()}`,
      )
      .digest('hex');
  }

  private shadowSuspensionRetentionMs(): number {
    return SHADOW_SUSPENSION_RETENTION_MS;
  }

  async registerUnmatchedIdentifierFailure(
    identifier: string,
    runDecoy: () => Promise<unknown>,
  ): Promise<void> {
    if (!this.isEnabled()) {
      await runDecoy();
      return;
    }

    const key = this.identifierKey(identifier);
    const before = await this.prisma.loginIdentifierLockout.findUnique({
      where: { identifierHash: key },
    });
    this.assertShadowAllowed(before);

    const lease = await this.claimShadowEvaluation(key);
    try {
      const fresh = await this.prisma.loginIdentifierLockout.findUnique({
        where: { identifierHash: key },
      });
      this.assertShadowAllowed(fresh ? { ...fresh, lockedUntil: null } : null);

      await runDecoy();

      const now = new Date();
      const windowExpired =
        !fresh?.lastFailedAt ||
        now.getTime() - fresh.lastFailedAt.getTime() >
          this.getAttemptWindowMs();
      const updated = await this.prisma.loginIdentifierLockout.update({
        where: { identifierHash: key },
        data: windowExpired
          ? { failedAttempts: 1, lastFailedAt: now }
          : { failedAttempts: { increment: 1 }, lastFailedAt: now },
        select: { failedAttempts: true },
      });
      const attempts = updated.failedAttempts;
      const maxAttempts = this.getMaxAttempts();

      if (attempts >= maxAttempts) {
        await this.prisma.loginIdentifierLockout.update({
          where: { identifierHash: key },
          data: { suspendedAt: now, lockedUntil: null },
        });
        throw this.buildSuspendedException();
      }

      const lockSeconds = this.getLockSecondsForAttempts(attempts);
      if (lockSeconds) {
        const lockedUntil = new Date(now.getTime() + lockSeconds * 1000);
        await this.prisma.loginIdentifierLockout.update({
          where: { identifierHash: key },
          data: { lockedUntil },
        });
        throw this.buildJustLockedException({
          attempts,
          attemptsRemaining: Math.max(0, maxAttempts - attempts),
          lockSeconds,
          lockedUntil,
          suspended: false,
        });
      }
    } finally {
      await this.prisma.loginIdentifierLockout
        .updateMany({
          where: { identifierHash: key, lockedUntil: lease },
          data: { lockedUntil: null },
        })
        .catch((error) => {
          this.logger.warn(
            `Identifier evaluation lease release failed: ${error?.message ?? error}`,
          );
        });
    }
  }

  private assertShadowAllowed(
    state: { lockedUntil: Date | null; suspendedAt: Date | null } | null,
  ): void {
    if (!state) return;
    if (
      state.suspendedAt &&
      Date.now() - state.suspendedAt.getTime() <
        this.shadowSuspensionRetentionMs()
    ) {
      throw this.buildSuspendedException();
    }
    if (state.lockedUntil && state.lockedUntil.getTime() > Date.now()) {
      throw this.buildTemporaryLockException(state.lockedUntil);
    }
  }

  private async claimShadowEvaluation(key: string): Promise<Date> {
    const now = new Date();
    const leaseUntil = new Date(now.getTime() + PASSWORD_EVALUATION_LEASE_MS);
    const suspensionCutoff = new Date(
      now.getTime() - this.shadowSuspensionRetentionMs(),
    );
    await this.prisma.loginIdentifierLockout.createMany({
      data: [{ identifierHash: key }],
      skipDuplicates: true,
    });
    await this.prisma.loginIdentifierLockout.updateMany({
      where: { identifierHash: key, suspendedAt: { lt: suspensionCutoff } },
      data: { suspendedAt: null, failedAttempts: 0, lastFailedAt: null },
    });
    const claimed = await this.prisma.loginIdentifierLockout.updateMany({
      where: {
        identifierHash: key,
        suspendedAt: null,
        OR: [{ lockedUntil: null }, { lockedUntil: { lte: now } }],
      },
      data: { lockedUntil: leaseUntil },
    });
    if (claimed.count === 1) {
      return leaseUntil;
    }
    const current = await this.prisma.loginIdentifierLockout.findUnique({
      where: { identifierHash: key },
    });
    this.assertShadowAllowed(current);
    throw this.buildTemporaryLockException(current?.lockedUntil ?? leaseUntil);
  }

  async pruneIdentifierLockouts(now = new Date()): Promise<number> {
    const result = await this.prisma.loginIdentifierLockout.deleteMany({
      where: {
        OR: [
          {
            suspendedAt: null,
            updatedAt: {
              lt: new Date(now.getTime() - this.getAttemptWindowMs()),
            },
          },
          {
            suspendedAt: {
              lt: new Date(now.getTime() - this.shadowSuspensionRetentionMs()),
            },
          },
        ],
      },
    });
    return result.count;
  }
}
