import { ExecutionContext, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ConfigService } from '@nestjs/config';
import {
  ThrottlerGuard,
  ThrottlerModuleOptions,
  ThrottlerStorage,
} from '@nestjs/throttler';
import { shouldEnforceThrottling } from 'src/common/logging/pino.config';
import { getJwtVerificationSecrets } from 'src/common/config/jwt-secrets';
import { IS_PUBLIC_KEY } from '../decorator/is-public.decorator';
import { THROTTLE_BY_CLIENT_ADDRESS_KEY } from '../decorator/throttle-by-client-address.decorator';
import {
  buildTracker,
  extractAccessToken,
  resolveVerifiedUserId,
} from './throttler-identity';

@Injectable()
export class AppThrottlerGuard extends ThrottlerGuard {
  private readonly cookieName: string;
  private verificationSecrets: readonly string[] | null = null;

  constructor(
    options: ThrottlerModuleOptions,
    storageService: ThrottlerStorage,
    reflector: Reflector,
    private readonly configService: ConfigService,
  ) {
    super(options, storageService, reflector);
    this.cookieName = this.configService.get<string>(
      'ACCESS_TOKEN_COOKIE',
      'accessToken',
    );
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (!shouldEnforceThrottling()) {
      return true;
    }

    return Boolean(await super.canActivate(context));
  }

  private getSecrets(): readonly string[] {
    if (this.verificationSecrets) return this.verificationSecrets;
    try {
      this.verificationSecrets = getJwtVerificationSecrets(this.configService);
    } catch {
      this.verificationSecrets = [];
    }
    return this.verificationSecrets;
  }

  private countsByClientAddress(context: ExecutionContext): boolean {
    const targets = [context.getHandler(), context.getClass()];
    return Boolean(
      this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, targets) &&
        this.reflector.getAllAndOverride<boolean>(
          THROTTLE_BY_CLIENT_ADDRESS_KEY,
          targets,
        ),
    );
  }

  protected async getTracker(
    req: Record<string, unknown>,
    context?: ExecutionContext,
  ): Promise<string> {
    const ip = String(
      req.ip ?? (req.ips as string[] | undefined)?.[0] ?? 'unknown',
    );

    if (context && this.countsByClientAddress(context)) {
      return buildTracker(null, ip);
    }

    const attached = req.user as { id?: string; sub?: string } | undefined;
    const attachedId = attached?.id ?? attached?.sub;
    if (attachedId) {
      return buildTracker(attachedId, ip);
    }

    const token = extractAccessToken(req, this.cookieName);
    const userId = resolveVerifiedUserId(token, this.getSecrets());
    return buildTracker(userId, ip);
  }
}
