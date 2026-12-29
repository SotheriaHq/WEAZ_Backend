import request = require('supertest');
import { Test, TestingModule } from '@nestjs/testing';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { ThrottlerGuard, ThrottlerStorage } from '@nestjs/throttler';
import { Reflector } from '@nestjs/core';
import { TokenService } from './helper/general.helper';
import { ConfigService } from '@nestjs/config';
import { NotificationsService } from 'src/notifications/notifications.service';
import { StudioHandoffService } from './studio-handoff.service';
import { createGlobalValidationPipes } from 'src/common/pipes/global-validation.pipe';
import { TransformInterceptor } from 'src/transform/transform.interceptor';
import { SecuritySessionsService } from './security-sessions.service';

describe('AuthController', () => {
  let controller: AuthController;
  let module: TestingModule;

  beforeEach(async () => {
    module = await Test.createTestingModule({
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
            getLoginOptions: jest.fn(AuthService.prototype.getLoginOptions),
            requestEmailLoginCode: jest.fn(),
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

  it('keeps the mounted public email-first route neutral and rejects malformed input', async () => {
    const authService = (controller as any).authService;
    const app = module.createNestApplication();
    app.useGlobalPipes(...createGlobalValidationPipes({ warn: jest.fn(), error: jest.fn() }));
    app.useGlobalInterceptors(new TransformInterceptor());
    await app.init();
    try {
      const server = app.getHttpServer();
      const malformed = await request(server).post('/auth/login-options').send({ email: 'invalid' });
      expect(malformed.status).toBe(400);
      const extra = await request(server).post('/auth/login-options').send({ email: 'unknown@example.test', password: 'not-a-valid-input' });
      expect(extra.status).toBe(400);
      expect(authService.getLoginOptions).not.toHaveBeenCalled();

      const emails = ['  PASSWORD-CREATED@example.test  ', 'google-only@example.test', 'unknown@example.test'];
      const responses = await Promise.all(emails.map(email =>
        request(server).post('/auth/login-options').send({ email })
      ));
      for (const response of responses) {
        expect(response.status).toBe(200);
        expect(response.headers['set-cookie']).toBeUndefined();
        expect(response.body).toEqual({
          statusCode: 200,
          requestId: expect.any(String),
          methods: { password: true, google: true, passwordSetupAvailable: false },
          message: 'Continue with an available sign-in method.',
        });
      }
      expect(new Set(responses.map(response => response.body.requestId)).size).toBe(emails.length);
      expect(authService.getLoginOptions).toHaveBeenCalledTimes(emails.length);
      expect(authService.getLoginOptions).toHaveBeenCalledWith('password-created@example.test');
      expect(authService.login).not.toHaveBeenCalled();
      expect(authService.requestEmailLoginCode).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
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
