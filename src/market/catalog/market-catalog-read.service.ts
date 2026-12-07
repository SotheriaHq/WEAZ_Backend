import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { MarketReadPrismaService } from './market-read-prisma.service';

export const MARKET_CATALOG_CONCURRENT_READS = 4;
export const MARKET_CATALOG_TRANSACTION_MS = 2000;

export interface MarketReadOptions {
  readonly deadline?: number;
  readonly signal?: AbortSignal;
}

export function assertMarketReadDeadline(
  options: MarketReadOptions = {},
): void {
  if (options.deadline !== undefined && !Number.isFinite(options.deadline))
    throw new RangeError('Invalid catalogue deadline');
  if (
    options.signal?.aborted ||
    (options.deadline !== undefined && performance.now() >= options.deadline)
  )
    throw new ServiceUnavailableException({
      code: 'CATALOGUE_READ_LIMIT',
      message: 'The catalogue is busy. Please try again shortly.',
    });
}

export class MarketCatalogAdmissionException extends ServiceUnavailableException {
  constructor() {
    super({
      code: 'CATALOGUE_BUSY',
      message: 'The catalogue is busy. Please try again shortly.',
    });
  }
}

export function databaseErrorCode(
  meta: Record<string, unknown> | undefined,
): unknown {
  if (typeof meta?.code === 'string') return meta.code;
  const adapter = meta?.driverAdapterError;
  if (!adapter || typeof adapter !== 'object' || !('cause' in adapter))
    return undefined;
  const cause = adapter.cause;
  return cause && typeof cause === 'object' && 'originalCode' in cause
    ? cause.originalCode
    : undefined;
}

@Injectable()
export class MarketCatalogReadService {
  private active = 0;

  constructor(private readonly prisma: MarketReadPrismaService) {}

  async run<T>(
    read: (tx: Prisma.TransactionClient) => Promise<T>,
    options: MarketReadOptions = {},
  ): Promise<T> {
    assertMarketReadDeadline(options);
    if (this.active >= MARKET_CATALOG_CONCURRENT_READS)
      throw new MarketCatalogAdmissionException();
    this.active++;
    try {
      for (let attempt = 0; ; attempt++) {
        let entered = false;
        try {
          return await this.transaction(read, options, () => {
            entered = true;
          });
        } catch (error) {
          const budgetLeft =
            options.deadline === undefined ||
            options.deadline - performance.now() > MARKET_READ_RETRY_MIN_MS;
          if (
            !entered &&
            attempt === 0 &&
            budgetLeft &&
            isEndedConnection(error)
          )
            continue;
          throw error;
        }
      }
    } catch (error) {
      throw mapMarketReadError(error, options);
    } finally {
      this.active--;
    }
  }

  async statement<T>(
    sql: Prisma.Sql,
    options: MarketReadOptions = {},
  ): Promise<T> {
    assertMarketReadDeadline(options);
    if (this.active >= MARKET_CATALOG_CONCURRENT_READS)
      throw new MarketCatalogAdmissionException();
    this.active++;
    try {
      for (let attempt = 0; ; attempt++) {
        try {
          const result = await this.prisma.$queryRaw<T>(sql);
          assertMarketReadDeadline(options);
          return result;
        } catch (error) {
          const budgetLeft =
            options.deadline === undefined ||
            options.deadline - performance.now() > MARKET_READ_RETRY_MIN_MS;
          if (attempt === 0 && budgetLeft && isEndedConnection(error)) continue;
          throw error;
        }
      }
    } catch (error) {
      throw mapMarketReadError(error, options);
    } finally {
      this.active--;
    }
  }

  private async transaction<T>(
    read: (tx: Prisma.TransactionClient) => Promise<T>,
    options: MarketReadOptions,
    onEntered: () => void,
  ): Promise<T> {
    const remaining = () =>
      options.deadline === undefined
        ? MARKET_CATALOG_TRANSACTION_MS
        : Math.max(1, Math.floor(options.deadline - performance.now()));
    const result = await this.prisma.$transaction(
      async (tx) => {
        onEntered();
        assertMarketReadDeadline(options);
        const transactionMs =
          options.deadline === undefined ? undefined : remaining();
        await tx.$executeRawUnsafe(marketReadSetupSql(transactionMs));
        assertMarketReadDeadline(options);
        const value = await read(tx);
        assertMarketReadDeadline(options);
        return value;
      },
      {
        maxWait: Math.min(250, remaining()),
        timeout: Math.min(MARKET_CATALOG_TRANSACTION_MS, remaining()),
      },
    );
    assertMarketReadDeadline(options);
    return result;
  }
}

export function marketReadSetupSql(transactionMs?: number): string {
  if (
    transactionMs !== undefined &&
    (!Number.isSafeInteger(transactionMs) || transactionMs < 1)
  )
    throw new RangeError('Invalid catalogue transaction budget');
  const statementMs =
    transactionMs === undefined ? 1500 : Math.min(250, transactionMs);
  const lockMs = Math.min(250, transactionMs ?? 250);
  return (
    'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY;' +
    // JIT never pays off inside these short budgets: on a large catalogue a
    // custom plan crosses jit_above_cost and compiling alone took ~400 ms.
    `SET LOCAL statement_timeout=${statementMs};SET LOCAL lock_timeout=${lockMs};SET LOCAL jit=off` +
    (transactionMs === undefined
      ? ''
      : `;SET LOCAL transaction_timeout=${transactionMs}`)
  );
}

export const MARKET_READ_RETRY_MIN_MS = 25;
const ENDED_CONNECTION_CODES = new Set([
  '57P01',
  '57P02',
  '57P03',
  '08000',
  '08003',
  '08006',
]);

export function isEndedConnection(error: unknown): boolean {
  if (error instanceof Prisma.PrismaClientKnownRequestError)
    return (
      error.code === 'P1017' ||
      ENDED_CONNECTION_CODES.has(String(databaseErrorCode(error.meta)))
    );
  if (!(error instanceof Error)) return false;
  const code = (error as { code?: unknown }).code;
  return (
    (typeof code === 'string' && ENDED_CONNECTION_CODES.has(code)) ||
    error.message === 'Connection terminated unexpectedly'
  );
}

function mapMarketReadError(
  error: unknown,
  options: MarketReadOptions,
): unknown {
  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    const databaseCode = databaseErrorCode(error.meta);
    if (
      options.deadline !== undefined &&
      error.code === 'P2010' &&
      databaseCode === '42704'
    )
      return new ServiceUnavailableException({
        code: 'CATALOGUE_DATABASE_CAPABILITY_REQUIRED',
        message: 'The catalogue is updating. Please try again shortly.',
      });
    if (
      ['P1017', 'P2024', 'P2028', 'P2037'].includes(error.code) ||
      (error.code === 'P2010' &&
        ['57014', '55P03', '53300', '25P04'].includes(String(databaseCode)))
    )
      return new ServiceUnavailableException({
        code: 'CATALOGUE_READ_LIMIT',
        message: 'The catalogue is busy. Please try again shortly.',
      });
  }
  if (isEndedConnection(error))
    return new ServiceUnavailableException({
      code: 'CATALOGUE_READ_LIMIT',
      message: 'The catalogue is busy. Please try again shortly.',
    });
  return error;
}
