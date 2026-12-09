import { MAX_ORDER_SIZE, MAX_PRICE_CENTS } from '../../domain/order/order-evaluation.js';
import type { OrderType, TradeSide } from '../../domain/order/order-attributes.js';
import type { Money } from '../../domain/shared/money.js';
import type { SubmittedOrderStatus } from '../ports/order-writer.js';

/** The result of a submission: a new order, or the original one on a replay. */
export interface SubmittedOrder {
  readonly id: number;
  readonly userId: number;
  readonly instrumentId: number;
  readonly side: TradeSide;
  readonly type: OrderType;
  /** The status the order was created with, never its current one (T6). */
  readonly status: SubmittedOrderStatus;
  readonly size: bigint;
  /** The execution price (D11, D21). */
  readonly price: Money;
  readonly datetime: Date;
}

/**
 * A submission result outside the ranges a response can represent: a defect or
 * corrupt data, never a client error. It aborts the transaction, so the
 * attempt answers `500` with nothing new committed (T12). The message never
 * contains the offending values.
 */
export class InvalidSubmittedOrderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidSubmittedOrderError';
  }
}

/** The largest value of an `INTEGER` column: ids are never larger. */
const MAX_ID = 2147483647;

const SIDES: readonly string[] = ['BUY', 'SELL'] satisfies readonly TradeSide[];
const TYPES: readonly string[] = ['MARKET', 'LIMIT'] satisfies readonly OrderType[];

/** The statuses each type can be created with (INV-O4). */
const STATUSES_BY_TYPE: Readonly<Record<OrderType, readonly string[]>> = {
  MARKET: ['FILLED', 'REJECTED'],
  LIMIT: ['NEW', 'REJECTED'],
};

/**
 * Checks a submission result before the `COMMIT`, for new orders and replays
 * alike (T12). Within these ranges every number is an exact JSON number
 * (ADR 0002): integers up to 2^31 − 1 and prices of at most 10 significant
 * digits. Runtime checks, because a replay comes from stored data.
 */
export function assertValidSubmittedOrder(order: SubmittedOrder, userId: number): void {
  if (!isId(order.id) || !isId(order.userId) || !isId(order.instrumentId)) {
    throw new InvalidSubmittedOrderError('submitted order id is out of range');
  }
  if (order.userId !== userId) {
    throw new InvalidSubmittedOrderError('submitted order belongs to another user');
  }
  if (!SIDES.includes(order.side) || !TYPES.includes(order.type)) {
    throw new InvalidSubmittedOrderError('submitted order side or type is invalid');
  }
  if (!STATUSES_BY_TYPE[order.type].includes(order.status)) {
    throw new InvalidSubmittedOrderError('submitted order status is invalid for its type');
  }
  if (order.size < 1n || order.size > MAX_ORDER_SIZE) {
    throw new InvalidSubmittedOrderError('submitted order size is out of range');
  }
  if (order.price.cents < 1n || order.price.cents > MAX_PRICE_CENTS) {
    throw new InvalidSubmittedOrderError('submitted order price is out of range');
  }
  if (!(order.datetime instanceof Date) || Number.isNaN(order.datetime.getTime())) {
    throw new InvalidSubmittedOrderError('submitted order datetime is invalid');
  }
}

function isId(value: number): boolean {
  return Number.isInteger(value) && value >= 1 && value <= MAX_ID;
}
