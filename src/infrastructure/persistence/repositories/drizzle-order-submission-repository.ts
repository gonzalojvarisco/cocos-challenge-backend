import { and, eq } from 'drizzle-orm';
import type {
  NewSubmission,
  OrderSubmissionRepository,
  RecordedSubmission,
} from '../../../application/ports/order-submission-repository.js';
import type { SubmittedOrderStatus } from '../../../application/ports/order-writer.js';
import {
  parseOrderSide,
  parseOrderStatus,
  parseOrderType,
  type TradeSide,
} from '../../../domain/order/order-attributes.js';
import { Money } from '../../../domain/shared/money.js';
import { orders, orderSubmissions } from '../schema.js';
import { toNumericText } from './column-values.js';
import { InvalidStoredDataError } from './drizzle-order-repository.js';
import type { TransactionBinding } from './transaction-binding.js';

/** A submission joined to its order, as selected. */
export interface SubmissionRow {
  readonly orderId: number;
  readonly instrumentId: number;
  readonly side: string;
  readonly type: string;
  readonly size: number;
  readonly price: string;
  readonly datetime: Date;
  readonly amount: string | null;
  readonly status: string;
}

/**
 * Submission identities in `order_submissions` (ADR 0007), always through the
 * transaction's binding: the lookup and the record share the transaction of
 * the order, under the user's lock (ADR 0005).
 */
export class DrizzleOrderSubmissionRepository implements OrderSubmissionRepository {
  constructor(private readonly binding: TransactionBinding) {}

  /**
   * One lookup by primary key, joined to the order. Both the filter and the
   * join carry the user, so an identity is only ever found with an order of
   * that same user (the composite foreign key guarantees it as well). The key
   * is compared under the column's collation "C": exactly, with case.
   */
  async find(userId: number, idempotencyKey: string): Promise<RecordedSubmission | null> {
    const rows = await this.binding
      .transaction()
      .select({
        orderId: orders.id,
        instrumentId: orders.instrumentId,
        side: orders.side,
        type: orders.type,
        size: orders.size,
        price: orders.price,
        datetime: orders.datetime,
        amount: orderSubmissions.amount,
        status: orderSubmissions.status,
      })
      .from(orderSubmissions)
      .innerJoin(
        orders,
        and(eq(orders.id, orderSubmissions.orderId), eq(orders.userId, orderSubmissions.userId)),
      )
      .where(
        and(
          eq(orderSubmissions.userId, userId),
          eq(orderSubmissions.idempotencyKey, idempotencyKey),
        ),
      );
    const [row] = rows;
    return row === undefined ? null : toRecordedSubmission(row);
  }

  async record(submission: NewSubmission): Promise<void> {
    await this.binding
      .transaction()
      .insert(orderSubmissions)
      .values({
        userId: submission.userId,
        idempotencyKey: submission.idempotencyKey,
        orderId: submission.orderId,
        amount: submission.amount === null ? null : toNumericText(submission.amount),
        status: submission.status,
      });
  }
}

/**
 * Maps a row, checking every precondition of a submitted order: a positive
 * integer size, positive price and amount parsed from their `NUMERIC` text, a
 * trade side, a known type, and a status a submission can create. The
 * constraints keep other values out; these checks are a second line of
 * defense. Nothing is corrected or defaulted, and messages never echo values.
 */
export function toRecordedSubmission(row: SubmissionRow): RecordedSubmission {
  if (!Number.isSafeInteger(row.size) || row.size <= 0) {
    throw new InvalidStoredDataError('stored order size is not a positive integer');
  }
  const price = Money.parse(row.price);
  if (!price.isPositive()) {
    throw new InvalidStoredDataError('stored order price is not positive');
  }
  const amount = row.amount === null ? null : Money.parse(row.amount);
  if (amount !== null && !amount.isPositive()) {
    throw new InvalidStoredDataError('stored submission amount is not positive');
  }
  return {
    order: {
      id: row.orderId,
      instrumentId: row.instrumentId,
      side: toTradeSide(row.side),
      type: parseOrderType(row.type),
      size: BigInt(row.size),
      price,
      datetime: row.datetime,
    },
    amount,
    originalStatus: toSubmittedStatus(row.status),
  };
}

function toTradeSide(value: string): TradeSide {
  const side = parseOrderSide(value);
  if (side !== 'BUY' && side !== 'SELL') {
    throw new InvalidStoredDataError('stored submitted order side is not a trade side');
  }
  return side;
}

function toSubmittedStatus(value: string): SubmittedOrderStatus {
  const status = parseOrderStatus(value);
  if (status === 'CANCELLED') {
    throw new InvalidStoredDataError('stored submission status is not an original status');
  }
  return status;
}
