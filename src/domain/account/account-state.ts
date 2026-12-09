import { Fraction } from '../shared/fraction.js';
import { Money } from '../shared/money.js';
import type { OrderSide, OrderStatus } from '../order/order-attributes.js';

/** What the derivation needs from an order of the user's history. */
export interface AccountOrder {
  readonly instrumentId: number;
  readonly side: OrderSide;
  readonly status: OrderStatus;
  /** Shares; for `CASH_IN` and `CASH_OUT`, whole pesos (A6). Positive. */
  readonly size: bigint;
  /** Per share. */
  readonly price: Money;
}

/** The account's position in one instrument. */
export interface InstrumentBalance {
  /** Σ `FILLED` BUY size − Σ `FILLED` SELL size (A6). May be ≤ 0 in historical data. */
  readonly holding: bigint;
  /** Σ size of the `NEW` SELL orders (D3). */
  readonly reservedShares: bigint;
  /** In ARS per share; `null` while the holding is ≤ 0 (D2, D37). */
  readonly averageCost: Fraction | null;
}

export interface AccountState {
  readonly cashBalance: Money;
  /** Σ size × price of the `NEW` BUY orders (D3). */
  readonly reservedCash: Money;
  /** Only the instruments whose holding or reservations an order touched. */
  readonly instruments: ReadonlyMap<number, InstrumentBalance>;
}

const NO_BALANCE: InstrumentBalance = { holding: 0n, reservedShares: 0n, averageCost: null };

/**
 * Folds the user's orders into the account state (A6, D2, D3, D37).
 *
 * The orders must come in chronological order, `datetime ASC, id ASC` (D35):
 * they are applied as given, never re-sorted. Every instrument is treated
 * alike, the cash instrument included (D39). The input is not modified.
 */
export function deriveAccountState(orders: readonly AccountOrder[]): AccountState {
  let cashBalance = Money.fromCents(0n);
  let reservedCash = Money.fromCents(0n);
  const instruments = new Map<number, InstrumentBalance>();
  const balanceOf = (instrumentId: number): InstrumentBalance =>
    instruments.get(instrumentId) ?? NO_BALANCE;

  for (const order of orders) {
    if (order.status === 'FILLED') {
      switch (order.side) {
        case 'CASH_IN':
          cashBalance = cashBalance.add(Money.fromWholeUnits(order.size));
          break;
        case 'CASH_OUT':
          cashBalance = cashBalance.subtract(Money.fromWholeUnits(order.size));
          break;
        case 'BUY':
          cashBalance = cashBalance.subtract(order.price.multiply(order.size));
          instruments.set(order.instrumentId, buy(balanceOf(order.instrumentId), order));
          break;
        case 'SELL':
          cashBalance = cashBalance.add(order.price.multiply(order.size));
          instruments.set(order.instrumentId, sell(balanceOf(order.instrumentId), order));
          break;
      }
    } else if (order.status === 'NEW') {
      if (order.side === 'BUY') {
        reservedCash = reservedCash.add(order.price.multiply(order.size));
      } else if (order.side === 'SELL') {
        const balance = balanceOf(order.instrumentId);
        instruments.set(order.instrumentId, {
          ...balance,
          reservedShares: balance.reservedShares + order.size,
        });
      }
    }
    // REJECTED and CANCELLED orders, and NEW cash movements, change nothing (A6, D3).
  }

  return { cashBalance, reservedCash, instruments };
}

/** Cash balance − reserved cash (D3). Negative only with inconsistent historical data (D31). */
export function availableCash(state: AccountState): Money {
  return state.cashBalance.subtract(state.reservedCash);
}

/**
 * Holding − reserved shares of one instrument (D3): zero for an instrument no
 * order touched. Negative only with inconsistent historical data (D31).
 */
export function availableShares(state: AccountState, instrumentId: number): bigint {
  const balance = state.instruments.get(instrumentId) ?? NO_BALANCE;
  return balance.holding - balance.reservedShares;
}

/**
 * A `FILLED` BUY. While the holding is > 0, the weighted average of D2.
 * A BUY that turns a holding ≤ 0 into > 0 opens a position at its own price;
 * one that leaves it ≤ 0 leaves no average cost (D37).
 */
function buy(balance: InstrumentBalance, order: AccountOrder): InstrumentBalance {
  const holding = balance.holding + order.size;
  const price = order.price.toFraction();
  let averageCost: Fraction | null;
  if (balance.averageCost !== null && balance.holding > 0n) {
    averageCost = balance.averageCost
      .multiply(Fraction.of(balance.holding))
      .add(price.multiply(Fraction.of(order.size)))
      .divide(Fraction.of(holding));
  } else {
    averageCost = holding > 0n ? price : null;
  }
  return { ...balance, holding, averageCost };
}

/** A `FILLED` SELL keeps the average cost, and closes the position once the holding is ≤ 0 (D2, D37). */
function sell(balance: InstrumentBalance, order: AccountOrder): InstrumentBalance {
  const holding = balance.holding - order.size;
  return { ...balance, holding, averageCost: holding > 0n ? balance.averageCost : null };
}
