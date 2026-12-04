// Register runtime module aliases only in production (compiled JS)
// to support absolute imports such as 'src/...'
// eslint-disable-next-line @typescript-eslint/no-explicit-any
declare const __non_webpack_require__: any;
try {
  // Detect if running compiled JS (no ts-node) and dynamically register aliases
  const isTsNode = !!(process as any).env.TS_NODE;
  if (!isTsNode) {
    // Use non-webpack require if available, fallback to require
    const req =
      typeof __non_webpack_require__ === 'function'
        ? __non_webpack_require__
        : require;
    req('module-alias/register');
  }
} catch {}
import './common/observability/sentry.instrument';
import { initSentry } from './common/observability/sentry.instrument';
initSentry();
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { TransformInterceptor } from './transform/transform.interceptor';
import { ForbiddenException } from '@nestjs/common';
import { Logger } from 'nestjs-pino';
import { AllExceptionsFilter } from './filters/All-exception.filter';
import cookieParser from 'cookie-parser';
import bodyParser from 'body-parser';
import type * as express from 'express';
import { ConfigService } from '@nestjs/config';
import { SwaggerModule, DocumentBuilder } from '@nestjs/swagger';
import { requestLoggerMiddleware } from './common/middleware/request-logger.middleware';
import { securityHeadersFor } from './common/middleware/security-headers';
import { createOriginPolicy } from './common/http/origin-policy';
import { createGlobalValidationPipes } from './common/pipes/global-validation.pipe';
import { sanitizeErrorForLog } from './common/utils/sensitive-log';
import { MonitoringService } from './monitoring/monitoring.service';
import { existsSync, readFileSync } from 'fs';
import { resolve } from 'path';

const DEFAULT_BODY_LIMIT = '10mb';
const DEFAULT_PORT = 3040;
const DEFAULT_HOST = '0.0.0.0';

const rawBodySaver = (
  req: express.Request & { rawBody?: string },
  _res: express.Response,
  buf: Buffer,
) => {
  const path = String(req.originalUrl ?? req.url ?? '');
  if (
    buf.length > 0 &&
    (path.includes('/payment/webhook/') ||
      path.includes('/webhooks/paystack') ||
      path.includes('/webhooks/flutterwave') ||
      // Sentry signs the exact bytes of Python's json.dumps (", " / ": "
      // separators); a JSON.stringify re-serialisation can never match it.
      path.includes('/webhooks/sentry') ||
      path.includes('/admin/payouts/webhook/'))
  ) {
    req.rawBody = buf.toString('utf8');
  }
};

const toBoolean = (value: string | undefined, fallback = true) => {
  if (typeof value !== 'string') {
    return fallback;
  }

  const normalised = value.trim().toLowerCase();
  if (['true', '1', 'yes', 'y'].includes(normalised)) {
    return true;
  }
  if (['false', '0', 'no', 'n'].includes(normalised)) {
    return false;
  }
  return fallback;
};

type BootstrapLogger = {
  log: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
  error: (...args: unknown[]) => void;
};

const bootstrapConsoleLogger = (): BootstrapLogger => ({
  log: (...args: unknown[]) => console.log('[Bootstrap]', ...args),
  warn: (...args: unknown[]) => console.warn('[Bootstrap]', ...args),
  error: (...args: unknown[]) => console.error('[Bootstrap]', ...args),
});

const parsePort = (value: string | undefined) => {
  if (!value) {
    return DEFAULT_PORT;
  }
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(
      `APP_PORT/PORT must be a positive number. Received "${value}".`,
    );
  }
  return parsed;
};

const resolveOptionalHttpsOptions = (
  env: NodeJS.ProcessEnv = process.env,
): { key: Buffer; cert: Buffer } | undefined => {
  const certPath = String(env.APP_HTTPS_CERT_PATH ?? '').trim();
  const keyPath = String(env.APP_HTTPS_KEY_PATH ?? '').trim();

  if (!certPath && !keyPath) {
    return undefined;
  }

  if (!certPath || !keyPath) {
    throw new Error(
      'APP_HTTPS_CERT_PATH and APP_HTTPS_KEY_PATH must both be set to enable HTTPS.',
    );
  }

  const resolvedCertPath = resolve(process.cwd(), certPath);
  const resolvedKeyPath = resolve(process.cwd(), keyPath);

  if (!existsSync(resolvedCertPath)) {
    throw new Error(
      `APP_HTTPS_CERT_PATH file was not found at ${resolvedCertPath}.`,
    );
  }

  if (!existsSync(resolvedKeyPath)) {
    throw new Error(
      `APP_HTTPS_KEY_PATH file was not found at ${resolvedKeyPath}.`,
    );
  }

  return {
    cert: readFileSync(resolvedCertPath),
    key: readFileSync(resolvedKeyPath),
  };
};

const applyTrustProxy = (
  app: Awaited<ReturnType<typeof NestFactory.create>>,
  value: string | undefined,
) => {
  const expressApp = app.getHttpAdapter().getInstance();
  const setTrustProxy = (trustValue: unknown) => {
    if (expressApp && typeof expressApp.set === 'function') {
      expressApp.set('trust proxy', trustValue as any);
    }
  };
  const raw = (value ?? '').trim().toLowerCase();
  if (!raw || raw === 'false' || raw === '0' || raw === 'no') {
    setTrustProxy(false);
    return;
  }
  if (raw === 'true' || raw === '1' || raw === 'yes') {
    setTrustProxy(1);
    return;
  }
  const numeric = Number(raw);
  if (Number.isFinite(numeric) && numeric >= 0) {
    setTrustProxy(numeric);
    return;
  }
  setTrustProxy(value);
};

const disablePoweredByHeader = (
  app: Awaited<ReturnType<typeof NestFactory.create>>,
) => {
  const expressApp = app.getHttpAdapter().getInstance();
  if (expressApp && typeof expressApp.disable === 'function') {
    expressApp.disable('x-powered-by');
  }
};

async function bootstrap() {
  let logger: BootstrapLogger = bootstrapConsoleLogger();

  try {
    const httpsOptions = resolveOptionalHttpsOptions();
    const app = await NestFactory.create(AppModule, {
      ...(httpsOptions ? { httpsOptions } : {}),
      bufferLogs: true,
    });
    app.useLogger(app.get(Logger));
    logger = app.get(Logger);
    const configService = app.get(ConfigService);
    applyTrustProxy(app, configService.get<string>('TRUST_PROXY', 'false'));
    // Express announces itself on every response (`X-Powered-By: Express`).
    disablePoweredByHeader(app);

    // The same set reaches Socket.IO's transport through EventsGateway.
    app.use((req: express.Request, res: express.Response, next: () => void) => {
      for (const [name, value] of Object.entries(securityHeadersFor(req))) {
        res.setHeader(name, value);
      }
      next();
    });

    app.use(requestLoggerMiddleware);

    app.useGlobalPipes(...createGlobalValidationPipes(logger));

    const enableSwagger = toBoolean(
      configService.get<string>('ENABLE_SWAGGER'),
      false,
    );
    if (enableSwagger) {
      const swaggerConfig = new DocumentBuilder()
        .setTitle('ARU API')
        .setDescription('API documentation for ARU')
        .setVersion('1.0')
        .addTag('ARU')
        .build();
      const document = SwaggerModule.createDocument(app, swaggerConfig);
      SwaggerModule.setup('api', app, document);
    }

    app.useGlobalFilters(
      new AllExceptionsFilter(app.get(MonitoringService, { strict: false })),
    );
    app.useGlobalInterceptors(new TransformInterceptor());

    // One origin policy for HTTP CORS and the realtime socket (EventsGateway).
    // Local dev origins are added only outside production.
    const originPolicy = createOriginPolicy({
      configuredOrigins: configService.get<string>('CORS_ALLOWED_ORIGINS', ''),
      nodeEnv: configService.get<string>('NODE_ENV', ''),
      allowPrivateNetwork: toBoolean(
        configService.get<string>('CORS_ALLOW_PRIVATE_NETWORK'),
        false,
      ),
    });

    const exposedHeaders = configService
      .get<string>('CORS_EXPOSED_HEADERS', '')
      .trim();

    const envAllowedHeaders = configService.get<string>(
      'CORS_ALLOWED_HEADERS',
      'Content-Type, Accept, Authorization',
    );
    const allowedHeadersSet = new Set(
      envAllowedHeaders
        .split(',')
        .map((h) => h.trim())
        .filter((h) => h.length > 0),
    );
    // Always allow headers used by the frontend in authenticated and cache-bypass requests.
    /*
      Every custom header the web client sends MUST be listed here.

      A browser will not send a cross-origin request carrying a header the
      preflight did not approve — it fails the whole request before it leaves
      the tab. So omitting one does not degrade a feature, it takes the entire
      web app off the API: `weaz.me` talks to `api.weaz.me`, which is
      cross-origin, and `httpClient` attaches these to every call.

      `x-wiez-device-id` is the durable client id used to dedupe view counts.
      It is read only by the view counter, is never trusted for authorisation,
      and is checked against `test-client-headers-allowed.js`, which fails the
      build if the web client starts sending a header this list does not cover.
    */
    [
      'x-client-event-id',
      'x-request-id',
      'x-aru-device-id',
      'x-aru-security-device',
      'x-aru-device-name',
      'x-aru-action-proof',
      'x-wiez-device-id',
      'x-wiez-security-device',
      'x-wiez-device-name',
      'x-wiez-action-proof',
      'idempotency-key',
      'x-idempotency-key',
      'x-confirm-wipe',
      'Cache-Control',
      'Pragma',
      'If-None-Match',
      'If-Modified-Since',
    ].forEach((h) => allowedHeadersSet.add(h));
    const allowedHeaders = Array.from(allowedHeadersSet).join(', ');

    app.enableCors({
      origin: (origin, callback) => {
        // No Origin: native and server clients. Private/loopback origins pass
        // only with CORS_ALLOW_PRIVATE_NETWORK, for local preview builds.
        if (!origin || originPolicy.isAllowed(origin)) {
          callback(null, true);
          return;
        }

        logger.warn(`CORS blocked origin: ${origin}`);
        callback(new ForbiddenException('Origin is not allowed'), false);
      },
      methods: configService.get<string>(
        'CORS_ALLOWED_METHODS',
        'GET,HEAD,PUT,PATCH,POST,DELETE,OPTIONS',
      ),
      credentials: toBoolean(
        configService.get<string>('CORS_ALLOW_CREDENTIALS'),
        true,
      ),
      allowedHeaders,
      exposedHeaders: exposedHeaders.length > 0 ? exposedHeaders : undefined,
    });

    app.use(cookieParser());
    app.use(
      bodyParser.json({
        limit: configService.get<string>('BODY_LIMIT', DEFAULT_BODY_LIMIT),
        verify: rawBodySaver,
      }),
    );
    app.use(
      bodyParser.urlencoded({
        extended: true,
        limit: configService.get<string>('BODY_LIMIT', DEFAULT_BODY_LIMIT),
        verify: rawBodySaver,
      }),
    );

    const port = parsePort(
      configService.get<string>('APP_PORT') ??
        configService.get<string>('PORT'),
    );
    const host = configService.get<string>('APP_HOST', DEFAULT_HOST);
    const protocol = httpsOptions ? 'https' : 'http';

    await app.listen(port, host);
    logger.log(`Application is running on: ${protocol}://${host}:${port}`);

    // Seed system config defaults (idempotent) without holding server startup.
    void (async () => {
      try {
        const { SystemConfigService } = await import(
          './admin/system-config/system-config.service'
        );
        const systemConfigService = app.get(SystemConfigService);
        await systemConfigService.seedDefaults();
      } catch (err) {
        logger.warn(
          'SystemConfig seed skipped (non-fatal):',
          sanitizeErrorForLog(err),
        );
      }

      try {
        const { SettlementPolicyService } = await import(
          './finance/settlement-policy.service'
        );
        const settlementPolicyService = app.get(SettlementPolicyService);
        await settlementPolicyService.seedDefaults();
      } catch (err) {
        logger.warn(
          'SettlementPolicy seed skipped (non-fatal):',
          sanitizeErrorForLog(err),
        );
      }
    })();

    process.on('SIGTERM', async () => {
      logger.log('SIGTERM received, shutting down gracefully...');
      await app.close();
      process.exit(0);
    });

    process.on('SIGINT', async () => {
      logger.log('SIGINT received, shutting down gracefully...');
      await app.close();
      process.exit(0);
    });
  } catch (error) {
    logger.error('Failed to start application:', sanitizeErrorForLog(error));
    process.exit(1);
  }

  process.on('uncaughtException', (error) => {
    logger.error(
      'Uncaught exception; application will continue running:',
      sanitizeErrorForLog(error),
    );
  });

  process.on('unhandledRejection', (reason) => {
    logger.error(
      'Unhandled promise rejection; application will continue running:',
      sanitizeErrorForLog({ reason }),
    );
  });

  process.on('warning', (warning) => {
    logger.warn('Process warning:', warning.message);
  });
}

bootstrap().catch((error) => {
  console.error(
    '[Bootstrap] Fatal error during bootstrap:',
    sanitizeErrorForLog(error),
  );
  process.exit(1);
});
