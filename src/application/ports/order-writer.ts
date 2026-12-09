import type { OrderType, TradeSide } from '../../domain/order/order-attributes.js';
import type { EvaluatedStatus } from '../../domain/order/order-evaluation.js';
import type { Money } from '../../domain/shared/money.js';

/** The statuses an order is created with: submission never creates CANCELLED (INV-O4). */
export type SubmittedOrderStatus = EvaluatedStatus;

/** An order to create, with its final status already decided. */
export interface NewOrder {
  readonly userId: number;
  readonly instrumentId: number;
  readonly side: TradeSide;
  readonly type: OrderType;
  readonly status: SubmittedOrderStatus;
  readonly size: bigint;
  readonly price: Money;
  readonly datetime: Date;
}

/** Creates orders, inside the transaction of the operation (ADR 0005). */
export interface OrderWriter {
  /**
   * Inserts the order. Returns its id and its `datetime` as stored and read
   * back, so a response and a later replay show the same value (PERS-03).
   */
  insert(order: NewOrder): Promise<{ readonly id: number; readonly datetime: Date }>;
}
