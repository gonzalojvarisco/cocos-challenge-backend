import { availableCash, type AccountState } from '../account/account-state.js';
import { detectFinancialInconsistency } from '../account/financial-consistency.js';
import { isCashInstrument, type Instrument } from '../instrument/instrument.js';
import { latestPrice } from '../instrument/latest-price.js';
import { DomainError } from '../shared/domain-error.js';
import { Fraction } from '../shared/fraction.js';
import type { Money } from '../shared/money.js';

export interface Position {
  readonly instrumentId: number;
  readonly ticker: string | null;
  readonly name: string | null;
  /** The holding, > 0. */
  readonly quantity: bigint;
  /** quantity × latest price; `null` without a latest price (D6). */
  readonly marketValue: Money | null;
  /** Exact, in percentage points (20 means 20%); `null` without a latest price (D1, D6). */
  readonly totalReturnPercent: Fraction | null;
}

export interface Portfolio {
  readonly cashBalance: Money;
  readonly reservedCash: Money;
  readonly availableCash: Money;
  /** Cash balance + Σ the market values that exist; reservations not subtracted (D4). */
  readonly totalValue: Money;
  /** By `instrumentId` ascending (Q10). */
  readonly positions: readonly Position[];
  readonly partialValuation: boolean;
  readonly financialInconsistency: boolean;
}

const HUNDRED = Fraction.of(100n);

/**
 * Values the account (D1, D4–D6, D38, D39, INV-P5, INV-P6).
 *
 * A position is listed for each instrument with holding > 0 that is not the
 * cash instrument. `instruments` must contain those instruments. `closes` must
 * hold an explicit entry for each of them: the `close` of its most recent
 * `marketdata` row, or `null` when it has none. A missing entry means the price
 * was never looked up, so it throws instead of reporting the position as
 * unpriced. The cash instrument and holdings ≤ 0 need no entry. Nothing is
 * rounded: rounding belongs to the presenter (ADR 0002).
 */
export function valuePortfolio(
  state: AccountState,
  instruments: readonly Instrument[],
  closes: ReadonlyMap<number, Money | null>,
): Portfolio {
  const instrumentsById = new Map(instruments.map((instrument) => [instrument.id, instrument]));
  const positions: Position[] = [];

  for (const [instrumentId, balance] of state.instruments) {
    if (balance.holding <= 0n) continue;
    const instrument = instrumentsById.get(instrumentId);
    if (instrument === undefined) {
      throw new DomainError('held instrument is missing');
    }
    if (isCashInstrument(instrument)) continue;
    if (balance.averageCost === null) {
      throw new DomainError('listed position has no average cost');
    }

    if (!closes.has(instrumentId)) {
      throw new DomainError('listed position has no price lookup');
    }
    // NULL, zero and negative closes mean no price (D33, D38).
    const price = latestPrice(closes.get(instrumentId) ?? null);
    const marketValue = price === null ? null : price.multiply(balance.holding);
    positions.push({
      instrumentId,
      ticker: instrument.ticker,
      name: instrument.name,
      quantity: balance.holding,
      marketValue,
      totalReturnPercent:
        marketValue === null
          ? null
          : totalReturn(marketValue, balance.averageCost.multiply(Fraction.of(balance.holding))),
    });
  }
  positions.sort((a, b) => a.instrumentId - b.instrumentId);

  let totalValue = state.cashBalance;
  for (const position of positions) {
    if (position.marketValue !== null) totalValue = totalValue.add(position.marketValue);
  }

  return {
    cashBalance: state.cashBalance,
    reservedCash: state.reservedCash,
    availableCash: availableCash(state),
    totalValue,
    positions,
    partialValuation: positions.some((position) => position.marketValue === null),
    financialInconsistency: detectFinancialInconsistency(state),
  };
}

/** (market value − cost basis) / cost basis × 100, in ARS; the cost basis is > 0 (D37). */
function totalReturn(marketValue: Money, costBasis: Fraction): Fraction {
  return marketValue.toFraction().subtract(costBasis).divide(costBasis).multiply(HUNDRED);
}
