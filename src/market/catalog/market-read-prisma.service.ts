import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import type { Pool } from 'pg';
import { createResilientPgPool } from '../../prisma/database-connection';
import { createMarketPlanNames } from './market-read-plans';

export const MARKET_READ_CONNECTIONS = 4;
// Same acquisition ceiling already used by MarketCatalogReadService transactions.
export const MARKET_READ_POOL_ACQUIRE_MS = 250;

export const MARKET_READ_SESSION_OPTIONS =
  '-c default_transaction_read_only=on -c statement_timeout=250 -c lock_timeout=250 -c idle_in_transaction_session_timeout=5000';

export function marketReadDatabaseUrl(databaseUrl: string): string {
  const url = new URL(databaseUrl);
  const options = url.searchParams.get('options') || process.env.PGOPTIONS;
  url.searchParams.set(
    'options',
    `${options ?? ''} ${MARKET_READ_SESSION_OPTIONS}`.trim(),
  );
  return url.toString();
}

export function createMarketReadPool(
  databaseUrl: string,
  onError: (error: Error) => void,
): Pool {
  return createResilientPgPool(marketReadDatabaseUrl(databaseUrl), onError, {
    max: MARKET_READ_CONNECTIONS,
    connectionTimeoutMillis: MARKET_READ_POOL_ACQUIRE_MS,
    idleTimeoutMillis: 60_000,
    maxLifetimeSeconds: 1_800,
  });
}

export function createMarketReadAdapter(pool: Pool): PrismaPg {
  return new PrismaPg(pool, {
    disposeExternalPool: true,
    statementNameGenerator: createMarketPlanNames(),
  });
}

@Injectable()
export class MarketReadPrismaService
  extends PrismaClient
  implements OnModuleDestroy
{
  constructor() {
    const databaseUrl = process.env.DATABASE_URL;
    if (!databaseUrl)
      throw new Error('DATABASE_URL is required to initialize Market reads.');
    const logger = new Logger('MarketReadConnection');
    super({
      adapter: createMarketReadAdapter(
        createMarketReadPool(databaseUrl, (error) =>
          logger.warn({
            event: 'market.read_connection_ended',
            code: (error as { code?: string }).code ?? null,
            message: error.message,
          }),
        ),
      ),
      log: [
        { emit: 'stdout', level: 'error' },
        { emit: 'stdout', level: 'warn' },
      ],
    });
  }

  async onModuleDestroy() {
    await this.$disconnect();
  }
}
