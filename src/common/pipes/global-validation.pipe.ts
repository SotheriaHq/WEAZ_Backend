import { BadRequestException, type PipeTransform } from '@nestjs/common';
import {
  formatPrimaryValidationMessage,
  formatValidationErrors,
} from '../utils/validation-error-redaction';
import { sanitizeErrorForLog } from '../utils/sensitive-log';
import { InputSanitizationPipe } from './input-sanitization.pipe';
import { StrictValidationPipe } from './strict-validation.pipe';

type ValidationLogger = {
  warn: (...args: unknown[]) => void;
  error: (...args: unknown[]) => void;
};

/**
 * The application's global request pipes, in order. Shared by bootstrap and
 * the HTTP tests so both exercise exactly the production configuration.
 */
export function createGlobalValidationPipes(
  logger: ValidationLogger,
): PipeTransform[] {
  return [
    new InputSanitizationPipe(),
    new StrictValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
      transformOptions: { enableImplicitConversion: true },
      disableErrorMessages: false,
      stopAtFirstError: false,
      exceptionFactory: (errors) => {
        try {
          const formattedErrors = formatValidationErrors(errors);
          const primaryMessage =
            formatPrimaryValidationMessage(formattedErrors);

          try {
            logger.warn(
              'Validation errors:',
              JSON.stringify(formattedErrors, null, 2),
            );
          } catch {
            logger.warn('Validation failed (details could not be logged).');
          }

          return new BadRequestException({
            message: primaryMessage,
            errors: formattedErrors,
            statusCode: 400,
          });
        } catch (factoryError) {
          logger.error(
            'Validation exception factory failed:',
            sanitizeErrorForLog(factoryError),
          );
          return new BadRequestException(
            'Please check your information and try again.',
          );
        }
      },
    }),
  ];
}
