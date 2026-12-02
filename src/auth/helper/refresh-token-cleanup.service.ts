import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { PrismaService } from 'src/prisma/prisma.service';
import { LoginLockoutService } from './login-lockout.service';

@Injectable()
export class RefreshTokenCleanupService {
  private readonly logger = new Logger(RefreshTokenCleanupService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly loginLockout: LoginLockoutService,
  ) {}

  @Cron(CronExpression.EVERY_6_HOURS)
  async pruneExpiredRefreshTokens() {
    try {
      const refreshResult = await this.prisma.refreshToken.deleteMany({
        where: { expiresAt: { lt: new Date() } },
      });
      if (refreshResult.count > 0) {
        this.logger.log(
          `Pruned ${refreshResult.count} expired refresh sessions`,
        );
      }

      const historyCutoff = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
      await this.prisma.securitySessionHistory.deleteMany({ where: { OR: [
        { endedAt: { lt: historyCutoff } }, { endedAt: null, expiresAt: { lt: historyCutoff } },
      ] } });

      const passwordResetResult =
        await this.prisma.passwordResetToken.deleteMany({
          where: {
            OR: [
              { expiresAt: { lt: new Date() } },
              {
                usedAt: {
                  lt: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000),
                },
              },
            ],
          },
        });
      if (passwordResetResult.count > 0) {
        this.logger.log(
          `Pruned ${passwordResetResult.count} expired/used password reset tokens`,
        );
      }

      // Identifier lockout rows: kept for the attempt window, or for the
      // suspension retention period once suspended. Refresh reuse evidence
      // needs no pruning of its own: it is the session row's generation and
      // lives exactly as long as the session.
      const identifierLockouts =
        await this.loginLockout.pruneIdentifierLockouts();
      if (identifierLockouts > 0) {
        this.logger.log(
          `Pruned ${identifierLockouts} expired sign-in identifier lockouts`,
        );
      }
    } catch (error: any) {
      this.logger.warn(
        `Failed to prune auth artifacts: ${error?.message ?? error}`,
      );
    }
  }
}
