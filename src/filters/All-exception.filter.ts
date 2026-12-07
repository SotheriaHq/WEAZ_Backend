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

/**
 * A 428 security challenge is only useful if the client can act on it: the web
 * and mobile apps open the step-up dialog from these fields (fthreadly
 * `parseSecurityChallenge` rejects a challenge without `sensitivity`,
 * `challengeId`/`parentSessionId`, `expiresAt` and `serverNow`). The generic
 * body below used to drop them, so no real user could complete a step-up.
 * Allowlisted and only for these codes on a 428; proofs never travel here.
 */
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

  /**
   * Postgres could not parse a request value as its column type (22P02,
   * invalid_text_representation). Under `@prisma/adapter-pg` that surfaces as
   * P2007 with the driver's original code (probed 1 December). Other P2007
   * causes stay server faults.
   */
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

    // Client disconnected mid-request (page reload/navigation tore down an
    // in-flight body). Not a server fault — respond quietly as 400 and skip
    // Sentry/alerting: these were surfacing as 500 noise (e.g. wizard
    // autosaves aborted by navigation).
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
    /**
     * A stable identifier for THIS failure, when the thrower supplies one.
     *
     * Clients that need to do something about an error — open the screen that
     * fixes it, rather than print a sentence and stop — were left matching on
     * prose, which breaks the moment anyone improves the wording. This filter
     * used to build its response from a fixed set of keys, so a `code` on the
     * exception body was silently dropped and there was no way to send one.
     *
     * Additive and opt-in: only a string `code` is forwarded, only when the
     * thrower put one there, so every existing error is byte-for-byte what it
     * was. Never forwarded for a 5xx in production, for the same reason the
     * message is not: a server fault tells the client nothing about itself.
     */
    let code: string | undefined;
    let challenge: Record<string, unknown> | undefined;

    if (exception instanceof HttpException) {
      status = exception.getStatus();
      const exceptionResponse = exception.getResponse();

      if (typeof exceptionResponse === 'object' && exceptionResponse !== null) {
        // Handle validation errors specifically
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
      // A malformed value for a typed column (a non-UUID id in a URL, say)
      // is the client's input, not a server fault. The value is not echoed.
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

    // Additive (WP-03 PR-A): the request id a person can quote to support.
    // Only a short plain token is echoed; otherwise the key is left out.
    const reference = diagnosticReference(request);

    // Response format
    const errorResponse = {
      statusCode: status,
      timestamp: new Date().toISOString(),
      path: safePath,
      message,
      ...(code && { code }),
      ...(reference && { reference }),
      ...(challenge ?? {}),
      ...(errors && { errors }),
    };

    response.status(status).json(errorResponse);
  }

  /** raw-body/express emit BadRequestError('request aborted') with code
   *  ECONNABORTED / type 'request.aborted' when the CLIENT drops mid-body. */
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
