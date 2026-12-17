import { Test, TestingModule } from '@nestjs/testing';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { ThrottlerGuard, ThrottlerStorage } from '@nestjs/throttler';
import { Reflector } from '@nestjs/core';
import { TokenService } from './helper/general.helper';
import { ConfigService } from '@nestjs/config';
import { NotificationsService } from 'src/notifications/notifications.service';
import { StudioHandoffService } from './studio-handoff.service';
import { SecuritySessionsService } from './security-sessions.service';

describe('AuthController', () => {
  let controller: AuthController;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      controllers: [AuthController],
      providers: [
        {
          provide: ThrottlerGuard,
          useValue: { canActivate: jest.fn().mockReturnValue(true) },
        },
        { provide: 'THROTTLER:MODULE_OPTIONS', useValue: {} },
        { provide: ThrottlerStorage, useValue: {} },
        { provide: Reflector, useValue: {} },
        {
          provide: AuthService,
          useValue: {
            login: jest.fn(),
            CreateUser: jest.fn(),
            getProfile: jest.fn(),
            verifyEmailByToken: jest.fn(),
          },
        },
        { provide: TokenService, useValue: { rotateTokens: jest.fn() } },
        { provide: ConfigService, useValue: { get: jest.fn() } },
        { provide: NotificationsService, useValue: { create: jest.fn() } },
        { provide: SecuritySessionsService, useValue: {} },
        {
          provide: StudioHandoffService,
          useValue: {
            create: jest.fn(),
            exchange: jest.fn(),
          },
        },
      ],
    }).compile();

    controller = module.get<AuthController>(AuthController);
  });

  it('should be defined', () => {
    expect(controller).toBeDefined();
  });

  it('confirms email with the token only and never issues a sign-in session', async () => {
    const service = (controller as any).authService;
    service.verifyEmailByToken.mockResolvedValue({ message: 'Email verified successfully' });

    await expect(controller.confirmEmailVerification({ token: 'synthetic-email-token' }))
      .resolves.toEqual({ verified: true, message: 'Email verified successfully' });
    expect(service.verifyEmailByToken).toHaveBeenCalledWith('synthetic-email-token');
    expect(service.login).not.toHaveBeenCalled();
  });

  it('reports only whether the supplied account matches; it does not issue a session', async () => {
    const service = (controller as any).authService;
    service.verifyEmailByToken.mockResolvedValue({ message: 'Email verified successfully', accountMatches: false });

    await expect(controller.confirmEmailVerification({ token: 'synthetic-email-token' }, 'different-account'))
      .resolves.toEqual({ verified: true, message: 'Email verified successfully', accountMatches: false });
    expect(service.verifyEmailByToken).toHaveBeenCalledWith('synthetic-email-token', 'different-account');
    expect(service.login).not.toHaveBeenCalled();
  });

  it('login response preserves themePreference from AuthService', async () => {
    const authService = (controller as any).authService as {
      login: jest.Mock;
    };
    authService.login.mockResolvedValue({
      user: {
        id: 'user-1',
        email: 'alex@example.com',
        themePreference: 'system',
      },
      accessToken: 'access-token',
      refreshToken: 'refresh-token',
    });

    const req = {} as any;
    const res = {} as any;
    const result = await controller.login(
      { email: 'alex@example.com', password: 'Password123!' },
      req,
      res,
    );

    expect(result.user.themePreference).toBe('system');
    expect(result.user).not.toHaveProperty('resolvedTheme');
    expect(authService.login).toHaveBeenCalledWith(
      { email: 'alex@example.com', password: 'Password123!' },
      req,
      res,
    );
  });
});
