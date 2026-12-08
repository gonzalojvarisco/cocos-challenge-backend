import type { Database } from '../database.js';

/** A Drizzle transaction on the application database. */
export type DbTransaction = Parameters<Parameters<Database['transaction']>[0]>[0];

/**
 * A transaction together with whether it is still open (portfolio plan, T1).
 *
 * Repositories receive a binding, never the general client, and obtain the
 * transaction from it for each query. The runner closes the binding when the
 * transaction ends, so a repository used afterwards fails before running any
 * query, instead of querying through a released connection.
 */
export class TransactionBinding {
  #open = true;

  constructor(private readonly tx: DbTransaction) {}

  /** The transaction, while it is open; afterwards it throws. */
  transaction(): DbTransaction {
    if (!this.#open) {
      throw new Error('transaction binding is closed');
    }
    return this.tx;
  }

  close(): void {
    this.#open = false;
  }
}
