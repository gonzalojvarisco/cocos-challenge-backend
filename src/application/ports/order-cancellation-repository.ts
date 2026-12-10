import type { OrderSide, OrderStatus, OrderType } from '../../domain/order/order-attributes.js';
import type { Money } from '../../domain/shared/money.js';

/**
 * An order with every column of `orders`, mapped and checked while reading
 * (cancel-order plan, P2). Historical orders included: any side and type.
 */
export interface StoredOrder {
  readonly id: number;
  readonly userId: number;
  readonly instrumentId: number;
  readonly side: OrderSide;
  readonly type: OrderType;
  readonly status: OrderStatus;
  readonly size: bigint;
  readonly price: Money;
  readonly datetime: Date;
}

/** Reads and cancels one order of a user, inside the transaction of the operation (ADR 0005). */
export interface OrderCancellationRepository {
  /**
   * The order with this id that belongs to this user, or `null`. An order of
   * another user is `null`, like an unknown one (D46).
   */
  findOwned(userId: number, orderId: number): Promise<StoredOrder | null>;
  /**
   * Sets the status of this user's order to `CANCELLED` if it is `NEW`, and
   * writes nothing else (P4). Returns the order as updated, or `null` when no
   * row matched.
   */
  cancel(userId: number, orderId: number): Promise<StoredOrder | null>;
}
