import type { CancelledOrder } from '../../application/use-cases/cancelled-order.js';
import type { SubmittedOrder } from '../../application/use-cases/submitted-order.js';
import { decimalToJsonNumber, integerToJsonNumber } from './json-number.js';

/** The response body of `POST /users/{userId}/orders` (submit-order spec, section 4). */
export interface SubmittedOrderResponse {
  readonly id: number;
  readonly userId: number;
  readonly instrumentId: number;
  readonly side: string;
  readonly type: string;
  readonly status: string;
  readonly quantity: number;
  readonly price: number;
  readonly datetime: string;
}

/**
 * Maps the result field by field: a new order and a replay produce the same
 * body. Every number passes the JSON number check of ADR 0002, an extra
 * defense that cannot fail within the ranges `assertValidSubmittedOrder`
 * already checked (T12). The price is exact in cents and never rounded; the
 * datetime is ISO 8601 in UTC.
 */
export function presentSubmittedOrder(order: SubmittedOrder): SubmittedOrderResponse {
  return {
    id: integerToJsonNumber(BigInt(order.id)),
    userId: integerToJsonNumber(BigInt(order.userId)),
    instrumentId: integerToJsonNumber(BigInt(order.instrumentId)),
    side: order.side,
    type: order.type,
    status: order.status,
    quantity: integerToJsonNumber(order.size),
    price: decimalToJsonNumber(order.price.cents),
    datetime: order.datetime.toISOString(),
  };
}

/**
 * The response body of `POST /users/{userId}/orders/{orderId}/cancel`
 * (cancel-order spec, section 4). The same field names as the submission
 * response, but a contract of its own: `side` may be a historical `CASH_IN` or
 * `CASH_OUT`, and `status` is always `CANCELLED` (plan, P6).
 */
export interface CancelledOrderResponse {
  readonly id: number;
  readonly userId: number;
  readonly instrumentId: number;
  readonly side: string;
  readonly type: string;
  readonly status: 'CANCELLED';
  readonly quantity: number;
  readonly price: number;
  readonly datetime: string;
}

/**
 * Maps the cancelled order field by field, with the JSON number check of
 * ADR 0002 as an extra defense that cannot fail within the ranges
 * `assertValidCancelledOrder` already checked before the commit (P5). The
 * price is exact in cents and never rounded; `datetime` is the creation time,
 * in ISO 8601 UTC.
 */
export function presentCancelledOrder(order: CancelledOrder): CancelledOrderResponse {
  return {
    id: integerToJsonNumber(BigInt(order.id)),
    userId: integerToJsonNumber(BigInt(order.userId)),
    instrumentId: integerToJsonNumber(BigInt(order.instrumentId)),
    side: order.side,
    type: order.type,
    status: order.status,
    quantity: integerToJsonNumber(order.size),
    price: decimalToJsonNumber(order.price.cents),
    datetime: order.datetime.toISOString(),
  };
}
