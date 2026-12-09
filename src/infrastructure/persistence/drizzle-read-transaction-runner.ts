import type {
  ReadRepositories,
  ReadTransactionRunner,
} from '../../application/ports/read-transaction-runner.js';
import { DrizzleInstrumentRepository } from './repositories/drizzle-instrument-repository.js';
import { DrizzleMarketDataRepository } from './repositories/drizzle-market-data-repository.js';
import { DrizzleOrderRepository } from './repositories/drizzle-order-repository.js';
import { DrizzleUserRepository } from './repositories/drizzle-user-repository.js';
import type { TransactionBinding } from './repositories/transaction-binding.js';
import { BEGIN_READ_ONLY_SNAPSHOT, type TransactionLifecycle } from './transaction-lifecycle.js';

/**
 * Portfolio reads in one `REPEATABLE READ READ ONLY` transaction, with no user
 * lock (ADR 0005 §4). The repositories exist only inside it (portfolio plan, T1).
 */
export class DrizzleReadTransactionRunner implements ReadTransactionRunner {
  constructor(private readonly transactions: TransactionLifecycle) {}

  runReadOnly<T>(work: (repositories: ReadRepositories) => Promise<T>): Promise<T> {
    return runInReadOnlySnapshot(this.transactions, (binding) =>
      work({
        users: new DrizzleUserRepository(binding),
        orders: new DrizzleOrderRepository(binding),
        instruments: new DrizzleInstrumentRepository(binding),
        marketData: new DrizzleMarketDataRepository(binding),
      }),
    );
  }
}

/**
 * Runs `work` in a `REPEATABLE READ READ ONLY` transaction, through the
 * explicit lifecycle (ADR 0005 §6). PostgreSQL takes the snapshot at the first
 * query. The binding is closed before the transaction ends, whether `work`
 * succeeds or fails. A failure of `work` is rethrown unchanged once the
 * rollback is confirmed; waiting too long for a connection is a 503.
 */
export function runInReadOnlySnapshot<T>(
  transactions: TransactionLifecycle,
  work: (binding: TransactionBinding) => Promise<T>,
): Promise<T> {
  return transactions.run(BEGIN_READ_ONLY_SNAPSHOT, work);
}
