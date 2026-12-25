import { consumePrivateVerifiedPassword, type PrivateVerifiedPassword } from '../access/private-commerce-password-proof';
import { authorizePrivateSessionMint, verifyPrivateSessionBinding } from '../access/private-commerce-session-authority';
import type { readPrivateApiScope } from 'src/finance/isolated-commerce-api-readiness';
import { issueOfflineLogoutProof, readOfflineLogoutProof } from './offline-logout-proof';
import { withSecurityTransaction } from 'src/auth/access/transactional-enforcement';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'crypto';
import {
  Injectable,
  UnauthorizedException,
  ConflictException,
  ServiceUnavailableException,
  Logger,
  Optional,
} from '@nestjs/common';
import { MonitoringService } from 'src/monitoring/monitoring.service';
import { JwtService } from '@nestjs/jwt';
import { Prisma, RefreshToken } from '@prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';
import * as bcrypt from 'bcrypt';
import { v4 as uuidv4 } from 'uuid';
import { Request, Response } from 'express';
import {
  AuthUser,
  authTokenClaimsSelect,
  buildAuthTokenPayload,
} from './prisma-select.helper';
import { ConfigService } from '@nestjs/config';
import { isNonLocalEnvironment } from 'src/common/utils/web-app-url';
import { isHttpsRequest } from 'src/common/middleware/security-headers';
import { getJwtVerificationSecrets } from 'src/common/config/jwt-secrets';
import { lockSecurityAccount } from '../access/lock-security-account';
import { lockCurrentSecurityActor, type SecurityActor } from '../access/security-actor';
import { rememberPasswordCommand } from '../access/command-response-boundary';
import { getLiveCommandOperation } from '../access/command-response-boundary';
import { assertCurrentSelfCommand } from '../access/current-self-command';
import { getLiveSecurityContext } from '../access/security-request-context';

const DEFAULT_ACCESS_TOKEN_COOKIE = 'accessToken';
const DEFAULT_REFRESH_TOKEN_COOKIE = 'refreshToken';
const DEFAULT_ACCESS_TOKEN_TTL_SECONDS = 15 * 60; // 15 minutes
const DEFAULT_REFRESH_TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const ADMIN_REFRESH_TOKEN_TTL_MS = 5 * 60 * 60 * 1000; // 5 hours for admin roles
const ADMIN_ABSOLUTE_SESSION_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours absolute cap
const DEFAULT_BCRYPT_ROUNDS = 10;

export type PasswordSessionRotation = {
  accessToken: string;
  refreshToken: string;
  ttl: number;
  originalActor: SecurityActor;
  replacementActor: SecurityActor;
};

const HMAC_REFRESH_HASH_PREFIX = 'hmac1:';

const REFRESH_LINEAGE_CONTEXT = 'aru.refresh-lineage.v1';

export const REFRESH_ROTATION_RACE_WINDOW_MS = 30_000;

export const REFRESH_REUSE_ENDED_REASON = 'REFRESH_REUSE_DETECTED';

type PresentedRefresh =
  | { kind: 'current' }
  | { kind: 'replayed'; generation: number }
  | { kind: 'invalid' };

@Injectable()
export class TokenService {
  private readonly logger = new Logger(TokenService.name);

  constructor(
    private readonly jwtService: JwtService,
    private readonly prisma: PrismaService,
    private readonly configService: ConfigService,
    @Optional() private readonly monitoring?: MonitoringService,
  ) {}

  private parsePositiveNumber(
    value: string | undefined,
    fallback: number,
  ): number {
    if (!value) {
      return fallback;
    }
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      return fallback;
    }
    return parsed;
  }

  private get accessTokenSecret(): string {
    const secret = this.configService.get<string>('JWT_ACCESS_SECRET');
    if (!secret) {
      this.logger.error('JWT_ACCESS_SECRET is not configured');
      throw new Error('Authentication configuration error');
    }
    return secret;
  }

  private get accessTokenCookieName(): string {
    return this.configService.get<string>(
      'ACCESS_TOKEN_COOKIE',
      DEFAULT_ACCESS_TOKEN_COOKIE,
    );
  }

  private get refreshTokenCookieName(): string {
    return this.configService.get<string>(
      'REFRESH_TOKEN_COOKIE',
      DEFAULT_REFRESH_TOKEN_COOKIE,
    );
  }

  private isSecureCookieFor(res: Response): boolean {
    return (
      this.configService.get<string>('NODE_ENV', '').toLowerCase() ===
        'production' || isHttpsRequest(res.req)
    );
  }

  private get accessTokenTtlSeconds(): number {
    return this.parsePositiveNumber(
      this.configService.get<string>('JWT_ACCESS_TTL_SECONDS'),
      DEFAULT_ACCESS_TOKEN_TTL_SECONDS,
    );
  }

  private get refreshTokenTtlMilliseconds(): number {
    return this.parsePositiveNumber(
      this.configService.get<string>('JWT_REFRESH_TTL_MS'),
      DEFAULT_REFRESH_TOKEN_TTL_MS,
    );
  }

  private get bcryptRounds(): number {
    return this.parsePositiveNumber(
      this.configService.get<string>('REFRESH_TOKEN_BCRYPT_ROUNDS'),
      DEFAULT_BCRYPT_ROUNDS,
    );
  }

  private get refreshTokenHashSecret(): string {
    const configured = this.configService
      .get<string>('REFRESH_TOKEN_HASH_SECRET')
      ?.trim();
    if (configured) return configured;

    if (isNonLocalEnvironment()) {
      this.logger.error(
        'REFRESH_TOKEN_HASH_SECRET is not configured. Refusing to pepper refresh tokens with JWT_ACCESS_SECRET: rotating that secret would sign out every user.',
      );
      throw new Error('Authentication configuration error');
    }

    return this.accessTokenSecret;
  }

  private get refreshTokenHashVerificationSecrets(): string[] {
    const candidates = [
      this.configService.get<string>('REFRESH_TOKEN_HASH_SECRET')?.trim(),
      this.configService
        .get<string>('REFRESH_TOKEN_HASH_SECRET_PREVIOUS')
        ?.trim(),
      this.configService.get<string>('JWT_ACCESS_SECRET')?.trim(),
      this.configService.get<string>('JWT_ACCESS_SECRET_PREVIOUS')?.trim(),
    ];

    return Array.from(
      new Set(candidates.filter((value): value is string => Boolean(value))),
    );
  }

  private hashRefreshSecretWith(secret: string, key: string): string {
    const digest = createHmac('sha256', key).update(secret).digest('hex');
    return `${HMAC_REFRESH_HASH_PREFIX}${digest}`;
  }

  private hashRefreshSecret(secret: string): string {
    return this.hashRefreshSecretWith(secret, this.refreshTokenHashSecret);
  }

  private async verifyRefreshSecret(
    secret: string,
    storedHash: string,
  ): Promise<boolean> {
    if (storedHash?.startsWith(HMAC_REFRESH_HASH_PREFIX)) {
      const actual = Buffer.from(storedHash);
      let matched = false;
      for (const key of this.refreshTokenHashVerificationSecrets) {
        const expected = Buffer.from(this.hashRefreshSecretWith(secret, key));
        if (
          expected.length === actual.length &&
          timingSafeEqual(expected, actual)
        ) {
          matched = true;
        }
      }
      return matched;
    }
    return bcrypt.compare(secret, storedHash);
  }

  private get refreshLineageKeys(): string[] {
    const previous = this.configService
      .get<string>('REFRESH_TOKEN_HASH_SECRET_PREVIOUS')
      ?.trim();
    return Array.from(
      new Set(
        [this.refreshTokenHashSecret, previous].filter((key): key is string =>
          Boolean(key),
        ),
      ),
    );
  }

  private refreshLineageTag(
    key: string,
    sessionId: string,
    generation: number,
    nonceHex: string,
    authVersion: number,
  ): Buffer {
    return createHmac('sha256', key)
      .update(
        `${REFRESH_LINEAGE_CONTEXT}|${sessionId.toLowerCase()}|${authVersion}|${generation}|${nonceHex}`,
      )
      .digest()
      .subarray(0, 16);
  }

  private mintRefreshSecret(
    sessionId: string,
    generation: number,
    authVersion: number,
  ): string {
    if (
      !Number.isSafeInteger(generation) ||
      generation < 0 ||
      generation > 0xffffffff
    ) {
      throw new Error('Refresh generation out of range');
    }
    const prefix = Buffer.alloc(4);
    prefix.writeUInt32BE(generation);
    const nonce = randomBytes(12);
    const tag = this.refreshLineageTag(
      this.refreshTokenHashSecret,
      sessionId,
      generation,
      nonce.toString('hex'),
      authVersion,
    );
    return Buffer.concat([prefix, nonce, tag]).toString('hex');
  }

  private authenticRefreshGeneration(
    sessionId: string,
    secret: string,
    authVersion: number,
  ): number | null {
    const bytes = Buffer.from(secret, 'hex');
    if (bytes.length !== 32) return null;
    const generation = bytes.readUInt32BE(0);
    const nonceHex = bytes.subarray(4, 16).toString('hex');
    const tag = bytes.subarray(16);
    let matched = false;
    for (const key of this.refreshLineageKeys) {
      if (
        timingSafeEqual(
          tag,
          this.refreshLineageTag(
            key,
            sessionId,
            generation,
            nonceHex,
            authVersion,
          ),
        )
      ) {
        matched = true;
      }
    }
    return matched ? generation : null;
  }

  private async classifyPresentedRefresh(
    secret: string,
    stored: RefreshToken,
  ): Promise<PresentedRefresh> {
    if (await this.verifyRefreshSecret(secret, stored.tokenHash))
      return { kind: 'current' };
    const generation = this.authenticRefreshGeneration(
      stored.id,
      secret,
      stored.issuedAuthVersion,
    );
    if (generation !== null && generation < stored.refreshGeneration) {
      return { kind: 'replayed', generation };
    }
    return { kind: 'invalid' };
  }

  private async containRefreshReuse(
    tx: Prisma.TransactionClient,
    stored: RefreshToken,
  ): Promise<number> {
    const children = await tx.refreshToken.findMany({
      where: { parentSessionId: stored.id, userId: stored.userId },
      select: { id: true },
    });
    const familyIds = [stored.id, ...children.map((child) => child.id)];
    await tx.securitySessionHistory.updateMany({
      where: { id: { in: familyIds }, userId: stored.userId, endedAt: null },
      data: { endedAt: new Date(), endedReason: REFRESH_REUSE_ENDED_REASON },
    });
    await tx.refreshToken.deleteMany({
      where: { id: stored.id, userId: stored.userId },
    });
    return familyIds.length;
  }

  private isMobileClient(req: Request): boolean {
    const platformHeader = req.headers['x-client-platform'];
    const value = Array.isArray(platformHeader)
      ? platformHeader[0]
      : platformHeader;
    return typeof value === 'string' && value.toLowerCase().includes('mobile');
  }

  private extractClientIp(req: Request): string | null {
    return req.ip || req.socket?.remoteAddress || null;
  }

  private describeRequestLocation(req: Request): string | null {
    const readHeaderValue = (name: string) => {
      const value = req.headers[name];
      if (Array.isArray(value)) {
        return String(value[0] ?? '').trim();
      }
      return typeof value === 'string' ? value.trim() : '';
    };
    const city =
      readHeaderValue('x-vercel-ip-city') || readHeaderValue('cf-ipcity');
    const country =
      readHeaderValue('x-vercel-ip-country') ||
      readHeaderValue('cf-ipcountry') ||
      readHeaderValue('x-appengine-country');
    const parts = [city, country].filter(Boolean);
    return parts.length > 0 ? parts.join(', ') : null;
  }

  private attachAuthCookies(
    res: Response,
    accessToken: string,
    refreshToken: string,
    refreshTokenTtlMs: number,
    accessTtlSeconds = this.accessTokenTtlSeconds,
  ) {
    const secure = this.isSecureCookieFor(res);
    res.cookie(this.refreshTokenCookieName, refreshToken, {
      httpOnly: true,
      secure,
      sameSite: 'strict',
      maxAge: refreshTokenTtlMs,
      path: '/',
    });

    res.cookie(this.accessTokenCookieName, accessToken, {
      httpOnly: true,
      secure,
      sameSite: 'strict',
      maxAge: accessTtlSeconds * 1000,
      path: '/',
    });
  }

  private getRefreshTtlForUser(user: Pick<AuthUser, 'role'>): number {
    if (user.role === 'SuperAdmin' || user.role === 'Admin') {
      return ADMIN_REFRESH_TOKEN_TTL_MS;
    }
    return this.refreshTokenTtlMilliseconds;
  }

  private isAdminRole(role: string): boolean {
    return role === 'SuperAdmin' || role === 'Admin';
  }

  private securityDevice(req: Request, userId: string) {
    const parseDevice = (val: unknown): string | null =>
      typeof val === 'string' && /^[a-zA-Z0-9_-]{16,128}$/.test(val) ? val : null;
    const deviceId =
      parseDevice(req.headers['x-aru-security-device']) ??
      parseDevice(req.headers['x-wiez-security-device']);

    const parseName = (val: unknown): string | null =>
      typeof val === 'string' ? val.replace(/[\x00-\x1f\x7f]/g, '').slice(0, 80).trim() || null : null;
    const deviceName =
      parseName(req.headers['x-aru-device-name']) ??
      parseName(req.headers['x-wiez-device-name']);

    return {
      deviceKey: deviceId ? createHash('sha256').update(`${userId}:${deviceId}`).digest('hex') : null,
      deviceName,
    };
  }

  private async issueRefreshToken(
    userId: string, issuedAuthVersion: number, req: Request, ttlMs: number,
    tx: Prisma.TransactionClient, parent?: RefreshToken | null, exactExpiry?: Date,
  ) {
    const sessionId = uuidv4();
    const secret = this.mintRefreshSecret(sessionId, 0, issuedAuthVersion);
    const expiresAt = new Date(
      Math.min(Date.now() + ttlMs, parent?.expiresAt.getTime() ?? Infinity,exactExpiry?.getTime()??Infinity),
    );
    const device = parent
      ? { deviceKey: parent.deviceKey, deviceName: parent.deviceName }
      : this.securityDevice(req, userId);
    await tx.refreshToken.create({
      data: {
        id: sessionId,
        tokenHash: this.hashRefreshSecret(secret),
        userId,
        sessionVersion: 1,
        issuedAuthVersion,
        ...device,
        parentSessionId: parent?.id ?? null,
        userAgent: req.headers['user-agent'] ?? null,
        ipAddress: this.extractClientIp(req),
        locationLabel: this.describeRequestLocation(req),
        lastUsedAt: new Date(),
        expiresAt,
      },
    });
    return `${sessionId}.${secret}`;
  }

  private async rotateRefreshToken(
    currentToken: RefreshToken, req: Request, ttlMs: number, tx: Prisma.TransactionClient,
    parent?: RefreshToken | null,exactExpiry?:Date,
  ) {
    const nextGeneration = currentToken.refreshGeneration + 1;
    const secret = this.mintRefreshSecret(
      currentToken.id,
      nextGeneration,
      currentToken.issuedAuthVersion,
    );
    const expiresAt = new Date(
      Math.min(Date.now() + ttlMs, parent?.expiresAt.getTime() ?? Infinity,exactExpiry?.getTime()??Infinity),
    );
    const rotation = await tx.refreshToken.updateMany({
      where: {
        id: currentToken.id,
        tokenHash: currentToken.tokenHash,
        refreshGeneration: currentToken.refreshGeneration,
        sessionVersion: 1,
        issuedAuthVersion: currentToken.issuedAuthVersion,
        riskState: { not: 'REVOKED' },
        expiresAt: { gt: new Date() },
      },
      data: {
        tokenHash: this.hashRefreshSecret(secret),
        refreshGeneration: nextGeneration,
        refreshRotatedAt: new Date(),
        userAgent: req.headers['user-agent'] ?? null,
        ipAddress: this.extractClientIp(req),
        locationLabel: this.describeRequestLocation(req),
        lastUsedAt: new Date(),
        expiresAt,
      },
    });
    if (rotation.count !== 1) throw new ConflictException({ code: 'REFRESH_ROTATED', message: 'This refresh was already consumed. Retry with the current session.' });
    return `${currentToken.id}.${secret}`;
  }

  private async lockAccount(tx: Prisma.TransactionClient, userId: string) {
    await tx.$queryRaw`SELECT "_id" FROM "User" WHERE "_id" = ${userId}::uuid FOR UPDATE`;
    const user = await tx.user.findUnique({ where: { id: userId }, select: authTokenClaimsSelect });
    if (!user || user.status !== 'ACTIVE') throw new UnauthorizedException('User account is not active');
    return user;
  }

  private async createBoundSession(userId: string, req: Request, res: Response, handoffId?: string, expectedAuthVersion?: number, expectedEmail?: string,privateAuthorization?:NonNullable<ReturnType<typeof consumePrivateVerifiedPassword>>) {
    if(process.env.ARU_ISOLATED_COMMERCE_RUNTIME==='exact-commerce-api-v1'&&!privateAuthorization)
      throw new UnauthorizedException('Private pilot session admission required');
    if(privateAuthorization&&(handoffId||privateAuthorization.id!==userId))throw new UnauthorizedException('Private pilot session mismatch');
    const tokens = await withSecurityTransaction(this.prisma, async (tx) => {
      const user = await this.lockAccount(tx, userId);
      if (!handoffId && (!Number.isSafeInteger(expectedAuthVersion) || expectedAuthVersion !== user.authVersion)) {
        throw new UnauthorizedException('Account security changed. Please sign in again.');
      }
      if (expectedEmail !== undefined && user.email !== expectedEmail) {
        throw new UnauthorizedException('Account security changed. Please sign in again.');
      }
      if (user.mustResetPassword && this.isAdminRole(user.role)) {
        throw new UnauthorizedException('Password reset required for this admin account before login');
      }
      let parent: RefreshToken | null = null;
      if (handoffId) {
        const code = await tx.studioHandoffCode.findUnique({ where: { id: handoffId } });
        if (!code || code.userId !== userId || code.sourceAuthVersion !== user.authVersion ||
          !code.sourceSessionId || code.usedAt || code.expiresAt <= new Date() || user.type !== 'BRAND') {
          throw new UnauthorizedException('Studio handoff is no longer valid');
        }
        const source = await tx.refreshToken.findFirst({ where: {
          id: code.sourceSessionId, userId, sessionVersion: 1, issuedAuthVersion: user.authVersion, riskState: 'NORMAL', expiresAt: { gt: new Date() },
        } });
        if (!source) throw new UnauthorizedException('Source session is no longer valid');
        parent = source.parentSessionId ? await tx.refreshToken.findFirst({ where: {
          id: source.parentSessionId, userId, sessionVersion: 1, issuedAuthVersion: user.authVersion, riskState: 'NORMAL', expiresAt: { gt: new Date() },
        } }) : source;
        if (!parent) throw new UnauthorizedException('Parent session is no longer valid');
        const claim = await tx.studioHandoffCode.updateMany({ where: {
          id: code.id, usedAt: null, expiresAt: { gt: new Date() }, sourceAuthVersion: user.authVersion,
        }, data: { usedAt: new Date() } });
        if (claim.count !== 1) throw new UnauthorizedException('Studio handoff was already used');
      }
      if(privateAuthorization&&privateAuthorization.expiresAt<=Date.now())throw new UnauthorizedException('Private pilot password proof expired');
      const binding=privateAuthorization?await authorizePrivateSessionMint(tx,privateAuthorization.scope,userId,user.authVersion):undefined;
      const normalTtl=this.getRefreshTtlForUser(user);
      const remaining=binding?binding.expiresAt.getTime()-Date.now():normalTtl;
      if(binding&&(remaining<1000||remaining>normalTtl))throw new UnauthorizedException('Private pilot session lifetime unavailable');
      const ttl=binding?remaining:normalTtl;
      const accessTtl=binding?Math.min(this.accessTokenTtlSeconds,Math.floor(remaining/1000)):this.accessTokenTtlSeconds;
      const refreshToken = await this.issueRefreshToken(userId, user.authVersion, req, ttl, tx, parent,binding?.expiresAt);
      const sid = this.parseRefreshToken(refreshToken).sessionId;
      if(binding)await tx.isolatedCommerceSessionBinding.create({data:{...binding,sessionId:sid}});
      const accessToken = await this.jwtService.signAsync({ ...buildAuthTokenPayload(user), sid }, {
        secret: this.accessTokenSecret, expiresIn: accessTtl,
      });
      return { accessToken, refreshToken, ttl, accessTtl, ...issueOfflineLogoutProof({ sid, sub: userId, authVersion: user.authVersion }, Math.min(Date.now() + ttl, parent?.expiresAt.getTime() ?? Infinity,binding?.expiresAt.getTime()??Infinity), this.refreshTokenHashSecret) };
    });
    this.attachAuthCookies(res, tokens.accessToken, tokens.refreshToken, tokens.ttl,tokens.accessTtl);
    return tokens;
  }

  private parseRefreshToken(raw: string) {
    const parts = typeof raw === 'string' ? raw.split('.') : null;
    if (!parts || parts.length !== 2 || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(parts[0]) || !/^[a-f0-9]{64}$/.test(parts[1])) {
      throw new UnauthorizedException('Malformed refresh token');
    }
    return { sessionId: parts[0], secret: parts[1] };
  }

  async generateTokens(user: AuthUser, req: Request, res: Response, expectedEmail?: string): Promise<{ accessToken: string; refreshToken?: string; logoutRevocationProof?: string; logoutRevocationExpiresAt?: string }> {
    const { accessToken, refreshToken, logoutRevocationProof, logoutRevocationExpiresAt } =
      await this.createBoundSession(user.id, req, res, undefined, user.authVersion, expectedEmail);
    return { accessToken, logoutRevocationProof, logoutRevocationExpiresAt,
      ...(this.isMobileClient(req) ? { refreshToken } : {}) };
  }

  async generatePrivatePilotTokens(proof:PrivateVerifiedPassword,req:Request,res:Response){
    const verified=consumePrivateVerifiedPassword(proof);
    if(!verified)throw new UnauthorizedException('Private pilot password proof unavailable');
    const {accessToken,refreshToken,logoutRevocationProof,logoutRevocationExpiresAt}=await this.createBoundSession(
      verified.id,req,res,undefined,verified.authVersion,verified.email,verified);
    return {accessToken,logoutRevocationProof,logoutRevocationExpiresAt,...(this.isMobileClient(req)?{refreshToken}:{})};
  }

  async generateWebSessionForUserId(userId: string, req: Request, res: Response, handoffId?: string) {
    const tokens = await this.createBoundSession(userId, req, res, handoffId);
    return { accessToken: tokens.accessToken, logoutRevocationProof: tokens.logoutRevocationProof, logoutRevocationExpiresAt: tokens.logoutRevocationExpiresAt };
  }

  async refreshToken(rawRefreshToken: string, req: Request, res: Response,privateScope?:ReturnType<typeof readPrivateApiScope>) {
    try {
      if(process.env.ARU_ISOLATED_COMMERCE_RUNTIME==='exact-commerce-api-v1'&&!privateScope)throw new UnauthorizedException('Private pilot refresh admission required');
      if(privateScope&&privateScope.providerStage!=='CONTROL')throw new UnauthorizedException('Private pilot refresh scope mismatch');
      const { sessionId, secret } = this.parseRefreshToken(rawRefreshToken);
      const expired = () =>
        new UnauthorizedException('Invalid or expired refresh token');
      const rejected = () => new UnauthorizedException('Invalid refresh token');

      const snapshot = await this.prisma.refreshToken.findUnique({
        where: { id: sessionId },
      });

      if (
        !snapshot ||
        snapshot.expiresAt <= new Date() ||
        snapshot.riskState === 'REVOKED'
      ) {
        throw expired();
      }

      const firstLook = await this.classifyPresentedRefresh(secret, snapshot);
      if (firstLook.kind === 'invalid') throw rejected();

      if (snapshot.sessionVersion !== 1)
        throw new UnauthorizedException({ message: 'Sign in again to secure this session', code: 'AUTH_REAUTH_REQUIRED' });
      const outcome = await withSecurityTransaction(this.prisma, async (tx) => {
        const user = await this.lockAccount(tx, snapshot.userId);
        const binding=privateScope?await verifyPrivateSessionBinding(tx,privateScope,user.id,sessionId,user.authVersion):undefined;
        const storedToken = await tx.refreshToken.findUnique({
          where: { id: sessionId },
        });
        if (
          !storedToken ||
          storedToken.userId !== snapshot.userId ||
          storedToken.expiresAt <= new Date() ||
          storedToken.riskState === 'REVOKED' ||
          storedToken.sessionVersion !== 1
        ) {
          throw expired();
        }
        const presented =
          storedToken.tokenHash === snapshot.tokenHash &&
          storedToken.refreshGeneration === snapshot.refreshGeneration
            ? firstLook
            : await this.classifyPresentedRefresh(secret, storedToken);
        if (presented.kind === 'invalid') throw rejected();
        if (presented.kind === 'replayed') {
          const rotatedAt = storedToken.refreshRotatedAt?.getTime() ?? 0;
          if (
            presented.generation === storedToken.refreshGeneration - 1 &&
            Date.now() - rotatedAt <= REFRESH_ROTATION_RACE_WINDOW_MS
          ) {
            throw new ConflictException({
              code: 'REFRESH_ROTATED',
              message:
                'This refresh was already consumed. Retry with the current session.',
            });
          }
          const familySize = await this.containRefreshReuse(tx, storedToken);
          return {
            kind: 'reuse' as const,
            storedToken,
            presentedGeneration: presented.generation,
            familySize,
          };
        }
        if (storedToken.issuedAuthVersion !== user.authVersion)
          throw new UnauthorizedException({ message: 'Account security changed. Please sign in again.', code: 'AUTH_REAUTH_REQUIRED' });
        if (user.mustResetPassword && this.isAdminRole(user.role)) throw new UnauthorizedException({ message: 'Password reset required', code: 'AUTH_REAUTH_REQUIRED' });
        let parent: RefreshToken | null = null;
        if (storedToken.parentSessionId) {
          parent = await tx.refreshToken.findFirst({ where: { id: storedToken.parentSessionId, userId: storedToken.userId,
            sessionVersion: 1, issuedAuthVersion: user.authVersion, riskState: { not: 'REVOKED' }, expiresAt: { gt: new Date() } } });
          if (!parent) throw new UnauthorizedException({ message: 'Parent session is no longer valid', code: 'AUTH_SESSION_REVOKED' });
        }
        const origin = parent ?? storedToken;
        if (this.isAdminRole(user.role) && Date.now() - origin.createdAt.getTime() > ADMIN_ABSOLUTE_SESSION_TTL_MS) {
          throw new UnauthorizedException({ message: 'Admin session expired. Please log in again', code: 'AUTH_REAUTH_REQUIRED' });
        }
        const normalRefreshTtl = Math.min(
          this.getRefreshTtlForUser(user),
          this.isAdminRole(user.role)
            ? ADMIN_ABSOLUTE_SESSION_TTL_MS -
                (Date.now() - origin.createdAt.getTime())
            : Infinity,
        );
        const remaining=binding?binding.expiresAt.getTime()-Date.now():normalRefreshTtl;
        if(binding&&remaining>normalRefreshTtl)throw expired();
        const refreshTtl=binding?remaining:normalRefreshTtl;
        if(binding&&refreshTtl<1000)throw expired();
        const accessTtl=binding?Math.min(this.accessTokenTtlSeconds,Math.floor(refreshTtl/1000)):this.accessTokenTtlSeconds;
        const refreshExpiry = Math.min(Date.now() + refreshTtl, parent?.expiresAt.getTime() ?? Infinity,binding?.expiresAt.getTime()??Infinity);
        const rotatedRefreshToken = await this.rotateRefreshToken(
          storedToken,
          req,
          refreshTtl,
          tx,
          parent,
          binding?.expiresAt,
        );
        const accessToken = await this.jwtService.signAsync(
          { ...buildAuthTokenPayload(user), sid: storedToken.id },
          {
            secret: this.accessTokenSecret,
            expiresIn: accessTtl,
          },
        );
        return {
          kind: 'rotated' as const,
          accessToken,
          rotatedRefreshToken,
          refreshTtl,
          accessTtl,
          offlineLogout: issueOfflineLogoutProof({ sid: storedToken.id, sub: user.id, authVersion: user.authVersion },
                refreshExpiry, this.refreshTokenHashSecret),
        };
      });
      if (outcome.kind === 'reuse') {
        this.logger.warn(
          `Refresh token reuse detected; session family ended: userId=${outcome.storedToken.userId} ` +
            `sessionId=${outcome.storedToken.id} presentedGeneration=${outcome.presentedGeneration} ` +
            `currentGeneration=${outcome.storedToken.refreshGeneration} familySize=${outcome.familySize}`,
        );
        this.monitoring?.emitAlert({
          category: 'SECURITY',
          severity: 'warning',
          event: 'auth_refresh_token_reuse_detected',
          title: 'Refresh token reuse detected',
          message:
            'A superseded refresh token was presented; the session family was ended.',
          userId: outcome.storedToken.userId,
          entityType: 'User',
          entityId: outcome.storedToken.userId,
          metadata: {
            presentedGeneration: outcome.presentedGeneration,
            currentGeneration: outcome.storedToken.refreshGeneration,
            familySize: outcome.familySize,
          },
        });
        throw rejected();
      }
      const { accessToken, rotatedRefreshToken, refreshTtl,accessTtl } = outcome;

      this.attachAuthCookies(res, accessToken, rotatedRefreshToken, refreshTtl,accessTtl);

      return {
        accessToken,
        ...outcome.offlineLogout,
        refreshToken: this.isMobileClient(req)
          ? rotatedRefreshToken
          : undefined,
      };
    } catch (error: any) {
      if (error instanceof UnauthorizedException || error instanceof ConflictException) throw error;
      this.logger.error('Session refresh unavailable', { code: error?.code ?? error?.name ?? 'UNKNOWN' });
      throw new ServiceUnavailableException('Session could not be renewed. Please retry.');
    }
  }

  async revokeOfflineLogoutProof(proof: unknown): Promise<void> {
    const target = readOfflineLogoutProof(proof, [
      this.refreshTokenHashSecret,
      this.configService.get<string>('REFRESH_TOKEN_HASH_SECRET_PREVIOUS')?.trim(),
    ].filter((key): key is string => Boolean(key)));
    if (!target) return;
    await withSecurityTransaction(this.prisma, async tx => {
      await lockSecurityAccount(tx, target.sub);
      await tx.refreshToken.deleteMany({ where: {
        id: target.sid,
        userId: target.sub,
        sessionVersion: 1,
        issuedAuthVersion: target.authVersion,
      } });
    });
  }

  async revokeCurrentSession(userId: string, sessionId: string) {
    return withSecurityTransaction(this.prisma, async (tx) => {
      await this.lockAccount(tx, userId);
      await tx.refreshToken.deleteMany({ where: { id: sessionId, userId } });
    });
  }

  private revocationClaims(raw: unknown): { sub: string; sid: string; authVersion: number } | null {
    if (typeof raw !== 'string' || raw.length > 16384) return null;
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    for (const secret of getJwtVerificationSecrets(this.configService)) {
      try {
        const claims = this.jwtService.verify(raw, { secret, algorithms: ['HS256'], ignoreExpiration: true });
        if (uuid.test(claims.sub) && uuid.test(claims.sid) && Number.isSafeInteger(claims.authVersion) &&
          claims.authVersion >= 0 && Number.isSafeInteger(claims.exp)) return claims;
      } catch { /* A previous signing key may still be accepted during rotation. */ }
    }
    return null;
  }

  cookiesBelongToActor(req: Request, actor: { id: string; sid: string; authVersion: number }): boolean {
    let found = false;
    const refresh = req.cookies?.[this.refreshTokenCookieName];
    if (refresh !== undefined) {
      if (typeof refresh !== 'string') return false;
      try { if (this.parseRefreshToken(refresh).sessionId !== actor.sid) return false; }
      catch { return false; }
      found = true;
    }
    const access = req.cookies?.[this.accessTokenCookieName];
    if (access !== undefined) {
      const claims = this.revocationClaims(access);
      if (!claims || claims.sub !== actor.id || claims.sid !== actor.sid || claims.authVersion !== actor.authVersion) return false;
      found = true;
    }
    return found;
  }

  async revokePresentedSession(req: Request): Promise<{ userId: string; sid: string; revoked: boolean; clearCookies: boolean } | null> {
    const authorization = req.headers.authorization;
    let actor: { sub: string; sid: string; authVersion: number } | null = null;
    let expectedHash: string | undefined;
    if (authorization !== undefined) {
      const bearer = typeof authorization === 'string' ? /^Bearer ([^\s]+)$/i.exec(authorization)?.[1] : null;
      actor = this.revocationClaims(bearer);
      if (!actor) return null;
    } else {
      const explicitRefresh = req.body && Object.prototype.hasOwnProperty.call(req.body, 'refreshToken');
      const raw = explicitRefresh ? req.body.refreshToken : req.cookies?.[this.refreshTokenCookieName];
      if (raw !== undefined) {
        if (typeof raw !== 'string') return null;
        let parsed: { sessionId: string; secret: string };
        try { parsed = this.parseRefreshToken(raw); } catch { return null; }
        const session = await this.prisma.refreshToken.findUnique({ where: { id: parsed.sessionId } });
        if (!session || session.sessionVersion !== 1 || session.issuedAuthVersion < 0 ||
          !(await this.verifyRefreshSecret(parsed.secret, session.tokenHash))) return null;
        actor = { sub: session.userId, sid: session.id, authVersion: session.issuedAuthVersion };
        expectedHash = session.tokenHash;
      } else {
        actor = this.revocationClaims(req.cookies?.[this.accessTokenCookieName]);
        if (!actor) return null;
      }
    }
    const target = actor;
    const result = await withSecurityTransaction(this.prisma, async tx => {
      await lockSecurityAccount(tx, target.sub);
      const existing = await tx.refreshToken.findUnique({ where: { id: target.sid },
        select: { userId: true, issuedAuthVersion: true, sessionVersion: true } });
      if (existing && (existing.userId !== target.sub || existing.issuedAuthVersion !== target.authVersion || existing.sessionVersion !== 1))
        return null;
      return tx.refreshToken.deleteMany({ where: { id: target.sid, userId: target.sub, sessionVersion: 1,
        issuedAuthVersion: target.authVersion, ...(expectedHash ? { tokenHash: expectedHash } : {}) } });
    });
    if (!result) return null;
    if (expectedHash && result.count === 0) return null;
    const cookieSessions: string[] = [];
    const refreshCookie = req.cookies?.[this.refreshTokenCookieName];
    if (typeof refreshCookie === 'string') {
      try { cookieSessions.push(this.parseRefreshToken(refreshCookie).sessionId); } catch { cookieSessions.push('invalid'); }
    }
    const accessCookie = req.cookies?.[this.accessTokenCookieName];
    if (typeof accessCookie === 'string') cookieSessions.push(this.revocationClaims(accessCookie)?.sid ?? 'invalid');
    return { userId: target.sub, sid: target.sid, revoked: result.count > 0,
      clearCookies: cookieSessions.length > 0 && cookieSessions.every(id => id === target.sid) };
  }

  async revokeAllRefreshTokens(userId: string) {
    await withSecurityTransaction(this.prisma, async (tx) => {
      const operation = getLiveSecurityContext()?.operation ?? getLiveCommandOperation();
      const finish = operation?.policy.scope === 'SELF' || operation?.actor.id === userId
        ? await assertCurrentSelfCommand(tx, userId) : () => undefined;
      await tx.user.updateMany({ where: { id: userId }, data: { authVersion: { increment: 1 } } });
      await tx.refreshToken.deleteMany({ where: { userId } });
      await tx.studioHandoffCode.deleteMany({ where: { userId } });
      finish();
    });
  }

  async revokeOtherRefreshTokens(userId: string, currentSessionId?: string | null, transaction?: Prisma.TransactionClient) {
    if (!currentSessionId) throw new UnauthorizedException('Current session is required');
    const work = async (tx: Prisma.TransactionClient) => {
      const user = await this.lockAccount(tx, userId);
      const finish = await assertCurrentSelfCommand(tx, userId, currentSessionId);
      const current = await tx.refreshToken.findFirst({ where: { id: currentSessionId, userId, issuedAuthVersion: user.authVersion,
        sessionVersion: 1, riskState: { not: 'REVOKED' }, expiresAt: { gt: new Date() },
        OR: [{ parentSessionId: null }, { parentSession: { userId, issuedAuthVersion: user.authVersion,
          sessionVersion: 1, riskState: { not: 'REVOKED' }, expiresAt: { gt: new Date() } } }] }, select: { parentSessionId: true } });
      if (!current) throw new UnauthorizedException('Session is no longer valid');
      const keep = [currentSessionId, current.parentSessionId].filter((id): id is string => Boolean(id));
      const result = await tx.refreshToken.deleteMany({ where: { userId, id: { notIn: keep } } });
      finish();
      return { revokedCount: result.count, currentSessionId };
    };
    return transaction ? work(transaction) : withSecurityTransaction(this.prisma, work);
  }

  async rotatePasswordSessionInTransaction(
    tx: Prisma.TransactionClient,
    userId: string,
    sessionId: string,
    req: Request,
    changePassword: (current: { id: string; authVersion: number; role: string }) => Promise<void>,
  ): Promise<PasswordSessionRotation> {
    const before = await this.lockAccount(tx, userId);
    const originalActor = { id: userId, sid: sessionId, authVersion: before.authVersion, role: before.role };
    const { session } = await lockCurrentSecurityActor(tx, originalActor);
    if (session.riskState !== 'NORMAL') throw new UnauthorizedException('Verify this session before changing your password.');
    if (session.parentSessionId) throw new ConflictException({
      code: 'PASSWORD_CHANGE_ON_SOURCE_DEVICE_REQUIRED',
      message: 'Change your password from Password & security in the ARU app. Your password has not changed.',
    });
    const absoluteExpiresAt = this.isAdminRole(before.role)
      ? session.createdAt.getTime() + ADMIN_ABSOLUTE_SESSION_TTL_MS : Infinity;
    if (absoluteExpiresAt <= Date.now()) throw new UnauthorizedException('Admin session expired. Sign in again.');
    await changePassword(before);
    const after = await this.lockAccount(tx, userId);
    if (after.authVersion !== before.authVersion + 1 || after.role !== before.role)
      throw new ConflictException('Account security changed unexpectedly. No password change was committed.');
    const now = Date.now();
    const expiresAt = Math.min(now + this.getRefreshTtlForUser(after), absoluteExpiresAt);
    const ttl = expiresAt - now;
    if (ttl <= 0)
      throw new UnauthorizedException('Admin session expired. Sign in again.');
    const nextGeneration = session.refreshGeneration + 1;
    const secret = this.mintRefreshSecret(
      sessionId,
      nextGeneration,
      after.authVersion,
    );
    const updated = await tx.refreshToken.updateMany({
      where: {
        id: sessionId,
        userId,
        tokenHash: session.tokenHash,
        refreshGeneration: session.refreshGeneration,
        issuedAuthVersion: before.authVersion,
        sessionVersion: 1,
        riskState: 'NORMAL',
        parentSessionId: null,
        expiresAt: { gt: new Date() },
      },
      data: {
        tokenHash: this.hashRefreshSecret(secret),
        issuedAuthVersion: after.authVersion,
        refreshGeneration: nextGeneration,
        refreshRotatedAt: new Date(now),
        expiresAt: new Date(expiresAt),
        lastUsedAt: new Date(now),
        userAgent: req.headers['user-agent'] ?? null,
        ipAddress: this.extractClientIp(req),
        locationLabel: this.describeRequestLocation(req),
        strongAuthenticatedAt: null,
        strongAuthVersion: null,
      },
    });
    if (updated.count !== 1)
      throw new ConflictException(
        'This session changed. No password change was committed.',
      );
    await tx.refreshToken.deleteMany({ where: { userId, id: { not: sessionId } } });
    await tx.studioHandoffCode.deleteMany({ where: { userId } });
    await tx.securityStepUpChallenge.deleteMany({ where: { userId } });
    await tx.securityFactor.deleteMany({ where: { userId, verifiedAt: null } });
    const replacementActor = { ...originalActor, authVersion: after.authVersion };
    const accessToken = await this.jwtService.signAsync({ ...buildAuthTokenPayload(after), sid: sessionId }, {
      secret: this.accessTokenSecret, expiresIn: this.accessTokenTtlSeconds,
    });
    return { accessToken, refreshToken: `${sessionId}.${secret}`, ttl, originalActor, replacementActor };
  }

  async deliverPasswordSessionRotation(rotation: PasswordSessionRotation, req: Request, res: Response) {
    try {
      const current = await this.prisma.$transaction(tx => lockCurrentSecurityActor(tx, rotation.replacementActor));
      if (current.session.riskState !== 'NORMAL') throw new Error('Replacement session requires verification');
    } catch {
      throw new ConflictException({ code: 'SECURITY_RESPONSE_WITHHELD',
        message: 'Your password may have changed, but this session could not be renewed. Sign in with your new password before retrying.' });
    }
    const finishHeaders = () => this.attachAuthCookies(res, rotation.accessToken, rotation.refreshToken, rotation.ttl);
    if (!rememberPasswordCommand(rotation.originalActor, rotation.replacementActor, finishHeaders)) finishHeaders();
    return { message: 'Password updated successfully', accessToken: rotation.accessToken,
      ...(this.isMobileClient(req) ? { refreshToken: rotation.refreshToken } : {}),
      ...issueOfflineLogoutProof({ sid: rotation.replacementActor.sid, sub: rotation.replacementActor.id,
        authVersion: rotation.replacementActor.authVersion }, Date.now() + rotation.ttl, this.refreshTokenHashSecret) };
  }
}
