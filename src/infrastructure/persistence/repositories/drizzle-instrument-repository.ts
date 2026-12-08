import { asc, inArray } from 'drizzle-orm';
import type { InstrumentRepository } from '../../../application/ports/instrument-repository.js';
import type { Instrument } from '../../../domain/instrument/instrument.js';
import { instruments } from '../schema.js';
import type { TransactionBinding } from './transaction-binding.js';

export class DrizzleInstrumentRepository implements InstrumentRepository {
  constructor(private readonly binding: TransactionBinding) {}

  /**
   * One query for all the ids. The binding is checked first, so a closed
   * binding fails even for an empty list; an open one returns no rows for an
   * empty list without any query.
   */
  async findByIds(ids: readonly number[]): Promise<readonly Instrument[]> {
    const tx = this.binding.transaction();
    if (ids.length === 0) return [];
    return tx
      .select({
        id: instruments.id,
        ticker: instruments.ticker,
        name: instruments.name,
        type: instruments.type,
      })
      .from(instruments)
      .where(inArray(instruments.id, [...ids]))
      .orderBy(asc(instruments.id));
  }
}
