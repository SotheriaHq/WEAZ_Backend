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

/**
 * Progressive login lockout policy (OWASP-aligned):
 * - Failed password attempts 1-2: rejected with the generic credentials error.
 * - Attempts 3-6: a temporary lock is applied with escalating wait times
 *   (1m -> 5m -> 15m -> 30m). While locked, the password is not evaluated.
 * - Attempt 7 (max): the account is suspended. The user restores access by
 *   completing a password reset (proof of mailbox ownership) or submitting a
 *   reactivation request.
 * - The attempt counter restarts when failures are older than the rolling
 *   window, and clears on successful password login or password change/reset.
 *
 * Only the password credential is governed here. Google sign-in and email
 * login codes carry their own proofs and rate limits.
 */

export const LOGIN_LOCKOUT_SUSPENSION_REASON =
  'Automatic security suspension: too many failed login attempts';

const AUTO_LOCKOUT_REASON_MARKER = 'Automatic security suspension';

const DEFAULT_MAX_ATTEMPTS = 7;
const DEFAULT_ATTEMPT_WINDOW_HOURS = 24;

/**
 * How long one password evaluation may hold the account. Comfortably above an
 * Argon2 verify plus two writes, and well below the shortest lock (60 s), so a
 * lease can never be mistaken for, or outlast, a real lock.
 */
export const PASSWORD_EVALUATION_LEASE_MS = 10_000;

/**
 * How long an identifier with no password account keeps answering with the
 * suspension notice after its last permitted failure. A real account stays
 * suspended until its owner resets the password; 30 days keeps the two
 * indistinguishable for any realistic probing interval while bounding the
 * table. Pruned by the existing auth cleanup job.
 */
export const SHADOW_SUSPENSION_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/** Lock applied AFTER the Nth consecutive failed attempt, in seconds. */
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

  /**
   * Pre-verification gate. Throws when the account is temporarily locked or
   * was suspended by the lockout policy — the password is never evaluated in
   * those states, which is the point of the lockout.
   */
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

  /**
   * The 429 for a value in `loginLockedUntil`. A remaining wait no longer than
   * the evaluation lease is reported as "in progress": the column holds either
   * a lease or the last seconds of a real lock, and both clear just as soon.
   */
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

  /**
   * Claims the right to evaluate one password for this account.
   *
   * `assertLoginAllowed` reads a snapshot taken before the Argon2 comparison,
   * so concurrent requests arriving inside that window would all be evaluated
   * before the first failure was recorded — the attempt budget multiplied by
   * the number of addresses an attacker can send from. The claim closes that
   * window: one conditional UPDATE writes a short lease into
   * `loginLockedUntil` only while no lock (and no other lease) is active.
   * Exactly one request at a time can hold it, and a request that cannot is
   * refused with the existing lock contract, so clients need no change.
   *
   * Returns the lease expiry to hand back to `releasePasswordEvaluation`, or
   * null when lockout is disabled (no claim made).
   */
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

  /**
   * Releases a lease taken by `claimPasswordEvaluation`. Conditional on the
   * lease value, so it never clears a real lock written by
   * `registerFailedPasswordAttempt` (or a later claimant's lease).
   */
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
        // The lease expires on its own; a failed release only delays the
        // next attempt by at most the lease length.
        this.logger.warn(
          `Login evaluation lease release failed for ${userId}: ${error?.message ?? error}`,
        );
      });
  }

  /**
   * Records a failed password attempt and applies the escalation policy.
   * Restarts the counter when the previous failure fell outside the rolling
   * window. Suspends the account (and revokes refresh tokens) at max attempts.
   */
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
      // Only auto-suspend accounts that are currently ACTIVE so an existing
      // admin suspension (and its reason) is never overwritten.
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

  /** Clears lockout counters after a successful password login. */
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

  /**
   * Prisma update data that clears lockout state after a verified password
   * reset/change. When the account was suspended by this policy, the reset
   * (proof of mailbox ownership) also reactivates it — this keeps a hostile
   * third party from permanently locking someone out of their own account.
   */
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

  /**
   * The one failed-sign-in answer, for a wrong password, an unknown
   * identifier and an account without a password alike. It carries no
   * remaining-attempt count: a count that moves differently for real accounts
   * (another device signing in resets it) would tell them apart.
   */
  buildInvalidCredentialsException(): UnauthorizedException {
    return new UnauthorizedException({
      message: 'Invalid email or password',
      errors: { code: 'INVALID_CREDENTIALS' },
    });
  }

  // ── Identifiers without a password account ────────────────────────────
  //
  // A real account answers a run of wrong passwords with a lock (429) from the
  // 3rd failure and a suspension notice (403) at the last, and answers a
  // concurrent attempt with "in progress". If an identifier with no account
  // kept answering 401, three requests would reveal whether an account exists.
  // These methods give such identifiers the same state machine, held in
  // `LoginIdentifierLockout` under a keyed hash of the identifier.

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

  /**
   * Runs one failed sign-in for an identifier that matches no account with a
   * password. `runDecoy` performs the same password-hash work a real account
   * costs, so the response time does not separate the two. Throws the same
   * lock, suspension and in-progress responses a real account would; returns
   * normally when the caller should answer with the generic 401.
   */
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

  /** Same contract as `claimPasswordEvaluation`, on the identifier row. */
  private async claimShadowEvaluation(key: string): Promise<Date> {
    const now = new Date();
    const leaseUntil = new Date(now.getTime() + PASSWORD_EVALUATION_LEASE_MS);
    const suspensionCutoff = new Date(
      now.getTime() - this.shadowSuspensionRetentionMs(),
    );
    // ON CONFLICT DO NOTHING: concurrent first failures create one row.
    await this.prisma.loginIdentifierLockout.createMany({
      data: [{ identifierHash: key }],
      skipDuplicates: true,
    });
    // An identifier "suspension" outlives the attempt window but not the
    // retention period (see SHADOW_SUSPENSION_RETENTION_MS).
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

  /** Called by the existing auth cleanup job. */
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
