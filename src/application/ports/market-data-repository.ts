import type { Money } from '../../domain/shared/money.js';

/** Read access to market data. */
export interface MarketDataRepository {
  /**
   * The `close` of each instrument's most recent `marketdata` row by date, as
   * stored: possibly `null`, zero or negative (A1). The domain decides whether
   * it is a price (D38). Instruments without rows are absent. All in one
   * query; none for an empty list.
   */
  findLatestCloses(ids: readonly number[]): Promise<ReadonlyMap<number, Money | null>>;
}
