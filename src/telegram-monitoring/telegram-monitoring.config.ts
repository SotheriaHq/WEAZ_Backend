import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

const TRUE_VALUES = new Set(['1', 'true', 'yes', 'on']);
const CHAT_ID_PATTERN = /^-?\d{5,20}$/;
const BOT_TOKEN_PATTERN = /^\d{5,15}:[A-Za-z0-9_-]{30,64}$/;
const ENV_LABEL_PATTERN = /^[A-Za-z0-9_-]{2,16}$/;

export type TelegramConfigProblem =
  | 'disabled'
  | 'missing_token'
  | 'malformed_token'
  | 'missing_chat_id'
  | 'malformed_chat_id'
  | 'malformed_environment';

@Injectable()
export class TelegramMonitoringConfig {
  constructor(private readonly config: ConfigService) {}

  private read(key: string): string {
    return String(
      this.config.get<string>(key) ?? process.env[key] ?? '',
    ).trim();
  }

  private flag(key: string, fallback: boolean): boolean {
    const raw = this.read(key).toLowerCase();
    if (!raw) return fallback;
    return TRUE_VALUES.has(raw);
  }

  get enabled(): boolean {
    return this.flag('TELEGRAM_MONITORING_ENABLED', false);
  }

  get botToken(): string {
    return this.read('TELEGRAM_BOT_TOKEN');
  }

  get chatId(): string {
    return this.read('TELEGRAM_ADMIN_CHAT_ID');
  }

  get environment(): string {
    const label =
      this.read('TELEGRAM_ENVIRONMENT') || this.read('APP_ENV') || 'UNKNOWN';
    return label.toUpperCase();
  }

  get includeUserIdentity(): boolean {
    return this.flag('TELEGRAM_INCLUDE_USER_IDENTITY', false);
  }

  get reportsEnabled(): boolean {
    return this.flag('TELEGRAM_REPORTS_ENABLED', true);
  }

  get reportTimeZone(): string {
    return this.read('TELEGRAM_REPORT_TIMEZONE') || 'Africa/Lagos';
  }

  get sentryWebhookSecret(): string {
    return this.read('SENTRY_WEBHOOK_CLIENT_SECRET');
  }

  get sentryApiToken(): string {
    return this.read('SENTRY_API_TOKEN');
  }

  get sentryOrgSlug(): string {
    return this.read('SENTRY_ORG_SLUG');
  }

  get sentryApiBaseUrl(): string {
    const raw = this.read('SENTRY_API_BASE_URL') || 'https://sentry.io';
    try {
      const url = new URL(raw);
      return url.protocol === 'https:' ? url.origin : 'https://sentry.io';
    } catch {
      return 'https://sentry.io';
    }
  }

  get sentryAlertEnvironments(): string[] {
    const raw =
      this.read('SENTRY_ALERT_ENVIRONMENTS') ||
      this.read('SENTRY_ENVIRONMENT') ||
      this.read('APP_ENV');
    return raw
      .split(',')
      .map((value) => value.trim().toLowerCase())
      .filter(Boolean);
  }

  get backupDir(): string {
    return this.read('MONITORING_BACKUP_DIR');
  }

  get backupMaxAgeHours(): number {
    const value = Number(this.read('MONITORING_BACKUP_MAX_AGE_HOURS') || 26);
    return Number.isFinite(value) && value > 0 ? value : 26;
  }

  get tlsHost(): string {
    const host = this.read('MONITORING_TLS_HOST').toLowerCase();
    return /^[a-z0-9.-]{1,253}$/.test(host) ? host : '';
  }

  get tlsMinDays(): number {
    const value = Number(this.read('MONITORING_TLS_MIN_DAYS') || 14);
    return Number.isFinite(value) && value > 0 ? value : 14;
  }

  get healthcheckUrl(): string {
    const explicit = this.read('TELEGRAM_HEALTHCHECK_URL');
    if (explicit) return explicit;
    const port = this.read('APP_PORT') || this.read('PORT') || '3040';
    return `http://127.0.0.1:${port}/healthz`;
  }

  problems(): TelegramConfigProblem[] {
    const problems: TelegramConfigProblem[] = [];
    if (!this.enabled) problems.push('disabled');
    if (!this.botToken) problems.push('missing_token');
    else if (!BOT_TOKEN_PATTERN.test(this.botToken))
      problems.push('malformed_token');
    if (!this.chatId) problems.push('missing_chat_id');
    else if (!CHAT_ID_PATTERN.test(this.chatId))
      problems.push('malformed_chat_id');
    if (!ENV_LABEL_PATTERN.test(this.environment))
      problems.push('malformed_environment');
    return problems;
  }

  isActive(): boolean {
    return this.problems().length === 0;
  }
}
