import { cancellationOutcome } from '../../domain/order/order-cancellation.js';
import { ConflictError, NotFoundError } from '../errors/application-errors.js';
import type { TransactionalRepositories, TransactionRunner } from '../ports/transaction-runner.js';
import {
  assertValidCancelledOrder,
  InvalidCancelledOrderError,
  type CancelledOrder,
} from './cancelled-order.js';

/** A validated cancellation: the user in the path and one of their orders (D46). */
export interface CancelOrderCommand {
  readonly userId: number;
  readonly orderId: number;
}

/**
 * Cancels a `NEW` order (cancel-order spec; plan, section 4).
 *
 * Everything runs in one transaction, under the user's lock (ADR 0005): the
 * order is read by its id and the user, classified by its status, changed by a
 * conditional update, and the result is checked before the commit (P4, P5).
 * `order_submissions` is never touched. Every error propagates to the runner,
 * which rolls back; the runner classifies technical failures (D45).
 */
export class CancelOrder {
  constructor(private readonly transactions: TransactionRunner) {}

  /** Resolves only after the commit; the result is checked before it (P5). */
  execute(command: CancelOrderCommand): Promise<CancelledOrder> {
    return this.transactions.runForUser(command.userId, (repositories) =>
      this.cancel(repositories, command),
    );
  }

  private async cancel(
    { orders }: TransactionalRepositories,
    command: CancelOrderCommand,
  ): Promise<CancelledOrder> {
    const order = await orders.findOwned(command.userId, command.orderId);
    if (order === null) {
      throw new NotFoundError('order-not-found', 'Order not found');
    }
    switch (cancellationOutcome(order.status)) {
      case 'already-cancelled':
        throw new ConflictError('order-already-cancelled', 'The order is already cancelled');
      case 'not-cancellable':
        throw new ConflictError('order-not-cancellable', 'Only NEW orders can be cancelled');
      case 'cancellable':
        break;
    }

    const updated = await orders.cancel(command.userId, command.orderId);
    if (updated === null) {
      // Under the lock, the NEW order just read always matches: a defect (P4).
      throw new InvalidCancelledOrderError('the order read as NEW was not updated');
    }
    return assertValidCancelledOrder(updated, order, command);
  }
}
