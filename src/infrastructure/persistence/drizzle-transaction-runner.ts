import { DrizzleQueryError, eq, sql } from 'drizzle-orm';
import pg from 'pg';
import {
  NotFoundError,
  TemporarilyUnavailableError,
} from '../../application/errors/application-errors.js';
import type {
  TransactionalRepositories,
  TransactionRunner,
} from '../../application/ports/transaction-runner.js';
import { DrizzleInstrumentRepository } from './repositories/drizzle-instrument-repository.js';
import { DrizzleMarketDataRepository } from './repositories/drizzle-market-data-repository.js';
import { DrizzleOrderRepository } from './repositories/drizzle-order-repository.js';
import { DrizzleOrderSubmissionRepository } from './repositories/drizzle-order-submission-repository.js';
import type { TransactionBinding } from './repositories/transaction-binding.js';
import { users } from './schema.js';
import { BEGIN_READ_COMMITTED, type TransactionLifecycle } from './transaction-lifecycle.js';

/** Lock timeout and deadlock: the only SQLSTATEs answered as retryable (T4). */
const LOCK_CONFLICTS: ReadonlySet<string> = new Set(['55P03', '40P01']);

/**
 * Financial operations of one user: `READ COMMITTED`, the lock timeout, then
 * the user's row lock, then `work`, through the explicit lifecycle (ADR 0005
 * §5 and §6; order-submission plan, T1, T3 and T4).
 *
 * | Phase                  | Failure                       | Result                                 |
 * |------------------------|-------------------------------|----------------------------------------|
 * | configure, lock, work  | 55P03 or 40P01 of a statement | TemporarilyUnavailableError, if the    |
 * |                        |                               | rollback is confirmed (503)            |
 * | lock                   | no user row                   | NotFoundError('user-not-found'), if    |
 * |                        |                               | the rollback is confirmed (404)        |
 * | work                   | an ApplicationError           | unchanged, if the rollback is confirmed|
 * | any                    | rollback not confirmed        | RollbackFailedError (500)              |
 * | commit                 | any, whatever its SQLSTATE    | the lifecycle's commit errors (500)    |
 *
 * The lock conflicts are recognized inside the transaction, where the phase is
 * known; the lifecycle rethrows the result only after a confirmed rollback, so
 * commit-phase and rollback failures never become a 503. There are no retries.
 */
export class DrizzleTransactionRunner implements TransactionRunner {
  readonly #lockTimeout: string;

  constructor(
    private readonly transactions: TransactionLifecycle,
    lockTimeoutMs: number,
  ) {
    // lock_timeout takes milliseconds; the value travels as a bind parameter.
    this.#lockTimeout = String(lockTimeoutMs);
  }

  runForUser<T>(
    userId: number,
    work: (repositories: TransactionalRepositories) => Promise<T>,
  ): Promise<T> {
    return this.transactions.run(BEGIN_READ_COMMITTED, async (binding) => {
      try {
        await this.lockUser(binding, userId);
        return await work({
          instruments: new DrizzleInstrumentRepository(binding),
          marketData: new DrizzleMarketDataRepository(binding),
          orders: new DrizzleOrderRepository(binding),
          submissions: new DrizzleOrderSubmissionRepository(binding),
        });
      } catch (error) {
        throw asLockConflict(error) ?? error;
      }
    });
  }

  /**
   * Sets the lock timeout, local to the transaction and before any lock
   * (PERS-04), then locks the user's row. A missing row is a 404.
   */
  private async lockUser(binding: TransactionBinding, userId: number): Promise<void> {
    const tx = binding.transaction();
    await tx.execute(sql`SELECT set_config('lock_timeout', ${this.#lockTimeout}, true)`);
    const locked = await tx
      .select({ id: users.id })
      .from(users)
      .where(eq(users.id, userId))
      .for('update');
    if (locked.length === 0) {
      throw new NotFoundError('user-not-found', 'User not found');
    }
  }
}

/**
 * The retryable error for a lock timeout or deadlock raised by a statement of
 * the transaction, or `undefined`. Only the two shapes a statement fails with
 * are recognized: pg's DatabaseError, or Drizzle's DrizzleQueryError directly
 * around it. Deeper causes are never searched, so neither application errors
 * nor the lifecycle's errors are reclassified, whatever their causes hold.
 */
export function asLockConflict(error: unknown): TemporarilyUnavailableError | undefined {
  const statementError = error instanceof DrizzleQueryError ? error.cause : error;
  if (
    !(statementError instanceof pg.DatabaseError) ||
    statementError.code === undefined ||
    !LOCK_CONFLICTS.has(statementError.code)
  ) {
    return undefined;
  }
  return new TemporarilyUnavailableError(
    'temporarily-unavailable',
    'The service is temporarily unavailable',
    { cause: error },
  );
}
