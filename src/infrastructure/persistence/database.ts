import pg from 'pg';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { Logger } from 'pino';
import type { AppConfig } from '../config/env.js';
import * as schema from './schema.js';
import { TransactionLifecycle } from './transaction-lifecycle.js';

export type Database = NodePgDatabase<typeof schema>;

export interface DatabaseConnection {
  readonly pool: pg.Pool;
  readonly db: Database;
  /** Transactions with the explicit lifecycle of ADR 0005 §6, on this pool. */
  readonly transactions: TransactionLifecycle;
  close(): Promise<void>;
}

/**
 * The application's database: the pool settings come from its configuration,
 * both timeouts included (ADR 0005 §6, PERS-02).
 */
export function createApplicationDatabase(
  config: Pick<
    AppConfig,
    'databaseUrl' | 'dbPoolMax' | 'dbConnectionTimeoutMs' | 'dbIdleInTransactionTimeoutMs'
  >,
  logger: Logger,
): DatabaseConnection {
  return createDatabase({
    url: config.databaseUrl,
    poolMax: config.dbPoolMax,
    connectionTimeoutMs: config.dbConnectionTimeoutMs,
    idleInTransactionTimeoutMs: config.dbIdleInTransactionTimeoutMs,
    logger,
  });
}

/**
 * Creates the connection pool and the Drizzle client. NUMERIC values keep the
 * driver's default string representation, so they are never parsed as floats
 * (ADR 0002).
 *
 * Without the timeouts (tests and tools), pg waits for a connection and leaves
 * idle transactions open indefinitely; the application always sets both,
 * through createApplicationDatabase.
 * - `connectionTimeoutMs`: the longest wait for a pooled connection, queued or new.
 * - `idleInTransactionTimeoutMs`: `idle_in_transaction_session_timeout` on every
 *   connection. The server ends a session left idle inside a transaction, which
 *   releases its locks.
 */
export function createDatabase(options: {
  url: string;
  poolMax: number;
  logger: Logger;
  connectionTimeoutMs?: number;
  idleInTransactionTimeoutMs?: number;
}): DatabaseConnection {
  const pool = new pg.Pool({
    connectionString: options.url,
    max: options.poolMax,
    ...(options.connectionTimeoutMs === undefined
      ? {}
      : { connectionTimeoutMillis: options.connectionTimeoutMs }),
    ...(options.idleInTransactionTimeoutMs === undefined
      ? {}
      : { idle_in_transaction_session_timeout: options.idleInTransactionTimeoutMs }),
  });
  // An idle client that fails (database restart, network error) makes the pool
  // emit 'error'. Without a listener, that event would crash the process (audit
  // finding PERS-01). The pool discards the failed client by itself. Checked-out
  // clients have their own listener (ConnectionLease).
  pool.on('error', (err) => {
    options.logger.warn({ err }, 'idle database client failed');
  });
  const db = drizzle(pool, { schema });
  return {
    pool,
    db,
    transactions: new TransactionLifecycle(pool, options.logger),
    close: () => pool.end(),
  };
}
