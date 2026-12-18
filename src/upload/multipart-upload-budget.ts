import { CallHandler, ExecutionContext, HttpException, Injectable, Logger, NestInterceptor, OnModuleDestroy, ServiceUnavailableException, UnauthorizedException, mixin } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { FileInterceptor } from '@nestjs/platform-express';
import type { MulterOptions } from '@nestjs/platform-express/multer/interfaces/multer-options.interface';
import { createHash, randomUUID } from 'node:crypto';
import Redis from 'ioredis';
import { Observable, type Subscription } from 'rxjs';
import { DIRECT_UPLOAD_HARD_LIMIT_BYTES, PREVIEW_IMAGE_UPLOAD_HARD_LIMIT_BYTES } from './upload-policy';
import { buildRedisConnection } from 'src/queue/queue.config';

type Mode = 'off' | 'observe' | 'enforce';
const LEASE_MS = 60 * 60 * 1000;
const MAX_FILE_BYTES = Math.max(PREVIEW_IMAGE_UPLOAD_HARD_LIMIT_BYTES, ...Object.values(DIRECT_UPLOAD_HARD_LIMIT_BYTES));

export function multipartBudgetConfig(modeValue: unknown, count: unknown, bytes: unknown) {
  const mode = String(modeValue ?? 'off').trim() as Mode;
  if (mode === 'off') return { mode, count: 0, bytes: 0 };
  if (mode !== 'observe' && mode !== 'enforce') throw new Error('Invalid MULTIPART_UPLOAD_BUDGET_MODE');
  const maxCount = Number(count), maxBytes = Number(bytes);
  if (!Number.isSafeInteger(maxCount) || maxCount < 1 || maxCount > 64 ||
      !Number.isSafeInteger(maxBytes) || maxBytes < MAX_FILE_BYTES) {
    throw new Error('Configure multipart budget count (1–64) and bytes covering the largest upload route');
  }
  return { mode, count: maxCount, bytes: maxBytes };
}

const reserve = `
local tm = redis.call('TIME')
local now = tonumber(tm[1]) * 1000 + math.floor(tonumber(tm[2]) / 1000)
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now)
local entries = redis.call('ZRANGE', KEYS[1], 0, -1)
if #entries >= tonumber(ARGV[1]) then return 0 end
local total = tonumber(ARGV[3])
for _, member in ipairs(entries) do
  total = total + tonumber(string.match(member, ':(%d+)$'))
end
if total > tonumber(ARGV[2]) then return 0 end
redis.call('ZADD', KEYS[1], now + tonumber(ARGV[5]), ARGV[4])
redis.call('PEXPIRE', KEYS[1], tonumber(ARGV[5]))
return 1
`;

@Injectable()
export class MultipartUploadBudget implements OnModuleDestroy {
  private readonly logger = new Logger(MultipartUploadBudget.name);
  private readonly policy: ReturnType<typeof multipartBudgetConfig>;
  private readonly redis?: Redis;
  private connecting?: Promise<void>;
  private nextObservationAt = 0;

  constructor(config: ConfigService) {
    this.policy = multipartBudgetConfig(config.get('MULTIPART_UPLOAD_BUDGET_MODE'),
      config.get('MULTIPART_UPLOAD_BUDGET_COUNT'), config.get('MULTIPART_UPLOAD_BUDGET_BYTES'));
    if (this.policy.mode !== 'off') {
      this.redis = new Redis({ ...buildRedisConnection(config), lazyConnect: true,
        commandTimeout: 1500, maxRetriesPerRequest: 0, enableOfflineQueue: false });
      this.redis.on('error', () => this.report('unavailable'));
    }
  }

  private report(reason: 'capacity' | 'unavailable') {
    if (Date.now() < this.nextObservationAt) return;
    this.nextObservationAt = Date.now() + 60_000;
    this.logger.warn(`Multipart upload budget ${reason} (${this.policy.mode})`);
  }

  async acquire(actorId: string | undefined, bytes: number): Promise<() => void> {
    if (!this.redis) return () => undefined;
    if (!actorId) throw new UnauthorizedException();
    const redis = this.redis;
    const key = 'aru:multipart:lease:v1:' + createHash('sha256').update(actorId).digest('hex');
    const member = randomUUID() + ':' + bytes;
    let admitted: boolean;
    try {
      if (redis.status === 'wait' && !this.connecting) {
        this.connecting = redis.connect().finally(() => { this.connecting = undefined; });
      }
      if (this.connecting) await this.connecting;
      admitted = Number(await redis.eval(reserve, 1, key, this.policy.count,
        this.policy.bytes, bytes, member, LEASE_MS)) === 1;
    } catch {
      this.report('unavailable');
      // A timed-out reservation may have landed; try idempotent cleanup.
      void redis.zrem(key, member).catch(() => undefined);
      if (this.policy.mode === 'enforce') throw new ServiceUnavailableException('Upload capacity is temporarily unavailable.');
      return () => undefined;
    }
    if (!admitted) {
      this.report('capacity');
      if (this.policy.mode === 'enforce') throw new HttpException('Upload capacity is busy. Try again after another upload finishes.', 429);
      return () => undefined;
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      void redis.zrem(key, member).catch(() => this.report('unavailable'));
    };
  }

  onModuleDestroy() { this.redis?.disconnect(); }
}

export function withMultipartReservation<T>(
  acquire: () => Promise<() => void>,
  start: () => Observable<T>,
  aborted: () => boolean,
  response: Pick<import('express').Response, 'once' | 'removeListener'>,
): Observable<T> {
  return new Observable(observer => {
    let release: (() => void) | undefined;
    let upload: Subscription | undefined;
    const onClose = () => observer.complete();
    response.once('close', onClose);

    void acquire().then(dispose => {
      if (observer.closed || aborted()) {
        dispose();
        observer.complete();
        return;
      }
      release = dispose;
      upload = start().subscribe({
        next: value => observer.next(value),
        error: error => observer.error(error),
        complete: () => observer.complete(),
      });
    }).catch(error => observer.error(error));

    return () => {
      response.removeListener('close', onClose);
      upload?.unsubscribe();
      release?.();
    };
  });
}

export function BudgetedMultipartFile(field: string, options: MulterOptions) {
  const bytes = options.limits?.fileSize;
  if (!Number.isSafeInteger(bytes) || !bytes || bytes < 1) throw new Error('Multipart route requires a finite file byte limit');

  const reservationBytes = bytes;

  @Injectable()
  class ReservationInterceptor implements NestInterceptor {
    constructor(private readonly budget: MultipartUploadBudget) {}
    intercept(ctx: ExecutionContext, next: CallHandler) {
      const http = ctx.switchToHttp();
      const req = http.getRequest<{ user?: { id?: string }; aborted?: boolean }>();
      const res = http.getResponse<import('express').Response>();
      return withMultipartReservation(
        () => this.budget.acquire(req.user?.id, reservationBytes),
        () => next.handle(),
        () => Boolean(req.aborted || res.destroyed),
        res,
      );
    }
  }
  return [mixin(ReservationInterceptor), FileInterceptor(field, options)];
}
