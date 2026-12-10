import { and, asc, eq } from 'drizzle-orm';
import type {
  OrderCancellationRepository,
  StoredOrder,
} from '../../../application/ports/order-cancellation-repository.js';
import type { OrderRepository } from '../../../application/ports/order-repository.js';
import type { NewOrder, OrderWriter } from '../../../application/ports/order-writer.js';
import type { AccountOrder } from '../../../domain/account/account-state.js';
import {
  parseOrderSide,
  parseOrderStatus,
  parseOrderType,
} from '../../../domain/order/order-attributes.js';
import { Money } from '../../../domain/shared/money.js';
import { orders } from '../schema.js';
import { toIntegerColumn, toNumericText } from './column-values.js';
import type { TransactionBinding } from './transaction-binding.js';

/** An order row as selected: only the columns the derivation needs. */
export interface OrderRow {
  readonly instrumentId: number;
  readonly side: string;
  readonly status: string;
  readonly size: number;
  readonly price: string;
}

/** A whole order row: every column of `orders`. */
export interface StoredOrderRow extends OrderRow {
  readonly id: number;
  readonly userId: number;
  readonly type: string;
  readonly datetime: Date;
}

/** The columns of a `StoredOrderRow`, for `select` and `returning` alike. */
const STORED_ORDER_COLUMNS = {
  id: orders.id,
  userId: orders.userId,
  instrumentId: orders.instrumentId,
  side: orders.side,
  type: orders.type,
  status: orders.status,
  size: orders.size,
  price: orders.price,
  datetime: orders.datetime,
};

/**
 * A stored value that breaks a precondition of the domain. The ADR 0006
 * constraints on `orders` prevent it; a `NaN` price only since migration 0003
 * (PF-01), because `price > 0` alone admits it. These checks stay as a second
 * line of defense: if such a value ever appears, the read fails instead of
 * producing a figure. Messages are static and never contain the value.
 */
export class InvalidStoredDataError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidStoredDataError';
  }
}

/**
 * Reads the order history, creates orders and cancels them, always through the
 * transaction's binding.
 */
export class DrizzleOrderRepository
  implements OrderRepository, OrderWriter, OrderCancellationRepository
{
  constructor(private readonly binding: TransactionBinding) {}

  /** `datetime` orders the rows but is never selected (audit PERS-03). */
  async findByUserInChronologicalOrder(userId: number): Promise<readonly AccountOrder[]> {
    const rows = await this.binding
      .transaction()
      .select({
        instrumentId: orders.instrumentId,
        side: orders.side,
        status: orders.status,
        size: orders.size,
        price: orders.price,
      })
      .from(orders)
      .where(eq(orders.userId, userId))
      .orderBy(asc(orders.datetime), asc(orders.id));
    return rows.map(toAccountOrder);
  }

  /**
   * The id and `datetime` come back through Drizzle's `returning`, the same
   * mapping a later read uses: a UTC round trip with millisecond precision,
   * whatever the process time zone (PERS-03).
   */
  async insert(order: NewOrder): Promise<{ readonly id: number; readonly datetime: Date }> {
    const [row] = await this.binding
      .transaction()
      .insert(orders)
      .values({
        userId: order.userId,
        instrumentId: order.instrumentId,
        side: order.side,
        type: order.type,
        status: order.status,
        size: toIntegerColumn(order.size),
        price: toNumericText(order.price),
        datetime: order.datetime,
      })
      .returning({ id: orders.id, datetime: orders.datetime });
    if (row === undefined) {
      throw new Error('the order insert returned no row');
    }
    return row;
  }

  /**
   * Filtered by id **and** user: an order of another user is not found (D46).
   * No row lock of its own: every write to the user's orders runs under the
   * user's lock (ADR 0005; cancel-order plan, P4).
   */
  async findOwned(userId: number, orderId: number): Promise<StoredOrder | null> {
    const [row] = await this.binding
      .transaction()
      .select(STORED_ORDER_COLUMNS)
      .from(orders)
      .where(and(eq(orders.id, orderId), eq(orders.userId, userId)));
    return row === undefined ? null : toStoredOrder(row);
  }

  /**
   * The conditional update of P4: only the status is written, and only on a
   * `NEW` order of this user. `datetime` comes back through `returning`, the
   * same mapping a `select` uses (PERS-03).
   */
  async cancel(userId: number, orderId: number): Promise<StoredOrder | null> {
    const [row] = await this.binding
      .transaction()
      .update(orders)
      .set({ status: 'CANCELLED' })
      .where(and(eq(orders.id, orderId), eq(orders.userId, userId), eq(orders.status, 'NEW')))
      .returning(STORED_ORDER_COLUMNS);
    return row === undefined ? null : toStoredOrder(row);
  }
}

/**
 * Maps a whole row with the checks of `toAccountOrder`, plus a recognized
 * type and a valid `datetime`: a timestamp outside the range of a JavaScript
 * date is mapped to an invalid date, and refused here. The result check
 * (cancel-order plan, P5) checks the date again, as a defense.
 */
export function toStoredOrder(row: StoredOrderRow): StoredOrder {
  const { side, status, size, price } = toAccountOrder(row);
  if (!(row.datetime instanceof Date) || Number.isNaN(row.datetime.getTime())) {
    throw new InvalidStoredDataError('stored order datetime is not a valid date');
  }
  return {
    id: row.id,
    userId: row.userId,
    instrumentId: row.instrumentId,
    side,
    type: parseOrderType(row.type),
    status,
    size,
    price,
    datetime: row.datetime,
  };
}

/**
 * Maps a row to the domain, checking every precondition of `AccountOrder`:
 * a positive integer size, a positive price parsed from its `NUMERIC` text
 * (never through `number`), and a recognized side and status. Nothing is
 * corrected, defaulted or skipped.
 */
export function toAccountOrder(row: OrderRow): AccountOrder {
  if (!Number.isSafeInteger(row.size) || row.size <= 0) {
    throw new InvalidStoredDataError('stored order size is not a positive integer');
  }
  const price = Money.parse(row.price);
  if (!price.isPositive()) {
    throw new InvalidStoredDataError('stored order price is not positive');
  }
  return {
    instrumentId: row.instrumentId,
    side: parseOrderSide(row.side),
    status: parseOrderStatus(row.status),
    size: BigInt(row.size),
    price,
  };
}
