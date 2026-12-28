import { IsPublic } from 'src/auth/decorator/is-public.decorator';
import { rememberTerminalCommand } from './access/command-response-boundary';
import {
  BadRequestException,
  Controller,
  Get,
  Post,
  Body,
  Patch,
  Param,
  Header,
  UseInterceptors,
  ValidationPipe,
  Req,
  Res,
  HttpCode,
  ServiceUnavailableException,
  UnauthorizedException,
  UseGuards,
  Query,
  ParseUUIDPipe,
} from '@nestjs/common';
import { Request, Response } from 'express';
import { SecuritySessionsService } from './security-sessions.service';
import { AuthService } from './auth.service';
import { CreateUserDto } from './dto/create-auth.dto';
import { TransformInterceptor } from 'src/transform/transform.interceptor';
import { TokenService } from './helper/general.helper';
import { isHttpsRequest } from 'src/common/middleware/security-headers';
import { LoginDto } from './dto/login-auth.dto';
import { JwtAuthGuard } from './guard/jwt-auth.guard';
import { RolesGuard } from './guard/role.guard';
import { Roles } from './decorator/roles.decorator';
import { Role, NotificationType } from '@prisma/client';
import { Throttle } from '@nestjs/throttler';
import { UpdateProfileDto } from './dto/update-profile.dto';
import {
  buildAppLinkBridgeHtml,
  buildEmailVerificationLink,
  resolveMobileAppBridgeBaseUrl,
} from 'src/common/utils/auth-links';
import {
  ApiTags,
  ApiOperation,
  ApiResponse,
  ApiBearerAuth,
  ApiBody,
  ApiParam,
  ApiQuery,
} from '@nestjs/swagger';
import { ConfigService } from '@nestjs/config';
import { NotificationsService } from 'src/notifications/notifications.service';
import { RequestAccountReactivationDto } from './dto/request-account-reactivation.dto';
import { RequestAdminPasswordResetDto } from './dto/request-admin-password-reset.dto';
import { ConfirmAdminPasswordResetDto } from './dto/confirm-admin-password-reset.dto';
import { ChangeAuthenticatedPasswordDto } from './dto/change-authenticated-password.dto';
import { CompleteAdminFirstLoginResetDto } from './dto/complete-admin-first-login-reset.dto';
import { RequestPasswordResetDto } from './dto/request-password-reset.dto';
import { CheckPasswordResetDto } from './dto/check-password-reset.dto';
import { ConfirmPasswordResetDto } from './dto/confirm-password-reset.dto';
import { RequestEmailChangeDto } from './dto/request-email-change.dto';
import { ConfirmEmailChangeDto } from './dto/confirm-email-change.dto';
import {
  ConfirmPhoneChangeDto,
  RequestPhoneChangeDto,
} from './dto/change-phone.dto';
import { DeleteAccountDto } from './dto/delete-account.dto';
import {
  CreateStudioHandoffDto,
  ExchangeStudioHandoffDto,
} from './dto/studio-handoff.dto';
import { StudioHandoffService } from './studio-handoff.service';
import { ThrottleByClientAddress } from './decorator/throttle-by-client-address.decorator';
import { VerifyEmailCodeDto } from './dto/verify-email-code.dto';
import { ConfirmEmailVerificationDto } from './dto/confirm-email-verification.dto';
import {
  ConfirmEmailLoginCodeDto,
  GoogleAuthDto,
  LoginOptionsDto,
  PasswordSetupDto,
  RequestEmailLoginCodeDto,
} from './dto/google-auth.dto';

@ApiTags('auth')
@ApiBearerAuth()
@Controller('auth')
export class AuthController {
  constructor(
    private readonly authService: AuthService,
    private readonly tokenService: TokenService,
    private readonly configService: ConfigService,
    private readonly notifications: NotificationsService,
    private readonly studioHandoff: StudioHandoffService,
    private readonly securitySessions: SecuritySessionsService,
  ) {}

  private get accessTokenCookieName(): string {
    return this.configService.get<string>('ACCESS_TOKEN_COOKIE', 'accessToken');
  }

  private get refreshTokenCookieName(): string {
    return this.configService.get<string>(
      'REFRESH_TOKEN_COOKIE',
      'refreshToken',
    );
  }

  private cookieOptionsFor(res: Response) {
    return {
      httpOnly: true,
      secure:
        this.configService.get<string>('NODE_ENV', '').toLowerCase() ===
          'production' || isHttpsRequest(res.req),
      sameSite: 'strict' as const,
      path: '/',
    };
  }

  private extractClientIp(req: Request): string | null {
    return req.ip || req.socket?.remoteAddress || null;
  }

  @IsPublic()
  @ThrottleByClientAddress()
  @Post('login')
  @ApiOperation({ summary: 'User login' })
  @ApiBody({ type: LoginDto })
  @ApiResponse({ status: 200, description: 'Login successful' })
  @ApiResponse({ status: 401, description: 'Invalid credentials' })
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @UseInterceptors(TransformInterceptor)
  async login(
    @Body(ValidationPipe) loginDto: LoginDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.authService.login(loginDto, req, res);
  }

  @IsPublic()
  @ThrottleByClientAddress()
  @Post('signup')
  @ApiOperation({ summary: 'User signup' })
  @ApiBody({ type: CreateUserDto })
  @ApiResponse({ status: 201, description: 'Signup successful' })
  @ApiResponse({ status: 400, description: 'Validation error' })
  @Throttle({ default: { limit: 3, ttl: 60000 } })
  @UseInterceptors(TransformInterceptor)
  async create(
    @Body(ValidationPipe) dto: CreateUserDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.authService.CreateUser(dto, req, res);
  }

  @IsPublic()
  @ThrottleByClientAddress()
  @Post('google')
  @HttpCode(200)
  @ApiOperation({ summary: 'Sign up or log in with a Google ID token' })
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @UseInterceptors(TransformInterceptor)
  async googleAuth(
    @Body(ValidationPipe) body: GoogleAuthDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.authService.googleAuth(body, req, res);
  }

  @IsPublic()
  @ThrottleByClientAddress()
  @Post('login-options')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Resolve safe sign-in method options after email Continue',
  })
  @Throttle({ default: { limit: 8, ttl: 60000 } })
  async loginOptions(@Body(ValidationPipe) body: LoginOptionsDto) {
    return this.authService.getLoginOptions(body.email);
  }

  @IsPublic()
  @ThrottleByClientAddress()
  @Post('email-login-code/request')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Request an email code for Google-only password setup',
  })
  @Throttle({ default: { limit: 3, ttl: 900000 } })
  async requestEmailLoginCode(
    @Body(ValidationPipe) body: RequestEmailLoginCodeDto,
  ) {
    return this.authService.requestEmailLoginCode(body.email, body.purpose);
  }

  @IsPublic()
  @ThrottleByClientAddress()
  @Post('email-login-code/confirm')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Confirm an email code for Google-only password setup',
  })
  @Throttle({ default: { limit: 5, ttl: 900000 } })
  async confirmEmailLoginCode(
    @Body(ValidationPipe) body: ConfirmEmailLoginCodeDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.authService.confirmEmailLoginCode(
      body.email,
      body.code,
      body.purpose,
      req,
      res,
    );
  }

  @IsPublic()
  @ThrottleByClientAddress()
  @Post('password/setup')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Set the first local password after email-code verification',
  })
  @Throttle({ default: { limit: 5, ttl: 900000 } })
  async setupPassword(@Body(ValidationPipe) body: PasswordSetupDto) {
    return this.authService.setupPassword(
      body.passwordSetupToken,
      body.newPassword,
    );
  }

  @Post('google/link')
  @UseGuards(JwtAuthGuard)
  @HttpCode(200)
  @ApiOperation({ summary: 'Link Google sign-in to the authenticated account' })
  @Throttle({ default: { limit: 4, ttl: 900000 } })
  async linkGoogle(
    @Req() req: Request & { user: { id: string; authVersion: number } },
    @Body(ValidationPipe) body: GoogleAuthDto,
  ) {
    return this.authService.linkGoogle(req.user.id, req.user.authVersion, body.idToken);
  }

  @IsPublic()
  @ThrottleByClientAddress()
  @Post('account-reactivation/request')
  @ApiOperation({
    summary:
      'Submit account reactivation/leniency request for suspended or deactivated users',
  })
  @Throttle({ default: { limit: 3, ttl: 300000 } })
  async requestAccountReactivation(
    @Body(ValidationPipe) body: RequestAccountReactivationDto,
  ) {
    return this.authService.requestAccountReactivation(body.email, body.reason);
  }

  @IsPublic()
  @ThrottleByClientAddress()
  @Post('admin/reset-password/request')
  @ApiOperation({ summary: 'Request admin reset password token' })
  @Throttle({ default: { limit: 3, ttl: 900000 } })
  async requestAdminResetPassword(
    @Body(ValidationPipe) body: RequestAdminPasswordResetDto,
  ) {
    return this.authService.requestAdminPasswordReset(body.email);
  }

  @IsPublic()
  @ThrottleByClientAddress()
  @Post('admin/reset-password/confirm')
  @ApiOperation({ summary: 'Confirm admin reset password with token' })
  @Throttle({ default: { limit: 5, ttl: 900000 } })
  async confirmAdminResetPassword(
    @Body(ValidationPipe) body: ConfirmAdminPasswordResetDto,
  ) {
    return this.authService.resetAdminPassword(body.token, body.newPassword);
  }

  @IsPublic()
  @ThrottleByClientAddress()
  @Post('admin/reset-password/first-login')
  @ApiOperation({
    summary: 'Complete first-login required admin password reset',
  })
  @Throttle({ default: { limit: 6, ttl: 900000 } })
  async completeAdminFirstLoginReset(
    @Body(ValidationPipe) body: CompleteAdminFirstLoginResetDto,
  ) {
    return this.authService.completeAdminFirstLoginReset(
      body.email,
      body.currentPassword,
      body.newPassword,
    );
  }

  @IsPublic()
  @ThrottleByClientAddress()
  @Post('password-reset/request')
  @ApiOperation({ summary: 'Request password reset token for regular users' })
  @Throttle({ default: { limit: 3, ttl: 900000 } })
  async requestPasswordReset(
    @Body(ValidationPipe) body: RequestPasswordResetDto,
    @Req() req: Request,
  ) {
    const isMobileClient = String(req.headers['x-client-platform'] ?? '')
      .toLowerCase()
      .includes('mobile');
    return this.authService.requestPasswordReset(body.email, {
      mobile: isMobileClient,
      bridgeBaseUrl: isMobileClient ? this.resolveBridgeBaseUrl(req) : null,
    });
  }

  private resolveBridgeBaseUrl(req: Request): string {
    return resolveMobileAppBridgeBaseUrl({
      host: req.get('host'),
      protocol: req.protocol,
      forwardedProto: req.headers['x-forwarded-proto'] as string | undefined,
    });
  }

  @IsPublic()
  @ThrottleByClientAddress()
  @Post('password-reset/check')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Say whether a password reset link can still be used',
  })
  @Throttle({ default: { limit: 10, ttl: 900000 } })
  async checkPasswordReset(@Body(ValidationPipe) body: CheckPasswordResetDto) {
    return this.authService.checkPasswordReset(body.token);
  }

  @IsPublic()
  @ThrottleByClientAddress()
  @Post('password-reset/confirm')
  @ApiOperation({
    summary: 'Confirm password reset with token for regular users',
  })
  @Throttle({ default: { limit: 5, ttl: 900000 } })
  async confirmPasswordReset(
    @Body(ValidationPipe) body: ConfirmPasswordResetDto,
  ) {
    return this.authService.confirmPasswordReset(body.token, body.newPassword);
  }

  @UseGuards(JwtAuthGuard)
  @Throttle({ default: { limit: 6, ttl: 900000 } })
  @Post('admin/change-password')
  @ApiOperation({ summary: 'Change password for authenticated admin/user' })
  async changeAuthenticatedPassword(
    @Req() req: Request & { user: { id: string; sid: string } },
    @Body(ValidationPipe) body: ChangeAuthenticatedPasswordDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.authService.changePasswordForAuthenticatedUser(
      req.user.id,
      body.currentPassword,
      body.newPassword,
      req.user.sid,
      req,
      res,
    );
  }

  @UseGuards(JwtAuthGuard)
  @Throttle({ default: { limit: 6, ttl: 900000 } })
  @Post('change-password')
  @ApiOperation({ summary: 'Change password for authenticated user' })
  async changeAuthenticatedPasswordAlias(
    @Req() req: Request & { user: { id: string; sid: string } },
    @Body(ValidationPipe) body: ChangeAuthenticatedPasswordDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.authService.changePasswordForAuthenticatedUser(
      req.user.id,
      body.currentPassword,
      body.newPassword,
      req.user.sid,
      req,
      res,
    );
  }

  @UseGuards(JwtAuthGuard)
  @Throttle({ default: { limit: 4, ttl: 900000 } })
  @Post('change-email/request')
  @ApiOperation({ summary: 'Request authenticated email change confirmation' })
  async requestEmailChange(
    @Req() req: Request & { user: { id: string } },
    @Body(ValidationPipe) body: RequestEmailChangeDto,
  ) {
    return this.authService.requestEmailChange(
      req.user.id,
      body.newEmail,
      body.currentPassword,
    );
  }

  @IsPublic()
  @Post('change-email/confirm')
  @Throttle({ default: { limit: 8, ttl: 900000 } })
  @ApiOperation({ summary: 'Confirm pending authenticated email change' })
  async confirmEmailChange(@Body(ValidationPipe) body: ConfirmEmailChangeDto) {
    return this.authService.confirmEmailChange(body.token);
  }

  @UseGuards(JwtAuthGuard)
  @Throttle({ default: { limit: 4, ttl: 900000 } })
  @Post('change-phone/request')
  @ApiOperation({ summary: 'Email a 6-digit code to confirm a phone change' })
  async requestPhoneChange(
    @Req() req: Request & { user: { id: string } },
    @Body(ValidationPipe) body: RequestPhoneChangeDto,
  ) {
    return this.authService.requestPhoneChange(req.user.id, body.phoneNumber);
  }

  @UseGuards(JwtAuthGuard)
  @Throttle({ default: { limit: 8, ttl: 900000 } })
  @Post('change-phone/confirm')
  @ApiOperation({ summary: 'Confirm a pending phone change with the code' })
  async confirmPhoneChange(
    @Req() req: Request & { user: { id: string } },
    @Body(ValidationPipe) body: ConfirmPhoneChangeDto,
  ) {
    return this.authService.confirmPhoneChange(req.user.id, body.code);
  }

  @IsPublic()
  @Post('refresh')
  @ApiOperation({ summary: 'Refresh access token' })
  @ApiResponse({ status: 200, description: 'Token refreshed' })
  @ApiResponse({
    status: 401,
    description: 'Refresh token not found or invalid',
  })
  @HttpCode(200)
  @Throttle({ default: { limit: 10, ttl: 60000 } }) // 10 refresh attempts per minute
  @UseInterceptors(TransformInterceptor)
  async refresh(
    @Req() req: Request,
    @Body('refreshToken') bodyRefreshToken: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ) {
    const refreshToken =
      req.cookies[this.refreshTokenCookieName] ?? bodyRefreshToken;
    if (!refreshToken) {
      this.clearSessionCookies(res);
      throw new UnauthorizedException({
        message: 'Refresh token not found',
        code: 'AUTH_REFRESH_INVALID',
      });
    }

    try {
      return await this.tokenService.refreshToken(refreshToken, req, res);
    } catch (error) {
      if (error instanceof UnauthorizedException) {
        this.clearSessionCookies(res);
        throw this.withRefreshCode(error);
      }
      if (error instanceof ServiceUnavailableException) {
        res.setHeader('Retry-After', '5');
        throw new ServiceUnavailableException({
          message: 'Session could not be renewed. Please retry.',
          code: 'SESSION_RENEWAL_UNAVAILABLE',
        });
      }
      throw error;
    }
  }

  private clearSessionCookies(res: Response) {
    const cookieOptions = this.cookieOptionsFor(res);
    res.clearCookie(this.refreshTokenCookieName, cookieOptions);
    res.clearCookie(this.accessTokenCookieName, cookieOptions);
  }

  private withRefreshCode(error: UnauthorizedException): UnauthorizedException {
    const body = error.getResponse();
    if (typeof body === 'object' && body && typeof (body as { code?: unknown }).code === 'string') {
      return error;
    }
    const message =
      typeof body === 'object' && body && 'message' in body
        ? (body as { message: unknown }).message
        : error.message;
    return new UnauthorizedException({ message, code: 'AUTH_REFRESH_INVALID' });
  }

  @Post('studio-handoff')
  @UseGuards(JwtAuthGuard)
  @HttpCode(201)
  @Throttle({ default: { limit: 8, ttl: 60000 } })
  @ApiOperation({
    summary: 'Create a short-lived mobile-to-web Studio handoff code',
  })
  @UseInterceptors(TransformInterceptor)
  async createStudioHandoff(
    @Req() req: Request & { user: { id: string; type?: string | null } },
    @Body(ValidationPipe) body: CreateStudioHandoffDto,
  ) {
    return this.studioHandoff.create(req.user, body.intendedPath, req);
  }

  @IsPublic()
  @Post('studio-handoff/exchange')
  @HttpCode(200)
  @Throttle({ default: { limit: 12, ttl: 60000 } })
  @ApiOperation({
    summary: 'Exchange a Studio handoff code for a normal web session',
  })
  @UseInterceptors(TransformInterceptor)
  async exchangeStudioHandoff(
    @Req() req: Request,
    @Body(ValidationPipe) body: ExchangeStudioHandoffDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.studioHandoff.exchange(body.code, req, res);
  }

  @Post('logout/deferred')
  @IsPublic()
  @ThrottleByClientAddress()
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async deferredLogout(@Body('proof') proof: unknown) {
    await this.tokenService.revokeOfflineLogoutProof(proof);
    return { message: 'Logged out successfully' };
  }

  @Post('logout')
  @IsPublic()
  @Throttle({ default: { limit: 12, ttl: 60000 } })
  @HttpCode(200)
  @ApiOperation({ summary: 'Logout user' })
  @ApiResponse({ status: 200, description: 'Logout successful' })
  async logout(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const target = await this.tokenService.revokePresentedSession(req);
    const cookieOptions = this.cookieOptionsFor(res);

    if (target?.clearCookies) {
      res.clearCookie(this.refreshTokenCookieName, cookieOptions);
      res.clearCookie(this.accessTokenCookieName, cookieOptions);
    }

    const ipAddress = this.extractClientIp(req);
    if (target?.revoked) void this.notifications
      .create(target.userId, NotificationType.LOGOUT, {
        payload: {
          ip: ipAddress,
          userAgent: req.headers['user-agent'] ?? null,
        },
      })
      .catch(() => undefined);

    return { message: 'Logged out successfully' };
  }

  @Post('logout-all')
  @UseGuards(JwtAuthGuard)
  @Throttle({ default: { limit: 3, ttl: 60000 } })
  @HttpCode(200)
  @ApiOperation({ summary: 'Logout user from all devices' })
  @ApiResponse({ status: 200, description: 'All refresh tokens revoked' })
  async logoutAll(
    @Req() req: Request & { user: { id: string; sid: string; authVersion: number } },
    @Res({ passthrough: true }) res: Response,
  ) {
    const clearCookies = this.tokenService.cookiesBelongToActor(req, req.user);
    await this.tokenService.revokeAllRefreshTokens(req.user.id);
    rememberTerminalCommand('LOGOUT_ALL', req.user.id, () => {
      if (!clearCookies) return;
      const cookieOptions = this.cookieOptionsFor(res);
      res.clearCookie(this.refreshTokenCookieName, cookieOptions);
      res.clearCookie(this.accessTokenCookieName, cookieOptions);
    });

    const ipAddress = this.extractClientIp(req);
    void this.notifications
      .create(req.user.id, NotificationType.LOGOUT_ALL, {
        payload: {
          ip: ipAddress,
          userAgent: req.headers['user-agent'] ?? null,
        },
      })
      .catch(() => undefined);

    return { message: 'Logged out from all devices' };
  }

  @Get('profile')
  @UseGuards(JwtAuthGuard)
  @Header('Cache-Control', 'no-store')
  @Header('Pragma', 'no-cache')
  @Header('Expires', '0')
  @UseInterceptors(TransformInterceptor)
  async getProfile(@Req() req: Request & { user: { id: string } }) {
    return this.authService.getProfileWithImage(req.user.id);
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.SuperAdmin, Role.User)
  @Patch('update-profile/:id')
  @ApiOperation({ summary: 'Update user profile (except password)' })
  @ApiParam({ name: 'id', required: true })
  @ApiBody({ type: UpdateProfileDto })
  @ApiResponse({ status: 200, description: 'Profile updated' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @UseInterceptors(TransformInterceptor)
  async updateProfile(
    @Param('id') id: string,
    @Body(ValidationPipe) dto: UpdateProfileDto,
    @Req() req: Request & { user: { id: string; role: Role } },
  ) {
    if (req.user.id !== id && req.user.role !== Role.SuperAdmin) {
      throw new UnauthorizedException('Not allowed to update this profile');
    }
    return this.authService.updateProfile(id, dto);
  }

  @IsPublic()
  @Get('verify-email')
  @ApiOperation({ summary: 'Redirect supported legacy browser links without confirming email' })
  @ApiQuery({ name: 'token', required: false })
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  redirectLegacyVerificationGet(
    @Query('token') token: string | undefined,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    res.set({
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      Vary: 'Accept',
    });
    const candidate = typeof token === 'string' ? token.trim() : '';
    const isBrowserNavigation = req.headers.accept?.split(',').some(
      (type) => type.trim().split(';', 1)[0]?.toLowerCase() === 'text/html',
    );
    if (!isBrowserNavigation || !/^[0-9a-f]{59}$/.test(candidate)) {
      throw new BadRequestException(
        'Open the verification link from your email in a browser or request a new one.',
      );
    }

    return res.redirect(302, buildEmailVerificationLink(candidate));
  }

  @IsPublic()
  @Post('verify-email/confirm')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Confirm email ownership without signing in' })
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  async confirmEmailVerification(
    @Body(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true }))
    body: ConfirmEmailVerificationDto,
  ) {
    const result = await this.authService.verifyEmailByToken(body.token);
    return { verified: true, message: result.message,
      ...('browserContinuation' in result ? { browserContinuation: result.browserContinuation } : {}),
    };
  }

  @IsPublic()
  @ThrottleByClientAddress()
  @Post('verify-email-code')
  @ApiOperation({ summary: 'Verify email by code' })
  @ApiBody({
    schema: {
      properties: { email: { type: 'string' }, code: { type: 'string' } },
    },
  })
  @Throttle({ default: { limit: 5, ttl: 900000 } })
  async verifyEmailByCode(
    @Body(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true }))
    body: VerifyEmailCodeDto,
  ) {
    return this.authService.verifyEmailByCode(body.email, body.code);
  }

  @UseGuards(JwtAuthGuard)
  @Throttle({ default: { limit: 3, ttl: 300000 } })
  @Post('verify-email/resend')
  @ApiOperation({
    summary: 'Resend email verification link for authenticated user',
  })
  async resendEmailVerification(
    @Req() req: Request & { user: { id: string } },
  ) {
    return this.authService.resendVerificationEmail(req.user.id);
  }

  // Existing mobile-origin messages link here. Requesting this URL, even from
  // an email scanner, must not consume the token or launch the native app.
  @IsPublic()
  @Get('app-link/verify-email')
  @ApiOperation({ summary: 'Redirect old email verification links to the browser' })
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  redirectLegacyEmailVerification(
    @Query('token') token: string,
    @Query('next') next: string,
    @Res() res: Response,
  ) {
    const safeToken = typeof token === 'string' ? token.trim() : '';
    const safeNext = typeof next === 'string' ? next : undefined;
    res
      .set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' })
      .redirect(302, buildEmailVerificationLink(safeToken, safeNext));
  }

  @IsPublic()
  @Get('app-link/reset-password')
  @ApiOperation({
    summary: 'Open the reset-password deep link in the native app',
  })
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  async openResetPasswordInApp(
    @Query('token') token: string,
    @Res() res: Response,
  ) {
    res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' })
      .type('html').send(buildAppLinkBridgeHtml('reset-password', { token }));
  }

  @Get('security/devices')
  @UseGuards(JwtAuthGuard)
  @ApiOperation({
    summary: 'List recognized and trusted devices for the authenticated user',
  })
  async listSecurityDevices(@Req() req: Request & { user: { id: string } }) {
    return this.authService.getTrustedDevices(req.user.id);
  }

  @Patch('security/devices/:id/revoke')
  @UseGuards(JwtAuthGuard)
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @ApiOperation({
    summary: 'Revoke a recognized device for the authenticated user',
  })
  async revokeSecurityDevice(
    @Req() req: Request & { user: { id: string } },
    @Param('id') id: string,
  ) {
    return this.authService.revokeTrustedDevice(req.user.id, id);
  }

  @Get('security/session-devices')
  @UseGuards(JwtAuthGuard)
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  listSessionDevices(@Req() req: Request & { user: { id: string; sid: string } }, @Query('cursor') cursor?: string) {
    return this.securitySessions.listDevices(req.user.id, req.user.sid, cursor);
  }

  @Get('security/session-devices/:key/sessions')
  @UseGuards(JwtAuthGuard)
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  listDeviceSessions(@Req() req: Request & { user: { id: string; sid: string } }, @Param('key') key: string, @Query('cursor') cursor?: string) {
    return this.securitySessions.listDeviceSessions(req.user.id, req.user.sid, key, cursor);
  }

  @Post('security/session-devices/:key/revoke')
  @UseGuards(JwtAuthGuard)
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  revokeDeviceSessions(@Req() req: Request & { user: { id: string; sid: string } }, @Param('key') key: string) {
    return this.securitySessions.revokeDevice(req.user.id, req.user.sid, key);
  }

  @Get('security/sessions')
  @UseGuards(JwtAuthGuard)
  @ApiOperation({
    summary: 'List recent login sessions for the authenticated user',
  })
  async listSecuritySessions(@Req() req: Request & { user: { id: string; sid: string } }) {
    const refreshToken = req.user.sid;
    return this.authService.listSecuritySessions(req.user.id, refreshToken);
  }

  @Patch('security/sessions/:id/revoke')
  @UseGuards(JwtAuthGuard)
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @ApiOperation({
    summary: 'Revoke a login session for the authenticated user',
  })
  async revokeSecuritySession(
    @Req() req: Request & { user: { id: string; sid: string } },
    @Param('id', new ParseUUIDPipe()) id: string,
  ) {
    const refreshToken = req.user.sid;
    return this.authService.revokeSecuritySession(
      req.user.id,
      id,
      refreshToken,
    );
  }

  @Post('security/sessions/logout-others')
  @UseGuards(JwtAuthGuard)
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @ApiOperation({
    summary:
      'Revoke all other login sessions while preserving the current session',
  })
  async logoutOtherSessions(@Req() req: Request & { user: { id: string; sid: string } }) {
    const refreshToken = req.user.sid;
    return this.authService.logoutOtherSessions(req.user.id, refreshToken);
  }

  @UseGuards(JwtAuthGuard)
  @Throttle({ default: { limit: 2, ttl: 900000 } })
  @Post('account/delete')
  @ApiOperation({ summary: 'Permanently delete the authenticated account' })
  async deleteAccount(
    @Req() req: Request & { user: { id: string; sid: string; authVersion: number } },
    @Body(ValidationPipe) body: DeleteAccountDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    const clearCookies = this.tokenService.cookiesBelongToActor(req, req.user);
    const refreshToken = req.cookies[this.refreshTokenCookieName];
    const result = await this.authService.deleteOwnAccount(
      req.user.id,
      body.email,
      body.currentPassword,
      refreshToken,
    );
    rememberTerminalCommand('ACCOUNT_DELETED', req.user.id, () => {
      if (!clearCookies) return;
      const cookieOptions = this.cookieOptionsFor(res);
      res.clearCookie(this.refreshTokenCookieName, cookieOptions);
      res.clearCookie(this.accessTokenCookieName, cookieOptions);
    });
    return result;
  }
}
