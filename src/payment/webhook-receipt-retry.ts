export const WEBHOOK_RECEIPT_MAX_ATTEMPTS = 10;
export const WEBHOOK_RECEIPT_LEASE_MS = 2 * 60 * 1000;
const BASE_DELAY_MS = 60 * 1000;
const MAX_DELAY_MS = 60 * 60 * 1000;

export function webhookReceiptRetryDelayMs(
  attempts: number,
  random: () => number = Math.random,
): number {
  const exponent = Math.max(0, Math.min(16, Math.trunc(attempts) - 1));
  const base = Math.min(MAX_DELAY_MS, BASE_DELAY_MS * 2 ** exponent);
  const jitter = 0.8 + Math.min(1, Math.max(0, random())) * 0.4;
  return Math.round(base * jitter);
}

export function webhookReceiptRetryPlan(
  attempts: number,
  now: Date,
  random: () => number = Math.random,
): { nextAttemptAt: Date | null; reviewRequiredAt: Date | null } {
  if (attempts >= WEBHOOK_RECEIPT_MAX_ATTEMPTS) {
    return { nextAttemptAt: null, reviewRequiredAt: now };
  }
  return {
    nextAttemptAt: new Date(now.getTime() + webhookReceiptRetryDelayMs(attempts, random)),
    reviewRequiredAt: null,
  };
}

export function safeProcessingError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error ?? 'unknown');
  return message.replace(/\b(sk|pk|whsec|whk)_[A-Za-z0-9_]+/g, '[REDACTED]').slice(0, 500);
}
