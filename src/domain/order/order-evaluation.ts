import { availableCash, availableShares, type AccountState } from '../account/account-state.js';
import { DomainError } from '../shared/domain-error.js';
import type { Money } from '../shared/money.js';
import type { OrderStatus, OrderType, TradeSide } from './order-attributes.js';

/** The largest order size: the maximum of the `INTEGER` column (D42, DB9). */
export const MAX_ORDER_SIZE = 2147483647n;

/** The largest price, 99 999 999.99, in cents: the maximum of `NUMERIC(10, 2)` (D42, DB8). */
export const MAX_PRICE_CENTS = 9999999999n;

/** The status a new order is created with (INV-O4). */
export type EvaluatedStatus = Extract<OrderStatus, 'NEW' | 'FILLED' | 'REJECTED'>;

/** An order about to be created, with its quantity already known. */
export interface OrderToEvaluate {
  readonly side: TradeSide;
  readonly type: OrderType;
  readonly instrumentId: number;
  /** Shares; at least 1. */
  readonly size: bigint;
  /** The execution price per share (D7): the latest close for MARKET, the limit for LIMIT. Positive. */
  readonly price: Money;
}

/** Whether a quantity computed from an amount can be an order (D9, D42). */
export type ComputedQuantityCheck = 'valid' | 'zero' | 'above-maximum';

/**
 * The whole number of shares an amount buys or sells at the execution price:
 * floor(amount / price), for BUY and SELL alike (D7, D44, INV-N2). Both are
 * cents, so the quotient is exact, and `bigint` division of positive values
 * is the floor. The remainder is unused. This is the only truncation (D42).
 */
export function quantityFromAmount(amount: Money, price: Money): bigint {
  if (!amount.isPositive() || !price.isPositive()) {
    throw new DomainError('amount and price must be positive');
  }
  return amount.cents / price.cents;
}

/**
 * Classifies a quantity computed by `quantityFromAmount`: 0 shares and more
 * than `MAX_ORDER_SIZE` are invalid requests, each with its own outcome
 * (D9, D42). A negative quantity cannot be computed, so it throws.
 */
export function checkComputedQuantity(quantity: bigint): ComputedQuantityCheck {
  if (quantity < 0n) {
    throw new DomainError('a computed quantity cannot be negative');
  }
  if (quantity === 0n) {
    return 'zero';
  }
  return quantity > MAX_ORDER_SIZE ? 'above-maximum' : 'valid';
}

/**
 * The status of a new order, given the account state derived from the user's
 * history (D3, D8, D19, D30, INV-O4).
 *
 * - A BUY reduces the available cash by its cost, size × price; a SELL reduces
 *   the available shares of its instrument by its size. That holds for MARKET,
 *   which executes, and for LIMIT, which reserves (D3).
 * - The order is `REJECTED` if that balance would end below zero. Ending
 *   exactly at zero is enough (INV-N3). The comparison is exact: the cost is a
 *   `bigint` of cents, whatever its size.
 * - Only the reduced balance is checked: an inconsistency elsewhere in the
 *   historical data neither blocks nor allows the order (D29, D30).
 * - Otherwise MARKET is `FILLED` and LIMIT is `NEW`; a LIMIT order never
 *   executes by itself (INV-M4).
 *
 * The size and price must be positive: an internal defense, since the request
 * validation guarantees it.
 */
export function evaluateOrder(order: OrderToEvaluate, state: AccountState): EvaluatedStatus {
  if (order.size < 1n || !order.price.isPositive()) {
    throw new DomainError('an order needs a positive size and price');
  }
  const covered =
    order.side === 'BUY'
      ? !availableCash(state).subtract(order.price.multiply(order.size)).isNegative()
      : availableShares(state, order.instrumentId) - order.size >= 0n;
  if (!covered) {
    return 'REJECTED';
  }
  return order.type === 'MARKET' ? 'FILLED' : 'NEW';
}

/**
 * An internal defense before the insert: the size and price fit their columns
 * exactly, so PostgreSQL neither rejects nor rounds them (T12, D42). The
 * request validation and `checkComputedQuantity` already guarantee it, so a
 * failure is a defect, never a client error. Messages never echo values.
 */
export function assertStorableOrder(size: bigint, price: Money): void {
  if (size < 1n || size > MAX_ORDER_SIZE) {
    throw new DomainError('order size is outside the storable range');
  }
  if (price.cents < 1n || price.cents > MAX_PRICE_CENTS) {
    throw new DomainError('order price is outside the storable range');
  }
}
