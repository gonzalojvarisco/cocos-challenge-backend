import { describe, expect, it } from 'vitest';
import {
  ConflictError,
  InvalidRequestError,
  NotFoundError,
  TemporarilyUnavailableError,
  type ApplicationError,
} from '../../../src/application/errors/application-errors.js';
import type { Clock } from '../../../src/application/ports/clock.js';
import type {
  NewSubmission,
  RecordedSubmission,
} from '../../../src/application/ports/order-submission-repository.js';
import type { NewOrder } from '../../../src/application/ports/order-writer.js';
import type {
  TransactionalRepositories,
  TransactionRunner,
} from '../../../src/application/ports/transaction-runner.js';
import {
  matchesSubmission,
  SubmitOrder,
  type SubmitOrderCommand,
  type SubmitOrderSize,
} from '../../../src/application/use-cases/submit-order.js';
import {
  assertValidSubmittedOrder,
  InvalidSubmittedOrderError,
  type SubmittedOrder,
} from '../../../src/application/use-cases/submitted-order.js';
import type { AccountOrder } from '../../../src/domain/account/account-state.js';
import type { Instrument } from '../../../src/domain/instrument/instrument.js';
import type { OrderStatus } from '../../../src/domain/order/order-attributes.js';
import { DomainError } from '../../../src/domain/shared/domain-error.js';
import { Money } from '../../../src/domain/shared/money.js';
import {
  buy,
  CASH_ID,
  CASH_INSTRUMENT,
  cashIn,
  cashOut,
  sell,
  stock,
  STOCK_ID,
} from '../../support/account-orders.js';

/*
 * SubmitOrder with in-memory fakes (plan, sections 6 and 10). The fake runner
 * locks, runs the work and then commits or rolls back: writes become visible
 * to later executions only on commit, as in PostgreSQL. Every repository call
 * and the clock are recorded in order; a repository called outside the
 * transaction throws. What only PostgreSQL can show (locks, constraints,
 * concurrency, real rollbacks) is in the integration and functional suites.
 */

const USER_ID = 7;
const OTHER_USER_ID = 8;
const OTHER_ID = 20;
const KEY = 'key-1';
const NOW = new Date('2026-12-09T15:04:05.123Z');
const money = (amount: string): Money => Money.parse(amount);

interface StoredOrder extends Omit<NewOrder, 'status'> {
  readonly id: number;
  status: OrderStatus;
}

interface Setup {
  readonly users?: readonly number[];
  readonly instruments?: readonly Instrument[];
  readonly closes?: Record<number, string | null>;
  /** The user's history before the test, in chronological order. */
  readonly history?: readonly AccountOrder[];
  /** Makes the named call fail with this error. */
  readonly failures?: Partial<Record<string, Error>>;
  /** Makes the lock fail, before the work runs. */
  readonly lockFailure?: Error;
  /** Makes the commit fail after the work succeeded. */
  readonly commitFailure?: Error;
  /** Replaces what `submissions.find` returns. */
  readonly recorded?: RecordedSubmission;
  /** Replaces what `orders.insert` returns. */
  readonly inserted?: { readonly id: number; readonly datetime: Date };
}

interface Harness {
  readonly useCase: SubmitOrder;
  /** `lock`, every repository call and the clock, then `commit` or `rollback`. */
  readonly events: string[];
  /** Committed rows only. */
  readonly orders: StoredOrder[];
  readonly submissions: NewSubmission[];
  /** Every argument passed to the repositories, by call name. */
  readonly calls: Record<string, unknown[]>;
  readonly closes: Map<number, Money | null>;
  readonly history: AccountOrder[];
}

function harness(setup: Setup = {}): Harness {
  const events: string[] = [];
  const calls: Record<string, unknown[]> = {};
  const orders: StoredOrder[] = [];
  const submissions: NewSubmission[] = [];
  const history = [...(setup.history ?? [])];
  const closes = new Map(
    Object.entries(setup.closes ?? { [STOCK_ID]: '100.00' }).map(([id, close]) => [
      Number(id),
      close === null ? null : money(close),
    ]),
  );
  const instruments = setup.instruments ?? [CASH_INSTRUMENT, stock(STOCK_ID), stock(OTHER_ID)];
  let open = false;
  let nextId = 1;
  let pendingOrders: StoredOrder[] = [];
  let pendingSubmissions: NewSubmission[] = [];

  const call = (name: string, argument: unknown): void => {
    if (!open) throw new Error(`${name} called outside the transaction`);
    events.push(name);
    (calls[name] ??= []).push(argument);
    const failure = setup.failures?.[name];
    if (failure !== undefined) throw failure;
  };
  const visibleOrders = (): StoredOrder[] => [...orders, ...pendingOrders];

  const repositories: TransactionalRepositories = {
    submissions: {
      find: (userId, idempotencyKey) => {
        call('submissions.find', { userId, idempotencyKey });
        if (setup.recorded !== undefined) return Promise.resolve(setup.recorded);
        const submission = [...submissions, ...pendingSubmissions].find(
          (s) => s.userId === userId && s.idempotencyKey === idempotencyKey,
        );
        const order = visibleOrders().find((o) => o.id === submission?.orderId);
        if (submission === undefined || order === undefined) return Promise.resolve(null);
        const { id, instrumentId, side, type, size, price, datetime } = order;
        return Promise.resolve({
          order: { id, instrumentId, side, type, size, price, datetime },
          amount: submission.amount,
          originalStatus: submission.status,
        });
      },
      record: (submission) => {
        call('submissions.record', submission);
        pendingSubmissions.push(submission);
        return Promise.resolve();
      },
    },
    instruments: {
      findByIds: (ids) => {
        call('instruments.findByIds', [...ids]);
        return Promise.resolve(instruments.filter((i) => ids.includes(i.id)));
      },
    },
    marketData: {
      findLatestCloses: (ids) => {
        call('marketData.findLatestCloses', [...ids]);
        return Promise.resolve(
          new Map(ids.filter((id) => closes.has(id)).map((id) => [id, closes.get(id) ?? null])),
        );
      },
    },
    orders: {
      findByUserInChronologicalOrder: (userId) => {
        call('orders.findByUserInChronologicalOrder', userId);
        const own = visibleOrders().filter((o) => o.userId === userId);
        return Promise.resolve([
          ...(userId === USER_ID ? history : []),
          ...own.map(({ instrumentId, side, status, size, price }) => ({
            instrumentId,
            side,
            status,
            size,
            price,
          })),
        ]);
      },
      insert: (order) => {
        call('orders.insert', order);
        const id = nextId++;
        pendingOrders.push({ ...order, id });
        return Promise.resolve(setup.inserted ?? { id, datetime: new Date(order.datetime) });
      },
      // Cancellation only: a submission never calls them.
      findOwned: () => Promise.reject(new Error('orders.findOwned is not used by SubmitOrder')),
      cancel: () => Promise.reject(new Error('orders.cancel is not used by SubmitOrder')),
    },
  };

  const runner: TransactionRunner = {
    async runForUser<T>(
      userId: number,
      work: (repositories: TransactionalRepositories) => Promise<T>,
    ): Promise<T> {
      events.push('lock');
      if (setup.lockFailure !== undefined) throw setup.lockFailure;
      if (!(setup.users ?? [USER_ID, OTHER_USER_ID]).includes(userId)) {
        throw new NotFoundError('user-not-found', 'User not found');
      }
      open = true;
      pendingOrders = [];
      pendingSubmissions = [];
      let result: T;
      try {
        result = await work(repositories);
      } catch (error) {
        open = false;
        events.push('rollback');
        throw error;
      }
      open = false;
      if (setup.commitFailure !== undefined) {
        events.push('commit failed');
        throw setup.commitFailure;
      }
      orders.push(...pendingOrders);
      submissions.push(...pendingSubmissions);
      events.push('commit');
      return result;
    },
  };

  const clock: Clock = {
    now: () => {
      if (!open) throw new Error('clock read outside the transaction');
      events.push('clock.now');
      return new Date(NOW);
    },
  };

  return {
    useCase: new SubmitOrder(runner, clock),
    events,
    orders,
    submissions,
    calls,
    closes,
    history,
  };
}

const quantity = (value: number | bigint): SubmitOrderSize => ({
  kind: 'quantity',
  quantity: BigInt(value),
});
const amount = (value: string): SubmitOrderSize => ({ kind: 'amount', amount: money(value) });

function marketOrder(
  side: 'BUY' | 'SELL',
  size: SubmitOrderSize,
  overrides: Partial<{ userId: number; idempotencyKey: string; instrumentId: number }> = {},
): SubmitOrderCommand {
  return {
    userId: USER_ID,
    idempotencyKey: KEY,
    instrumentId: STOCK_ID,
    side,
    size,
    type: 'MARKET',
    ...overrides,
  };
}

function limitOrder(
  side: 'BUY' | 'SELL',
  size: SubmitOrderSize,
  limitPrice: string,
  overrides: Partial<{ userId: number; idempotencyKey: string; instrumentId: number }> = {},
): SubmitOrderCommand {
  return {
    userId: USER_ID,
    idempotencyKey: KEY,
    instrumentId: STOCK_ID,
    side,
    size,
    type: 'LIMIT',
    limitPrice: money(limitPrice),
    ...overrides,
  };
}

/** The result as plain values, to compare results with `toEqual`. */
function plain(order: SubmittedOrder): Record<string, unknown> {
  return { ...order, price: order.price.cents, datetime: order.datetime.toISOString() };
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => {
      throw new Error('expected a rejection');
    },
    (error: unknown) => error,
  );
}

async function expectApplicationError(
  promise: Promise<unknown>,
  type: new (...args: never[]) => ApplicationError,
  code: string,
): Promise<void> {
  const error = await rejection(promise);
  expect(error).toBeInstanceOf(type);
  expect((error as ApplicationError).code).toBe(code);
}

const FULL_FLOW = [
  'lock',
  'submissions.find',
  'instruments.findByIds',
  'marketData.findLatestCloses',
  'orders.findByUserInChronologicalOrder',
  'clock.now',
  'orders.insert',
  'submissions.record',
  'commit',
];
const LIMIT_FLOW = FULL_FLOW.filter((event) => event !== 'marketData.findLatestCloses');

describe('SubmitOrder: a new order, in one transaction under the lock (plan, section 6)', () => {
  it('AC-OR-01: a MARKET BUY by quantity is FILLED at the latest close, in the approved order of steps', async () => {
    const h = harness({ history: [cashIn(1000)], closes: { [STOCK_ID]: '100.00' } });

    const result = await h.useCase.execute(marketOrder('BUY', quantity(10)));

    expect(plain(result)).toEqual({
      id: 1,
      userId: USER_ID,
      instrumentId: STOCK_ID,
      side: 'BUY',
      type: 'MARKET',
      status: 'FILLED',
      size: 10n,
      price: 10000n,
      datetime: NOW.toISOString(),
    });
    expect(h.events).toEqual(FULL_FLOW);
    expect(h.calls['submissions.find']).toEqual([{ userId: USER_ID, idempotencyKey: KEY }]);
    expect(h.calls['instruments.findByIds']).toEqual([[STOCK_ID]]);
    expect(h.calls['marketData.findLatestCloses']).toEqual([[STOCK_ID]]);
    expect(h.calls['orders.findByUserInChronologicalOrder']).toEqual([USER_ID]);
    expect(h.orders).toHaveLength(1);
    expect(h.orders[0]).toMatchObject({
      userId: USER_ID,
      instrumentId: STOCK_ID,
      side: 'BUY',
      type: 'MARKET',
      status: 'FILLED',
      size: 10n,
      datetime: NOW,
    });
    expect(h.submissions).toEqual([
      { userId: USER_ID, idempotencyKey: KEY, orderId: 1, amount: null, status: 'FILLED' },
    ]);
  });

  it('AC-OR-03: a LIMIT BUY is NEW at its own price and never reads market data', async () => {
    const h = harness({ history: [cashIn(1000)] });

    const result = await h.useCase.execute(limitOrder('BUY', quantity(10), '99.50'));

    expect(result.status).toBe('NEW');
    expect(result.price.cents).toBe(9950n);
    expect(h.events).toEqual(LIMIT_FLOW);
  });

  it('a MARKET SELL is FILLED and a LIMIT SELL is NEW, against the holding', async () => {
    const h = harness({ history: [cashIn(1000), buy(10, '1.00')] });

    const market = await h.useCase.execute(
      marketOrder('SELL', quantity(4), { idempotencyKey: 'a' }),
    );
    const limit = await h.useCase.execute(
      limitOrder('SELL', quantity(6), '120.00', { idempotencyKey: 'b' }),
    );

    expect([market.status, limit.status]).toEqual(['FILLED', 'NEW']);
    expect(market.price.cents).toBe(10000n);
    expect(limit.price.cents).toBe(12000n);
  });

  it('AC-OR-02, AC-OR-18: an amount becomes the floor of amount / execution price, for BUY and SELL', async () => {
    const h = harness({
      history: [cashIn(1000), buy(10, '1.00')],
      closes: { [STOCK_ID]: '300.00' },
    });

    const marketBuy = await h.useCase.execute(
      marketOrder('BUY', amount('1000.00'), { idempotencyKey: 'a' }),
    );
    const limitSell = await h.useCase.execute(
      limitOrder('SELL', amount('1000.00'), '450.00', { idempotencyKey: 'b' }),
    );

    expect([marketBuy.size, marketBuy.price.cents]).toEqual([3n, 30000n]);
    expect([limitSell.size, limitSell.price.cents]).toEqual([2n, 45000n]);
    expect(h.submissions.map((s) => s.amount?.cents)).toEqual([100000n, 100000n]);
  });

  it('PERS-03: answers the datetime the writer returns, read back from storage', async () => {
    const readBack = new Date('2026-12-09T15:04:05.000Z');
    const h = harness({ history: [cashIn(1000)], inserted: { id: 41, datetime: readBack } });

    const result = await h.useCase.execute(marketOrder('BUY', quantity(1)));

    expect(result.datetime).toBe(readBack);
    expect(result.id).toBe(41);
    expect(h.submissions[0]?.orderId).toBe(41);
  });

  it('T9: reads the clock once, under the lock, after the decision and before the insert', async () => {
    const h = harness({ history: [cashIn(1000)] });

    await h.useCase.execute(marketOrder('BUY', quantity(1)));

    expect(h.events.filter((event) => event === 'clock.now')).toHaveLength(1);
    expect(h.events.indexOf('clock.now')).toBeGreaterThan(
      h.events.indexOf('orders.findByUserInChronologicalOrder'),
    );
    expect(h.events.indexOf('clock.now')).toBeLessThan(h.events.indexOf('orders.insert'));
  });
});

describe('SubmitOrder: the availability decision (D3, D8, D30, AC-OR-04–09, AC-OR-14, AC-OR-18)', () => {
  it('AC-OR-18: a BUY by amount is judged on its effective cost, not on the amount', async () => {
    // 1000.00 @ 300.00 is 3 shares costing 900.00.
    const accepted = harness({ history: [cashIn(950)], closes: { [STOCK_ID]: '300.00' } });
    const exact = harness({ history: [cashIn(900)], closes: { [STOCK_ID]: '300.00' } });
    const short = harness({ history: [cashIn(900), cashOut(1)], closes: { [STOCK_ID]: '300.00' } });

    const command = marketOrder('BUY', amount('1000.00'));
    expect((await accepted.useCase.execute(command)).status).toBe('FILLED');
    expect((await exact.useCase.execute(command)).status).toBe('FILLED');
    expect((await short.useCase.execute(command)).status).toBe('REJECTED');
  });

  it('AC-OR-18: a SELL by amount needs only the floor quantity of shares', async () => {
    const h = harness({ history: [buy(3, '1.00')], closes: { [STOCK_ID]: '300.00' } });

    const result = await h.useCase.execute(marketOrder('SELL', amount('1199.99')));

    expect([result.status, result.size]).toEqual(['FILLED', 3n]);
  });

  it('AC-OR-05, AC-OR-14: an uncovered order is persisted REJECTED, with its identity, and nothing is thrown', async () => {
    const h = harness({ history: [cashIn(99)] });

    const result = await h.useCase.execute(marketOrder('BUY', quantity(1)));

    expect(result.status).toBe('REJECTED');
    expect([result.size, result.price.cents]).toEqual([1n, 10000n]);
    expect(h.events).toEqual(FULL_FLOW);
    expect(h.orders.map((o) => o.status)).toEqual(['REJECTED']);
    expect(h.submissions.map((s) => s.status)).toEqual(['REJECTED']);
  });

  it('AC-OR-06: a SELL above the available shares is REJECTED', async () => {
    const h = harness({ history: [buy(5, '1.00')] });

    expect((await h.useCase.execute(limitOrder('SELL', quantity(6), '1.00'))).status).toBe(
      'REJECTED',
    );
  });

  it('AC-OR-08: NEW BUYs reserve cash, including one this use case created', async () => {
    const h = harness({ history: [cashIn(1000), buy(5, '100.00', { status: 'NEW' })] });

    const first = await h.useCase.execute(
      limitOrder('BUY', quantity(3), '100.00', { idempotencyKey: 'a' }),
    );
    const second = await h.useCase.execute(
      limitOrder('BUY', quantity(3), '100.00', { idempotencyKey: 'b' }),
    );

    expect([first.status, second.status]).toEqual(['NEW', 'REJECTED']);
  });

  it('AC-OR-07: NEW SELLs reserve shares', async () => {
    const h = harness({ history: [buy(10, '1.00'), sell(5, '1.00', { status: 'NEW' })] });

    const fits = await h.useCase.execute(marketOrder('SELL', quantity(5), { idempotencyKey: 'a' }));
    const after = await h.useCase.execute(
      marketOrder('SELL', quantity(1), { idempotencyKey: 'b' }),
    );

    expect([fits.status, after.status]).toEqual(['FILLED', 'REJECTED']);
  });

  it('AC-OR-09: a cost exactly equal to the available cash is FILLED', async () => {
    const h = harness({ history: [cashIn(1000)] });

    expect((await h.useCase.execute(marketOrder('BUY', quantity(10)))).status).toBe('FILLED');
  });

  it('D30: a negative cash balance rejects any BUY and allows a covered SELL', async () => {
    const h = harness({ history: [buy(10, '1.00'), cashOut(100)] });

    const buyResult = await h.useCase.execute(
      limitOrder('BUY', quantity(1), '0.01', { idempotencyKey: 'a' }),
    );
    const sellResult = await h.useCase.execute(
      marketOrder('SELL', quantity(10), { idempotencyKey: 'b' }),
    );

    expect([buyResult.status, sellResult.status]).toEqual(['REJECTED', 'FILLED']);
  });

  it('AC-OR-14: a REJECTED order changes nothing that a later decision reads', async () => {
    const h = harness({ history: [cashIn(100)] });

    await h.useCase.execute(marketOrder('BUY', quantity(2), { idempotencyKey: 'a' }));
    const next = await h.useCase.execute(marketOrder('BUY', quantity(1), { idempotencyKey: 'b' }));

    expect(h.orders.map((o) => o.status)).toEqual(['REJECTED', 'FILLED']);
    expect(next.status).toBe('FILLED');
  });
});

describe('SubmitOrder: functional errors and their precedence (spec section 4, steps 5–10)', () => {
  it('step 5: an unknown user is 404 user-not-found from the runner; nothing runs', async () => {
    const h = harness({ users: [] });

    await expectApplicationError(
      h.useCase.execute(marketOrder('BUY', quantity(1))),
      NotFoundError,
      'user-not-found',
    );
    expect(h.events).toEqual(['lock']);
  });

  it('step 7: an unknown instrument is 404 instrument-not-found, with nothing else read or written', async () => {
    const h = harness({ instruments: [stock(OTHER_ID)] });

    await expectApplicationError(
      h.useCase.execute(marketOrder('BUY', quantity(1))),
      NotFoundError,
      'instrument-not-found',
    );
    expect(h.events).toEqual(['lock', 'submissions.find', 'instruments.findByIds', 'rollback']);
    expect([h.orders, h.submissions]).toEqual([[], []]);
  });

  it('step 7: the cash instrument is 422 cash-instrument-not-tradable', async () => {
    const h = harness({ history: [cashIn(1000)], closes: { [CASH_ID]: '1.00' } });

    await expectApplicationError(
      h.useCase.execute(marketOrder('BUY', quantity(1), { instrumentId: CASH_ID })),
      InvalidRequestError,
      'cash-instrument-not-tradable',
    );
    expect(h.events).toEqual(['lock', 'submissions.find', 'instruments.findByIds', 'rollback']);
  });

  it('D39: only the type exactly MONEDA is the cash instrument', async () => {
    const h = harness({
      history: [cashIn(1000)],
      instruments: [{ id: STOCK_ID, ticker: 'X', name: 'X', type: 'moneda' }],
    });

    expect((await h.useCase.execute(marketOrder('BUY', quantity(1)))).status).toBe('FILLED');
  });

  it('AC-OR-17: a MARKET order with no row, or a NULL, zero or negative close, is 422 price-unavailable', async () => {
    const cases: Record<number, string | null>[] = [
      {},
      { [STOCK_ID]: null },
      { [STOCK_ID]: '0' },
      { [STOCK_ID]: '-1.00' },
    ];
    for (const closes of cases) {
      const h = harness({ history: [cashIn(1000)], closes });

      await expectApplicationError(
        h.useCase.execute(marketOrder('BUY', quantity(1))),
        InvalidRequestError,
        'price-unavailable',
      );
      expect(h.events).toEqual([
        'lock',
        'submissions.find',
        'instruments.findByIds',
        'marketData.findLatestCloses',
        'rollback',
      ]);
    }
  });

  it('AC-OR-16, D43: a LIMIT order without market data is evaluated normally', async () => {
    const h = harness({ history: [cashIn(1000)], closes: {} });

    expect((await h.useCase.execute(limitOrder('BUY', quantity(1), '5.00'))).status).toBe('NEW');
    expect(h.calls['marketData.findLatestCloses']).toBeUndefined();
  });

  it('AC-OR-19: an amount that yields 0 shares is 422 zero-quantity, before the history is read', async () => {
    const h = harness({ history: [cashIn(1000)] });

    await expectApplicationError(
      h.useCase.execute(marketOrder('BUY', amount('99.99'))),
      InvalidRequestError,
      'zero-quantity',
    );
    expect(h.events).not.toContain('orders.findByUserInChronologicalOrder');
    expect(h.events.at(-1)).toBe('rollback');
  });

  it('AC-OR-19: an amount that yields more than 2147483647 shares is 422 quantity-out-of-range', async () => {
    const h = harness({ history: [cashIn(1000)] });

    await expectApplicationError(
      h.useCase.execute(limitOrder('BUY', amount('21474836.48'), '0.01')),
      InvalidRequestError,
      'quantity-out-of-range',
    );
    expect(h.events).not.toContain('orders.findByUserInChronologicalOrder');
  });

  it('accepts the largest computed quantity, 21474836.47 @ 0.01', async () => {
    const h = harness({ history: [cashIn(21474837)] });

    const result = await h.useCase.execute(limitOrder('BUY', amount('21474836.47'), '0.01'));

    expect([result.status, result.size]).toEqual(['NEW', 2147483647n]);
  });

  it('step 6 before step 7: different content under a used key is 409 even for an unknown instrument', async () => {
    const h = harness({ history: [cashIn(1000)] });
    await h.useCase.execute(marketOrder('BUY', quantity(1)));

    await expectApplicationError(
      h.useCase.execute(marketOrder('BUY', quantity(1), { instrumentId: 999 })),
      ConflictError,
      'idempotency-key-reused',
    );
  });

  it('step 6 before step 7: a replay needs no instrument, price or history', async () => {
    const h = harness({ history: [cashIn(1000)] });
    const original = await h.useCase.execute(marketOrder('BUY', quantity(1)));
    h.closes.clear();

    const replay = await h.useCase.execute(marketOrder('BUY', quantity(1)));

    expect(plain(replay)).toEqual(plain(original));
  });

  it('step 7 before step 8: the cash instrument without a price is 422 cash-instrument-not-tradable', async () => {
    const h = harness({ closes: {} });

    await expectApplicationError(
      h.useCase.execute(marketOrder('BUY', amount('1.00'), { instrumentId: CASH_ID })),
      InvalidRequestError,
      'cash-instrument-not-tradable',
    );
  });

  it('step 8 before step 9: a MARKET amount without a price is 422 price-unavailable', async () => {
    const h = harness({ closes: {} });

    await expectApplicationError(
      h.useCase.execute(marketOrder('BUY', amount('0.01'))),
      InvalidRequestError,
      'price-unavailable',
    );
  });

  it('step 9 before step 10: a zero quantity is 422 even with no cash at all', async () => {
    const h = harness({ history: [] });

    await expectApplicationError(
      h.useCase.execute(limitOrder('BUY', amount('0.01'), '0.02')),
      InvalidRequestError,
      'zero-quantity',
    );
    expect(h.orders).toEqual([]);
  });
});

describe('SubmitOrder: idempotency (D41, T6, T7, INV-I1–I4)', () => {
  it.each([
    ['FILLED', marketOrder('BUY', quantity(10)), [cashIn(1000)]],
    ['NEW', limitOrder('BUY', quantity(10), '100.00'), [cashIn(1000)]],
    ['REJECTED', marketOrder('BUY', quantity(11)), [cashIn(1000)]],
  ] as const)(
    'AC-OR-31: a %s order is replayed with the original result, reading and writing nothing else',
    async (status, command, history) => {
      const h = harness({ history });
      const original = await h.useCase.execute(command);
      expect(original.status).toBe(status);
      h.events.length = 0;

      const replay = await h.useCase.execute(command);

      expect(plain(replay)).toEqual(plain(original));
      expect(h.events).toEqual(['lock', 'submissions.find', 'commit']);
      expect([h.orders.length, h.submissions.length]).toEqual([1, 1]);
    },
  );

  it('AC-OR-31: an amount command is replayed too', async () => {
    const h = harness({ history: [cashIn(1000)], closes: { [STOCK_ID]: '300.00' } });
    const original = await h.useCase.execute(marketOrder('BUY', amount('1000.00')));
    h.events.length = 0;

    const replay = await h.useCase.execute(marketOrder('BUY', amount('1000')));

    expect(plain(replay)).toEqual(plain(original));
    expect(h.events).toEqual(['lock', 'submissions.find', 'commit']);
  });

  it('AC-OR-32: the replay keeps the original status after the order was cancelled', async () => {
    const h = harness({ history: [cashIn(1000)] });
    const command = limitOrder('BUY', quantity(1), '100.00');
    await h.useCase.execute(command);
    const stored = h.orders[0];
    if (stored === undefined) throw new Error('no order');
    stored.status = 'CANCELLED';

    expect((await h.useCase.execute(command)).status).toBe('NEW');
  });

  it('INV-I3: a REJECTED order stays REJECTED on replay even once the cash is enough', async () => {
    const h = harness({ history: [] });
    const command = marketOrder('BUY', quantity(1));
    expect((await h.useCase.execute(command)).status).toBe('REJECTED');
    h.history.push(cashIn(1000));

    expect((await h.useCase.execute(command)).status).toBe('REJECTED');
    expect(h.orders).toHaveLength(1);
  });

  it('AC-OR-39: a MARKET replay keeps the original price after the market data changes', async () => {
    const h = harness({ history: [cashIn(1000)], closes: { [STOCK_ID]: '100.00' } });
    const command = marketOrder('BUY', quantity(1));
    await h.useCase.execute(command);
    h.closes.set(STOCK_ID, money('250.00'));

    expect((await h.useCase.execute(command)).price.cents).toBe(10000n);
  });

  const ORIGINAL = limitOrder('BUY', quantity(3), '100.00');
  it.each([
    ['instrument', limitOrder('BUY', quantity(3), '100.00', { instrumentId: OTHER_ID })],
    ['side', limitOrder('SELL', quantity(3), '100.00')],
    ['type', marketOrder('BUY', quantity(3))],
    ['limit price', limitOrder('BUY', quantity(3), '100.01')],
    ['quantity', limitOrder('BUY', quantity(4), '100.00')],
    [
      'mode: an amount that yields the same quantity',
      limitOrder('BUY', amount('300.00'), '100.00'),
    ],
  ])(
    'AC-OR-33: a different %s under the same key is 409, with nothing else read or written',
    async (_, command) => {
      const h = harness({ history: [cashIn(1000), buy(10, '1.00')] });
      const original = await h.useCase.execute(ORIGINAL);
      h.events.length = 0;

      await expectApplicationError(
        h.useCase.execute(command),
        ConflictError,
        'idempotency-key-reused',
      );

      expect(h.events).toEqual(['lock', 'submissions.find', 'rollback']);
      expect([h.orders.length, h.submissions.length]).toEqual([1, 1]);
      expect(plain(await h.useCase.execute(ORIGINAL))).toEqual(plain(original));
    },
  );

  it.each([
    ['amount', marketOrder('BUY', amount('1000.01'))],
    ['mode: a quantity equal to the computed one', marketOrder('BUY', quantity(3))],
  ])('AC-OR-33: an amount command with a different %s is 409', async (_, command) => {
    const h = harness({ history: [cashIn(1000)], closes: { [STOCK_ID]: '300.00' } });
    await h.useCase.execute(marketOrder('BUY', amount('1000.00')));

    await expectApplicationError(
      h.useCase.execute(command),
      ConflictError,
      'idempotency-key-reused',
    );
    expect(h.orders).toHaveLength(1);
  });

  it('AC-OR-34: the same key under another user is another identity', async () => {
    const h = harness({ history: [cashIn(1000)] });

    const mine = await h.useCase.execute(limitOrder('BUY', quantity(1), '1.00'));
    const theirs = await h.useCase.execute(
      limitOrder('SELL', quantity(1), '1.00', { userId: OTHER_USER_ID }),
    );

    expect([mine.status, theirs.status]).toEqual(['NEW', 'REJECTED']);
    expect(h.submissions.map((s) => [s.userId, s.idempotencyKey])).toEqual([
      [USER_ID, KEY],
      [OTHER_USER_ID, KEY],
    ]);
  });

  it('SO-C4: a functional error consumes no identity: the key then creates an order', async () => {
    const h = harness({ history: [cashIn(1000)] });
    await expectApplicationError(
      h.useCase.execute(marketOrder('BUY', amount('99.99'))),
      InvalidRequestError,
      'zero-quantity',
    );
    await expectApplicationError(
      h.useCase.execute(marketOrder('BUY', quantity(1), { instrumentId: 999 })),
      NotFoundError,
      'instrument-not-found',
    );

    expect((await h.useCase.execute(marketOrder('BUY', quantity(2)))).status).toBe('FILLED');
    expect(h.submissions).toHaveLength(1);
  });

  it('a REJECTED order consumes its identity: different content under its key is 409', async () => {
    const h = harness({ history: [] });
    await h.useCase.execute(marketOrder('BUY', quantity(1)));

    await expectApplicationError(
      h.useCase.execute(marketOrder('BUY', quantity(2))),
      ConflictError,
      'idempotency-key-reused',
    );
  });
});

describe('matchesSubmission (D41, T7)', () => {
  const recorded = (
    order: Partial<RecordedSubmission['order']> = {},
    rest: Partial<Omit<RecordedSubmission, 'order'>> = {},
  ): RecordedSubmission => ({
    order: {
      id: 1,
      instrumentId: STOCK_ID,
      side: 'BUY',
      type: 'LIMIT',
      size: 3n,
      price: money('100.00'),
      datetime: NOW,
      ...order,
    },
    amount: null,
    originalStatus: 'NEW',
    ...rest,
  });

  it('is true for the same content, compared by value', () => {
    expect(matchesSubmission(limitOrder('BUY', quantity(3), '100'), recorded())).toBe(true);
    expect(
      matchesSubmission(
        marketOrder('SELL', amount('1000')),
        recorded(
          { type: 'MARKET', side: 'SELL', price: money('7.77') },
          { amount: money('1000.00') },
        ),
      ),
    ).toBe(true);
  });

  it('ignores the MARKET execution price: the command has none', () => {
    expect(
      matchesSubmission(
        marketOrder('BUY', quantity(3)),
        recorded({ type: 'MARKET', price: money('1.23') }),
      ),
    ).toBe(true);
  });

  it('is false when any compared field differs', () => {
    const command = limitOrder('BUY', quantity(3), '100.00');
    expect(matchesSubmission(command, recorded({ instrumentId: OTHER_ID }))).toBe(false);
    expect(matchesSubmission(command, recorded({ side: 'SELL' }))).toBe(false);
    expect(matchesSubmission(command, recorded({ type: 'MARKET' }))).toBe(false);
    expect(matchesSubmission(command, recorded({ price: money('100.01') }))).toBe(false);
    expect(matchesSubmission(command, recorded({ size: 4n }))).toBe(false);
  });

  it('tells the modes apart, even when they yield the same order', () => {
    expect(
      matchesSubmission(
        limitOrder('BUY', quantity(3), '100.00'),
        recorded({}, { amount: money('300.00') }),
      ),
    ).toBe(false);
    expect(matchesSubmission(limitOrder('BUY', amount('300.00'), '100.00'), recorded())).toBe(
      false,
    );
    expect(
      matchesSubmission(
        limitOrder('BUY', amount('300.00'), '100.00'),
        recorded({}, { amount: money('300.01') }),
      ),
    ).toBe(false);
  });
});

describe('assertValidSubmittedOrder (T12)', () => {
  const valid: SubmittedOrder = {
    id: 1,
    userId: USER_ID,
    instrumentId: STOCK_ID,
    side: 'BUY',
    type: 'MARKET',
    status: 'FILLED',
    size: 1n,
    price: money('0.01'),
    datetime: NOW,
  };
  const invalid = (changes: Record<string, unknown>): SubmittedOrder =>
    Object.assign({}, valid, changes);

  it('accepts every bound of the ranges', () => {
    expect(() => assertValidSubmittedOrder(valid, USER_ID)).not.toThrow();
    const largest = invalid({
      id: 2147483647,
      userId: 2147483647,
      instrumentId: 2147483647,
      size: 2147483647n,
      price: money('99999999.99'),
      type: 'LIMIT',
      status: 'NEW',
    });
    expect(() => assertValidSubmittedOrder(largest, 2147483647)).not.toThrow();
    for (const [type, status] of [
      ['MARKET', 'REJECTED'],
      ['LIMIT', 'REJECTED'],
    ]) {
      expect(() => assertValidSubmittedOrder(invalid({ type, status }), USER_ID)).not.toThrow();
    }
  });

  it.each([
    ['an id of 0', { id: 0 }],
    ['a fractional id', { id: 1.5 }],
    ['an id above 2^31 − 1', { id: 2147483648 }],
    ['an unsafe user id', { userId: Number.MAX_SAFE_INTEGER + 2 }],
    ['an instrument id of −1', { instrumentId: -1 }],
    ['a NaN instrument id', { instrumentId: Number.NaN }],
    ['a cash side', { side: 'CASH_IN' }],
    ['an unknown type', { type: 'STOP' }],
    ['a CANCELLED status', { status: 'CANCELLED' }],
    ['a MARKET order created NEW (INV-O4)', { type: 'MARKET', status: 'NEW' }],
    ['a LIMIT order created FILLED (INV-O4)', { type: 'LIMIT', status: 'FILLED' }],
    ['a size of 0', { size: 0n }],
    ['a size above 2^31 − 1', { size: 2147483648n }],
    ['a price of 0', { price: money('0') }],
    ['a negative price', { price: money('-0.01') }],
    ['a price above 99999999.99', { price: Money.fromCents(10000000000n) }],
    ['an invalid date', { datetime: new Date(Number.NaN) }],
    ['a datetime that is not a Date', { datetime: '2026-12-09T15:04:05.123Z' }],
  ])('rejects %s, with a static message', (_, changes) => {
    expect(() => assertValidSubmittedOrder(invalid(changes), USER_ID)).toThrow(
      InvalidSubmittedOrderError,
    );
  });

  it("rejects an order of another user than the command's", () => {
    expect(() => assertValidSubmittedOrder(valid, OTHER_USER_ID)).toThrow(
      new InvalidSubmittedOrderError('submitted order belongs to another user'),
    );
  });

  it('runs on a replay before the commit: an invalid stored identity is a 500 and nothing commits', async () => {
    const stored: RecordedSubmission = {
      order: {
        id: 1,
        instrumentId: STOCK_ID,
        side: 'BUY',
        type: 'MARKET',
        size: 1n,
        price: money('1.00'),
        datetime: NOW,
      },
      amount: null,
      originalStatus: 'NEW',
    };
    const h = harness({ recorded: stored });

    const error = await rejection(h.useCase.execute(marketOrder('BUY', quantity(1))));

    expect(error).toBeInstanceOf(InvalidSubmittedOrderError);
    expect(h.events).toEqual(['lock', 'submissions.find', 'rollback']);
  });

  it.each([
    ['an id of 0', { id: 0, datetime: NOW }],
    ['an invalid datetime', { id: 1, datetime: new Date(Number.NaN) }],
  ])(
    'runs on a new result before the commit: %s from the writer rolls back both writes',
    async (_, inserted) => {
      const h = harness({ history: [cashIn(1000)], inserted });

      const error = await rejection(h.useCase.execute(marketOrder('BUY', quantity(1))));

      expect(error).toBeInstanceOf(InvalidSubmittedOrderError);
      expect(h.events.slice(-3)).toEqual(['orders.insert', 'submissions.record', 'rollback']);
      expect([h.orders, h.submissions]).toEqual([[], []]);
    },
  );
});

describe('SubmitOrder: failures propagate and roll back (D18, D45, AC-OR-37)', () => {
  it('a failed order insert rolls back, and the identity is never recorded', async () => {
    const failure = new Error('insert failed');
    const h = harness({ history: [cashIn(1000)], failures: { 'orders.insert': failure } });

    expect(await rejection(h.useCase.execute(marketOrder('BUY', quantity(1))))).toBe(failure);
    expect(h.events.slice(-2)).toEqual(['orders.insert', 'rollback']);
    expect([h.orders, h.submissions]).toEqual([[], []]);
  });

  it('CS-10: a failed identity record rolls back the order too', async () => {
    const failure = new Error('record failed');
    const h = harness({ history: [cashIn(1000)], failures: { 'submissions.record': failure } });

    expect(await rejection(h.useCase.execute(marketOrder('BUY', quantity(1))))).toBe(failure);
    expect(h.events.slice(-3)).toEqual(['orders.insert', 'submissions.record', 'rollback']);
    expect([h.orders, h.submissions]).toEqual([[], []]);
  });

  it.each([
    'submissions.find',
    'instruments.findByIds',
    'marketData.findLatestCloses',
    'orders.findByUserInChronologicalOrder',
  ])(
    'an invalid stored row reported by %s propagates as is, with nothing written',
    async (name) => {
      const failure = new Error('stored order price is not positive');
      const h = harness({ history: [cashIn(1000)], failures: { [name]: failure } });

      expect(await rejection(h.useCase.execute(marketOrder('BUY', quantity(1))))).toBe(failure);
      expect(h.events.at(-1)).toBe('rollback');
      expect(h.events).not.toContain('orders.insert');
    },
  );

  it('assertStorableOrder: a quantity no request could carry is an internal error before any write', async () => {
    const h = harness({ history: [cashIn(100000000)] });

    const error = await rejection(
      h.useCase.execute(limitOrder('BUY', quantity(2147483648n), '0.01')),
    );

    expect(error).toBeInstanceOf(DomainError);
    expect(h.events).toContain('clock.now');
    expect(h.events).not.toContain('orders.insert');
    expect(h.events.at(-1)).toBe('rollback');
  });

  it('a lock failure propagates unchanged and the work never runs', async () => {
    const failure = new TemporarilyUnavailableError('temporarily-unavailable', 'Try again');
    const h = harness({ lockFailure: failure });

    expect(await rejection(h.useCase.execute(marketOrder('BUY', quantity(1))))).toBe(failure);
    expect(h.events).toEqual(['lock']);
  });

  it('a commit failure propagates unchanged: never reclassified, no result returned', async () => {
    const failure = new Error('commit outcome unknown');
    const h = harness({ history: [cashIn(1000)], commitFailure: failure });

    expect(await rejection(h.useCase.execute(marketOrder('BUY', quantity(1))))).toBe(failure);
    expect(h.events.at(-1)).toBe('commit failed');
  });

  it('a replay whose commit fails propagates the failure too', async () => {
    const failure = new Error('commit outcome unknown');
    const h = harness({
      commitFailure: failure,
      recorded: {
        order: {
          id: 1,
          instrumentId: STOCK_ID,
          side: 'BUY',
          type: 'MARKET',
          size: 1n,
          price: money('1.00'),
          datetime: NOW,
        },
        amount: null,
        originalStatus: 'FILLED',
      },
    });

    expect(await rejection(h.useCase.execute(marketOrder('BUY', quantity(1))))).toBe(failure);
  });
});
