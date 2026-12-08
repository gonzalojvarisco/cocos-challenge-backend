import pg from 'pg';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { Logger } from 'pino';
import * as schema from './schema.js';

export type Database = NodePgDatabase<typeof schema>;

export interface DatabaseConnection {
  readonly pool: pg.Pool;
  readonly db: Database;
  close(): Promise<void>;
}

/**
 * Creates the connection pool and the Drizzle client. NUMERIC values keep the
 * driver's default string representation, so they are never parsed as floats
 * (ADR 0002).
 */
export function createDatabase(options: {
  url: string;
  poolMax: number;
  logger: Logger;
}): DatabaseConnection {
  const pool = new pg.Pool({ connectionString: options.url, max: options.poolMax });
  // An idle client that fails (database restart, network error) makes the pool
  // emit 'error'. Without a listener, that event would crash the process (audit
  // finding PERS-01). The pool discards the failed client by itself.
  pool.on('error', (err) => {
    options.logger.warn({ err }, 'idle database client failed');
  });
  const db = drizzle(pool, { schema });
  return {
    pool,
    db,
    close: () => pool.end(),
  };
}
