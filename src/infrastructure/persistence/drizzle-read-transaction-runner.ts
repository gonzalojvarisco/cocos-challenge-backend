import type {
  ReadRepositories,
  ReadTransactionRunner,
} from '../../application/ports/read-transaction-runner.js';
import type { Database } from './database.js';
import { DrizzleInstrumentRepository } from './repositories/drizzle-instrument-repository.js';
import { DrizzleMarketDataRepository } from './repositories/drizzle-market-data-repository.js';
import { DrizzleOrderRepository } from './repositories/drizzle-order-repository.js';
import { DrizzleUserRepository } from './repositories/drizzle-user-repository.js';
import { TransactionBinding } from './repositories/transaction-binding.js';

/**
 * Portfolio reads in one `REPEATABLE READ READ ONLY` transaction, with no user
 * lock (ADR 0005 §4). The repositories exist only inside it (portfolio plan, T1).
 */
export class DrizzleReadTransactionRunner implements ReadTransactionRunner {
  constructor(private readonly db: Database) {}

  runReadOnly<T>(work: (repositories: ReadRepositories) => Promise<T>): Promise<T> {
    return runInReadOnlySnapshot(this.db, (binding) =>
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
 * Runs `work` in a `REPEATABLE READ READ ONLY` transaction. PostgreSQL takes
 * the snapshot at the first query. The binding is closed before the
 * transaction ends, whether `work` succeeds or fails; any failure rolls the
 * transaction back and is rethrown unchanged, and the connection returns to
 * the pool.
 */
export function runInReadOnlySnapshot<T>(
  db: Database,
  work: (binding: TransactionBinding) => Promise<T>,
): Promise<T> {
  return db.transaction(
    async (tx) => {
      const binding = new TransactionBinding(tx);
      try {
        return await work(binding);
      } finally {
        binding.close();
      }
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' },
  );
}
