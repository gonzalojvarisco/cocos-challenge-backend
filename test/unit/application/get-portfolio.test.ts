import { describe, expect, it } from 'vitest';
import { NotFoundError } from '../../../src/application/errors/application-errors.js';
import type {
  ReadRepositories,
  ReadTransactionRunner,
} from '../../../src/application/ports/read-transaction-runner.js';
import { GetPortfolio } from '../../../src/application/use-cases/get-portfolio.js';
import type { AccountOrder } from '../../../src/domain/account/account-state.js';
import type { Instrument } from '../../../src/domain/instrument/instrument.js';
import { DomainError } from '../../../src/domain/shared/domain-error.js';
import { Money } from '../../../src/domain/shared/money.js';
import {
  buy,
  CASH_ID,
  CASH_INSTRUMENT,
  cashIn,
  cents,
  sell,
  stock,
  STOCK_ID,
} from '../../support/account-orders.js';

/*
 * GetPortfolio with in-memory fakes (portfolio plan, sections 5 and 10). The
 * fake runner records every event in order; a repository called outside
 * `runReadOnly` throws. Nothing here reads a database.
 */

const USER_ID = 7;
const OTHER_ID = 20;
const SOLD_ID = 30;

interface StoredData {
  readonly users?: readonly number[];
  readonly orders?: readonly AccountOrder[];
  readonly instruments?: readonly Instrument[];
  readonly closes?: Record<number, string | null>;
  /** Makes the orders query fail with this error. */
  readonly ordersFailure?: Error;
}

interface Fake {
  readonly useCase: GetPortfolio;
  /** `begin`, each repository call, then `commit` or `rollback`. */
  readonly events: string[];
  /** The id lists passed to `findByIds` and `findLatestCloses`. */
  readonly requested: { instruments: number[][]; closes: number[][] };
}

function fake(data: StoredData = {}): Fake {
  const events: string[] = [];
  const requested: Fake['requested'] = { instruments: [], closes: [] };
  let open = false;
  const query = (name: string): void => {
    if (!open) throw new Error(`${name} called outside runReadOnly`);
    events.push(name);
  };

  const repositories: ReadRepositories = {
    users: {
      exists: (userId) => {
        query('users.exists');
        return Promise.resolve((data.users ?? [USER_ID]).includes(userId));
      },
    },
    orders: {
      findByUserInChronologicalOrder: () => {
        query('orders.findByUserInChronologicalOrder');
        if (data.ordersFailure !== undefined) return Promise.reject(data.ordersFailure);
        return Promise.resolve(data.orders ?? []);
      },
    },
    instruments: {
      findByIds: (ids) => {
        query('instruments.findByIds');
        requested.instruments.push([...ids]);
        return Promise.resolve((data.instruments ?? []).filter((i) => ids.includes(i.id)));
      },
    },
    marketData: {
      findLatestCloses: (ids) => {
        query('marketData.findLatestCloses');
        requested.closes.push([...ids]);
        const stored = Object.entries(data.closes ?? {}).map(
          ([id, close]) => [Number(id), close === null ? null : Money.parse(close)] as const,
        );
        return Promise.resolve(new Map(stored.filter(([id]) => ids.includes(id))));
      },
    },
  };

  const runner: ReadTransactionRunner = {
    runReadOnly: async <T>(work: (r: ReadRepositories) => Promise<T>): Promise<T> => {
      events.push('begin');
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

  return { useCase: new GetPortfolio(runner), events, requested };
}

const ALL_QUERIES = [
  'begin',
  'users.exists',
  'orders.findByUserInChronologicalOrder',
  'instruments.findByIds',
  'marketData.findLatestCloses',
  'commit',
];

describe('GetPortfolio: unknown user', () => {
  it('AC-PF-11, AC-PF-15: throws user-not-found after the existence check, with no further query', async () => {
    const { useCase, events } = fake({ users: [] });

    const error = await useCase.execute(USER_ID).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(NotFoundError);
    expect(error).toMatchObject({ code: 'user-not-found', message: 'User not found' });
    expect(events).toEqual(['begin', 'users.exists', 'rollback']);
  });
});

describe('GetPortfolio: one snapshot, no N+1, no empty queries (T1, T5)', () => {
  it('runs every query inside runReadOnly, in the order of the plan', async () => {
    const { useCase, events } = fake({
      orders: [cashIn(1000), buy(5, '100.00')],
      instruments: [CASH_INSTRUMENT, stock(STOCK_ID)],
      closes: { [STOCK_ID]: '120.00' },
    });

    await useCase.execute(USER_ID);

    expect(events).toEqual(ALL_QUERIES);
  });

  it('calls each repository method once, whatever the number of orders and instruments', async () => {
    const orders: AccountOrder[] = [cashIn(1_000_000)];
    for (let round = 0; round < 50; round += 1) {
      for (const instrumentId of [STOCK_ID, OTHER_ID, SOLD_ID]) {
        orders.push(buy(2, '10.00', { instrumentId }), sell(1, '11.00', { instrumentId }));
      }
    }
    const { useCase, events, requested } = fake({
      orders,
      instruments: [stock(STOCK_ID), stock(OTHER_ID), stock(SOLD_ID)],
      closes: { [STOCK_ID]: '12.00', [OTHER_ID]: '13.00', [SOLD_ID]: '14.00' },
    });

    const portfolio = await useCase.execute(USER_ID);

    expect(events).toEqual(ALL_QUERIES);
    expect(requested.instruments).toEqual([[STOCK_ID, OTHER_ID, SOLD_ID]]);
    expect(requested.closes).toEqual([[STOCK_ID, OTHER_ID, SOLD_ID]]);
    expect(portfolio.positions.map((p) => p.quantity)).toEqual([50n, 50n, 50n]);
  });

  it('reads only held instruments, and prices only listed ones: never the cash instrument', async () => {
    const { useCase, requested } = fake({
      orders: [
        cashIn(1000),
        buy(1, '1.00', { instrumentId: CASH_ID }), // historical BUY on the cash instrument (D39)
        buy(5, '100.00'),
        buy(3, '10.00', { instrumentId: SOLD_ID }),
        sell(3, '12.00', { instrumentId: SOLD_ID }), // sold out: holding 0
        sell(2, '50.00', { instrumentId: OTHER_ID, status: 'NEW' }), // reservation, no holding
      ],
      instruments: [CASH_INSTRUMENT, stock(STOCK_ID), stock(OTHER_ID), stock(SOLD_ID)],
      closes: { [STOCK_ID]: '120.00' },
    });

    const portfolio = await useCase.execute(USER_ID);

    expect(requested.instruments).toEqual([[CASH_ID, STOCK_ID]]);
    expect(requested.closes).toEqual([[STOCK_ID]]);
    expect(portfolio.positions.map((p) => p.instrumentId)).toEqual([STOCK_ID]);
  });

  it('skips both lookups when nothing is held', async () => {
    const { useCase, events } = fake({
      orders: [
        cashIn(1000),
        buy(4, '10.00'),
        sell(4, '11.00'),
        sell(1, '11.00', { instrumentId: OTHER_ID, status: 'NEW' }),
      ],
    });

    const portfolio = await useCase.execute(USER_ID);

    expect(events).toEqual([
      'begin',
      'users.exists',
      'orders.findByUserInChronologicalOrder',
      'commit',
    ]);
    expect(portfolio.positions).toEqual([]);
  });

  it('skips both lookups for a user with no orders (SC-08)', async () => {
    const { useCase, events } = fake();

    const portfolio = await useCase.execute(USER_ID);

    expect(events).toEqual([
      'begin',
      'users.exists',
      'orders.findByUserInChronologicalOrder',
      'commit',
    ]);
    expect(portfolio).toMatchObject({ positions: [], partialValuation: false });
    expect(portfolio.totalValue.cents).toBe(0n);
  });

  it('skips the price lookup when only the cash instrument is held', async () => {
    const { useCase, events, requested } = fake({
      orders: [cashIn(1000), buy(10, '1.00', { instrumentId: CASH_ID })],
      instruments: [CASH_INSTRUMENT],
    });

    const portfolio = await useCase.execute(USER_ID);

    expect(events).toEqual([
      'begin',
      'users.exists',
      'orders.findByUserInChronologicalOrder',
      'instruments.findByIds',
      'commit',
    ]);
    expect(requested.instruments).toEqual([[CASH_ID]]);
    expect(portfolio.positions).toEqual([]);
  });
});

describe('GetPortfolio: an entry in closes for every requested price (plan, section 5)', () => {
  it('AC-PF-09: an instrument requested without marketdata rows is a legitimate partial valuation', async () => {
    const { useCase, requested } = fake({
      orders: [cashIn(1000), buy(5, '100.00'), buy(2, '10.00', { instrumentId: OTHER_ID })],
      instruments: [stock(STOCK_ID), stock(OTHER_ID)],
      closes: { [STOCK_ID]: '120.00' }, // OTHER_ID has no rows: the repository omits it
    });

    const portfolio = await useCase.execute(USER_ID);

    expect(requested.closes).toEqual([[STOCK_ID, OTHER_ID]]);
    expect(portfolio.positions.map((p) => [p.instrumentId, p.marketValue?.cents ?? null])).toEqual([
      [STOCK_ID, cents('600')],
      [OTHER_ID, null],
    ]);
    expect(portfolio.partialValuation).toBe(true);
    expect(portfolio.totalValue.cents).toBe(cents('480') + cents('600'));
  });

  it('keeps the returned closes as they are: prices, and NULL, zero and negative closes (D38)', async () => {
    const { useCase } = fake({
      orders: [
        cashIn(1000),
        buy(5, '100.00'),
        buy(1, '10.00', { instrumentId: OTHER_ID }),
        buy(1, '10.00', { instrumentId: SOLD_ID }),
      ],
      instruments: [stock(STOCK_ID), stock(OTHER_ID), stock(SOLD_ID)],
      closes: { [STOCK_ID]: '120.01', [OTHER_ID]: null, [SOLD_ID]: '-5.00' },
    });

    const portfolio = await useCase.execute(USER_ID);

    expect(portfolio.positions.map((p) => p.marketValue?.cents ?? null)).toEqual([
      5n * cents('120.01'),
      null,
      null,
    ]);
    expect(portfolio.partialValuation).toBe(true);
  });

  it('needs no price entry for the cash instrument or for holdings ≤ 0', async () => {
    const { useCase, events } = fake({
      orders: [
        cashIn(1000),
        buy(10, '1.00', { instrumentId: CASH_ID }),
        buy(5, '10.00'),
        sell(5, '11.00'),
      ],
      instruments: [CASH_INSTRUMENT, stock(STOCK_ID)],
    });

    const portfolio = await useCase.execute(USER_ID);

    expect(events).not.toContain('marketData.findLatestCloses');
    expect(portfolio).toMatchObject({ positions: [], partialValuation: false });
  });
});

describe('GetPortfolio: valuation after the snapshot', () => {
  it('values the portfolio after runReadOnly resolves', async () => {
    // A held instrument missing from the lookup makes the valuation throw.
    // The snapshot has already committed: the valuation ran outside it.
    const { useCase, events } = fake({
      orders: [cashIn(1000), buy(5, '100.00')],
      instruments: [],
    });

    await expect(useCase.execute(USER_ID)).rejects.toThrow(
      new DomainError('held instrument is missing'),
    );
    expect(events.at(-1)).toBe('commit');
  });

  it('AC-PF-02: returns the valued portfolio', async () => {
    const { useCase } = fake({
      orders: [cashIn(1000), buy(5, '100.00')],
      instruments: [CASH_INSTRUMENT, stock(STOCK_ID)],
      closes: { [STOCK_ID]: '120.00' },
    });

    const portfolio = await useCase.execute(USER_ID);

    expect(portfolio.cashBalance.cents).toBe(cents('500'));
    expect(portfolio.totalValue.cents).toBe(cents('1100'));
    expect(portfolio.positions).toHaveLength(1);
    expect(portfolio.positions[0]?.marketValue?.cents).toBe(cents('600'));
  });

  it('propagates a repository failure unchanged, and the snapshot rolls back', async () => {
    const failure = new Error('database unavailable');
    const { useCase, events } = fake({ ordersFailure: failure });

    await expect(useCase.execute(USER_ID)).rejects.toBe(failure);
    expect(events).toEqual([
      'begin',
      'users.exists',
      'orders.findByUserInChronologicalOrder',
      'rollback',
    ]);
  });
});
