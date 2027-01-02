import {
  ExceptionFilter,
  Catch,
  ArgumentsHost,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { Request, Response } from 'express';
import {
  redactSensitiveLogValue,
  sanitizeErrorForLog,
} from 'src/common/utils/sensitive-log';
import { MonitoringService } from 'src/monitoring/monitoring.service';
import * as Sentry from '@sentry/nestjs';
import { isSentryEnabled } from 'src/common/observability/sentry.instrument';
import { diagnosticReference } from 'src/common/errors/diagnostic-reference';

const SECURITY_CHALLENGE_CODES = new Set([
  'STEP_UP_REQUIRED',
  'MFA_ENROLLMENT_REQUIRED',
  'PARENT_SESSION_VERIFICATION_REQUIRED',
]);
const SECURITY_CHALLENGE_FIELDS = [
  'action',
  'challengeId',
  'expiresAt',
  'sensitivity',
  'serverNow',
  'review',
  'parentSessionId',
] as const;

@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger(AllExceptionsFilter.name);

  constructor(private readonly monitoring?: MonitoringService) {}

  private isInvalidInputValue(exception: unknown): boolean {
    if (
      !(exception instanceof Prisma.PrismaClientKnownRequestError) ||
      exception.code !== 'P2007'
    )
      return false;
    const meta = exception.meta as
      | { driverAdapterError?: { cause?: { originalCode?: unknown } } }
      | undefined;
    return meta?.driverAdapterError?.cause?.originalCode === '22P02';
  }

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();
    const request = ctx.getRequest<Request>();
    const safePath = stripQuery(request.path || String(request.url ?? ''));
    const isProduction =
      String(process.env.NODE_ENV ?? '')
        .trim()
        .toLowerCase() === 'production';

    if (this.isClientAbortError(exception)) {
      if (!response.headersSent && !response.writableEnded) {
        response.status(HttpStatus.BAD_REQUEST).json({
          statusCode: HttpStatus.BAD_REQUEST,
          timestamp: new Date().toISOString(),
          path: safePath,
          message: 'Request aborted by client',
        });
      }
      return;
    }

    let status: number;
    let message: string | object;
    let errors: any = undefined;
    let code: string | undefined;
    let challenge: Record<string, unknown> | undefined;
    let cappedProductIds: string[] | undefined;

    if (exception instanceof HttpException) {
      status = exception.getStatus();
      const exceptionResponse = exception.getResponse();

      if (typeof exceptionResponse === 'object' && exceptionResponse !== null) {
        const responseObj = exceptionResponse as any;
        if (isProduction && status >= 500) {
          message = 'Internal server error';
          errors = undefined;
        } else {
          message = redactSensitiveLogValue(
            responseObj.message || 'An error occurred',
          ) as string | object;
          errors = responseObj.errors
            ? redactSensitiveLogValue(responseObj.errors)
            : undefined;
          code =
            typeof responseObj.code === 'string' && responseObj.code.trim()
              ? responseObj.code.trim()
              : undefined;
          // Exact owner-authorized collection mutation only. Keep this
          // separate from generic errors/logging and never forward foreign
          // collection identities or arbitrary exception fields.
          const actorId = (request as Request & { user?: { id?: unknown } }).user?.id;
          const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
          const isCollectionAdd = /^\/(?:collections|store-collections)\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/add-products\/?$/i.test(safePath);
          if (status === HttpStatus.CONFLICT && code === 'COLLECTION_MAX_MEMBERSHIP' &&
              request.method === 'POST' && isCollectionAdd && typeof actorId === 'string' && uuid.test(actorId) &&
              Array.isArray(responseObj.productIds) && responseObj.productIds.length >= 1 &&
              responseObj.productIds.length <= 100 &&
              Array.from(responseObj.productIds).every((id: unknown) => typeof id === 'string' && uuid.test(id))) {
            const ids = responseObj.productIds.map((id: string) => id.toLowerCase());
            if (new Set(ids).size === ids.length) cappedProductIds = ids;
          }
          if (
            status === HttpStatus.PRECONDITION_REQUIRED &&
            code &&
            SECURITY_CHALLENGE_CODES.has(code)
          ) {
            challenge = {};
            for (const field of SECURITY_CHALLENGE_FIELDS) {
              if (responseObj[field] !== undefined) {
                challenge[field] = responseObj[field];
              }
            }
          }
        }
      } else {
        message =
          isProduction && status >= 500
            ? 'Internal server error'
            : exceptionResponse;
      }
    } else if (this.isInvalidInputValue(exception)) {
      status = HttpStatus.BAD_REQUEST;
      message = 'Invalid input value';
    } else {
      status = HttpStatus.INTERNAL_SERVER_ERROR;
      message = 'Internal server error';
    }

    this.logger.error(
      `HTTP ${status} - ${request.method} ${safePath}: ${JSON.stringify({
        message,
        ...(errors && { errors }),
      })}`,
      isProduction ? undefined : JSON.stringify(sanitizeErrorForLog(exception)),
    );
    this.emitExceptionAlert(status, request, safePath, exception);
    this.captureSentryException(status, request, exception);

    const reference = diagnosticReference(request);

    const errorResponse = {
      statusCode: status,
      timestamp: new Date().toISOString(),
      path: safePath,
      message,
      ...(code && { code }),
      ...(reference && { reference }),
      ...(challenge ?? {}),
      ...(cappedProductIds && { productIds: cappedProductIds }),
      ...(errors && { errors }),
    };

    response.status(status).json(errorResponse);
  }

  private isClientAbortError(exception: unknown): boolean {
    if (!exception || typeof exception !== 'object') return false;
    const candidate = exception as {
      code?: unknown;
      type?: unknown;
      message?: unknown;
    };
    return (
      candidate.code === 'ECONNABORTED' ||
      candidate.type === 'request.aborted' ||
      (typeof candidate.message === 'string' &&
        candidate.message.toLowerCase() === 'request aborted')
    );
  }

  private captureSentryException(
    status: number,
    request: Request,
    exception: unknown,
  ): void {
    if (!isSentryEnabled() || status < 500) {
      return;
    }

    const requestId = String(
      (request as Request & { requestId?: string }).requestId ??
        request.headers['x-request-id'] ??
        '',
    ).trim();
    const user = (request as Request & { user?: { id?: string; sub?: string } })
      .user;
    const userId = user?.id ?? user?.sub;

    Sentry.withScope((scope) => {
      if (requestId) {
        scope.setTag('requestId', requestId);
      }
      if (userId) {
        scope.setUser({ id: userId });
      }
      scope.setTag('http.status_code', String(status));
      scope.setTag('http.method', request.method);
      scope.setTag('http.path', request.path);
      Sentry.captureException(exception);
    });
  }

  private emitExceptionAlert(
    status: number,
    request: Request,
    path: string,
    exception: unknown,
  ): void {
    if (!this.monitoring) return;
    if (
      status < 500 &&
      status !== HttpStatus.UNAUTHORIZED &&
      status !== HttpStatus.FORBIDDEN
    ) {
      return;
    }

    this.monitoring.emitAlert({
      category:
        status === HttpStatus.UNAUTHORIZED || status === HttpStatus.FORBIDDEN
          ? 'SECURITY'
          : 'SYSTEM',
      severity: status >= 500 ? 'error' : 'warning',
      event:
        status === HttpStatus.UNAUTHORIZED || status === HttpStatus.FORBIDDEN
          ? 'http_auth_or_permission_failure'
          : 'http_unhandled_failure',
      message:
        status === HttpStatus.UNAUTHORIZED || status === HttpStatus.FORBIDDEN
          ? 'HTTP auth or permission failure'
          : 'HTTP unhandled failure',
      metadata: {
        status,
        method: request.method,
        path,
        errorName: exception instanceof Error ? exception.name : 'UnknownError',
      },
    });
  }
}
import { stripQuery } from '../common/observability/sentry-scrub';
