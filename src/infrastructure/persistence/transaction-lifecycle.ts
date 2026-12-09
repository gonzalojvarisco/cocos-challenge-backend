import { drizzle } from 'drizzle-orm/node-postgres';
import type pg from 'pg';
import type { Logger } from 'pino';
import { TemporarilyUnavailableError } from '../../application/errors/application-errors.js';
import { TransactionBinding } from './repositories/transaction-binding.js';
import * as schema from './schema.js';

/*
 * The explicit transaction lifecycle of ADR 0005 §6 (order-submission plan,
 * T2, T4 and section 5). Drizzle's `transaction()` is not used: it loses the
 * original error when ROLLBACK fails, checks neither the COMMIT tag nor the
 * transaction status, and always returns the connection to the pool.
 *
 * Lifecycle SQL is static text sent through the client; data is read only
 * through Drizzle, on the same connection (PERS-03).
 */

/** The only statements that open a transaction: static text, never built from input. */
export const BEGIN_READ_COMMITTED = 'BEGIN ISOLATION LEVEL READ COMMITTED';
export const BEGIN_READ_ONLY_SNAPSHOT = 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY';
export type BeginStatement = typeof BEGIN_READ_COMMITTED | typeof BEGIN_READ_ONLY_SNAPSHOT;

// Infrastructure errors. The error handler does not know them, so each one is a
// generic 500; the original error, when there is one, is kept as `cause`.

/** The connection was not in the expected transaction state. */
export class TransactionStateError extends Error {
  constructor(options?: ErrorOptions) {
    super('Unexpected transaction state', options);
    this.name = 'TransactionStateError';
  }
}

/** The connection failed before COMMIT was sent: nothing was committed. */
export class ConnectionLostError extends Error {
  constructor(options?: ErrorOptions) {
    super('The connection was lost before the commit', options);
    this.name = 'ConnectionLostError';
  }
}

/** The rollback after a failure could not be confirmed; `cause` is that failure. */
export class RollbackFailedError extends Error {
  constructor(options?: ErrorOptions) {
    super('The transaction rollback could not be confirmed', options);
    this.name = 'RollbackFailedError';
  }
}

/** COMMIT failed or gave no confirmation: the transaction may or may not be committed. */
export class CommitOutcomeUnknownError extends Error {
  constructor(options?: ErrorOptions) {
    super('The outcome of the commit is unknown', options);
    this.name = 'CommitOutcomeUnknownError';
  }
}

/**
 * COMMIT answered ROLLBACK: the transaction had been aborted by an error that
 * the work swallowed. Nothing was committed, but the work's result is invalid.
 */
export class CommitRolledBackError extends Error {
  constructor() {
    super('COMMIT answered ROLLBACK: the transaction had been aborted');
    this.name = 'CommitRolledBackError';
  }
}

/**
 * A pooled connection from its acquisition until its release.
 *
 * - Its `'error'` listener is attached as soon as `pool.connect()` resolves.
 *   pg-pool removes its own listener on checkout, and pg emits `'error'` on an
 *   unexpected disconnection: without a listener the process would crash.
 * - It is released exactly once. The connection returns to the pool only if it
 *   is healthy, idle (`'I'`) and the caller verified the transaction's outcome;
 *   otherwise it is discarded.
 */
export class ConnectionLease {
  #failure: Error | undefined;
  #released = false;

  readonly #onError = (error: Error): void => {
    if (this.#failure !== undefined) return; // pg may report one disconnection twice
    this.#failure = error;
    this.logger.warn({ err: error }, 'database connection failed during a transaction');
  };

  private constructor(
    readonly client: pg.PoolClient,
    private readonly logger: Logger,
  ) {
    client.on('error', this.#onError);
  }

  /** Any failure of `pool.connect()` is a 503: the attempt has no transaction yet (T4). */
  static async acquire(pool: pg.Pool, logger: Logger): Promise<ConnectionLease> {
    let client: pg.PoolClient;
    try {
      client = await pool.connect();
    } catch (error) {
      throw new TemporarilyUnavailableError(
        'temporarily-unavailable',
        'The service is temporarily unavailable',
        { cause: error },
      );
    }
    // No await between the resolution and the listener: no window without one.
    return new ConnectionLease(client, logger);
  }

  /** Whether the connection reported an error: it is unusable from then on. */
  get broken(): boolean {
    return this.#failure !== undefined;
  }

  get failure(): Error | undefined {
    return this.#failure;
  }

  /**
   * Returns the connection to the pool when `verified` and it is healthy and
   * idle; otherwise discards it. Only the first call has an effect.
   */
  release(verified: boolean): void {
    if (this.#released) return;
    this.#released = true;
    const reusable =
      verified && this.#failure === undefined && this.client.getTransactionStatus() === 'I';
    // Our listener goes first; pg-pool restores its own inside release().
    this.client.removeListener('error', this.#onError);
    this.client.release(
      reusable ? undefined : (this.#failure ?? new Error('connection discarded')),
    );
  }
}

/**
 * Runs units of work in transactions on pooled connections, with every phase
 * and outcome known (ADR 0005 §6):
 *
 * | Phase    | Failure                                   | Result                          |
 * |----------|-------------------------------------------|---------------------------------|
 * | acquire  | any                                       | TemporarilyUnavailableError 503 |
 * | precheck | status not idle                           | TransactionStateError           |
 * | begin    | any                                       | the original error              |
 * | work     | any, rollback confirmed                   | the original error, unchanged   |
 * | work     | any, transaction no longer open           | RollbackFailedError             |
 * | work     | any, rollback not confirmed               | RollbackFailedError             |
 * | commit   | connection lost before COMMIT             | ConnectionLostError             |
 * | commit   | COMMIT failed or unconfirmed              | CommitOutcomeUnknownError       |
 * | commit   | COMMIT answered ROLLBACK                  | CommitRolledBackError           |
 *
 * Only acquisition is mapped to 503 here; the per-user runner adds the lock
 * timeout and deadlock cases after a confirmed rollback (plan, unit 4). The
 * connection is reused only after a verified commit or a confirmed rollback.
 */
export class TransactionLifecycle {
  constructor(
    private readonly pool: pg.Pool,
    private readonly logger: Logger,
  ) {}

  async run<T>(
    begin: BeginStatement,
    work: (binding: TransactionBinding) => Promise<T>,
  ): Promise<T> {
    const lease = await ConnectionLease.acquire(this.pool, this.logger);
    let verified = false;
    try {
      if (lease.client.getTransactionStatus() !== 'I') {
        throw new TransactionStateError();
      }
      // A failed BEGIN leaves the status unknown: pg reports a query error
      // before the server's ReadyForQuery, so the connection is discarded.
      await lease.client.query(begin);
      if (lease.client.getTransactionStatus() !== 'T') {
        throw new TransactionStateError();
      }

      const binding = new TransactionBinding(drizzle({ client: lease.client, schema }));
      let result: T;
      try {
        result = await work(binding);
      } catch (error) {
        binding.close();
        await this.rollback(lease, error);
        verified = true;
        throw error;
      }
      binding.close();
      await commit(lease);
      verified = true;
      return result;
    } finally {
      lease.release(verified);
    }
  }

  /**
   * Rolls back after `original` and confirms it: a transaction still open
   * (`'T'`) or aborted (`'E'`) before it, then no error, the tag `ROLLBACK`, an
   * idle status and a healthy connection. Otherwise it throws
   * RollbackFailedError with `original` as its cause; the rollback's own error
   * is logged separately.
   */
  private async rollback(lease: ConnectionLease, original: unknown): Promise<void> {
    if (lease.broken) {
      // Nothing to send: the listener already logged the connection's error.
      throw new RollbackFailedError({ cause: original });
    }
    // After a failed statement pg may still report the status before it (its
    // error arrives before the server's ReadyForQuery): that is 'T' or 'E',
    // both accepted. Any other status means the work ended the transaction
    // itself: a ROLLBACK now would answer ROLLBACK and undo nothing.
    const status = lease.client.getTransactionStatus();
    if (status !== 'T' && status !== 'E') {
      this.logger.error('transaction rollback not confirmed');
      throw new RollbackFailedError({ cause: original });
    }
    let result: pg.QueryResult;
    try {
      result = await lease.client.query('ROLLBACK');
    } catch (rollbackError) {
      this.logger.error({ err: rollbackError }, 'transaction rollback failed');
      throw new RollbackFailedError({ cause: original });
    }
    if (
      result.command !== 'ROLLBACK' ||
      lease.client.getTransactionStatus() !== 'I' ||
      lease.broken
    ) {
      this.logger.error('transaction rollback not confirmed');
      throw new RollbackFailedError({ cause: original });
    }
  }
}

/**
 * Commits and verifies it: the tag `COMMIT` and an idle status. No rollback is
 * attempted in this phase, and no failure in it is ever a 503 (D45).
 */
async function commit(lease: ConnectionLease): Promise<void> {
  if (lease.broken) {
    throw new ConnectionLostError({ cause: lease.failure });
  }
  if (lease.client.getTransactionStatus() === 'I') {
    // The work ended the transaction itself: its effects are not ours to confirm.
    throw new TransactionStateError();
  }
  let result: pg.QueryResult;
  try {
    result = await lease.client.query('COMMIT');
  } catch (error) {
    throw new CommitOutcomeUnknownError({ cause: error });
  }
  if (result.command === 'ROLLBACK') {
    throw new CommitRolledBackError();
  }
  if (result.command !== 'COMMIT' || lease.client.getTransactionStatus() !== 'I') {
    throw new CommitOutcomeUnknownError();
  }
}
