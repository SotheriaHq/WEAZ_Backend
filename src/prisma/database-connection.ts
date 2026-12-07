import { Pool, PoolConfig } from 'pg';

export function createResilientPgPool(
  connectionString: string,
  onError: (error: Error) => void,
  config: PoolConfig = {},
): Pool {
  const pool = new Pool({
    ...config,
    connectionString: withUtcDatabaseUrl(connectionString),
  });
  pool.on('error', onError);
  pool.on('connect', (client) => client.on('error', onError));
  return pool;
}

export function withUtcDatabaseUrl(connectionString: string): string {
  let url: URL;
  try {
    url = new URL(connectionString);
  } catch {
    throw new Error('DATABASE_URL must be a PostgreSQL connection URL.');
  }
  if (!['postgres:', 'postgresql:'].includes(url.protocol)) {
    throw new Error('DATABASE_URL must use PostgreSQL.');
  }
  const options =
    url.searchParams.get('options') || process.env.PGOPTIONS || '';
  url.searchParams.set('options', `${options.trim()} -c timezone=UTC`.trim());
  return url.toString();
}
