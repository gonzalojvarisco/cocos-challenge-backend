import type { Money } from '../shared/money.js';

/**
 * The price of an instrument, given the `close` of its most recent
 * `marketdata` row (A1). A NULL, zero or negative close means there is no
 * price; older rows are never used instead (D33, D38).
 */
export function latestPrice(close: Money | null): Money | null {
  return close !== null && close.isPositive() ? close : null;
}
