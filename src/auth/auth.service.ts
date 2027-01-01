import { emailAddressReservedByOther, expiredEmailReservation } from './helper/email-reservation';
import { invalidateMfaRecoveryForEmailChange } from './access/mfa-recovery-state';
import { retrySignupGeneratedIdentifier } from './helper/signup-identifier-retry';
import { withSecurityWrite, withSecurityTransaction } from 'src/auth/access/transactional-enforcement';
import { lockSecurityAccount } from './access/lock-security-account';
import { describeAccountDeletionBlockers, findAccountDeletionBlockers } from './access/account-deletion-blockers';
import { getLiveSecurityContext } from './access/security-request-context';
import { assertCurrentSelfCommand } from './access/current-self-command';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  Injectable,
  Logger,
  NotFoundException,
  NotImplementedException,
  Optional,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { CreateUserDto } from './dto/create-auth.dto';
import { PrismaService } from 'src/prisma/prisma.service';
import { PasswordService } from 'src/auth/helper/password.service';
import { LoginDto } from './dto/login-auth.dto';
import { v4 as uuidv4 } from 'uuid';
import {
  UserType,
  Role,
  NotificationType,
  UserStatus,
  Prisma,
  EmailPriority,
  BrandMemberRole,
  BrandMemberStatus,
  AuthProvider,
  PasswordCredentialStatus,
  PasswordResetPurpose,
  LoginCodePurpose,
  LegalAcceptanceSource,
} from '@prisma/client';
import {
  authUserSelect,
  profileUserSelect,
  toAuthUserResponse,
  AuthUser,
} from 'src/auth/helper/prisma-select.helper';
import {
  canonicalUserProfileSelect,
  getRejectedProfileMediaUrlReason,
  normalizeProfileMediaUrlForPersistence,
  resolveRequiredProfileField,
} from 'src/common/user-profile-source.helper';
import { resolveRequiredBrandField } from 'src/common/brand-profile-source.helper';
import {
  isEmptyPhone,
  normalizePhoneToE164,
  PHONE_INVALID_MESSAGE,
} from 'src/common/utils/phone-number';
import { TokenService } from './helper/general.helper';
import { Request, Response } from 'express';
import { UserHelperService } from './helper/user-helper.service';
import { UpdateProfileDto } from './dto/update-profile.dto';
import { NotificationsService } from 'src/notifications/notifications.service';
import { EmailVerificationHelperService } from './helper/email-verification-helper.service';
import { EmailService, type EnqueueEmailResult } from 'src/email/email.service';
import * as emailTemplates from 'src/email/email.templates';
import { createHash, randomBytes, randomInt } from 'crypto';
import { TrustedDeviceService } from './helper/trusted-device.service';
import { LoginLockoutService } from './helper/login-lockout.service';
import {
  burnSpentEmailCode,
  reserveEmailCodeAttempt,
} from './helper/email-code-attempts';
import {
  PasswordPolicyContext,
  validatePasswordPolicy,
} from './helper/password-policy.helper';
import {
  buildAdminEmailVerificationLink,
  buildAdminPasswordResetLink,
  buildEmailChangeConfirmationLink,
  buildPasswordResetLink,
} from 'src/common/utils/auth-links';
import { diagnosticReference } from 'src/common/errors/diagnostic-reference';
import { maskEmailForLog } from 'src/common/utils/sensitive-log';
import {
  GoogleTokenVerifierService,
  VerifiedGoogleIdentity,
} from './helper/google-token-verifier.service';
import { LegalService } from 'src/legal/legal.service';
import { LegalAcceptanceInputDto } from 'src/legal/dto/legal-acceptance.dto';
import { PRODUCT_NAME } from 'src/common/branding/product-identity.constants';
import { MonitoringService } from 'src/monitoring/monitoring.service';
import { TelegramEventsService } from 'src/telegram-monitoring/telegram-events.service';
import {
  signupFailed,
  signupSucceeded,
} from 'src/telegram-monitoring/business-events';
import {
  EMAIL_LINK_TTL_MS,
  digestEmailToken,
  emailTokenExpired,
} from './email-link-policy';

const PASSWORD_RESET_TOKEN_TTL_MS = EMAIL_LINK_TTL_MS;
const RESET_REQUEST_SUPPRESSION_MS = 2 * 60 * 1000;
const EMAIL_LOGIN_CODE_TTL_MS = 10 * 60 * 1000;
const PASSWORD_SETUP_TOKEN_TTL_MS = 15 * 60 * 1000;
const EMAIL_LOGIN_CODE_MAX_ATTEMPTS = 5;
const EMAIL_LOGIN_CODE_ISSUE_LIMIT = 3;
const EMAIL_LOGIN_CODE_ISSUE_WINDOW_MS = 15 * 60 * 1000;
const EMAIL_CHANGE_TOKEN_PATTERN = /^[a-f0-9]{64}\.(\d{1,10})$/;
const INVISIBLE_AUTH_SPACING_REGEX =
  /[\u00A0\u1680\u180E\u2000-\u200D\u202F\u205F\u2060\u3000\uFEFF]/g;

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly passwordService: PasswordService,
    private readonly tokenService: TokenService,
    private readonly userHelperService: UserHelperService,
    private readonly emailVerificationHelper: EmailVerificationHelperService,
    private readonly notifications: NotificationsService,
    private readonly emailService: EmailService,
    private readonly trustedDeviceService: TrustedDeviceService,
    private readonly loginLockout: LoginLockoutService,
    private readonly googleTokenVerifier: GoogleTokenVerifierService,
    private readonly legalService: LegalService,
    @Optional() private readonly monitoring?: MonitoringService,
    @Optional() private readonly telegramEvents?: TelegramEventsService,
  ) {}

  private buildPasswordPolicyContext(
    context: PasswordPolicyContext,
  ): PasswordPolicyContext {
    return {
      email: context.email ?? null,
      username: context.username ?? null,
      brandFullName: context.brandFullName ?? null,
      firstName: context.firstName ?? null,
      lastName: context.lastName ?? null,
    };
  }

  private hashSetupToken(token: string): string {
    return createHash('sha256').update(token).digest('hex');
  }

  private generateEmailLoginCode(): string {
    return randomInt(0, 100_000_000).toString().padStart(8, '0');
  }

  private hasLocalPassword(user: {
    password?: string | null;
    passwordCredentialStatus?: PasswordCredentialStatus | null;
  }): boolean {
    const status =
      user.passwordCredentialStatus ?? PasswordCredentialStatus.ENABLED;
    return (
      status === PasswordCredentialStatus.ENABLED &&
      typeof user.password === 'string' &&
      user.password.length > 0
    );
  }

  private async verifyOptionalPassword(
    hashedPassword: string | null | undefined,
    plainPassword: string,
  ): Promise<boolean> {
    if (!hashedPassword) {
      return false;
    }
    return this.passwordService.verifyPassword(hashedPassword, plainPassword);
  }

  private isGoogleOnlyPasswordSetupCandidate(user: {
    password?: string | null;
    passwordCredentialStatus?: PasswordCredentialStatus | null;
    authIdentities?: Array<{ provider: AuthProvider }>;
  }): boolean {
    return (
      user.passwordCredentialStatus === PasswordCredentialStatus.NOT_SET &&
      !user.password &&
      (user.authIdentities ?? []).some(
        (identity) => identity.provider === AuthProvider.GOOGLE,
      )
    );
  }

  private resolveGoogleDisplayNames(identity: VerifiedGoogleIdentity): {
    firstName: string;
    lastName: string;
  } {
    const givenName = identity.givenName?.trim();
    const familyName = identity.familyName?.trim();
    if (givenName && familyName) {
      return { firstName: givenName, lastName: familyName };
    }

    const nameParts = String(identity.name ?? '')
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    if (nameParts.length >= 2) {
      return {
        firstName: nameParts[0],
        lastName: nameParts.slice(1).join(' '),
      };
    }

    const emailLocalPart =
      identity.email
        .split('@')[0]
        ?.replace(/[._-]+/g, ' ')
        .trim() || PRODUCT_NAME;
    return {
      firstName: givenName || nameParts[0] || emailLocalPart,
      lastName: familyName || 'Member',
    };
  }

  private logEmailDispatchOutcome(args: {
    scenarioKey: string;
    userId: string;
    recipientEmail: string;
    result: EnqueueEmailResult;
  }): void {
    const summary =
      `scenario=${args.scenarioKey} userId=${args.userId} ` +
      `recipient=${maskEmailForLog(args.recipientEmail)} outboxId=${args.result.outboxId ?? 'n/a'} ` +
      `dispatchStatus=${args.result.dispatchStatus}`;

    if (args.result.dispatchStatus === 'FAILED') {
      this.logger.error(
        `Auth email dispatch failed: ${summary} error=${args.result.errorMessage ?? 'unknown'}`,
      );
      return;
    }

    if (args.result.dispatchStatus === 'SUPPRESSED') {
      this.logger.warn(
        `Auth email dispatch suppressed: ${summary} reason=${args.result.errorMessage ?? 'n/a'}`,
      );
      return;
    }

    this.logger.log(
      `Auth email dispatch outcome: ${summary} providerMessageId=${args.result.providerMessageId ?? 'n/a'}`,
    );
  }

  private sanitizeEmailDispatchError(
    errorMessage?: string | null,
  ): string | null {
    const value = String(errorMessage ?? '').trim();
    if (!value) return null;

    return value
      .replace(/[^\s@]+@[^\s@]+\.[^\s@]+/g, '[email]')
      .replace(/(sk_(?:live|test)_[a-z0-9_]+)/gi, '[secret]')
      .replace(/(bearer\s+)[a-z0-9._-]+/gi, '$1[redacted]')
      .slice(0, 300);
  }

  private emitVerificationEmailDeliveryAlert(args: {
    scenarioKey: string;
    phase: 'signup' | 'resend';
    userId: string;
    recipientEmail: string;
    result: EnqueueEmailResult;
  }): void {
    if (
      args.result.dispatchStatus !== 'FAILED' &&
      args.result.dispatchStatus !== 'SUPPRESSED'
    ) {
      return;
    }

    this.monitoring?.emitAlert({
      category: 'AUTH',
      severity: args.result.dispatchStatus === 'FAILED' ? 'error' : 'warning',
      event: 'auth_email_verification_delivery_failed',
      title: 'Email verification delivery failed',
      message:
        args.result.dispatchStatus === 'FAILED'
          ? 'Auth verification email dispatch failed.'
          : 'Auth verification email dispatch was suppressed.',
      userId: args.userId,
      entityType: 'User',
      entityId: args.userId,
      dedupeKey: `auth_email_verification_delivery_failed:${args.userId}:${args.scenarioKey}:${args.result.dispatchStatus}`,
      metadata: {
        phase: args.phase,
        scenarioKey: args.scenarioKey,
        dispatchStatus: args.result.dispatchStatus,
        outboxId: args.result.outboxId ?? null,
        providerMessageId: args.result.providerMessageId ?? null,
        recipient: maskEmailForLog(args.recipientEmail),
        errorMessage: this.sanitizeEmailDispatchError(args.result.errorMessage),
      },
    });
  }

  private buildVerificationEmailMessage(result: EnqueueEmailResult): string {
    if (result.dispatchStatus === 'SENT') {
      return `Welcome to ${PRODUCT_NAME}! Verification email sent. Please check your inbox and spam folder.`;
    }

    if (result.dispatchStatus === 'FAILED') {
      return `Welcome to ${PRODUCT_NAME}, but we could not send your verification email right now. Use resend from your profile and try again shortly.`;
    }

    if (result.dispatchStatus === 'SUPPRESSED') {
      return `Welcome to ${PRODUCT_NAME}, but verification email delivery is temporarily suppressed for this address. Contact support if this persists.`;
    }

    return `Welcome to ${PRODUCT_NAME}! Verification email queued for delivery.`;
  }

  private extractClientIp(req: Request): string | null {
    return req.ip || req.socket?.remoteAddress || null;
  }

  private resolvePostVerificationNextPath(userType: UserType): string {
    return userType === UserType.BRAND
      ? '/profile?modal=brand-setup&modalOrigin=prompt'
      : '/profile';
  }

  private resolveRequestLocation(req: Request): string | null {
    const city =
      this.readHeaderValue(req, 'x-vercel-ip-city') ||
      this.readHeaderValue(req, 'cf-ipcity') ||
      this.readHeaderValue(req, 'x-appengine-city');
    const country =
      this.readHeaderValue(req, 'x-vercel-ip-country') ||
      this.readHeaderValue(req, 'cf-ipcountry') ||
      this.readHeaderValue(req, 'x-appengine-country');
    const parts = [city, country].filter(Boolean);
    return parts.length > 0 ? parts.join(', ') : null;
  }

  private maskIpAddress(ipAddress?: string | null): string | null {
    const value = String(ipAddress ?? '').trim();
    if (!value) {
      return null;
    }

    if (value.includes(':')) {
      const segments = value.split(':').filter(Boolean);
      if (segments.length === 0) {
        return value;
      }
      return `${segments.slice(0, 2).join(':')}:xxxx:xxxx`;
    }

    const parts = value.split('.');
    if (parts.length !== 4) {
      return value;
    }

    return `${parts[0]}.${parts[1]}.xxx.xxx`;
  }

  private extractRefreshSessionId(
    rawRefreshToken?: string | null,
  ): string | null {
    if (!rawRefreshToken) {
      return null;
    }

    const [sessionId, secret] = String(rawRefreshToken).split('.');
    if (!sessionId || !secret) {
      return null;
    }

    return sessionId;
  }

  private async sendScenarioEmailIfAllowed(args: {
    userId: string;
    to: string;
    scenarioKey: string;
    subject: string;
    html: string;
    text: string;
    priority: EmailPriority;
    idempotencyKey?: string;
  }): Promise<void> {
    const allowed = await this.notifications.canSendScenarioEmail(
      args.userId,
      args.scenarioKey,
    );
    if (!allowed) {
      return;
    }

    const result = await this.emailService.send(
      args.to,
      args.subject,
      args.html,
      args.text,
      {
        recipientUserId: args.userId,
        scenarioKey: args.scenarioKey,
        priority: args.priority,
        idempotencyKey: args.idempotencyKey,
      },
    );

    this.logEmailDispatchOutcome({
      scenarioKey: args.scenarioKey,
      userId: args.userId,
      recipientEmail: args.to,
      result,
    });
  }

  private normalizeLoginIdentifier(value: string): string {
    return String(value ?? '')
      .normalize('NFKC')
      .replace(INVISIBLE_AUTH_SPACING_REGEX, '')
      .trim();
  }

  private readHeaderValue(req: Request, name: string): string {
    const value = req.headers[name];
    if (Array.isArray(value)) {
      return String(value[0] ?? '').trim();
    }
    return typeof value === 'string' ? value.trim() : '';
  }

  private describeSignupDevice(req: Request): string {
    const userAgent = this.readHeaderValue(req, 'user-agent').toLowerCase();

    const browser = userAgent.includes('edg/')
      ? 'Edge'
      : userAgent.includes('chrome/')
        ? 'Chrome'
        : userAgent.includes('safari/') && !userAgent.includes('chrome/')
          ? 'Safari'
          : userAgent.includes('firefox/')
            ? 'Firefox'
            : userAgent.includes('opr/')
              ? 'Opera'
              : 'Web browser';

    const os = userAgent.includes('windows')
      ? 'Windows'
      : userAgent.includes('mac os')
        ? 'macOS'
        : userAgent.includes('android')
          ? 'Android'
          : userAgent.includes('iphone') || userAgent.includes('ipad')
            ? 'iOS'
            : userAgent.includes('linux')
              ? 'Linux'
              : '';

    const deviceType =
      userAgent.includes('mobile') || userAgent.includes('android')
        ? 'Mobile'
        : 'Desktop';

    const osSegment = os ? ` on ${os}` : '';
    return `${browser}${osSegment} (${deviceType})`;
  }

  private describeSignupLocation(req: Request): string {
    const city =
      this.readHeaderValue(req, 'x-vercel-ip-city') ||
      this.readHeaderValue(req, 'cf-ipcity') ||
      this.readHeaderValue(req, 'x-appengine-city');
    const region =
      this.readHeaderValue(req, 'x-vercel-ip-country-region') ||
      this.readHeaderValue(req, 'cf-region') ||
      this.readHeaderValue(req, 'x-appengine-region');
    const country =
      this.readHeaderValue(req, 'x-vercel-ip-country') ||
      this.readHeaderValue(req, 'cf-ipcountry') ||
      this.readHeaderValue(req, 'x-appengine-country');

    const locationParts = [city, region, country].filter(Boolean);
    if (locationParts.length) {
      return locationParts.join(', ');
    }

    const fallbackIp = this.extractClientIp(req);
    return fallbackIp ? `IP ${fallbackIp}` : 'Unknown location';
  }

  private supportsSignupSessionOutcome(req: Request): boolean {
    const accept = req.headers?.accept;
    return typeof accept === 'string' && accept.split(',').some((entry) =>
      entry.split(';')[0].trim().toLowerCase() === 'application/vnd.aru.signup-outcome-v1+json',
    );
  }

  private async enqueueInitialSignupVerification(
    user: { id: string; email: string; type: UserType },
    token: string,
    proof: string,
    expiresAt: Date,
    tx: Prisma.TransactionClient,
  ): Promise<EnqueueEmailResult> {
    const link = this.emailVerificationHelper.generateVerificationLink(
      token,
      this.resolvePostVerificationNextPath(user.type),
    );
    const mail = emailTemplates.emailVerificationEmail(link, this.emailService.getAppName());
    const result = await this.emailService.send(user.email, mail.subject, mail.html, mail.text, {
      recipientUserId: user.id,
      scenarioKey: 'auth.email_verification',
      payloadJson: { verificationExpiresAtMs: expiresAt.getTime() },
      priority: EmailPriority.P1_TRANSACTIONAL,
      idempotencyKey: `auth:email-verification:${user.id}:${proof}`,
    }, tx);
    if (result.dispatchStatus !== 'QUEUED') {
      throw new ServiceUnavailableException('Verification could not be scheduled. Please try again.');
    }
    return result;
  }

  private async queueVerifyEmailNotification(
    user: { id: string; email: string; isEmailVerified?: boolean | null },
    displayName?: string,
  ): Promise<void> {
    if (user.isEmailVerified) return;
    await this.notifications
      .create(user.id, NotificationType.SIGNUP, {
        payload: {
          action: 'VERIFY_EMAIL',
          email: user.email,
          ...(displayName ? { displayName } : {}),
          targetUrl: '/verify-email',
        },
        suppressEmail: true,
      })
      .catch(() => undefined);
  }

  private resolveSignupDisplayName(user: AuthUser): string {
    const brandName = resolveRequiredBrandField(user, 'brandFullName').trim();
    if (brandName) {
      return brandName;
    }

    const fullName = `${resolveRequiredProfileField(
      user,
      'firstName',
    )} ${resolveRequiredProfileField(user, 'lastName')}`.trim();
    if (fullName) {
      return fullName;
    }

    return user.username;
  }

  private validateBrandRequirements(signupDto: CreateUserDto): void {
    const missingFields: string[] = [];
    if (!signupDto.firstName?.trim()) missingFields.push('firstName');
    if (!signupDto.lastName?.trim()) missingFields.push('lastName');
    if (!signupDto.brandFullName?.trim()) missingFields.push('brandFullName');

    if (missingFields.length > 0) {
      throw new BadRequestException(
        `Missing required fields for BRAND users: ${missingFields.join(', ')}`,
      );
    }
  }
  async CreateUser(signupDto: CreateUserDto, req: Request, res: Response) {
    const normalizedEmail = signupDto.email?.trim().toLowerCase();
    signupDto.email = normalizedEmail;

    try {
      const existingUser = await this.prisma.user.findUnique({
        where: { email: normalizedEmail },
      });

      if (existingUser) {
        throw new ConflictException({
          code: 'EMAIL_ALREADY_EXISTS',
          message:
            'Email already exists. Log in with the same email to access your ARU.',
        });
      }

      signupDto.firstName = signupDto.firstName?.trim();
      signupDto.lastName = signupDto.lastName?.trim();
      if (signupDto.brandFullName) {
        signupDto.brandFullName = signupDto.brandFullName.trim();
      }
      if (signupDto.type === UserType.BRAND) {
        this.validateBrandRequirements(signupDto);
      }

      if (signupDto.type !== UserType.BRAND) {
        const missingNames: string[] = [];
        if (!signupDto.firstName) missingNames.push('firstName');
        if (!signupDto.lastName) missingNames.push('lastName');
        if (missingNames.length > 0) {
          throw new BadRequestException(
            `Missing required fields for REGULAR users: ${missingNames.join(', ')}`,
          );
        }
      }

      this.legalService.assertRequiredCurrentAcceptances(
        signupDto.legalAcceptances,
        this.legalService.getRequiredSignupDocuments(),
      );

      let hashedPasswordPromise: Promise<string> | undefined;

      const verification = this.emailVerificationHelper.issueVerificationToken();
      const verificationToken = verification.token;
      const dbFirstName = signupDto.firstName ?? '';
      const dbLastName = signupDto.lastName ?? '';

      const createdAt = new Date();
      const brandId = signupDto.type === UserType.BRAND ? uuidv4() : null;

      let verificationDispatchResult!: EnqueueEmailResult;
      const user = await retrySignupGeneratedIdentifier(async () => {
        const username = signupDto.type === UserType.BRAND && signupDto.brandFullName
          ? await this.userHelperService.generateUsernameFromBrand(signupDto.brandFullName)
          : await this.userHelperService.generateUniqueUsername(signupDto.firstName, signupDto.lastName);

        validatePasswordPolicy(
          signupDto.password,
          this.buildPasswordPolicyContext({
            email: signupDto.email,
            username,
            brandFullName: signupDto.brandFullName,
            firstName: signupDto.firstName,
            lastName: signupDto.lastName,
          }),
        );

        const industriNumber = signupDto.type === UserType.BRAND
          ? await this.userHelperService.generateIndustriNumber()
          : null;
        hashedPasswordPromise ??= this.passwordService.hashPassword(signupDto.password);
        const hashedPassword = await hashedPasswordPromise;
        return withSecurityTransaction(this.prisma, async (tx) => {
          const createdUser = await tx.user.create({
            data: {
              id: uuidv4(),
              username,
              role: Role.User,
              email: signupDto.email,
              password: hashedPassword,
              passwordCredentialStatus: PasswordCredentialStatus.ENABLED,
              type: signupDto.type ?? UserType.REGULAR,
              emailVerificationCode: verification.stored,
              isEmailVerified: false,
              userProfile: {
                create: {
                  firstName: dbFirstName,
                  lastName: dbLastName,
                  profileImage: signupDto.profileImage,
                  ...(signupDto.profileImage
                    ? { profilePhotoUpdatedAt: createdAt }
                    : {}),
                },
              },
              ...(signupDto.type === UserType.BRAND && brandId
                ? {
                    brand: {
                      create: {
                        id: brandId,
                        name: signupDto.brandFullName!,
                        industriNumber,
                        storeNameLastChangedAt: createdAt,
                        currency: 'NGN',
                      },
                    },
                  }
                : {}),
            },
            select: authUserSelect,
          });

          await this.legalService.recordAcceptedDocuments({
            tx,
            userId: createdUser.id,
            acceptances: signupDto.legalAcceptances,
            requiredKeys: this.legalService.getRequiredSignupDocuments(),
            source: LegalAcceptanceSource.SIGNUP,
            surface: 'signup',
            accountType: signupDto.type ?? UserType.REGULAR,
            req,
          });

          verificationDispatchResult = await this.enqueueInitialSignupVerification(createdUser, verificationToken, verification.stored, verification.expiresAt, tx);

          if (signupDto.type === UserType.BRAND && brandId) {
            await tx.brandMember.create({
              data: {
                id: uuidv4(),
                brandId,
                userId: createdUser.id,
                role: BrandMemberRole.OWNER,
                status: BrandMemberStatus.ACTIVE,
                joinedAt: createdAt,
              },
            });

            return tx.user.findUnique({
              where: { id: createdUser.id },
              select: authUserSelect,
            });
          }

          return createdUser;
        });
      });

      if (!user) {
        throw new Error('Signup transaction did not produce a user');
      }

      this.logEmailDispatchOutcome({
        scenarioKey: 'auth.email_verification',
        userId: user.id,
        recipientEmail: user.email,
        result: verificationDispatchResult,
      });
      this.emitVerificationEmailDeliveryAlert({
        scenarioKey: 'auth.email_verification',
        phase: 'signup',
        userId: user.id,
        recipientEmail: user.email,
        result: verificationDispatchResult,
      });

      let accessToken: string | undefined;
      let refreshToken: string | undefined;
      let logoutProof: { logoutRevocationProof?: string; logoutRevocationExpiresAt?: string } = {};
      try {
        const tokenResult = await this.tokenService.generateTokens(
          user,
          req,
          res,
        );
        ({ refreshToken, accessToken, ...logoutProof } = tokenResult);
      } catch {
        const reference = diagnosticReference(req) ?? uuidv4();
        this.logger.error(`Signup session could not be started [${reference}]`);
        if (!this.supportsSignupSessionOutcome(req)) {
          throw new BadRequestException('Your account was created. Please sign in to continue.');
        }
      }

      const signupRecordedAtIso = new Date().toISOString();
      const signupDevice = this.describeSignupDevice(req);
      const signupLocation = this.describeSignupLocation(req);
      const signupDisplayName = this.resolveSignupDisplayName(user);

      await this.notifications
        .create(user.id, NotificationType.SIGNUP, {
          payload: {
            action: 'SIGNUP',
            email: user.email,
            displayName: signupDisplayName,
            username: user.username,
            createdAtIso: signupRecordedAtIso,
            device: signupDevice,
            location: signupLocation,
            targetUrl: '/profile',
          },
        })
        .catch(() => undefined);
      await this.queueVerifyEmailNotification(user, signupDisplayName);

      this.telegramEvents?.record(
        signupSucceeded({
          user,
          method: 'Email & password',
          req,
          brandName: signupDto.brandFullName,
          device: signupDevice,
          location: signupLocation,
          verificationEmail: verificationDispatchResult?.dispatchStatus ?? null,
          createdAt,
        }),
      );

      return {
        user: toAuthUserResponse(user),
        ...(accessToken ? { accessToken } : {}),
        sessionStatus: accessToken ? 'STARTED' : 'SIGN_IN_REQUIRED',
        ...(refreshToken ? { refreshToken } : {}),
        ...logoutProof,
        message: accessToken ? this.buildVerificationEmailMessage(verificationDispatchResult) : 'Your account was created. Please sign in to continue.',
        verificationEmail: {
          status: verificationDispatchResult.dispatchStatus,
          message: this.buildVerificationEmailMessage(
            verificationDispatchResult,
          ),
        },
      };
    } catch (error) {
      if (error?.code === 'P2002') {
        throw new ConflictException({
          code: 'SIGNUP_CONFLICT',
          message: 'An account or business already uses these details.',
        });
      }
      if (error instanceof HttpException && error.getStatus() < 500) {
        this.telegramEvents?.record(
          signupFailed({
            error,
            email: normalizedEmail,
            accountType: signupDto.type ?? 'REGULAR',
            method: 'Email & password',
            req,
          }),
        );
        throw error;
      }

      const reference = diagnosticReference(req) ?? uuidv4();
      const errorCode = typeof error?.code === 'string' && /^P[0-9]{4}$/.test(error.code)
        ? error.code
        : 'UNEXPECTED';
      this.logger.error(`Signup failed [${reference}] (${errorCode})`);
      const safeError = new ServiceUnavailableException({
        code: 'SIGNUP_UNAVAILABLE',
        message: 'We could not create your account right now. Please try again.',
        reference,
      });
      this.telegramEvents?.record(
        signupFailed({
          error: safeError,
          accountType: signupDto.type ?? 'REGULAR',
          method: 'Email & password',
          req,
        }),
      );
      throw safeError;
    }
  }

  async login(dto: LoginDto, req: Request, res: Response) {
    try {
      const identifier = this.normalizeLoginIdentifier(
        String(dto.identifier ?? dto.email ?? ''),
      );
      const user = await this.validateUser(identifier, dto.password);
      if (!user) {
        throw this.loginLockout.buildInvalidCredentialsException();
      }

      let accessToken: string;
      let refreshToken: string | undefined;
      let logoutProof: { logoutRevocationProof?: string; logoutRevocationExpiresAt?: string } = {};
      try {
        const tokenResult = await this.tokenService.generateTokens(
          user,
          req,
          res,
        );
        ({ refreshToken, accessToken, ...logoutProof } = tokenResult);
      } catch (tokenError) {
        this.logger.error('Token generation failed during login:', tokenError);
        throw new UnauthorizedException(
          'Login failed - token generation error',
        );
      }

      const ipAddress = this.extractClientIp(req);
      const userAgent = req.headers['user-agent'] ?? null;
      const deviceSignals = this.trustedDeviceService.captureSignals(req);
      await this.trustedDeviceService
        .recordLoginDevice(user.id, deviceSignals)
        .then((deviceResult) =>
          this.notifications.create(user.id, NotificationType.LOGIN, {
            payload: {
              ip: ipAddress,
              userAgent,
              newDevice: deviceResult.isNewDevice,
            },
          }),
        )
        .catch(() => undefined);

      return {
        user: toAuthUserResponse(user),
        accessToken,
        ...(refreshToken ? { refreshToken } : {}),
        ...logoutProof,
        message: 'Welcome Back',
      };
    } catch (error) {
      if (error instanceof HttpException) {
        const response = error.getResponse();
        const code = typeof response === 'object'
          ? (response as { errors?: { code?: string } }).errors?.code
          : undefined;
        if (code === 'LOGIN_TEMPORARILY_LOCKED' || code === 'ACCOUNT_SUSPENDED_LOGIN_LOCKOUT') {
          throw this.loginLockout.buildInvalidCredentialsException();
        }
        throw error;
      }
      this.logger.error('Unexpected password sign-in failure');
      throw this.loginLockout.buildInvalidCredentialsException();
    }
  }

  async googleAuth(
    dto: {
      idToken: string;
      intent?: 'LOGIN' | 'SIGNUP';
      type?: UserType;
      brandFullName?: string;
      legalAcceptances?: LegalAcceptanceInputDto[];
    },
    req: Request,
    res: Response,
  ) {
    const identity = await this.googleTokenVerifier.verifyIdToken(dto.idToken);
    const requestedType = dto.type ?? UserType.REGULAR;
    const intent: 'LOGIN' | 'SIGNUP' =
      dto.intent ?? (dto.type ? 'SIGNUP' : 'LOGIN');
    const createdAt = new Date();
    const verification = this.emailVerificationHelper.issueVerificationToken();
    const verificationToken = verification.token;
    let createdGoogleAccount = false;
    const delivery: { result?: EnqueueEmailResult } = {};

    if (requestedType === UserType.BRAND && !dto.brandFullName?.trim()) {
      throw new BadRequestException('Brand full name is required');
    }

    const assertGoogleAccountTypeAllowed = (existing: {
      type: UserType;
    }): void => {
      if (
        intent === 'SIGNUP' &&
        requestedType === UserType.BRAND &&
        existing.type !== UserType.BRAND
      ) {
        if (process.env.GOOGLE_BRAND_UPGRADE_ENABLED === 'true') {
          throw new NotImplementedException(
            'Brand account upgrade is not yet available.',
          );
        }
        throw new ConflictException({
          code: 'GOOGLE_ACCOUNT_TYPE_CONFLICT',
          message:
            "This email already has a personal (shopper) account, so it can't be used to open a brand account. Please sign in with it instead, or use a different email to create your brand. (Switching a shopper account to a brand account is coming soon.)",
        });
      }
    };

    const runGoogleAuth = () => withSecurityTransaction(this.prisma, async (tx) => {
        createdGoogleAccount = false;
        delivery.result = undefined;
        const existingIdentity = await tx.authIdentity.findUnique({
          where: {
            provider_providerSubject: {
              provider: AuthProvider.GOOGLE,
              providerSubject: identity.providerSubject,
            },
          },
          select: {
            id: true,
            email: true,
            emailVerified: true,
            user: { select: authUserSelect },
          },
        });

        if (existingIdentity) {
          if (intent === 'SIGNUP') {
            throw new ConflictException({
              code: 'EMAIL_ALREADY_EXISTS',
              message:
                'Email already exists. Log in with the same email to access your ARU.',
            });
          }

          if (existingIdentity.user.status !== UserStatus.ACTIVE) {
            throw new UnauthorizedException(
              'User account is suspended or deactivated',
            );
          }

          assertGoogleAccountTypeAllowed(existingIdentity.user);

          if (
            existingIdentity.email !== identity.email ||
            existingIdentity.emailVerified !== identity.emailVerified
          ) {
            await tx.authIdentity.update({
              where: { id: existingIdentity.id },
              data: {
                email: identity.email,
                emailVerified: identity.emailVerified,
              },
            });
          }

          return existingIdentity.user;
        }

        if (intent === 'LOGIN') {
          throw new ConflictException({
            code: 'GOOGLE_LINK_REQUIRED',
            message:
              'Google sign-in is not connected. Sign in with your existing method first, or start from Sign up to create an account.',
          });
        }

        const existingUser = await tx.user.findUnique({
          where: { email: identity.email },
          select: { id: true },
        });
        if (existingUser) {
          throw new ConflictException({
            code: 'EMAIL_ALREADY_EXISTS',
            message:
              'Email already exists. Log in with the same email to access your ARU.',
          });
        }

        const displayNames = this.resolveGoogleDisplayNames(identity);
        const username =
          requestedType === UserType.BRAND && dto.brandFullName?.trim()
            ? await this.userHelperService.generateUsernameFromBrand(
                dto.brandFullName.trim(),
              )
            : await this.userHelperService.generateUniqueUsername(
                displayNames.firstName,
                displayNames.lastName,
              );
        const brandId = requestedType === UserType.BRAND ? uuidv4() : null;
        const industriNumber =
          requestedType === UserType.BRAND
            ? await this.userHelperService.generateIndustriNumber()
            : null;

        this.legalService.assertRequiredCurrentAcceptances(
          dto.legalAcceptances,
          this.legalService.getRequiredSignupDocuments(),
        );

        const createdUser = await tx.user.create({
          data: {
            id: uuidv4(),
            username,
            role: Role.User,
            email: identity.email,
            password: null,
            passwordCredentialStatus: PasswordCredentialStatus.NOT_SET,
            type: requestedType,
            isEmailVerified: false,
            emailVerificationCode: verification.stored,
            userProfile: {
              create: {
                firstName: displayNames.firstName,
                lastName: displayNames.lastName,
                profileImage: identity.picture,
                ...(identity.picture
                  ? { profilePhotoUpdatedAt: createdAt }
                  : {}),
              },
            },
            authIdentities: {
              create: {
                provider: AuthProvider.GOOGLE,
                providerSubject: identity.providerSubject,
                email: identity.email,
                emailVerified: identity.emailVerified,
              },
            },
            ...(requestedType === UserType.BRAND && brandId
              ? {
                  brand: {
                    create: {
                      id: brandId,
                      name: dto.brandFullName!.trim(),
                      industriNumber,
                      storeNameLastChangedAt: createdAt,
                      currency: 'NGN',
                    },
                  },
                }
              : {}),
          },
          select: authUserSelect,
        });
        createdGoogleAccount = true;

        await this.legalService.recordAcceptedDocuments({
          tx,
          userId: createdUser.id,
          acceptances: dto.legalAcceptances,
          requiredKeys: this.legalService.getRequiredSignupDocuments(),
          source: LegalAcceptanceSource.GOOGLE_SIGNUP,
          surface: 'google-signup',
          accountType: requestedType,
          req,
        });

        delivery.result = await this.enqueueInitialSignupVerification(createdUser, verificationToken, verification.stored, verification.expiresAt, tx);

        if (requestedType === UserType.BRAND && brandId) {
          await tx.brandMember.create({
            data: {
              id: uuidv4(),
              brandId,
              userId: createdUser.id,
              role: BrandMemberRole.OWNER,
              status: BrandMemberStatus.ACTIVE,
              joinedAt: createdAt,
            },
          });

          const reloaded = await tx.user.findUnique({
            where: { id: createdUser.id },
            select: authUserSelect,
          });
          if (!reloaded) {
            throw new BadRequestException('Failed to create user account');
          }
          return reloaded;
        }

        return createdUser;
      });
    const user = await (intent === 'SIGNUP' ? retrySignupGeneratedIdentifier(runGoogleAuth) : runGoogleAuth())
      .catch((error) => {
        if (error?.code === 'P2002') {
          throw new BadRequestException(
            'Google sign-in could not be completed. Please retry.',
          );
        }
        throw error;
      });

    const tokenResult = await this.tokenService.generateTokens(user, req, res).catch((error) => {
      if (!createdGoogleAccount) throw error;
      this.logger.error('Google signup session could not be started');
      if (!this.supportsSignupSessionOutcome(req)) {
        throw new BadRequestException('Your account was created. Please sign in to continue.');
      }
      return null;
    });
    const deviceResult = tokenResult
      ? await this.trustedDeviceService.recordLoginDevice(user.id, req).catch(() => null)
      : null;

    const verificationDispatchResult = delivery.result;
    if (createdGoogleAccount && verificationDispatchResult) {
      this.logEmailDispatchOutcome({
        scenarioKey: 'auth.email_verification',
        userId: user.id,
        recipientEmail: user.email,
        result: verificationDispatchResult,
      });
      this.emitVerificationEmailDeliveryAlert({
        scenarioKey: 'auth.email_verification',
        phase: 'signup',
        userId: user.id,
        recipientEmail: user.email,
        result: verificationDispatchResult,
      });

      await this.notifications
        .create(user.id, NotificationType.SIGNUP, {
          payload: {
            action: 'SIGNUP',
            email: user.email,
            displayName: this.resolveSignupDisplayName(user),
            username: user.username,
            createdAtIso: createdAt.toISOString(),
            device: this.describeSignupDevice(req),
            location: this.describeSignupLocation(req),
            targetUrl: '/profile',
            method: 'GOOGLE',
          },
        })
        .catch(() => undefined);
      await this.queueVerifyEmailNotification(
        user,
        this.resolveSignupDisplayName(user),
      );

      this.telegramEvents?.record(
        signupSucceeded({
          user,
          method: 'Google',
          req,
          brandName: dto.brandFullName,
          device: this.describeSignupDevice(req),
          location: this.describeSignupLocation(req),
          verificationEmail: verificationDispatchResult?.dispatchStatus ?? null,
          createdAt,
        }),
      );
    } else {
      await this.notifications
        .create(user.id, NotificationType.LOGIN, {
          payload: {
            ip: this.extractClientIp(req),
            userAgent: req.headers?.['user-agent'] ?? null,
            newDevice: deviceResult?.isNewDevice ?? false,
            method: 'GOOGLE',
          },
        })
        .catch(() => undefined);
    }

    return {
      user: toAuthUserResponse(user),
      ...(tokenResult ? { accessToken: tokenResult.accessToken } : {}),
      ...(createdGoogleAccount ? { sessionStatus: tokenResult ? 'STARTED' : 'SIGN_IN_REQUIRED' } : {}),
      ...(tokenResult?.refreshToken ? { refreshToken: tokenResult.refreshToken } : {}),
      ...(tokenResult?.logoutRevocationProof ? {
        logoutRevocationProof: tokenResult.logoutRevocationProof,
        logoutRevocationExpiresAt: tokenResult.logoutRevocationExpiresAt,
      } : {}),
      message: !tokenResult ? 'Your account was created. Please sign in to continue.' : verificationDispatchResult
        ? this.buildVerificationEmailMessage(verificationDispatchResult)
        : 'Welcome Back',
      ...(verificationDispatchResult
        ? {
            verificationEmail: {
              status: verificationDispatchResult.dispatchStatus,
              message: this.buildVerificationEmailMessage(
                verificationDispatchResult,
              ),
            },
          }
        : {}),
    };
  }

  async getLoginOptions(email: string) {
    const normalizedEmail = email?.trim().toLowerCase();
    if (!normalizedEmail) {
      throw new BadRequestException('Email is required');
    }

    return {
      requestId: uuidv4(),
      methods: {
        password: true,
        google: true,
        passwordSetupAvailable: false,
      },
      message: 'Continue with an available sign-in method.',
    };
  }

  private bindDirectLoginCode(
    user: { id: string; email: string; authVersion: number },
    code: string,
  ): string {
    return JSON.stringify(['aru-direct-email-login-v1', user.id, user.email, user.authVersion, code]);
  }

  async requestEmailLoginCode(
    email: string,
    purpose: LoginCodePurpose = LoginCodePurpose.PASSWORD_SETUP,
  ) {
    const genericResponse = {
      message:
        purpose === LoginCodePurpose.DIRECT_LOGIN
          ? 'If this account exists, a sign-in code has been sent.'
          : 'If this account can set up a password, a verification code has been sent.',
    };

    if (
      purpose !== LoginCodePurpose.PASSWORD_SETUP &&
      purpose !== LoginCodePurpose.DIRECT_LOGIN
    ) {
      throw new BadRequestException('Unsupported email login code purpose');
    }

    const normalizedEmail = email?.trim().toLowerCase();
    if (!normalizedEmail) {
      throw new BadRequestException('Email is required');
    }

    const user = await this.prisma.user.findUnique({
      where: { email: normalizedEmail },
      select: {
        id: true,
        email: true,
        authVersion: true,
        status: true,
        password: true,
        passwordCredentialStatus: true,
        authIdentities: {
          select: { provider: true },
        },
      },
    });

    if (purpose === LoginCodePurpose.DIRECT_LOGIN) {
      if (!user || user.status !== UserStatus.ACTIVE) {
        return genericResponse;
      }
    } else {
      if (
        !user ||
        user.status !== UserStatus.ACTIVE ||
        !this.isGoogleOnlyPasswordSetupCandidate(user)
      ) {
        return genericResponse;
      }
    }

    const code = this.generateEmailLoginCode();
    const codeHash = await this.passwordService.hashPassword(
      purpose === LoginCodePurpose.DIRECT_LOGIN ? this.bindDirectLoginCode(user, code) : code,
    );
    const now = new Date();
    const expiresAt = new Date(now.getTime() + EMAIL_LOGIN_CODE_TTL_MS);

    const emailContent = emailTemplates.emailLoginCodeEmail(
      code,
      this.emailService.getAppName(),
      purpose === LoginCodePurpose.DIRECT_LOGIN
        ? 'DIRECT_LOGIN'
        : 'PASSWORD_SETUP',
    );
    const scenarioKey =
      purpose === LoginCodePurpose.DIRECT_LOGIN
        ? 'auth.email_login_code.direct_login'
        : 'auth.email_login_code.password_setup';
    const queuedEmail = await withSecurityTransaction(this.prisma, async (tx) => {
      await lockSecurityAccount(tx, user.id);
      if (purpose === LoginCodePurpose.DIRECT_LOGIN) {
        const current = await tx.user.findUnique({
          where: { id: user.id },
          select: { email: true, authVersion: true, status: true },
        });
        if (!current || current.status !== UserStatus.ACTIVE ||
            current.email !== user.email || current.authVersion !== user.authVersion) return null;
      }
      const recentlyIssued = await tx.emailLoginCode.count({
        where: {
          userId: user.id,
          purpose,
          createdAt: {
            gt: new Date(now.getTime() - EMAIL_LOGIN_CODE_ISSUE_WINDOW_MS),
          },
        },
      });
      if (recentlyIssued >= EMAIL_LOGIN_CODE_ISSUE_LIMIT) {
        return null;
      }

      await tx.emailLoginCode.updateMany({
        where: {
          userId: user.id,
          purpose,
          usedAt: null,
          expiresAt: { gt: now },
        },
        data: { usedAt: now },
      });

      const codeId = uuidv4();
      await tx.emailLoginCode.create({
        data: {
          id: codeId,
          userId: user.id,
          purpose,
          codeHash,
          expiresAt,
        },
      });
      const dispatchResult = await this.emailService.send(
        user.email,
        emailContent.subject,
        emailContent.html,
        emailContent.text,
        {
          recipientUserId: user.id,
          scenarioKey,
          priority: EmailPriority.P0_SECURITY,
          idempotencyKey: `auth:email-login-code:${codeId}`,
        },
        tx,
      ).catch(() => {
        throw new ServiceUnavailableException('We could not send a code right now. Try again in a moment.');
      });
      if (dispatchResult.dispatchStatus !== 'QUEUED') {
        throw new ServiceUnavailableException('We could not send a code right now. Try again in a moment.');
      }
      return dispatchResult;
    });

    if (!queuedEmail) {
      this.logger.log(
        `Email login code suppressed for user ${user.id}: per-account issue budget reached`,
      );
    } else {
      this.logEmailDispatchOutcome({
        scenarioKey,
        userId: user.id,
        recipientEmail: user.email,
        result: queuedEmail,
      });
    }

    return genericResponse;
  }

  async confirmEmailLoginCode(
    email: string,
    code: string,
    purpose: LoginCodePurpose = LoginCodePurpose.PASSWORD_SETUP,
    req?: Request,
    res?: Response,
  ) {
    if (
      purpose !== LoginCodePurpose.PASSWORD_SETUP &&
      purpose !== LoginCodePurpose.DIRECT_LOGIN
    ) {
      throw new BadRequestException('Unsupported email login code purpose');
    }

    const normalizedEmail = email?.trim().toLowerCase();
    const submittedCode = code?.trim();
    if (!normalizedEmail || !submittedCode) {
      throw new BadRequestException('Email and verification code are required');
    }

    const user = await this.prisma.user.findUnique({
      where: { email: normalizedEmail },
      select: {
        id: true,
        email: true,
        authVersion: true,
        status: true,
        password: true,
        passwordCredentialStatus: true,
        authIdentities: {
          select: { provider: true },
        },
      },
    });

    if (!user || user.status !== UserStatus.ACTIVE) {
      throw new BadRequestException('Invalid or expired verification code');
    }
    if (
      purpose !== LoginCodePurpose.DIRECT_LOGIN &&
      !this.isGoogleOnlyPasswordSetupCandidate(user)
    ) {
      throw new BadRequestException('Invalid or expired verification code');
    }

    const now = new Date();
    const activeCode = await this.prisma.emailLoginCode.findFirst({
      where: {
        userId: user.id,
        purpose,
        usedAt: null,
        expiresAt: { gt: now },
      },
      orderBy: { createdAt: 'desc' },
    });

    if (
      !activeCode ||
      !(await reserveEmailCodeAttempt(
        this.prisma,
        activeCode.id,
        EMAIL_LOGIN_CODE_MAX_ATTEMPTS,
        now,
      ))
    ) {
      throw new BadRequestException('Invalid or expired verification code');
    }

    const valid = await this.verifyOptionalPassword(
      activeCode.codeHash,
      purpose === LoginCodePurpose.DIRECT_LOGIN ? this.bindDirectLoginCode(user, submittedCode) : submittedCode,
    ).catch(() => false);
    if (!valid) {
      await burnSpentEmailCode(
        this.prisma,
        activeCode.id,
        EMAIL_LOGIN_CODE_MAX_ATTEMPTS,
        now,
      );
      throw new BadRequestException('Invalid or expired verification code');
    }

    if (purpose === LoginCodePurpose.DIRECT_LOGIN) {
      const fullUser = await withSecurityTransaction(this.prisma, async (tx) => {
        await lockSecurityAccount(tx, user.id);
        const current = await tx.user.findUnique({
          where: { id: user.id },
          select: authUserSelect,
        });
        if (!current || current.status !== UserStatus.ACTIVE ||
            current.email !== user.email || current.authVersion !== user.authVersion) {
          throw new BadRequestException('Invalid or expired verification code');
        }
        if (current.mustResetPassword && (current.role === Role.Admin || current.role === Role.SuperAdmin)) {
          throw new UnauthorizedException('Password reset required for this admin account before login');
        }
        const claimed = await tx.emailLoginCode.updateMany({
          where: { id: activeCode.id, usedAt: null, expiresAt: { gt: now } },
          data: { usedAt: now },
        });
        if (claimed.count !== 1) {
          throw new BadRequestException('Invalid or expired verification code');
        }
        return current;
      });

      const tokenResult = await this.tokenService.generateTokens(
        fullUser,
        req!,
        res!,
        user.email,
      );
      const deviceResult = await this.trustedDeviceService.recordLoginDevice(
        user.id,
        req!,
      );
      await this.notifications
        .create(user.id, NotificationType.LOGIN, {
          payload: {
            ip: this.extractClientIp(req!),
            userAgent: req!.headers?.['user-agent'] ?? null,
            newDevice: deviceResult.isNewDevice,
            method: 'EMAIL_CODE',
          },
        })
        .catch(() => undefined);

      return {
        user: toAuthUserResponse(fullUser),
        accessToken: tokenResult.accessToken,
        ...(tokenResult?.refreshToken ? { refreshToken: tokenResult.refreshToken } : {}),
      ...(tokenResult?.logoutRevocationProof ? {
        logoutRevocationProof: tokenResult.logoutRevocationProof,
        logoutRevocationExpiresAt: tokenResult.logoutRevocationExpiresAt,
      } : {}),
      };
    }

    const rawSetupToken = randomBytes(32).toString('hex');
    const tokenHash = this.hashSetupToken(rawSetupToken);
    const expiresAt = new Date(now.getTime() + PASSWORD_SETUP_TOKEN_TTL_MS);

    await withSecurityTransaction(this.prisma, async (tx) => {
      const claimedCode = await tx.emailLoginCode.updateMany({
        where: {
          id: activeCode.id,
          usedAt: null,
          expiresAt: { gt: now },
        },
        data: { usedAt: now },
      });
      if (claimedCode.count !== 1) {
        throw new BadRequestException('Invalid or expired verification code');
      }

      await tx.passwordSetupToken.updateMany({
        where: {
          userId: user.id,
          usedAt: null,
          expiresAt: { gt: now },
        },
        data: { usedAt: now },
      });

      await tx.passwordSetupToken.create({
        data: {
          id: uuidv4(),
          userId: user.id,
          tokenHash,
          expiresAt,
        },
      });
    });

    return {
      passwordSetupToken: rawSetupToken,
      expiresInSeconds: Math.floor(PASSWORD_SETUP_TOKEN_TTL_MS / 1000),
    };
  }

  async setupPassword(passwordSetupToken: string, newPassword: string) {
    const rawToken = passwordSetupToken?.trim();
    if (!rawToken || !newPassword) {
      throw new BadRequestException(
        'Password setup token and new password are required',
      );
    }

    const tokenHash = this.hashSetupToken(rawToken);
    const now = new Date();
    const setupToken = await this.prisma.passwordSetupToken.findFirst({
      where: {
        tokenHash,
        usedAt: null,
        expiresAt: { gt: now },
      },
      include: {
        user: {
          select: {
            id: true,
            email: true,
            username: true,
            status: true,
            password: true,
            passwordCredentialStatus: true,
            authIdentities: {
              select: { provider: true },
            },
            userProfile: { select: canonicalUserProfileSelect },
            brand: { select: { name: true } },
          },
        },
      },
    });

    if (
      !setupToken ||
      setupToken.user.status !== UserStatus.ACTIVE ||
      !this.isGoogleOnlyPasswordSetupCandidate(setupToken.user)
    ) {
      throw new UnauthorizedException(
        'Invalid or expired password setup token',
      );
    }

    validatePasswordPolicy(
      newPassword,
      this.buildPasswordPolicyContext({
        email: setupToken.user.email,
        username: setupToken.user.username,
        brandFullName: resolveRequiredBrandField(
          setupToken.user,
          'brandFullName',
        ),
        firstName: resolveRequiredProfileField(setupToken.user, 'firstName'),
        lastName: resolveRequiredProfileField(setupToken.user, 'lastName'),
      }),
    );

    const password = await this.passwordService.hashPassword(newPassword);

    await withSecurityTransaction(
      this.prisma, async (tx) => {
        await lockSecurityAccount(tx, setupToken.userId);
        const claimedToken = await tx.passwordSetupToken.updateMany({
          where: {
            id: setupToken.id,
            usedAt: null,
            expiresAt: { gt: now },
          },
          data: { usedAt: now },
        });
        if (claimedToken.count !== 1) {
          throw new UnauthorizedException(
            'Invalid or expired password setup token',
          );
        }

        await tx.refreshToken.deleteMany({
          where: { userId: setupToken.userId },
        });
        await tx.user.update({
          where: { id: setupToken.userId },
          data: {
            password,
            passwordCredentialStatus: PasswordCredentialStatus.ENABLED,
            mustResetPassword: false,
            authVersion: { increment: 1 },
          },
        });
      },
      {
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
      },
    );

    const passwordChangedEmail =
      emailTemplates.passwordChangedSecurityAlertEmail(
        this.emailService.getAppName(),
      );
    await this.sendScenarioEmailIfAllowed({
      userId: setupToken.userId,
      to: setupToken.user.email,
      scenarioKey: 'auth.password.changed',
      subject: passwordChangedEmail.subject,
      html: passwordChangedEmail.html,
      text: passwordChangedEmail.text,
      priority: EmailPriority.P0_SECURITY,
      idempotencyKey: `auth:password-setup:${setupToken.userId}:${setupToken.id}`,
    });

    return {
      message: 'Password set successfully. Sign in with your new password.',
    };
  }

  async linkGoogle(userId: string, authVersion: number, idToken: string) {
    const identity = await this.googleTokenVerifier.verifyIdToken(idToken);
    return withSecurityTransaction(this.prisma, async (tx) => {
      await lockSecurityAccount(tx, userId);
      const user = await tx.user.findUnique({
        where: { id: userId },
        select: { id: true, email: true, status: true, authVersion: true, isEmailVerified: true },
      });

      if (!user || user.status !== UserStatus.ACTIVE || user.authVersion !== authVersion) {
        throw new UnauthorizedException('Sign in again to connect Google sign-in.');
      }
      if (!user.isEmailVerified || user.email.trim().toLowerCase() !== identity.email) {
        throw new BadRequestException(
          `Confirm your ${PRODUCT_NAME} email before linking a Google account with the matching address.`,
        );
      }

      const key = {
        provider_providerSubject: {
          provider: AuthProvider.GOOGLE,
          providerSubject: identity.providerSubject,
        },
      };
      await tx.authIdentity.createMany({
        data: [{
          userId,
          provider: AuthProvider.GOOGLE,
          providerSubject: identity.providerSubject,
          email: identity.email,
          emailVerified: identity.emailVerified,
        }],
        skipDuplicates: true,
      });

      const linked = await tx.authIdentity.findUnique({ where: key, select: { userId: true } });
      if (linked?.userId !== userId) {
        throw new BadRequestException('Google sign-in could not be linked.');
      }
      return { message: 'Google sign-in linked.' };
    });
  }

  async getTrustedDevices(userId: string) {
    return this.trustedDeviceService.listDevices(userId);
  }

  async revokeTrustedDevice(userId: string, deviceId: string) {
    return this.trustedDeviceService.revokeDevice(userId, deviceId);
  }

  async listSecuritySessions(
    userId: string,
    currentRawRefreshToken?: string | null,
  ) {
    const currentSessionId = currentRawRefreshToken ?? null;
    const sessions = await this.prisma.refreshToken.findMany({
      where: { userId, sessionVersion: 1, expiresAt: { gt: new Date() } },
      orderBy: { lastUsedAt: 'desc' },
      take: 25,
      select: {
        id: true,
        userAgent: true,
        ipAddress: true,
        locationLabel: true,
        createdAt: true,
        lastUsedAt: true,
        expiresAt: true,
      },
    } as any);

    return sessions.map((session) => ({
      id: session.id,
      userAgent: session.userAgent,
      ipAddressMasked: this.maskIpAddress(session.ipAddress),
      location: (session as any).locationLabel ?? null,
      createdAt: session.createdAt,
      lastUsedAt: session.lastUsedAt,
      expiresAt: session.expiresAt,
      isCurrentSession:
        currentSessionId != null && session.id === currentSessionId,
    }));
  }

  async revokeSecuritySession(
    userId: string,
    sessionId: string,
    currentRawRefreshToken?: string | null,
  ) {
    const currentSessionId = currentRawRefreshToken ?? null;
    if (currentSessionId && sessionId === currentSessionId) {
      throw new BadRequestException('Use logout to end the current session');
    }

    return withSecurityTransaction(this.prisma, async (tx) => {
      await tx.$queryRaw`SELECT "_id" FROM "User" WHERE "_id" = ${userId}::uuid FOR UPDATE`;
      const finish = await assertCurrentSelfCommand(tx, userId, currentSessionId ?? undefined);
      const current = await tx.refreshToken.findFirst({ where: { id: currentSessionId, userId }, select: { parentSessionId: true } });
      if (!current) throw new UnauthorizedException('Session is no longer valid');
      if (sessionId === current.parentSessionId) throw new BadRequestException('Use logout to end the source of your current Studio session');
      const result = await tx.refreshToken.deleteMany({ where: { id: sessionId, userId } });
      finish();
      return { success: result.count > 0 };
    });
  }

  async logoutOtherSessions(
    userId: string,
    currentRawRefreshToken?: string | null,
  ) {
    return this.tokenService.revokeOtherRefreshTokens(
      userId,
      currentRawRefreshToken,
    );
  }

  async validateUser(identifier: string, password: string) {
    const normalizedIdentifier = this.normalizeLoginIdentifier(identifier);
    const normalizedLower = normalizedIdentifier?.toLowerCase();

    if (!normalizedIdentifier || !normalizedLower) {
      return null;
    }

    const looksLikeEmail = normalizedIdentifier.includes('@');

    try {
      const loginUserSelect = {
        ...authUserSelect,
        password: true,
        passwordCredentialStatus: true,
        adminSuspendedReason: true,
        failedLoginAttempts: true,
        lastFailedLoginAt: true,
        loginLockedUntil: true,
      };

      const user = await this.prisma.user
        .findUnique({
          where: looksLikeEmail
            ? { email: normalizedLower }
            : { username: normalizedIdentifier },
          select: loginUserSelect,
        })
        .catch(() => null)
        .then(
          (exact) =>
            exact ??
            this.prisma.user.findFirst({
              where: {
                ...(looksLikeEmail
                  ? {
                      email: {
                        equals: normalizedLower,
                        mode: 'insensitive',
                      },
                    }
                  : {
                      OR: [
                        {
                          username: {
                            equals: normalizedIdentifier,
                            mode: 'insensitive',
                          },
                        },
                        {
                          email: {
                            equals: normalizedLower,
                            mode: 'insensitive',
                          },
                        },
                      ],
                    }),
              },
              select: loginUserSelect,
            }),
        )
        .catch((dbError) => {
          this.logger.error('Database error during user validation:', dbError);
          return null;
        });

      if (!user) {
        await this.loginLockout.registerUnmatchedIdentifierFailure(
          normalizedLower,
          () => this.runPasswordDecoy(password),
        );
        return null;
      }

      const {
        password: hashedPassword,
        passwordCredentialStatus,
        adminSuspendedReason,
        failedLoginAttempts,
        lastFailedLoginAt,
        loginLockedUntil,
        ...publicUser
      } = user;

      if (
        !this.hasLocalPassword({
          password: hashedPassword,
          passwordCredentialStatus,
        })
      ) {
        await this.loginLockout.registerUnmatchedIdentifierFailure(
          normalizedLower,
          () => this.runPasswordDecoy(password),
        );
        return null;
      }

      const lockoutState = {
        id: user.id,
        status: user.status,
        adminSuspendedReason,
        failedLoginAttempts,
        lastFailedLoginAt,
        loginLockedUntil,
      };

      this.loginLockout.assertLoginAllowed(lockoutState);

      const lease = await this.loginLockout.claimPasswordEvaluation(user.id);
      try {
        let currentState = lockoutState;
        let currentHash = hashedPassword;
        let currentStatus = user.status;
        if (lease) {
          const fresh = await this.prisma.user.findUnique({
            where: { id: user.id },
            select: {
              status: true,
              adminSuspendedReason: true,
              failedLoginAttempts: true,
              lastFailedLoginAt: true,
              password: true,
              passwordCredentialStatus: true,
            },
          });
          if (!fresh || !this.hasLocalPassword(fresh)) {
            return null;
          }
          currentState = {
            id: user.id,
            status: fresh.status,
            adminSuspendedReason: fresh.adminSuspendedReason,
            failedLoginAttempts: fresh.failedLoginAttempts,
            lastFailedLoginAt: fresh.lastFailedLoginAt,
            loginLockedUntil: null,
          };
          currentHash = fresh.password;
          currentStatus = fresh.status;
          this.loginLockout.assertLoginAllowed(currentState);
        }

        const isPasswordValid = await this.passwordService
          .verifyPassword(currentHash!, password)
          .catch((verifyError) => {
            this.logger.error('Password verification failed:', verifyError);
            return false;
          });

        if (!isPasswordValid) {
          if (!this.loginLockout.isEnabled()) {
            return null;
          }

          const attemptResult =
            await this.loginLockout.registerFailedPasswordAttempt(currentState);

          if (attemptResult.suspended) {
            this.notifyLoginLockoutSuspension(user.id);
            this.emitLoginLockoutAlert(user.id, 'suspended');
            throw this.loginLockout.buildSuspendedException();
          }

          if (attemptResult.lockSeconds) {
            this.emitLoginLockoutAlert(
              user.id,
              'locked',
              attemptResult.lockSeconds,
            );
            throw this.loginLockout.buildJustLockedException(attemptResult);
          }

          throw this.loginLockout.buildInvalidCredentialsException();
        }

        if (currentStatus !== UserStatus.ACTIVE) {
          throw new UnauthorizedException(
            'User account is suspended or deactivated. Submit a reactivation request.',
          );
        }

        if (
          user.mustResetPassword &&
          (user.role === Role.Admin || user.role === Role.SuperAdmin)
        ) {
          throw new UnauthorizedException(
            'Password reset required for this admin account before login',
          );
        }

        await this.loginLockout.registerSuccessfulLogin({
          id: user.id,
          failedLoginAttempts: currentState.failedLoginAttempts,
          loginLockedUntil,
        });

        this.rehashPasswordIfStale(user.id, currentHash!, password);

        return publicUser as AuthUser;
      } finally {
        await this.loginLockout.releasePasswordEvaluation(user.id, lease);
      }
    } catch (error) {
      if (error instanceof HttpException) {
        throw error;
      }
      this.logger.error('User validation error:', error);
      return null;
    }
  }

  private decoyPasswordHash?: Promise<string>;

  private runPasswordDecoy(password: string): Promise<boolean> {
    this.decoyPasswordHash ??= this.passwordService.hashPassword(
      randomBytes(24).toString('hex'),
    );
    return this.decoyPasswordHash
      .then((hash) => this.passwordService.verifyPassword(hash, password))
      .catch(() => {
        this.decoyPasswordHash = undefined;
        return false;
      });
  }

  private rehashPasswordIfStale(
    userId: string,
    storedHash: string,
    plainPassword: string,
  ): void {
    if (!this.passwordService.needsRehash(storedHash)) {
      return;
    }
    void (async () => {
      const nextHash = await this.passwordService.hashPassword(plainPassword);
      // Password reset/change can finish while the expensive hash is calculated.
      // Upgrade only the exact credential that was successfully verified.
      await withSecurityWrite(this.prisma, async (tx) => tx.user.updateMany({
        where: {
          id: userId,
          password: storedHash,
          passwordCredentialStatus: PasswordCredentialStatus.ENABLED,
          status: UserStatus.ACTIVE,
        },
        data: { password: nextHash },
      }));
    })().catch((error) => {
      this.logger.warn(
        `Password rehash skipped for ${userId}: ${error?.message ?? error}`,
      );
    });
  }

  private emitLoginLockoutAlert(
    userId: string,
    outcome: 'locked' | 'suspended',
    lockSeconds?: number,
  ): void {
    this.monitoring?.emitAlert({
      category: outcome === 'suspended' ? 'SECURITY' : 'AUTH',
      severity: outcome === 'suspended' ? 'error' : 'warning',
      event:
        outcome === 'suspended'
          ? 'auth_login_lockout_suspended'
          : 'auth_login_lockout_locked',
      title:
        outcome === 'suspended'
          ? 'Sign-in suspended after repeated failures'
          : 'Sign-in temporarily locked',
      message:
        outcome === 'suspended'
          ? 'Repeated failed password attempts suspended password sign-in for this account.'
          : 'Repeated failed password attempts locked password sign-in temporarily.',
      userId,
      entityType: 'User',
      entityId: userId,
      metadata: lockSeconds ? { lockSeconds } : {},
    });
  }

  private notifyLoginLockoutSuspension(userId: string): void {
    void (async () => {
      const target = await this.prisma.user.findUnique({
        where: { id: userId },
        select: {
          email: true,
          userProfile: { select: { firstName: true } },
        },
      });
      if (!target?.email) {
        return;
      }

      const mail = emailTemplates.automaticLoginLockoutEmail(
        target.userProfile?.firstName || 'there',
        this.emailService.getAppName(),
      );
      await this.sendScenarioEmailIfAllowed({
        userId,
        to: target.email,
        scenarioKey: 'auth.account.locked',
        subject: mail.subject,
        html: mail.html,
        text: mail.text,
        priority: EmailPriority.P0_SECURITY,
        idempotencyKey: `auth:login-lockout-suspended:${userId}:${new Date().toISOString().slice(0, 10)}`,
      });
    })().catch((error) => {
      this.logger.error('Failed to send login lockout suspension email', error);
    });
  }

  async getProfile(userId: string) {
    try {
      const user = await this.prisma.user
        .findUnique({
          where: { id: userId },
          select: authUserSelect,
        })
        .catch((dbError) => {
          this.logger.error('Database error fetching profile:', dbError);
          throw new UnauthorizedException('Profile fetch failed');
        });

      if (!user) {
        throw new UnauthorizedException('User not found');
      }

      return toAuthUserResponse(user);
    } catch (error) {
      this.logger.error('Get profile error:', error);

      if (error instanceof UnauthorizedException) {
        throw error;
      }

      throw new UnauthorizedException(
        `Profile fetch failed: ${error.message || 'Unknown error'}`,
      );
    }
  }

  private async assertOwnedProfileMediaId(
    userId: string,
    fileId: string | null,
    fieldName: 'profileImageId' | 'bannerImageId',
  ): Promise<string | null> {
    if (fileId === null) {
      return null;
    }
    const normalized = String(fileId).trim();
    if (!normalized) {
      return null;
    }
    const file = await this.prisma.fileUpload.findFirst({
      where: { id: normalized, userId },
      select: { id: true },
    });
    if (!file) {
      throw new ForbiddenException(
        `${fieldName} must reference a file you uploaded`,
      );
    }
    return file.id;
  }

  async updateProfile(userId: string, dto: UpdateProfileDto) {
    const forbiddenFields = [
      'password',
      'email',
      'role',
      'type',
      'status',
      'isActive',
      'isEmailVerified',
      'authVersion',
      'mustResetPassword',
      'brandFullName',
      'brandDescription',
      'brandCountry',
      'brandState',
      'brandCity',
      'brandTags',
      'brandBusinessType',
      'socialInstagram',
      'socialFacebook',
      'socialTwitter',
      'socialWebsite',
      'cacNumber',
      'tin',
      'ceoNin',
      'ceoFirstName',
      'ceoLastName',
      'companyLocation',
      'industriNumber',
    ] as const;
    type ForbiddenProfileUpdateField = (typeof forbiddenFields)[number];
    type AllowedProfileUpdateField =
      | 'firstName'
      | 'lastName'
      | 'phoneNumber'
      | 'address'
      | 'profileImage'
      | 'profileImageId'
      | 'bannerImage'
      | 'bannerImageId';
    type AllowedProfileUpdateData = Partial<
      Record<AllowedProfileUpdateField, string | null>
    >;
    const dtoRecord = dto as UpdateProfileDto &
      Partial<Record<ForbiddenProfileUpdateField, unknown>>;
    const attemptedForbiddenField = forbiddenFields.find(
      (field) => dtoRecord[field] !== undefined,
    );
    if (attemptedForbiddenField) {
      throw new BadRequestException(
        `${attemptedForbiddenField} cannot be updated here`,
      );
    }

    const profileData: AllowedProfileUpdateData = {};
    const assignString = (
      field: Extract<
        AllowedProfileUpdateField,
        'firstName' | 'lastName' | 'phoneNumber' | 'address'
      >,
    ) => {
      const value = dto[field];
      if (value !== undefined) {
        profileData[field] = typeof value === 'string' ? value.trim() : value;
      }
    };

    assignString('firstName');
    assignString('lastName');
    assignString('address');

    if (dto.phoneNumber !== undefined) {
      if (isEmptyPhone(dto.phoneNumber)) {
        profileData.phoneNumber = null;
      } else {
        const e164 = normalizePhoneToE164(dto.phoneNumber);
        if (!e164) {
          throw new BadRequestException(PHONE_INVALID_MESSAGE);
        }
        profileData.phoneNumber = e164;
      }
    }

    const assignMediaUrl = (
      field: Extract<AllowedProfileUpdateField, 'profileImage' | 'bannerImage'>,
    ) => {
      const value = dto[field];
      if (value === undefined) return;

      const rejectedReason = getRejectedProfileMediaUrlReason(value);
      if (rejectedReason) {
        throw new BadRequestException(
          `${field} must reference a persisted uploaded file, not a temporary display URL`,
        );
      }

      profileData[field] =
        normalizeProfileMediaUrlForPersistence(value) ?? null;
    };

    assignMediaUrl('profileImage');
    if (dto.profileImageId !== undefined) {
      profileData.profileImageId = await this.assertOwnedProfileMediaId(
        userId,
        dto.profileImageId,
        'profileImageId',
      );
    }
    const profilePhotoWasProvided =
      dto.profileImage !== undefined || dto.profileImageId !== undefined;
    const profilePhotoUpdatedAt = profilePhotoWasProvided
      ? new Date()
      : undefined;
    assignMediaUrl('bannerImage');
    if (dto.bannerImageId !== undefined) {
      profileData.bannerImageId = await this.assertOwnedProfileMediaId(
        userId,
        dto.bannerImageId,
        'bannerImageId',
      );
    }

    try {
      const updatedUser = await withSecurityTransaction(this.prisma, async (tx) => {
        const existingUser = await tx.user.findUnique({
          where: { id: userId },
          select: {
            id: true,
            userProfile: {
              select: {
                firstName: true,
                lastName: true,
                profileVisibility: true,
              },
            },
          },
        });

        if (!existingUser) {
          throw new UnauthorizedException('User not found');
        }

        const hasProfileUpdates = Object.keys(profileData).length > 0;
        if (hasProfileUpdates) {
          await tx.userProfile.upsert({
            where: { userId },
            create: {
              userId,
              firstName:
                (profileData.firstName as string | undefined) ??
                existingUser.userProfile?.firstName ??
                '',
              lastName:
                (profileData.lastName as string | undefined) ??
                existingUser.userProfile?.lastName ??
                '',
              phoneNumber:
                (profileData.phoneNumber as string | null | undefined) ?? null,
              address:
                (profileData.address as string | null | undefined) ?? null,
              profileImage:
                (profileData.profileImage as string | null | undefined) ?? null,
              profileImageId:
                (profileData.profileImageId as string | null | undefined) ??
                null,
              ...(profilePhotoUpdatedAt ? { profilePhotoUpdatedAt } : {}),
              bannerImage:
                (profileData.bannerImage as string | null | undefined) ?? null,
              bannerImageId:
                (profileData.bannerImageId as string | null | undefined) ??
                null,
              profileVisibility:
                existingUser.userProfile?.profileVisibility ?? 'UNLOCKED',
            },
            update: {
              ...profileData,
              ...(profilePhotoUpdatedAt ? { profilePhotoUpdatedAt } : {}),
            },
          });
        }

        return tx.user.findUnique({
          where: { id: userId },
          select: profileUserSelect,
        });
      });
      if (!updatedUser) {
        throw new UnauthorizedException('User not found');
      }
      return toAuthUserResponse(updatedUser);
    } catch (error) {
      if (
        error instanceof BadRequestException ||
        error instanceof UnauthorizedException ||
        error instanceof ForbiddenException
      ) {
        throw error;
      }
      this.logger.error('Profile update error:', error);
      throw new BadRequestException('Failed to update profile');
    }
  }

  async verifyEmailByToken(token: string) {
    const proof = typeof token === 'string' ? token.trim() : '';
    if (!/^[0-9a-f]{59}$/.test(proof)) {
      throw new BadRequestException('Invalid or expired verification link');
    }
    return this.confirmCurrentEmailProof(proof);
  }

  private async confirmCurrentEmailProof(token: string, email?: string) {
    const digest = digestEmailToken(token);
    const invalid = () => new BadRequestException(
      email ? 'Invalid verification code' : 'Invalid or expired verification link',
    );
    const select = {
      id: true, email: true, role: true, status: true, authVersion: true, isEmailVerified: true,
      emailVerificationProofAuthVersion: true,
    } as const;
    const primary = await this.prisma.user.findUnique({
      where: { emailVerificationCode: digest }, select,
    });
    const field = primary ? 'emailVerificationCode' : 'emailVerificationFallbackCode';
    const user = primary ?? await this.prisma.user.findUnique({
      where: { emailVerificationFallbackCode: digest }, select,
    });
    if (!user || user.status !== UserStatus.ACTIVE || (email && user.email !== email) ||
        (user.emailVerificationProofAuthVersion != null && user.emailVerificationProofAuthVersion !== user.authVersion)) {
      throw invalid();
    }
    if (emailTokenExpired(token)) {
      throw new BadRequestException(
        email
          ? 'This verification code has expired. Request a new one.'
          : 'This verification link has expired. Open ARU and request a new one.',
      );
    }
    const browserContinuation = !email && (user.role === Role.Admin || user.role === Role.SuperAdmin)
      ? { browserContinuation: '/admin' as const }
      : {};
    if (user.isEmailVerified) return { message: 'Email already verified', ...browserContinuation };

    const currentProof = {
      id: user.id,
      email: user.email,
      ...(user.role ? { role: user.role } : {}),
      status: UserStatus.ACTIVE,
      authVersion: user.authVersion,
      [field]: digest,
      emailVerificationProofAuthVersion: user.emailVerificationProofAuthVersion,
    };
    const applied = await withSecurityWrite(this.prisma, async (tx) => {
      if (emailTokenExpired(token)) throw invalid();
      return tx.user.updateMany({
        where: { ...currentProof, isEmailVerified: false },
        data: { isEmailVerified: true, emailVerificationCode: null, emailVerificationFallbackCode: null, emailVerificationProofAuthVersion: null },
      });
    });
    if (applied.count !== 1) {
      if (!email && !emailTokenExpired(token) && await this.prisma.user.findFirst({
        where: { ...currentProof, isEmailVerified: true },
        select: { id: true },
      })) {
        return { message: 'Email already verified', ...browserContinuation };
      }
      throw invalid();
    }

    await this.notifications.create(user.id, NotificationType.SIGNUP, {
      payload: { action: 'EMAIL_VERIFIED', targetUrl: '/' },
    }).catch(() => undefined);
    return { message: 'Email verified successfully', ...browserContinuation };
  }

  async resendVerificationEmail(userId: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        email: true,
        type: true,
        role: true,
        isEmailVerified: true,
        status: true,
        authVersion: true,
        emailVerificationCode: true,
        emailVerificationFallbackCode: true,
        emailVerificationProofAuthVersion: true,
      },
    });

    if (!user || user.status !== UserStatus.ACTIVE) {
      throw new UnauthorizedException('Sign in again to request a verification link');
    }

    if (user.isEmailVerified) {
      return { message: 'Email already verified' };
    }

    const verification = this.emailVerificationHelper.issueVerificationToken();
    const verificationToken = verification.token;
    const previousProof = user.emailVerificationProofAuthVersion != null && user.emailVerificationProofAuthVersion !== user.authVersion
      ? null
      : user.emailVerificationFallbackCode ?? user.emailVerificationCode;
    const updated = await withSecurityWrite(this.prisma, async (tx) => tx.user.updateMany({
      where: {
        id: user.id,
        email: user.email,
        ...(user.role ? { role: user.role } : {}),
        status: UserStatus.ACTIVE,
        authVersion: user.authVersion,
        isEmailVerified: false,
        emailVerificationCode: user.emailVerificationCode,
        emailVerificationFallbackCode: user.emailVerificationFallbackCode,
        emailVerificationProofAuthVersion: user.emailVerificationProofAuthVersion,
      },
      data: {
        emailVerificationCode: verification.stored,
        emailVerificationFallbackCode: previousProof,
        emailVerificationProofAuthVersion: user.authVersion,
      },
    }));
    if (updated.count !== 1) {
      throw new ConflictException('Verification changed. Refresh and try again.');
    }

    const isAdmin = user.role === Role.Admin || user.role === Role.SuperAdmin;
    const verificationLink = isAdmin
      ? buildAdminEmailVerificationLink(verificationToken)
      : this.emailVerificationHelper.generateVerificationLink(
          verificationToken,
          this.resolvePostVerificationNextPath(user.type),
        );
    const verificationEmail = (isAdmin
      ? emailTemplates.adminEmailVerificationEmail
      : emailTemplates.emailVerificationEmail)(verificationLink, this.emailService.getAppName());

    const finishResend = async (delivered: boolean) => {
      await withSecurityWrite(this.prisma, (tx) => tx.user.updateMany({
        where: {
          id: user.id, email: user.email, authVersion: user.authVersion,
          status: UserStatus.ACTIVE, isEmailVerified: false,
          emailVerificationCode: verification.stored,
          emailVerificationFallbackCode: previousProof,
          emailVerificationProofAuthVersion: user.authVersion,
        },
        data: {
          emailVerificationCode: delivered ? verification.stored : previousProof,
          emailVerificationFallbackCode: null,
          emailVerificationProofAuthVersion: user.authVersion,
        },
      }));
    };

    const dispatchResult = await this.emailService.send(
      user.email,
      verificationEmail.subject,
      verificationEmail.html,
      verificationEmail.text,
      {
        recipientUserId: user.id,
        scenarioKey: 'auth.email_verification.resend',
        priority: EmailPriority.P1_TRANSACTIONAL,
        dispatchImmediately: true,
      },
    ).catch(async () => {
      await finishResend(false);
      throw new ServiceUnavailableException('Unable to send verification email right now. Please try again shortly.');
    });
    if (dispatchResult.dispatchStatus === 'FAILED' || dispatchResult.dispatchStatus === 'SUPPRESSED' || dispatchResult.dispatchStatus === 'SKIPPED') {
      await finishResend(false);
    }

    if (dispatchResult.dispatchStatus === 'SENT') await finishResend(true);

    this.logEmailDispatchOutcome({
      scenarioKey: 'auth.email_verification.resend',
      userId: user.id,
      recipientEmail: user.email,
      result: dispatchResult,
    });
    this.emitVerificationEmailDeliveryAlert({
      scenarioKey: 'auth.email_verification.resend',
      phase: 'resend',
      userId: user.id,
      recipientEmail: user.email,
      result: dispatchResult,
    });

    if (dispatchResult.dispatchStatus === 'FAILED' || dispatchResult.dispatchStatus === 'SKIPPED') {
      throw new ServiceUnavailableException(
        'Unable to send verification email right now. Please try again shortly.',
      );
    }

    if (dispatchResult.dispatchStatus === 'SUPPRESSED') {
      throw new BadRequestException(
        'Verification email is temporarily suppressed for this address. Contact support if this persists.',
      );
    }

    return {
      message:
        dispatchResult.dispatchStatus === 'SENT'
          ? 'Verification email sent. Please check your inbox and spam folder.'
          : 'Verification email queued. Please check your inbox shortly.',
    };
  }

  async verifyEmailByCode(email: string, code: string) {
    this.assertVerificationCode(code);
    const normalizedEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';
    if (!normalizedEmail || !/^[0-9a-f]{59}$/.test(code)) {
      throw new BadRequestException('Invalid verification code');
    }
    return this.confirmCurrentEmailProof(code, normalizedEmail);
  }

  private assertVerificationCode(code: unknown): asserts code is string {
    if (
      typeof code !== 'string' ||
      !code.trim() ||
      code.length > 256 ||
      /\s/.test(code)
    ) {
      throw new BadRequestException('Invalid verification code');
    }
  }

  async getProfileWithImage(userId: string) {
    try {
      const user = await this.prisma.user
        .findUnique({
          where: { id: userId },
          select: profileUserSelect,
        })
        .catch((dbError) => {
          this.logger.error('Database error fetching profile:', dbError);
          throw new UnauthorizedException('Profile fetch failed');
        });

      if (!user) {
        throw new UnauthorizedException('User not found');
      }

      return toAuthUserResponse(user);
    } catch (error) {
      this.logger.error('Get profile error:', error);

      if (error instanceof UnauthorizedException) {
        throw error;
      }

      throw new UnauthorizedException(
        `Profile fetch failed: ${error.message || 'Unknown error'}`,
      );
    }
  }

  async requestPhoneChange(userId: string, newPhoneNumber: string) {
    const normalized = normalizePhoneToE164(newPhoneNumber);
    if (!normalized) {
      throw new BadRequestException('Enter a valid phone number');
    }

    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        email: true,
        isEmailVerified: true,
        status: true,
        userProfile: { select: { phoneNumber: true } },
      },
    });

    if (!user || user.status !== UserStatus.ACTIVE) {
      throw new UnauthorizedException('User not found');
    }
    if (!user.isEmailVerified) {
      throw new ForbiddenException(
        'Verify your email address before changing your phone number.',
      );
    }
    if (user.userProfile?.phoneNumber === normalized) {
      throw new BadRequestException(
        'That is already the phone number on this account.',
      );
    }

    const code = this.generateEmailLoginCode();
    const codeHash = await this.passwordService.hashPassword(code);
    const now = new Date();
    const expiresAt = new Date(now.getTime() + EMAIL_LOGIN_CODE_TTL_MS);

    await withSecurityTransaction(this.prisma, async (tx) => {
      await tx.emailLoginCode.updateMany({
        where: {
          userId: user.id,
          purpose: LoginCodePurpose.PHONE_CHANGE,
          usedAt: null,
          expiresAt: { gt: now },
        },
        data: { usedAt: now },
      });

      await tx.emailLoginCode.create({
        data: {
          id: uuidv4(),
          userId: user.id,
          purpose: LoginCodePurpose.PHONE_CHANGE,
          codeHash,
          pendingValue: normalized,
          expiresAt,
        },
      });
    });

    const emailContent = emailTemplates.phoneChangeCodeEmail(
      code,
      normalized,
      this.emailService.getAppName(),
    );
    await this.sendScenarioEmailIfAllowed({
      userId: user.id,
      to: user.email,
      scenarioKey: 'auth.phone_change.code',
      subject: emailContent.subject,
      html: emailContent.html,
      text: emailContent.text,
      priority: EmailPriority.P0_SECURITY,
    });

    return {
      message: 'We sent a 6-digit code to your email address.',
      expiresInSeconds: Math.floor(EMAIL_LOGIN_CODE_TTL_MS / 1000),
    };
  }

  async confirmPhoneChange(userId: string, submittedCode: string) {
    const now = new Date();
    const activeCode = await this.prisma.emailLoginCode.findFirst({
      where: {
        userId,
        purpose: LoginCodePurpose.PHONE_CHANGE,
        usedAt: null,
        expiresAt: { gt: now },
      },
      orderBy: { createdAt: 'desc' },
    });

    if (
      !activeCode ||
      !activeCode.pendingValue ||
      !(await reserveEmailCodeAttempt(
        this.prisma,
        activeCode.id,
        EMAIL_LOGIN_CODE_MAX_ATTEMPTS,
        now,
      ))
    ) {
      throw new BadRequestException('Invalid or expired verification code');
    }

    const valid = await this.verifyOptionalPassword(
      activeCode.codeHash,
      String(submittedCode ?? '').trim(),
    ).catch(() => false);

    if (!valid) {
      await burnSpentEmailCode(
        this.prisma,
        activeCode.id,
        EMAIL_LOGIN_CODE_MAX_ATTEMPTS,
        now,
      );
      throw new BadRequestException('Invalid or expired verification code');
    }

    const phoneNumber = activeCode.pendingValue;

    await withSecurityTransaction(this.prisma, async (tx) => {
      const claimed = await tx.emailLoginCode.updateMany({
        where: { id: activeCode.id, usedAt: null, expiresAt: { gt: now } },
        data: { usedAt: now },
      });
      if (claimed.count !== 1) {
        throw new BadRequestException('Invalid or expired verification code');
      }

      await tx.userProfile.update({
        where: { userId },
        data: { phoneNumber },
      });
    });

    return { message: 'Phone number updated.', phoneNumber };
  }

  async requestEmailChange(
    userId: string,
    newEmail: string,
    currentPassword: string,
  ) {
    const normalizedEmail = newEmail.trim().toLowerCase();
    if (!normalizedEmail) {
      throw new BadRequestException('New email is required');
    }

    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        email: true,
        password: true,
        passwordCredentialStatus: true,
        authVersion: true,
        status: true,
      },
    });
    if (!user || user.status !== UserStatus.ACTIVE) {
      throw new UnauthorizedException('User not found');
    }

    if (user.email === normalizedEmail) {
      throw new BadRequestException(
        'New email must be different from your current email',
      );
    }

    if (!this.hasLocalPassword(user)) {
      throw new BadRequestException(
        'Set a password before changing your email address',
      );
    }

    const passwordValid = await this.verifyOptionalPassword(
      user.password,
      currentPassword,
    );
    if (!passwordValid) {
      throw new UnauthorizedException('Incorrect password');
    }

    const existing = await this.prisma.user.findFirst({
      where: emailAddressReservedByOther(normalizedEmail, userId, new Date()),
      select: { id: true },
    } as any);
    if (existing) {
      throw new BadRequestException('That email address is already in use');
    }

    const rawToken = `${randomBytes(32).toString('hex')}.${user.authVersion}`;
    const tokenHash = createHash('sha256').update(rawToken).digest('hex');
    const expiresAt = new Date(Date.now() + EMAIL_LINK_TTL_MS);

    const notice = emailTemplates.emailChangeRequestedSecurityAlertEmail(
      user.email,
      normalizedEmail,
      this.emailService.getAppName(),
    );
    const noticeQueued = await withSecurityTransaction(
      this.prisma,
      async (tx) => {
        const now = new Date();
        // Release only this target address's expired, unusable prior claim.
        // A live claim remains protected by the existing unique constraint.
        await tx.user.updateMany({
          where: expiredEmailReservation(normalizedEmail, userId, now),
          data: { pendingEmail: null, pendingEmailTokenHash: null, pendingEmailExpiresAt: null },
        });
        if (await tx.user.findFirst({
          where: emailAddressReservedByOther(normalizedEmail, userId, now),
          select: { id: true },
        })) throw new BadRequestException('That email address is already in use');
        const recorded = await tx.user.updateMany({
          where: {
            id: userId,
            email: user.email,
            authVersion: user.authVersion,
            status: UserStatus.ACTIVE,
          },
          data: {
            pendingEmail: normalizedEmail,
            pendingEmailTokenHash: tokenHash,
            pendingEmailExpiresAt: expiresAt,
          },
        } as any);
        if (recorded.count !== 1) {
          throw new ConflictException({
            code: 'ACCOUNT_CHANGED',
            message:
              'Your account changed while this request was made. Sign in again and retry.',
          });
        }
        return this.emailService.send(
          user.email,
          notice.subject,
          notice.html,
          notice.text,
          {
            recipientUserId: userId,
            scenarioKey: 'auth.email_change.requested',
            priority: EmailPriority.P0_SECURITY,
            idempotencyKey: `auth:email-change-requested:${userId}:${tokenHash}`,
          },
          tx,
        );
      },
    ).catch((error: unknown) => {
      if ((error as { code?: string })?.code === 'P2002') {
        throw new ConflictException({ code: 'EMAIL_ALREADY_IN_USE', message: 'That email address is already in use' });
      }
      throw error;
    });
    this.logEmailDispatchOutcome({
      scenarioKey: 'auth.email_change.requested',
      userId,
      recipientEmail: user.email,
      result: noticeQueued,
    });

    const confirmLink = buildEmailChangeConfirmationLink(rawToken);
    const emailContent = emailTemplates.confirmEmailChangeEmail(
      confirmLink,
      normalizedEmail,
      this.emailService.getAppName(),
    );
    const result = await this.emailService.send(
      normalizedEmail,
      emailContent.subject,
      emailContent.html,
      emailContent.text,
      {
        recipientUserId: userId,
        scenarioKey: 'auth.email_change.confirm',
        priority: EmailPriority.P0_SECURITY,
        idempotencyKey: `auth:email-change:${userId}:${tokenHash}`,
      },
    );
    this.logEmailDispatchOutcome({
      scenarioKey: 'auth.email_change.confirm',
      userId,
      recipientEmail: normalizedEmail,
      result,
    });

    return {
      message: `A confirmation link has been sent to ${normalizedEmail}. Your email will update once confirmed.`,
      pendingEmail: normalizedEmail,
    };
  }

  async confirmEmailChange(token: string) {
    const invalidLink = () =>
      new BadRequestException('Invalid or expired email change link');
    const rawToken = typeof token === 'string' ? token.trim() : '';
    const parsed = EMAIL_CHANGE_TOKEN_PATTERN.exec(rawToken);
    const boundAuthVersion = parsed ? Number(parsed[1]) : NaN;
    if (!Number.isSafeInteger(boundAuthVersion)) {
      throw invalidLink();
    }

    const tokenHash = createHash('sha256').update(rawToken).digest('hex');
    const now = new Date();
    const user = await this.prisma.user.findFirst({
      where: {
        pendingEmailTokenHash: tokenHash,
        pendingEmailExpiresAt: { gt: now },
        authVersion: boundAuthVersion,
        status: UserStatus.ACTIVE,
      },
      select: {
        id: true,
        email: true,
        pendingEmail: true,
      },
    } as any);

    if (!user || !user.pendingEmail) {
      throw invalidLink();
    }

    const previousEmail = user.email;
    const nextEmail = user.pendingEmail;

    try {
      const applied = await withSecurityTransaction(this.prisma, async (tx) => {
        await lockSecurityAccount(tx, user.id);
        // The request already proved a password at this authority revision.
        // Do not remove the old provider unless the local method still exists.
        const current = await tx.user.findUnique({
          where: { id: user.id },
          select: { password: true, passwordCredentialStatus: true, authVersion: true, status: true },
        });
        if (!current || current.status !== UserStatus.ACTIVE || current.authVersion !== boundAuthVersion || !this.hasLocalPassword(current)) {
          throw invalidLink();
        }
        const confirmedAt = new Date();
        const changed = await tx.user.updateMany({
          where: {
            id: user.id,
            pendingEmailTokenHash: tokenHash,
            pendingEmail: nextEmail,
            pendingEmailExpiresAt: { gt: confirmedAt },
            authVersion: boundAuthVersion,
            status: UserStatus.ACTIVE,
          },
          data: {
            email: nextEmail,
            pendingEmail: null,
            pendingEmailTokenHash: null,
            pendingEmailExpiresAt: null,
            emailVerificationCode: null,
            emailVerificationFallbackCode: null,
            emailVerificationProofAuthVersion: null,
            isEmailVerified: true,
            authVersion: { increment: 1 },
          },
        } as any);
        if (changed.count === 1) {
          // A confirmed address change ends every previous session and makes
          // credentials delivered to the previous address unusable.
          await tx.authIdentity.deleteMany({
            where: {
              userId: user.id,
              provider: AuthProvider.GOOGLE,
              OR: [
                { email: null },
                { email: { not: nextEmail, mode: 'insensitive' } },
                { emailVerified: false },
              ],
            },
          });
          await tx.refreshToken.deleteMany({ where: { userId: user.id } });
          await tx.studioHandoffCode.deleteMany({ where: { userId: user.id } });
          await tx.emailLoginCode.updateMany({ where: { userId: user.id, usedAt: null }, data: { usedAt: confirmedAt } });
          await tx.passwordSetupToken.updateMany({ where: { userId: user.id, usedAt: null }, data: { usedAt: confirmedAt } });
          await invalidateMfaRecoveryForEmailChange(tx, user.id);
          await tx.passwordResetToken.updateMany({
            where: { userId: user.id, usedAt: null },
            data: { usedAt: new Date() },
          });
        }
        return changed;
      });
      if (applied.count !== 1) {
        throw invalidLink();
      }
    } catch (error: any) {
      if (error?.code === 'P2002') {
        throw new ConflictException({
          code: 'EMAIL_ALREADY_IN_USE',
          message: 'That email address is already in use',
        });
      }
      throw error;
    }

    const changedEmail = emailTemplates.emailChangedSecurityAlertEmail(
      previousEmail,
      nextEmail,
      this.emailService.getAppName(),
    );

    await this.sendScenarioEmailIfAllowed({
      userId: user.id,
      to: previousEmail,
      scenarioKey: 'auth.email.changed',
      subject: changedEmail.subject,
      html: changedEmail.html,
      text: changedEmail.text,
      priority: EmailPriority.P0_SECURITY,
      idempotencyKey: `auth:email-changed:old:${user.id}:${tokenHash}`,
    });

    await this.sendScenarioEmailIfAllowed({
      userId: user.id,
      to: nextEmail,
      scenarioKey: 'auth.email.changed',
      subject: changedEmail.subject,
      html: changedEmail.html,
      text: changedEmail.text,
      priority: EmailPriority.P0_SECURITY,
      idempotencyKey: `auth:email-changed:new:${user.id}:${tokenHash}`,
    });

    return { message: 'Email updated successfully' };
  }

  async deleteOwnAccount(
    userId: string,
    confirmationEmail: string,
    currentPassword: string,
    currentRawRefreshToken?: string | null,
  ) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        email: true,
        username: true,
        password: true,
        passwordCredentialStatus: true,
        role: true,
        brand: { select: { id: true } },
      },
    });
    if (!user) {
      throw new UnauthorizedException('User not found');
    }

    if (user.role === Role.Admin || user.role === Role.SuperAdmin) {
      throw new ForbiddenException(
        'Admin accounts cannot be deleted from account settings.',
      );
    }

    const normalizedConfirmationEmail = String(confirmationEmail ?? '')
      .trim()
      .toLowerCase();
    if (
      !normalizedConfirmationEmail ||
      normalizedConfirmationEmail !== user.email.trim().toLowerCase()
    ) {
      throw new BadRequestException(
        'The email you entered does not match this account.',
      );
    }

    if (!this.hasLocalPassword(user)) {
      throw new BadRequestException(
        'Set a password before deleting your account',
      );
    }

    const passwordValid = await this.verifyOptionalPassword(
      user.password,
      currentPassword,
    );
    if (!passwordValid) {
      throw new UnauthorizedException('Incorrect password');
    }

    const deletedAt = new Date();
    const suffix = deletedAt.getTime().toString(36);
    const deletedEmail = `deleted+${suffix}-${user.id}@wiez.local`;
    const deletedUsername = `deleted_${suffix}`;
    const placeholderPassword = await this.passwordService.hashPassword(
      randomBytes(32).toString('hex'),
    );

    await withSecurityTransaction(this.prisma, async (tx) => {
        await lockSecurityAccount(tx, userId);
      const brandId = user.brand?.id ?? null;
      const blockers = await findAccountDeletionBlockers(tx, { userId, brandId }, deletedAt);
      if (blockers.length) {
        throw new ConflictException({
          code: 'ACCOUNT_DELETION_BLOCKED',
          message: describeAccountDeletionBlockers(blockers),
          blockers,
        });
      }
      if (brandId) {
        await tx.brand.update({ where: { id: brandId }, data: { isStoreOpen: false } });
        // Nobody is left to approve the next plan charge.
        await tx.brandSubscription.updateMany({
          where: { brandId, status: { in: ['ACTIVE', 'PAST_DUE'] }, cancelAtPeriodEnd: false },
          data: { cancelAtPeriodEnd: true, cancelRequestedAt: deletedAt, scheduledTierKey: null, scheduledPriceSnapshotNgn: null },
        });
      }
      await tx.pushDeviceToken.updateMany({
        where: { userId, isActive: true },
        data: { isActive: false, disabledReason: 'ACCOUNT_DELETED' },
      });
      await tx.refreshToken.deleteMany({ where: { userId } });
      // The affinity worker locks UserProfile FOR SHARE before refreshing.
      // Clear the opt-in first so that its profile write lock serializes that
      // worker with this account's projection erasure and deactivation.
      await tx.userProfile.updateMany({
        where: { userId },
        data: { marketRegionalOptIn: false },
      });
      await tx.userMarketAffinity.deleteMany({ where: { userId } });
      await tx.user.update({
        where: { id: userId },
        data: {
          email: deletedEmail,
          username: deletedUsername,
          password: placeholderPassword,
          passwordCredentialStatus: PasswordCredentialStatus.DISABLED,
          status: UserStatus.DEACTIVATED,
          deactivatedAt: deletedAt,
          deactivatedReason: 'USER_SELF_DELETE',
          pendingEmail: null,
          pendingEmailTokenHash: null,
          pendingEmailExpiresAt: null,
          authVersion: { increment: 1 },
        },
      } as any);
    });


    return { message: 'Your account has been deleted.' };
  }

  async requestAccountReactivation(email: string, reason: string) {
    const genericResponse = {
      message:
        'If this account is eligible for review, we’ll review the request and contact you if needed.',
    };

    const normalizedEmail = email?.trim().toLowerCase();
    const normalizedReason = reason?.trim();
    if (!normalizedEmail || !normalizedReason) {
      throw new BadRequestException('Email and reason are required');
    }
    if (normalizedReason.length < 15) {
      throw new BadRequestException(
        'Reason must be at least 15 characters long',
      );
    }
    if (normalizedReason.length > 1200) {
      throw new BadRequestException(
        'Reason must be at most 1200 characters long',
      );
    }

    const user = await this.prisma.user.findUnique({
      where: { email: normalizedEmail },
      select: { id: true, status: true, email: true },
    });

    if (!user || user.status === UserStatus.ACTIVE) {
      return genericResponse;
    }

    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        return await withSecurityTransaction(
          this.prisma, async (tx) => {
            const existingPending =
              await tx.accountReactivationRequest.findFirst({
                where: { userId: user.id, status: 'PENDING' },
                select: { id: true },
              });

            if (existingPending) {
              return genericResponse;
            }

            await tx.accountReactivationRequest.create({
              data: {
                id: uuidv4(),
                userId: user.id,
                emailSnapshot: user.email,
                reason: normalizedReason,
              },
            });

            return genericResponse;
          },
          {
            isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
          },
        );
      } catch (error: any) {
        if (error?.code === 'P2034' && attempt < 2) {
          continue;
        }
        this.logger.error('Could not record account reactivation request');
        return genericResponse;
      }
    }
    return genericResponse;
  }

  async requestAdminPasswordReset(email: string) {
    return this.requestBoundPasswordReset(email, PasswordResetPurpose.ADMIN);
  }

  async requestPasswordReset(
    email: string,
    options?: { mobile?: boolean; bridgeBaseUrl?: string | null },
  ) {
    return this.requestBoundPasswordReset(email, PasswordResetPurpose.REGULAR, options);
  }

  private passwordResetEligible(
    user: { role: Role; status: UserStatus; adminSuspendedReason?: string | null;
      password?: string | null; passwordCredentialStatus?: PasswordCredentialStatus | null;
      selectedSitSuperAdminBinding?: { id: string } | null },
    purpose: PasswordResetPurpose,
  ): boolean {
    // Selected seed identities require their dedicated setup/recovery proof, never this public reset path.
    if (user.selectedSitSuperAdminBinding) return false;
    if (purpose === PasswordResetPurpose.ADMIN) {
      return user.status === UserStatus.ACTIVE &&
        (user.role === Role.Admin || user.role === Role.SuperAdmin);
    }
    return user.role === Role.User && this.hasLocalPassword(user) &&
      (user.status === UserStatus.ACTIVE ||
        (user.status === UserStatus.SUSPENDED &&
          this.loginLockout.isAutoLockoutSuspension(user.adminSuspendedReason)));
  }

  private passwordResetProofDigest(token: string): string {
    return createHash('sha256').update('aru-password-reset-v1:').update(token).digest('hex');
  }

  private passwordResetEmailDigest(email: string): string {
    return createHash('sha256').update(email.trim().toLowerCase()).digest('hex');
  }

  private async requestBoundPasswordReset(
    email: string,
    purpose: PasswordResetPurpose,
    options?: { mobile?: boolean; bridgeBaseUrl?: string | null },
  ) {
    const genericResponse = { message: 'If the account is eligible, we’ll send a password reset link.' };
    const normalizedEmail = email?.trim().toLowerCase();
    if (!normalizedEmail) throw new BadRequestException('Email is required');

    // Keep the outward result neutral even if an eligible account cannot queue mail.
    const scenarioKey = purpose === PasswordResetPurpose.ADMIN
      ? 'auth.admin_password_reset' : 'auth.password_reset';
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const reference = await this.prisma.user.findUnique({
          where: { email: normalizedEmail }, select: { id: true },
        });
        if (!reference) {
          this.logger.log(`Password reset requested for unavailable account ${maskEmailForLog(normalizedEmail)}`);
          return genericResponse;
        }
        const queued = await withSecurityTransaction(this.prisma, async (tx) => {
          await lockSecurityAccount(tx, reference.id);
          const current = await tx.user.findUnique({
            where: { id: reference.id },
            select: {
              id: true, email: true, role: true, status: true, authVersion: true,
              adminSuspendedReason: true, password: true, passwordCredentialStatus: true,
              selectedSitSuperAdminBinding: { select: { id: true } },
            },
          });
          if (!current || current.email !== normalizedEmail || !this.passwordResetEligible(current, purpose)) {
            return null;
          }
          const now = new Date();
          const issuedEmailDigest = this.passwordResetEmailDigest(current.email);
          const recent = await tx.passwordResetToken.findFirst({
            where: {
              userId: current.id, purpose, issuedEmailDigest, issuedRole: current.role,
              issuedAuthVersion: current.authVersion, usedAt: null, expiresAt: { gt: now },
              createdAt: { gte: new Date(now.getTime() - RESET_REQUEST_SUPPRESSION_MS) },
            },
            select: { id: true },
          });
          if (recent) return null;

          const rawToken = randomBytes(32).toString('hex');
          const tokenHash = this.passwordResetProofDigest(rawToken);
          const expiresAt = new Date(now.getTime() + PASSWORD_RESET_TOKEN_TTL_MS);
          const resetLink = purpose === PasswordResetPurpose.ADMIN
            ? buildAdminPasswordResetLink(rawToken)
            : buildPasswordResetLink(rawToken, options);
          const mail = emailTemplates.passwordResetEmail(resetLink, this.emailService.getAppName());

          await tx.passwordResetToken.updateMany({
            where: { userId: current.id, purpose, usedAt: null, expiresAt: { gt: now } },
            data: { usedAt: now },
          });
          await tx.passwordResetToken.create({
            data: {
              id: uuidv4(), userId: current.id, tokenHash, expiresAt, purpose, issuedEmailDigest,
              issuedRole: current.role, issuedAuthVersion: current.authVersion,
            },
          });
          const result = await this.emailService.send(current.email, mail.subject, mail.html, mail.text, {
            recipientUserId: current.id, scenarioKey, priority: EmailPriority.P0_SECURITY,
            idempotencyKey: `${scenarioKey}:${current.id}:${tokenHash}`,
            payloadJson: { passwordResetExpiresAtMs: expiresAt.getTime() },
          }, tx);
          if (result.dispatchStatus !== 'QUEUED') {
            throw new ServiceUnavailableException('Could not queue password reset');
          }
          return { result, userId: current.id };
        }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
        if (queued) this.logEmailDispatchOutcome({
          scenarioKey, userId: queued.userId, recipientEmail: normalizedEmail, result: queued.result,
        });
        return genericResponse;
      } catch (error: any) {
        if (error?.code === 'P2034' && attempt < 2) continue;
        this.logger.warn(`Password reset request could not be queued scenario=${scenarioKey}`);
        return genericResponse;
      }
    }
    return genericResponse;
  }

  async resetAdminPassword(token: string, newPassword: string) {
    return this.confirmBoundPasswordReset(token, newPassword, PasswordResetPurpose.ADMIN);
  }

  async confirmPasswordReset(token: string, newPassword: string) {
    return this.confirmBoundPasswordReset(token, newPassword, PasswordResetPurpose.REGULAR);
  }

  /**
   * Says whether a shopper's or brand's reset link would still be taken, so the
   * page can offer a new link before anyone types a password. It changes
   * nothing, and gives the same bare "no" for every reason a link fails.
   */
  async checkPasswordReset(token: string): Promise<{ usable: boolean }> {
    if (!token) return { usable: false };
    const purpose = PasswordResetPurpose.REGULAR;
    const proof = await this.prisma.passwordResetToken.findFirst({
      where: {
        tokenHash: this.passwordResetProofDigest(token), purpose, usedAt: null, expiresAt: { gt: new Date() },
      },
      select: {
        issuedRole: true, issuedAuthVersion: true, issuedEmailDigest: true,
        user: { select: {
          role: true, status: true, authVersion: true, adminSuspendedReason: true,
          password: true, passwordCredentialStatus: true, email: true,
          selectedSitSuperAdminBinding: { select: { id: true } },
        } },
      },
    });
    return { usable: Boolean(proof?.user && proof.issuedEmailDigest &&
      proof.user.role === proof.issuedRole && proof.user.authVersion === proof.issuedAuthVersion &&
      this.passwordResetEmailDigest(proof.user.email) === proof.issuedEmailDigest &&
      this.passwordResetEligible(proof.user, purpose)) };
  }

  private async confirmBoundPasswordReset(token: string, newPassword: string, purpose: PasswordResetPurpose) {
    if (!token || !newPassword) throw new BadRequestException('Token and new password are required');
    const invalid = () => new UnauthorizedException('Invalid or expired reset token');
    const tokenHash = this.passwordResetProofDigest(token);
    const resetToken = await this.prisma.passwordResetToken.findFirst({
      where: { tokenHash, purpose, usedAt: null, expiresAt: { gt: new Date() } },
      include: { user: { select: {
        id: true, role: true, status: true, authVersion: true, adminSuspendedReason: true,
        password: true, passwordCredentialStatus: true, email: true, username: true,
        selectedSitSuperAdminBinding: { select: { id: true } },
        userProfile: { select: canonicalUserProfileSelect }, brand: { select: { name: true } },
      } } },
    });
    if (!resetToken || resetToken.issuedRole == null || resetToken.issuedAuthVersion == null ||
        !resetToken.issuedEmailDigest || resetToken.purpose !== purpose) throw invalid();

    const matchesBoundAccount = (user: typeof resetToken.user | null): boolean => Boolean(user &&
      user.role === resetToken.issuedRole && user.authVersion === resetToken.issuedAuthVersion &&
      this.passwordResetEmailDigest(user.email) === resetToken.issuedEmailDigest &&
      this.passwordResetEligible(user, purpose));
    if (!matchesBoundAccount(resetToken.user)) throw invalid();

    validatePasswordPolicy(newPassword, this.buildPasswordPolicyContext({
      email: resetToken.user.email,
      username: resetToken.user.username,
      brandFullName: resolveRequiredBrandField(resetToken.user, 'brandFullName'),
      firstName: resolveRequiredProfileField(resetToken.user, 'firstName'),
      lastName: resolveRequiredProfileField(resetToken.user, 'lastName'),
    }));
    if (await this.verifyOptionalPassword(resetToken.user.password, newPassword)) {
      throw new BadRequestException('New password must be different from your current password');
    }
    const password = await this.passwordService.hashPassword(newPassword);

    const updatedEmail = await withSecurityTransaction(this.prisma, async (tx) => {
      await lockSecurityAccount(tx, resetToken.userId);
      const current = await tx.user.findUnique({
        where: { id: resetToken.userId },
        select: {
          id: true, role: true, status: true, authVersion: true, adminSuspendedReason: true,
          password: true, passwordCredentialStatus: true, email: true, username: true,
        selectedSitSuperAdminBinding: { select: { id: true } },
          userProfile: { select: canonicalUserProfileSelect }, brand: { select: { name: true } },
        },
      });
      if (!current || !matchesBoundAccount(current) ||
          current.password !== resetToken.user.password ||
          current.passwordCredentialStatus !== resetToken.user.passwordCredentialStatus) throw invalid();

      const now = new Date();
      const claim = await tx.passwordResetToken.updateMany({
        where: {
          id: resetToken.id, userId: current.id, purpose, tokenHash, usedAt: null, expiresAt: { gt: now },
          issuedRole: current.role, issuedAuthVersion: current.authVersion,
          issuedEmailDigest: resetToken.issuedEmailDigest,
        },
        data: { usedAt: now },
      });
      if (claim.count !== 1) throw invalid();

      const wasAutoLocked = current.status === UserStatus.SUSPENDED &&
        this.loginLockout.isAutoLockoutSuspension(current.adminSuspendedReason);
      await tx.refreshToken.deleteMany({ where: { userId: current.id } });
      await tx.user.update({
        where: { id: current.id },
        data: {
          password, passwordCredentialStatus: PasswordCredentialStatus.ENABLED,
          authVersion: { increment: 1 },
          ...(purpose === PasswordResetPurpose.ADMIN
            ? { mustResetPassword: false }
            : this.loginLockout.getPasswordResetClearData(wasAutoLocked)),
        },
      });
      return current.email;
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });

    const mail = emailTemplates.passwordChangedSecurityAlertEmail(this.emailService.getAppName());
    await this.sendScenarioEmailIfAllowed({
      userId: resetToken.userId, to: updatedEmail, scenarioKey: 'auth.password.changed',
      subject: mail.subject, html: mail.html, text: mail.text, priority: EmailPriority.P0_SECURITY,
      idempotencyKey: purpose === PasswordResetPurpose.ADMIN
        ? `auth:admin-password-reset-confirmed:${resetToken.userId}:${resetToken.id}`
        : `auth:password-reset-confirmed:${resetToken.userId}:${resetToken.id}`,
    });
    return { message: 'Password reset successful' };
  }

  async changePasswordForAuthenticatedUser(
    userId: string,
    currentPassword: string | undefined,
    newPassword: string,
    currentSessionId?: string | null,
    request?: Request,
    response?: Response,
  ) {
    if (!newPassword) {
      throw new BadRequestException('New password is required');
    }

    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        email: true,
        username: true,
        userProfile: { select: canonicalUserProfileSelect },
        brand: { select: { name: true } },
        password: true,
        passwordCredentialStatus: true,
        mustResetPassword: true,
      },
    });
    if (!user) throw new UnauthorizedException('User not found');

    if (!this.hasLocalPassword(user)) {
      throw new BadRequestException(
        'Use the password setup flow before changing your password',
      );
    }

    if (!user.mustResetPassword) {
      if (!currentPassword) {
        throw new BadRequestException('Current password is required');
      }

      const valid = await this.verifyOptionalPassword(
        user.password,
        currentPassword,
      );
      if (!valid) {
        throw new UnauthorizedException('Current password is incorrect');
      }
    }

    validatePasswordPolicy(
      newPassword,
      this.buildPasswordPolicyContext({
        email: user.email,
        username: user.username,
        brandFullName: resolveRequiredBrandField(user, 'brandFullName'),
        firstName: resolveRequiredProfileField(user, 'firstName'),
        lastName: resolveRequiredProfileField(user, 'lastName'),
      }),
    );

    const isSamePassword = await this.verifyOptionalPassword(
      user.password,
      newPassword,
    );
    if (isSamePassword) {
      throw new BadRequestException(
        'New password must be different from your current password',
      );
    }

    const password = await this.passwordService.hashPassword(newPassword);

    if (!currentSessionId || !request || !response)
      throw new UnauthorizedException('A current sign-in session is required to change your password.');
    const operation = getLiveSecurityContext()?.operation;
    if (!operation || operation.actor.id !== userId || operation.actor.sid !== currentSessionId ||
      operation.policy.scope !== 'SELF' || operation.policy.sensitivity !== 'CRITICAL_CHANGE' ||
      operation.policy.action !== 'account.security.change' || operation.method !== 'POST' ||
      !['/auth/change-password', '/auth/admin/change-password'].includes(operation.route))
      throw new ForbiddenException('Verify this exact password change before continuing.');
    const passwordChangedEmail =
      emailTemplates.passwordChangedSecurityAlertEmail(
        this.emailService.getAppName(),
      );
    const shouldNotify = await this.notifications.canSendScenarioEmail(userId, 'auth.password.changed');
    const rotation = await withSecurityTransaction(this.prisma, tx =>
      this.tokenService.rotatePasswordSessionInTransaction(tx, userId, currentSessionId, request, async current => {
        const credential = await tx.user.findUnique({ where: { id: userId }, select: { password: true } });
        if (!credential || credential.password !== user.password)
          throw new UnauthorizedException('Account security changed. Sign in again.');
        await tx.user.update({ where: { id: userId }, data: {
          password, passwordCredentialStatus: PasswordCredentialStatus.ENABLED, mustResetPassword: false,
          authVersion: { increment: 1 }, ...this.loginLockout.getPasswordResetClearData(false),
        } });
        if (shouldNotify) {
          const queued = await this.emailService.send(user.email, passwordChangedEmail.subject,
            passwordChangedEmail.html, passwordChangedEmail.text, { recipientUserId: userId,
              scenarioKey: 'auth.password.changed', priority: EmailPriority.P0_SECURITY,
              idempotencyKey: `auth:password-changed:${userId}:${current.authVersion + 1}` }, tx);
          if (queued.dispatchStatus !== 'QUEUED')
            throw new ServiceUnavailableException('The password-change notice could not be saved. No change was committed.');
        }
      }));
    return this.tokenService.deliverPasswordSessionRotation(rotation, request, response);
  }

  async completeAdminFirstLoginReset(
    email: string,
    currentPassword: string,
    newPassword: string,
  ) {
    const normalizedEmail = email?.trim().toLowerCase();
    if (!normalizedEmail || !currentPassword || !newPassword) {
      throw new BadRequestException(
        'Email, current password, and new password are required',
      );
    }
    if (currentPassword === newPassword) {
      throw new BadRequestException(
        'New password must be different from temporary password',
      );
    }

    const user = await this.prisma.user.findUnique({
      where: { email: normalizedEmail },
      select: {
        id: true,
        authVersion: true,
        role: true,
        password: true,
        passwordCredentialStatus: true,
        mustResetPassword: true,
        selectedSitSuperAdminBinding: { select: { id: true } },
        status: true,
        email: true,
        username: true,
        userProfile: { select: canonicalUserProfileSelect },
        brand: { select: { name: true } },
      },
    });

    const invalidCredentials = () =>
      new UnauthorizedException('Invalid account or credentials');
    if (
      !user || user.selectedSitSuperAdminBinding ||
      (user.role !== Role.Admin && user.role !== Role.SuperAdmin) ||
      user.status !== UserStatus.ACTIVE ||
      !user.mustResetPassword ||
      !this.hasLocalPassword(user)
    ) {
      throw invalidCredentials();
    }

    const valid = await this.verifyOptionalPassword(
      user.password,
      currentPassword,
    );
    if (!valid) {
      throw invalidCredentials();
    }

    validatePasswordPolicy(
      newPassword,
      this.buildPasswordPolicyContext({
        email: user.email,
        username: user.username,
        brandFullName: resolveRequiredBrandField(user, 'brandFullName'),
        firstName: resolveRequiredProfileField(user, 'firstName'),
        lastName: resolveRequiredProfileField(user, 'lastName'),
      }),
    );

    const isSamePassword = await this.verifyOptionalPassword(
      user.password,
      newPassword,
    );
    if (isSamePassword) {
      throw new BadRequestException(
        'New password must be different from temporary password',
      );
    }

    const password = await this.passwordService.hashPassword(newPassword);
    await withSecurityTransaction(this.prisma, async (tx) => {
      await lockSecurityAccount(tx, user.id);
      const current = await tx.user.findUnique({
        where: { id: user.id },
        select: {
          id: true, authVersion: true, role: true, status: true, email: true,
          password: true, passwordCredentialStatus: true, mustResetPassword: true,
          selectedSitSuperAdminBinding: { select: { id: true } },
        },
      });
      if (
        !current || current.selectedSitSuperAdminBinding ||
        current.authVersion !== user.authVersion ||
        current.role !== user.role ||
        current.status !== UserStatus.ACTIVE ||
        current.email !== user.email ||
        !current.mustResetPassword ||
        current.password !== user.password ||
        current.passwordCredentialStatus !== user.passwordCredentialStatus ||
        !this.hasLocalPassword(current)
      ) {
        throw invalidCredentials();
      }

      await tx.refreshToken.deleteMany({ where: { userId: user.id } });
      await tx.user.update({
        where: { id: user.id },
        data: {
          password,
          passwordCredentialStatus: PasswordCredentialStatus.ENABLED,
          mustResetPassword: false,
          authVersion: { increment: 1 },
        },
      });
    });

    return { message: 'Password reset complete. You can now sign in.' };
  }
}
