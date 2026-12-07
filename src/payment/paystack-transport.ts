import { ServiceUnavailableException } from '@nestjs/common';

export const PAYSTACK_HOSTED_HOSTS = new Set(['checkout.paystack.com', 'standard.paystack.co']);
export const PAYSTACK_VERIFY_TIMEOUT_MS = 10_000;
export const PAYSTACK_SUBMIT_TIMEOUT_MS = 20_000;
export const UNCERTAIN_SUBMISSION_NOT_FOUND_GRACE_MS = 15 * 60 * 1000;

export class ProviderSubmissionUncertainError extends Error {
  constructor(readonly reference: string) {
    super('Payment provider submission outcome is unknown');
    this.name = 'ProviderSubmissionUncertainError';
  }
}

export class PaystackTransactionNotFoundError extends ServiceUnavailableException {
  constructor() {
    super('Payment provider verification is temporarily unavailable');
    this.name = 'PaystackTransactionNotFoundError';
  }
}

export function isPaystackTransactionNotFound(status: number, body: unknown): boolean {
  const record = body && typeof body === 'object' ? (body as Record<string, unknown>) : null;
  return (
    (status === 400 || status === 404) &&
    record?.status === false &&
    typeof record.message === 'string' &&
    /transaction.*not found|invalid transaction reference/i.test(record.message)
  );
}

export function approvedPaystackHostedUrl(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 2048) return null;
  let parsed: URL;
  try {
    parsed = new URL(value.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port) {
    return null;
  }
  return PAYSTACK_HOSTED_HOSTS.has(parsed.hostname.toLowerCase()) ? parsed.toString() : null;
}

export function isDefinitiveProviderRejection(status: number, body: unknown): boolean {
  const record = body && typeof body === 'object' ? (body as Record<string, unknown>) : null;
  return status >= 400 && status < 500 && status !== 408 && status !== 429 && record?.status === false;
}
