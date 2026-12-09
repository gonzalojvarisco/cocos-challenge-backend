import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type * as schema from '../schema.js';

/**
 * The Drizzle client of one transaction: bound to the connection that the
 * transaction lifecycle acquired and on which it issued `BEGIN` (ADR 0005 §6).
 */
export type DbTransaction = NodePgDatabase<typeof schema>;

/**
 * A transaction together with whether it is still open (portfolio plan, T1).
 *
 * Repositories receive a binding, never the general client, and obtain the
 * transaction from it for each query. The lifecycle closes the binding before
 * `COMMIT` or `ROLLBACK`, so a repository used afterwards fails before running
 * any query, instead of querying through a released connection.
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
