import { HttpException, HttpStatus } from '@nestjs/common';
import { ERROR_CATALOGUE, ErrorCode } from './error-codes';
import { toSafeClientText } from './safe-text';

export interface AppExceptionOptions {
  message?: string;
  status?: HttpStatus;
  cause?: unknown;
}

export class AppException extends HttpException {
  readonly code: ErrorCode;

  constructor(code: ErrorCode, options: AppExceptionOptions = {}) {
    const entry = ERROR_CATALOGUE[code];
    super(
      { message: toSafeClientText(options.message, entry.message), code },
      options.status ?? entry.status,
      options.cause === undefined ? undefined : { cause: options.cause },
    );
    this.code = code;
  }
}
