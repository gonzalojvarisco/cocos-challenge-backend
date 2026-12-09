import { deriveAccountState } from '../../domain/account/account-state.js';
import { isCashInstrument } from '../../domain/instrument/instrument.js';
import { latestPrice } from '../../domain/instrument/latest-price.js';
import type { TradeSide } from '../../domain/order/order-attributes.js';
import {
  assertStorableOrder,
  checkComputedQuantity,
  evaluateOrder,
  quantityFromAmount,
} from '../../domain/order/order-evaluation.js';
import type { Money } from '../../domain/shared/money.js';
import { ConflictError, InvalidRequestError, NotFoundError } from '../errors/application-errors.js';
import type { Clock } from '../ports/clock.js';
import type { RecordedSubmission } from '../ports/order-submission-repository.js';
import type { TransactionalRepositories, TransactionRunner } from '../ports/transaction-runner.js';
import { assertValidSubmittedOrder, type SubmittedOrder } from './submitted-order.js';

/** How the size was requested: a quantity of shares, or an amount of ARS (FR-3.1). */
export type SubmitOrderSize =
  | { readonly kind: 'quantity'; readonly quantity: bigint }
  | { readonly kind: 'amount'; readonly amount: Money };

/**
 * A validated order submission. The type makes a LIMIT order without a price,
 * or a MARKET order with one, unrepresentable (plan, section 4).
 */
export type SubmitOrderCommand = {
  readonly userId: number;
  readonly idempotencyKey: string;
  readonly instrumentId: number;
  readonly side: TradeSide;
  readonly size: SubmitOrderSize;
} & ({ readonly type: 'MARKET' } | { readonly type: 'LIMIT'; readonly limitPrice: Money });

/**
 * Submits an order (submit-order spec; plan, section 6).
 *
 * Everything runs in one transaction, under the user's lock (ADR 0005): the
 * identity, the instrument, the price, the history, the clock and both writes.
 * A replay returns the original result and reads or writes nothing else
 * (D41, T6). Business outcomes are values: a `REJECTED` order is persisted and
 * returned (D8). Every error propagates to the runner, which rolls back.
 */
export class SubmitOrder {
  constructor(
    private readonly transactions: TransactionRunner,
    private readonly clock: Clock,
  ) {}

  /** Resolves only after the commit; the result is checked before it (T12). */
  execute(command: SubmitOrderCommand): Promise<SubmittedOrder> {
    return this.transactions.runForUser(command.userId, (repositories) =>
      this.submit(repositories, command),
    );
  }

  private async submit(
    repositories: TransactionalRepositories,
    command: SubmitOrderCommand,
  ): Promise<SubmittedOrder> {
    // Step 6: the identity, after the lock and before anything else.
    const recorded = await repositories.submissions.find(command.userId, command.idempotencyKey);
    if (recorded !== null) {
      if (!matchesSubmission(command, recorded)) {
        throw new ConflictError(
          'idempotency-key-reused',
          'The idempotency key was already used with different content',
        );
      }
      return replayOf(recorded, command.userId);
    }

    // Step 7: the instrument.
    const instruments = await repositories.instruments.findByIds([command.instrumentId]);
    const instrument = instruments.find(({ id }) => id === command.instrumentId);
    if (instrument === undefined) {
      throw new NotFoundError('instrument-not-found', 'Instrument not found');
    }
    if (isCashInstrument(instrument)) {
      throw new InvalidRequestError(
        'cash-instrument-not-tradable',
        'The cash instrument cannot be traded',
      );
    }

    // Steps 8 and 9: the execution price, then the quantity (D7, D43).
    const price = await executionPrice(repositories, command);
    const size = sizeOf(command, price);

    // Step 10: the decision, on the history read under this same lock.
    const history = await repositories.orders.findByUserInChronologicalOrder(command.userId);
    const status = evaluateOrder(
      { side: command.side, type: command.type, instrumentId: command.instrumentId, size, price },
      deriveAccountState(history),
    );

    const datetime = this.clock.now();
    assertStorableOrder(size, price);
    const stored = await repositories.orders.insert({
      userId: command.userId,
      instrumentId: command.instrumentId,
      side: command.side,
      type: command.type,
      status,
      size,
      price,
      datetime,
    });
    await repositories.submissions.record({
      userId: command.userId,
      idempotencyKey: command.idempotencyKey,
      orderId: stored.id,
      amount: command.size.kind === 'amount' ? command.size.amount : null,
      status,
    });

    // The datetime as stored and read back, as a replay will read it (PERS-03).
    const result: SubmittedOrder = {
      id: stored.id,
      userId: command.userId,
      instrumentId: command.instrumentId,
      side: command.side,
      type: command.type,
      status,
      size,
      price,
      datetime: stored.datetime,
    };
    assertValidSubmittedOrder(result, command.userId);
    return result;
  }
}

/**
 * Whether a command has the same content as a recorded submission (D41, T7),
 * compared by value: the instrument, side and type; the limit price in cents
 * for LIMIT (a MARKET command carries none); and the mode with its value. A
 * quantity and an amount are different content even when they yield the same
 * order. The user is the scope of the lookup, not content.
 */
export function matchesSubmission(
  command: SubmitOrderCommand,
  recorded: RecordedSubmission,
): boolean {
  const { order } = recorded;
  if (
    command.instrumentId !== order.instrumentId ||
    command.side !== order.side ||
    command.type !== order.type
  ) {
    return false;
  }
  if (command.type === 'LIMIT' && command.limitPrice.cents !== order.price.cents) {
    return false;
  }
  return command.size.kind === 'quantity'
    ? recorded.amount === null && command.size.quantity === order.size
    : recorded.amount !== null && recorded.amount.cents === command.size.amount.cents;
}

/** The original result, from the identity and its order alone: nothing is evaluated again (T6). */
function replayOf(recorded: RecordedSubmission, userId: number): SubmittedOrder {
  const { order } = recorded;
  const result: SubmittedOrder = {
    id: order.id,
    userId,
    instrumentId: order.instrumentId,
    side: order.side,
    type: order.type,
    status: recorded.originalStatus,
    size: order.size,
    price: order.price,
    datetime: order.datetime,
  };
  assertValidSubmittedOrder(result, userId);
  return result;
}

/** The latest close for MARKET (D38); the limit price for LIMIT, with no query (D43). */
async function executionPrice(
  repositories: TransactionalRepositories,
  command: SubmitOrderCommand,
): Promise<Money> {
  if (command.type === 'LIMIT') {
    return command.limitPrice;
  }
  const closes = await repositories.marketData.findLatestCloses([command.instrumentId]);
  const price = latestPrice(closes.get(command.instrumentId) ?? null);
  if (price === null) {
    throw new InvalidRequestError('price-unavailable', 'No price is available for the instrument');
  }
  return price;
}

/** The given quantity, or floor(amount / price) within 1 to 2^31 − 1 (D7, D9, D42, D44). */
function sizeOf(command: SubmitOrderCommand, price: Money): bigint {
  if (command.size.kind === 'quantity') {
    return command.size.quantity;
  }
  const quantity = quantityFromAmount(command.size.amount, price);
  switch (checkComputedQuantity(quantity)) {
    case 'zero':
      throw new InvalidRequestError('zero-quantity', 'The amount yields zero shares');
    case 'above-maximum':
      throw new InvalidRequestError(
        'quantity-out-of-range',
        'The amount yields more shares than the maximum quantity',
      );
    case 'valid':
      return quantity;
  }
}
