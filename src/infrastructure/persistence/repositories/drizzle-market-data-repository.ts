import { asc, desc, inArray } from 'drizzle-orm';
import type { MarketDataRepository } from '../../../application/ports/market-data-repository.js';
import { Money } from '../../../domain/shared/money.js';
import { marketData } from '../schema.js';
import type { TransactionBinding } from './transaction-binding.js';

export class DrizzleMarketDataRepository implements MarketDataRepository {
  constructor(private readonly binding: TransactionBinding) {}

  /**
   * `DISTINCT ON (instrumentid)` keeps each instrument's most recent row by
   * date, which `UNIQUE (instrumentid, date)` makes unambiguous (A1, ADR 0006).
   * The query never filters on `close`: a NULL, zero or negative close of the
   * latest row is returned as stored, and older rows are never used (D33, D38).
   * The binding is checked first, so a closed binding fails even for an empty
   * list; an open one returns an empty map for an empty list without any query.
   */
  async findLatestCloses(ids: readonly number[]): Promise<ReadonlyMap<number, Money | null>> {
    const tx = this.binding.transaction();
    if (ids.length === 0) return new Map();
    const rows = await tx
      .selectDistinctOn([marketData.instrumentId], {
        instrumentId: marketData.instrumentId,
        close: marketData.close,
      })
      .from(marketData)
      .where(inArray(marketData.instrumentId, [...ids]))
      .orderBy(asc(marketData.instrumentId), desc(marketData.date));
    return new Map(
      rows.map((row) => [row.instrumentId, row.close === null ? null : Money.parse(row.close)]),
    );
  }
}
