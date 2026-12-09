import { DomainError } from '../shared/domain-error.js';

const ORDER_SIDES = ['BUY', 'SELL', 'CASH_IN', 'CASH_OUT'] as const;
const ORDER_STATUSES = ['NEW', 'FILLED', 'REJECTED', 'CANCELLED'] as const;
const ORDER_TYPES = ['MARKET', 'LIMIT'] as const;

export type OrderSide = (typeof ORDER_SIDES)[number];
export type OrderStatus = (typeof ORDER_STATUSES)[number];
export type OrderType = (typeof ORDER_TYPES)[number];

/** The sides of an order on an instrument; cash movements are not trades. */
export type TradeSide = Extract<OrderSide, 'BUY' | 'SELL'>;

/** The side as stored; any other value throws, with a message that does not echo it. */
export function parseOrderSide(value: string): OrderSide {
  const side = ORDER_SIDES.find((candidate) => candidate === value);
  if (side === undefined) {
    throw new DomainError('unknown order side');
  }
  return side;
}

/** The status as stored; any other value throws, with a message that does not echo it. */
export function parseOrderStatus(value: string): OrderStatus {
  const status = ORDER_STATUSES.find((candidate) => candidate === value);
  if (status === undefined) {
    throw new DomainError('unknown order status');
  }
  return status;
}

/** The type as stored; any other value throws, with a message that does not echo it. */
export function parseOrderType(value: string): OrderType {
  const type = ORDER_TYPES.find((candidate) => candidate === value);
  if (type === undefined) {
    throw new DomainError('unknown order type');
  }
  return type;
}
