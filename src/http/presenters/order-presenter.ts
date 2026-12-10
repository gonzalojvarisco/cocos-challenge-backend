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
