import { describe, expect, it } from 'vitest';
import {
  ConflictError,
  NotFoundError,
} from '../../../src/application/errors/application-errors.js';
import type { StoredOrder } from '../../../src/application/ports/order-cancellation-repository.js';
import type {
  TransactionalRepositories,
  TransactionRunner,
} from '../../../src/application/ports/transaction-runner.js';
import { CancelOrder } from '../../../src/application/use-cases/cancel-order.js';
import { InvalidCancelledOrderError } from '../../../src/application/use-cases/cancelled-order.js';
import { Money } from '../../../src/domain/shared/money.js';

/*
 * The branches of the use case (cancel-order plan, P9), with fakes: the order
 * is read and changed only inside the runner's work, under the lock, and every
 * failure propagates to the runner. The behavior end to end is covered by the
 * functional tests.
 */

const USER_ID = 3;
const ORDER_ID = 12;

const ORDER: StoredOrder = {
  id: ORDER_ID,
  userId: USER_ID,
  instrumentId: 47,
  side: 'BUY',
  type: 'LIMIT',
  status: 'NEW',
  size: 10n,
  price: Money.parse('900.50'),
  datetime: new Date('2026-12-09T15:04:05.123Z'),
};

interface Setup {
  /** What `findOwned` returns; by default, the NEW order. */
  readonly found?: StoredOrder | null;
  /** What `cancel` returns; by default, the order read with status CANCELLED. */
  readonly updated?: StoredOrder | null;
}

function harness(setup: Setup = {}) {
  const events: string[] = [];
  let open = false;
  const found = setup.found === undefined ? ORDER : setup.found;
  const unused = (name: string) => () => Promise.reject(new Error(`${name} is not used`));

  const call = (name: string): void => {
    if (!open) throw new Error(`${name} called outside the transaction`);
    events.push(name);
  };

  const repositories: TransactionalRepositories = {
    instruments: { findByIds: unused('instruments.findByIds') },
    marketData: { findLatestCloses: unused('marketData.findLatestCloses') },
    submissions: { find: unused('submissions.find'), record: unused('submissions.record') },
    orders: {
      findByUserInChronologicalOrder: unused('orders.findByUserInChronologicalOrder'),
      insert: unused('orders.insert'),
      findOwned: (userId, orderId) => {
        call(`findOwned(${userId}, ${orderId})`);
        return Promise.resolve(found);
      },
      cancel: (userId, orderId) => {
        call(`cancel(${userId}, ${orderId})`);
        if (setup.updated !== undefined) return Promise.resolve(setup.updated);
        return Promise.resolve(found === null ? null : { ...found, status: 'CANCELLED' });
      },
    },
  };

  const runner: TransactionRunner = {
    async runForUser<T>(
      userId: number,
      work: (repositories: TransactionalRepositories) => Promise<T>,
    ): Promise<T> {
      events.push(`lock(${userId})`);
      open = true;
      try {
        const result = await work(repositories);
        events.push('commit');
        return result;
      } catch (error) {
        events.push('rollback');
        throw error;
      } finally {
        open = false;
      }
    },
  };

  return { cancelOrder: new CancelOrder(runner), events };
}

/** The rejection of `promise`; a promise that resolves fails the test by an assertion. */
async function failure(promise: Promise<unknown>): Promise<unknown> {
  const outcome = await promise.then(
    (value: unknown) => ({ rejected: false, value }),
    (error: unknown) => ({ rejected: true, value: error }),
  );
  expect(outcome.rejected, 'the promise must reject').toBe(true);
  return outcome.value;
}

const COMMAND = { userId: USER_ID, orderId: ORDER_ID };

describe('CancelOrder', () => {
  it('locks the user, reads the order, cancels it and commits the checked result', async () => {
    const { cancelOrder, events } = harness();

    const result = await cancelOrder.execute(COMMAND);

    expect(result).toStrictEqual({ ...ORDER, status: 'CANCELLED' });
    expect(events).toEqual([
      `lock(${USER_ID})`,
      `findOwned(${USER_ID}, ${ORDER_ID})`,
      `cancel(${USER_ID}, ${ORDER_ID})`,
      'commit',
    ]);
  });

  it('an unknown order, or one of another user, is order-not-found; nothing is updated (AC-CN-04, AC-CN-05)', async () => {
    const { cancelOrder, events } = harness({ found: null });

    const error = await failure(cancelOrder.execute(COMMAND));

    expect(error).toBeInstanceOf(NotFoundError);
    expect(error).toMatchObject({ code: 'order-not-found', message: 'Order not found' });
    expect(events).toEqual([`lock(${USER_ID})`, `findOwned(${USER_ID}, ${ORDER_ID})`, 'rollback']);
  });

  it.each([
    ['CANCELLED', 'order-already-cancelled', 'The order is already cancelled'],
    ['FILLED', 'order-not-cancellable', 'Only NEW orders can be cancelled'],
    ['REJECTED', 'order-not-cancellable', 'Only NEW orders can be cancelled'],
  ] as const)(
    'a %s order is %s; nothing is updated (AC-CN-03, AC-CN-08)',
    async (status, code, message) => {
      const { cancelOrder, events } = harness({ found: { ...ORDER, status } });

      const error = await failure(cancelOrder.execute(COMMAND));

      expect(error).toBeInstanceOf(ConflictError);
      expect(error).toMatchObject({ code, message });
      expect(events).toEqual([
        `lock(${USER_ID})`,
        `findOwned(${USER_ID}, ${ORDER_ID})`,
        'rollback',
      ]);
    },
  );

  it('an update that matches no row is a defect: it rolls back (P4)', async () => {
    const { cancelOrder, events } = harness({ updated: null });

    const error = await failure(cancelOrder.execute(COMMAND));

    expect(error).toStrictEqual(
      new InvalidCancelledOrderError('the order read as NEW was not updated'),
    );
    expect(events.at(-1)).toBe('rollback');
  });

  it('a result that fails the check rolls back instead of committing (P5)', async () => {
    const { cancelOrder, events } = harness({
      updated: { ...ORDER, status: 'CANCELLED', size: 11n },
    });

    const error = await failure(cancelOrder.execute(COMMAND));

    expect(error).toStrictEqual(
      new InvalidCancelledOrderError('cancelled order differs from the order read'),
    );
    expect(events.at(-1)).toBe('rollback');
    expect(events).not.toContain('commit');
  });
});
