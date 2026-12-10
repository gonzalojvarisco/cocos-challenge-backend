import type { OrderSide, OrderType } from '../../domain/order/order-attributes.js';
import { MAX_ORDER_SIZE, MAX_PRICE_CENTS } from '../../domain/order/order-evaluation.js';
import type { StoredOrder } from '../ports/order-cancellation-repository.js';

/** The result of a cancellation: the order as updated, always `CANCELLED`. */
export type CancelledOrder = StoredOrder & { readonly status: 'CANCELLED' };

/**
 * A cancellation result that breaks an invariant or that a response cannot
 * represent: a defect or corrupt data, never a client error. It aborts the
 * transaction, so the attempt answers `500` with nothing committed
 * (cancel-order plan, P4 and P5). The message never contains a value.
 */
export class InvalidCancelledOrderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidCancelledOrderError';
  }
}

/** The largest value of an `INTEGER` column: ids are never larger. */
const MAX_ID = 2147483647;

const SIDES: readonly string[] = [
  'BUY',
  'SELL',
  'CASH_IN',
  'CASH_OUT',
] satisfies readonly OrderSide[];
const TYPES: readonly string[] = ['MARKET', 'LIMIT'] satisfies readonly OrderType[];

/**
 * Checks a cancellation result before the `COMMIT` (P5), against the request
 * and against the order read under the same lock:
 *
 * - **invariants:** the status is `CANCELLED`; it is the requested order of the
 *   requested user; every other attribute is the one read (INV-O6, D20);
 * - **known values:** the side and the type;
 * - **representability:** ids and the size in [1, 2^31 − 1] and price cents in
 *   [1, 9 999 999 999], so every number is an exact JSON number (ADR 0002),
 *   and a valid date, so it has an ISO 8601 form.
 *
 * The ranges are the domains of the columns, so every valid stored order
 * passes, historical ones included. Runtime checks, because the result comes
 * from stored data. Returns the result typed as `CANCELLED`.
 */
export function assertValidCancelledOrder(
  updated: StoredOrder,
  read: StoredOrder,
  request: { readonly userId: number; readonly orderId: number },
): CancelledOrder {
  if (updated.status !== 'CANCELLED') {
    throw new InvalidCancelledOrderError('cancelled order status is not CANCELLED');
  }
  if (!isId(updated.id) || !isId(updated.userId) || !isId(updated.instrumentId)) {
    throw new InvalidCancelledOrderError('cancelled order id is out of range');
  }
  if (updated.id !== request.orderId || updated.userId !== request.userId) {
    throw new InvalidCancelledOrderError('cancelled order is not the requested order');
  }
  if (!SIDES.includes(updated.side) || !TYPES.includes(updated.type)) {
    throw new InvalidCancelledOrderError('cancelled order side or type is invalid');
  }
  if (updated.size < 1n || updated.size > MAX_ORDER_SIZE) {
    throw new InvalidCancelledOrderError('cancelled order size is out of range');
  }
  if (updated.price.cents < 1n || updated.price.cents > MAX_PRICE_CENTS) {
    throw new InvalidCancelledOrderError('cancelled order price is out of range');
  }
  if (!(updated.datetime instanceof Date) || Number.isNaN(updated.datetime.getTime())) {
    throw new InvalidCancelledOrderError('cancelled order datetime is invalid');
  }
  if (!sameAttributes(updated, read)) {
    throw new InvalidCancelledOrderError('cancelled order differs from the order read');
  }
  return {
    id: updated.id,
    userId: updated.userId,
    instrumentId: updated.instrumentId,
    side: updated.side,
    type: updated.type,
    status: 'CANCELLED',
    size: updated.size,
    price: updated.price,
    datetime: updated.datetime,
  };
}

/** Every attribute but the status, compared by value. */
function sameAttributes(updated: StoredOrder, read: StoredOrder): boolean {
  return (
    updated.id === read.id &&
    updated.userId === read.userId &&
    updated.instrumentId === read.instrumentId &&
    updated.side === read.side &&
    updated.type === read.type &&
    updated.size === read.size &&
    updated.price.cents === read.price.cents &&
    updated.datetime.getTime() === read.datetime.getTime()
  );
}

function isId(value: number): boolean {
  return Number.isInteger(value) && value >= 1 && value <= MAX_ID;
}
