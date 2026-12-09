import type { OrderType, TradeSide } from '../../domain/order/order-attributes.js';
import type { Money } from '../../domain/shared/money.js';
import type { SubmittedOrderStatus } from './order-writer.js';

/**
 * A submission identity with its order (ADR 0007). The order's attributes come
 * from the order itself, which never change (INV-O6); the status is the one it
 * was created with, whatever its current status.
 */
export interface RecordedSubmission {
  readonly order: {
    readonly id: number;
    readonly instrumentId: number;
    readonly side: TradeSide;
    readonly type: OrderType;
    readonly size: bigint;
    readonly price: Money;
    readonly datetime: Date;
  };
  /** The requested amount; `null` when the order was requested by quantity. */
  readonly amount: Money | null;
  readonly originalStatus: SubmittedOrderStatus;
}

/** The identity of a new order, recorded in the same transaction as the order. */
export interface NewSubmission {
  readonly userId: number;
  readonly idempotencyKey: string;
  readonly orderId: number;
  /** The requested amount; `null` when the order was requested by quantity. */
  readonly amount: Money | null;
  readonly status: SubmittedOrderStatus;
}

/** Submission identities, scoped per user (D41, ADR 0007). */
export interface OrderSubmissionRepository {
  /** The user's identity under this key, compared exactly (with case), or `null`. */
  find(userId: number, idempotencyKey: string): Promise<RecordedSubmission | null>;
  record(submission: NewSubmission): Promise<void>;
}
