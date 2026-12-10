import type { InstrumentRepository } from './instrument-repository.js';
import type { MarketDataRepository } from './market-data-repository.js';
import type { OrderCancellationRepository } from './order-cancellation-repository.js';
import type { OrderRepository } from './order-repository.js';
import type { OrderSubmissionRepository } from './order-submission-repository.js';
import type { OrderWriter } from './order-writer.js';

/** The repositories of a financial operation, all bound to its transaction. */
export interface TransactionalRepositories {
  readonly instruments: InstrumentRepository;
  readonly marketData: MarketDataRepository;
  readonly orders: OrderRepository & OrderWriter & OrderCancellationRepository;
  readonly submissions: OrderSubmissionRepository;
}

/**
 * Runs a financial operation of one user in one transaction, holding that
 * user's lock (ADR 0005; order-submission plan, T1).
 *
 * - The user is locked before `work` runs, so operations of the same user never
 *   overlap; those of different users do not wait for each other's lock.
 * - An unknown user rejects with `NotFoundError('user-not-found')`, and `work`
 *   never runs.
 * - A lock timeout or a deadlock rejects with `TemporarilyUnavailableError`
 *   only when the rollback is confirmed: nothing of the attempt persisted.
 * - The repositories are usable only until `work` settles: afterwards, any
 *   call fails. Every query of the operation must go through them.
 */
export interface TransactionRunner {
  runForUser<T>(
    userId: number,
    work: (repositories: TransactionalRepositories) => Promise<T>,
  ): Promise<T>;
}
