import type { InstrumentRepository } from './instrument-repository.js';
import type { MarketDataRepository } from './market-data-repository.js';
import type { OrderRepository } from './order-repository.js';
import type { UserRepository } from './user-repository.js';

/** The repositories a read needs, all bound to the same snapshot. */
export interface ReadRepositories {
  readonly users: UserRepository;
  readonly orders: OrderRepository;
  readonly instruments: InstrumentRepository;
  readonly marketData: MarketDataRepository;
}

/**
 * Runs a read in one consistent snapshot, with no user lock (ADR 0005 §4).
 *
 * `work` receives repositories bound to that snapshot. They are usable only
 * until `work` settles: afterwards, any call fails. Every query of a read
 * must go through them.
 */
export interface ReadTransactionRunner {
  runReadOnly<T>(work: (repositories: ReadRepositories) => Promise<T>): Promise<T>;
}
