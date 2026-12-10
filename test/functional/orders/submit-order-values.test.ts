import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
import type { Application } from '../../../src/composition-root.js';
import {
  createDatabase,
  type DatabaseConnection,
} from '../../../src/infrastructure/persistence/database.js';
import { truncateDataTables } from '../../support/database.js';
import {
  persistedCounts,
  postOrder,
  startOrderApplication,
  storedOrders,
} from '../../support/order-app.js';
import { createAccount, getPortfolio, type Account } from '../../support/portfolio-app.js';
import { createInstrument } from '../../support/portfolio-fixtures.js';
import { silentLogger } from '../../support/silent-logger.js';

/*
 * The financial outcomes of a submission (AC-OR-01 to AC-OR-10, AC-OR-14 to
 * AC-OR-19, AC-OR-25) and the edge cases of spec section 8, on the real
 * application and PostgreSQL. Every test creates its own account.
 */

const databaseUrl = inject('databaseUrl');
const D0 = '2026-01-01';
const D1 = '2026-01-02';
let fixtures: DatabaseConnection;
let application: Application;

beforeAll(() => {
  fixtures = createDatabase({ url: databaseUrl, poolMax: 2, logger: silentLogger() });
  application = startOrderApplication(databaseUrl);
});

afterAll(async () => {
  await application.close();
  await fixtures.close();
});

beforeEach(async () => {
  await truncateDataTables(databaseUrl);
});

interface OrderBody {
  readonly status: string;
  readonly quantity: number;
  readonly price: number;
}

/** Submits an order, asserts the `201`, and returns its body. */
async function submit(
  account: Account,
  fields: Record<string, unknown>,
  key = `k-${Math.random().toString(36).slice(2)}`,
): Promise<OrderBody> {
  const response = await postOrder(application.app, account.userId, fields, key);
  expect(response.status, response.text).toBe(201);
  return response.body as OrderBody;
}

/** The last order stored for the account. */
async function lastStored(account: Account) {
  const rows = await storedOrders(fixtures.db, account.userId);
  return rows.at(-1);
}

async function portfolio(account: Account): Promise<Record<string, unknown>> {
  const response = await getPortfolio(application.app, account.userId);
  expect(response.status).toBe(200);
  return response.body as Record<string, unknown>;
}

/** An account with the given whole-peso cash and a stock whose latest close is `close`. */
async function accountWith(
  cash: number,
  close: string | null,
): Promise<{ account: Account; stock: number }> {
  const account = await createAccount(fixtures.db);
  const stock = await account.stock();
  if (cash > 0) await account.cashIn(cash);
  if (close !== null) await account.close(stock, D1, close);
  return { account, stock };
}

describe('BUY (AC-OR-01 to AC-OR-05, AC-OR-08, AC-OR-09)', () => {
  it('AC-OR-01: a MARKET BUY by quantity is FILLED at the latest price', async () => {
    const { account, stock } = await accountWith(1000, '300.00');
    await account.close(stock, D0, '250.00');

    const order = await submit(account, {
      instrumentId: stock,
      side: 'BUY',
      type: 'MARKET',
      quantity: 2,
    });

    expect(order).toMatchObject({ status: 'FILLED', quantity: 2, price: 300 });
    expect(await lastStored(account)).toMatchObject({
      instrumentId: stock,
      side: 'BUY',
      type: 'MARKET',
      status: 'FILLED',
      size: 2,
      price: '300.00',
    });
  });

  it('AC-OR-02: a MARKET BUY by amount 1000 at 300 is 3 shares; the remainder is unused', async () => {
    const { account, stock } = await accountWith(1000, '300.00');

    const order = await submit(account, {
      instrumentId: stock,
      side: 'BUY',
      type: 'MARKET',
      amount: 1000,
    });

    expect(order).toMatchObject({ status: 'FILLED', quantity: 3, price: 300 });
    expect(await portfolio(account)).toMatchObject({ cashBalance: 100, availableCash: 100 });
  });

  it('AC-OR-03, AC-OR-04: a LIMIT BUY by amount 1000 at 400 is 2 shares, NEW, reserving 800', async () => {
    const { account, stock } = await accountWith(1000, '300.00');

    const order = await submit(account, {
      instrumentId: stock,
      side: 'BUY',
      type: 'LIMIT',
      amount: 1000,
      price: 400,
    });

    expect(order).toMatchObject({ status: 'NEW', quantity: 2, price: 400 });
    expect(await lastStored(account)).toMatchObject({
      status: 'NEW',
      type: 'LIMIT',
      size: 2,
      price: '400.00',
    });
    expect(await portfolio(account)).toMatchObject({
      cashBalance: 1000,
      reservedCash: 800,
      availableCash: 200,
    });
  });

  it('AC-OR-05: with 999.99 available, a BUY of 10 at 100 is REJECTED storing 10 and 100, with no effect', async () => {
    const { account, stock } = await accountWith(1000, '100.00');
    const other = await account.stock('OTH');
    await account.buy(other, 1, '0.01');
    const before = await portfolio(account);
    expect(before).toMatchObject({ availableCash: 999.99 });

    const order = await submit(account, {
      instrumentId: stock,
      side: 'BUY',
      type: 'MARKET',
      quantity: 10,
    });

    expect(order).toMatchObject({ status: 'REJECTED', quantity: 10, price: 100 });
    expect(await lastStored(account)).toMatchObject({
      status: 'REJECTED',
      size: 10,
      price: '100.00',
    });
    expect(await portfolio(account)).toStrictEqual(before);
  });

  it('AC-OR-08: with cash reserved by a NEW BUY, only the remaining cash counts', async () => {
    const { account, stock } = await accountWith(1000, '100.00');
    await account.buy(stock, 6, '100.00', 'NEW');

    const above = await submit(account, {
      instrumentId: stock,
      side: 'BUY',
      type: 'MARKET',
      quantity: 5,
    });
    const within = await submit(account, {
      instrumentId: stock,
      side: 'BUY',
      type: 'MARKET',
      quantity: 4,
    });

    expect(above.status).toBe('REJECTED');
    expect(within.status).toBe('FILLED');
  });

  it('AC-OR-09: a BUY whose cost equals the available cash is accepted', async () => {
    const { account, stock } = await accountWith(1000, '100.00');

    const order = await submit(account, {
      instrumentId: stock,
      side: 'BUY',
      type: 'MARKET',
      quantity: 10,
    });

    expect(order).toMatchObject({ status: 'FILLED', quantity: 10 });
    expect(await portfolio(account)).toMatchObject({ availableCash: 0 });
  });

  it('AC-OR-18: a BUY is judged on its cost, not on the amount (amount 1000.01 at 100 with 1000)', async () => {
    const { account, stock } = await accountWith(1000, '100.00');

    const order = await submit(account, {
      instrumentId: stock,
      side: 'BUY',
      type: 'MARKET',
      amount: 1000.01,
    });

    expect(order).toMatchObject({ status: 'FILLED', quantity: 10, price: 100 });
  });

  it('INV-N3: 0.30 available from cents, a BUY of 3 at 0.10 is accepted exactly; one more is REJECTED', async () => {
    const { account, stock } = await accountWith(1, '0.10');
    const other = await account.stock('OTH');
    await account.buy(other, 1, '0.70');

    const exact = await submit(account, {
      instrumentId: stock,
      side: 'BUY',
      type: 'MARKET',
      quantity: 3,
    });
    const more = await submit(account, {
      instrumentId: stock,
      side: 'BUY',
      type: 'MARKET',
      quantity: 1,
    });

    expect(exact).toMatchObject({ status: 'FILLED', quantity: 3, price: 0.1 });
    expect(more.status).toBe('REJECTED');
    expect(await portfolio(account)).toMatchObject({ cashBalance: 0, availableCash: 0 });
  });
});

describe('SELL (AC-OR-06, AC-OR-07, AC-OR-10)', () => {
  async function holder(): Promise<{ account: Account; stock: number }> {
    const { account, stock } = await accountWith(100, '50.00');
    await account.buy(stock, 100, '1.00');
    return { account, stock };
  }

  it('AC-OR-06: a SELL above the available shares is REJECTED', async () => {
    const { account, stock } = await holder();

    const order = await submit(account, {
      instrumentId: stock,
      side: 'SELL',
      type: 'MARKET',
      quantity: 101,
    });

    expect(order).toMatchObject({ status: 'REJECTED', quantity: 101, price: 50 });
  });

  it('AC-OR-07: with shares reserved by a NEW SELL, only the remaining shares count', async () => {
    const { account, stock } = await holder();
    await account.sell(stock, 60, '70.00', 'NEW');

    const above = await submit(account, {
      instrumentId: stock,
      side: 'SELL',
      type: 'MARKET',
      quantity: 41,
    });
    const within = await submit(account, {
      instrumentId: stock,
      side: 'SELL',
      type: 'MARKET',
      quantity: 40,
    });

    expect(above.status).toBe('REJECTED');
    expect(within.status).toBe('FILLED');
  });

  it('AC-OR-10: a MARKET SELL within the available shares is FILLED at the latest price', async () => {
    const { account, stock } = await holder();

    const order = await submit(account, {
      instrumentId: stock,
      side: 'SELL',
      type: 'MARKET',
      quantity: 30,
    });

    expect(order).toMatchObject({ status: 'FILLED', quantity: 30, price: 50 });
    expect(await lastStored(account)).toMatchObject({
      side: 'SELL',
      status: 'FILLED',
      size: 30,
      price: '50.00',
    });
  });

  it('selling the whole holding is accepted', async () => {
    const { account, stock } = await holder();

    const order = await submit(account, {
      instrumentId: stock,
      side: 'SELL',
      type: 'MARKET',
      quantity: 100,
    });

    const more = await submit(account, {
      instrumentId: stock,
      side: 'SELL',
      type: 'MARKET',
      quantity: 1,
    });

    expect(order.status).toBe('FILLED');
    expect(more.status).toBe('REJECTED');
  });

  it('AC-OR-18: a SELL by amount 1000 at 300 sells 3 shares (D44)', async () => {
    const { account, stock } = await accountWith(100, '300.00');
    await account.buy(stock, 5, '0.01');

    const order = await submit(account, {
      instrumentId: stock,
      side: 'SELL',
      type: 'MARKET',
      amount: 1000,
    });

    expect(order).toMatchObject({ status: 'FILLED', quantity: 3, price: 300 });
  });
});

describe('REJECTED orders (AC-OR-14)', () => {
  it.each([
    ['MARKET', {}, 50],
    ['LIMIT', { price: 45.5 }, 45.5],
  ] as const)(
    'a REJECTED %s order stores the execution price and has no effect',
    async (type, extra, price) => {
      const { account, stock } = await accountWith(10, '50.00');
      const before = await portfolio(account);

      const order = await submit(account, {
        instrumentId: stock,
        side: 'BUY',
        type,
        quantity: 7,
        ...extra,
      });

      expect(order).toMatchObject({ status: 'REJECTED', quantity: 7, price });
      expect(await portfolio(account)).toStrictEqual(before);
    },
  );

  it('a user without orders gets every BUY and SELL REJECTED', async () => {
    const { account, stock } = await accountWith(0, '50.00');

    const buy = await submit(account, {
      instrumentId: stock,
      side: 'BUY',
      type: 'MARKET',
      quantity: 1,
    });
    const sell = await submit(account, {
      instrumentId: stock,
      side: 'SELL',
      type: 'LIMIT',
      quantity: 1,
      price: 1,
    });

    expect([buy.status, sell.status]).toEqual(['REJECTED', 'REJECTED']);
  });

  it('a BUY of 2147483647 at 99999999.99 without cash is REJECTED with storable values', async () => {
    const { account, stock } = await accountWith(0, null);

    const order = await submit(account, {
      instrumentId: stock,
      side: 'BUY',
      type: 'LIMIT',
      quantity: 2147483647,
      price: 99999999.99,
    });

    expect(order).toMatchObject({ status: 'REJECTED', quantity: 2147483647, price: 99999999.99 });
    expect(await lastStored(account)).toMatchObject({ size: 2147483647, price: '99999999.99' });
  });
});

describe('LIMIT orders (AC-OR-15, AC-OR-16)', () => {
  it('AC-OR-15: a LIMIT BUY above and a LIMIT SELL below the market price stay NEW', async () => {
    const { account, stock } = await accountWith(1000, '50.00');
    await account.buy(stock, 10, '1.00');

    const buy = await submit(account, {
      instrumentId: stock,
      side: 'BUY',
      type: 'LIMIT',
      quantity: 1,
      price: 80,
    });
    const sell = await submit(account, {
      instrumentId: stock,
      side: 'SELL',
      type: 'LIMIT',
      quantity: 1,
      price: 20,
    });

    expect(buy).toMatchObject({ status: 'NEW', price: 80 });
    expect(sell).toMatchObject({ status: 'NEW', price: 20 });
  });

  it('AC-OR-16: a LIMIT order on an instrument without a price is evaluated normally', async () => {
    const { account, stock } = await accountWith(1000, null);

    const order = await submit(account, {
      instrumentId: stock,
      side: 'BUY',
      type: 'LIMIT',
      amount: 100,
      price: 30,
    });

    expect(order).toMatchObject({ status: 'NEW', quantity: 3, price: 30 });
  });
});

describe('refused orders persist nothing (AC-OR-17, AC-OR-19)', () => {
  async function expectRefused(
    account: Account,
    fields: Record<string, unknown>,
    status: number,
    code: string,
  ): Promise<void> {
    const before = await persistedCounts(fixtures.db);
    const response = await postOrder(application.app, account.userId, fields, 'refused');
    expect(response.status).toBe(status);
    expect(JSON.parse(response.text)).toMatchObject({ status, code });
    expect(await persistedCounts(fixtures.db)).toEqual(before);
  }

  it.each([
    ['no marketdata row', []],
    [
      'a NULL latest close',
      [
        [D0, '50.00'],
        [D1, null],
      ],
    ],
    [
      'a zero latest close',
      [
        [D0, '50.00'],
        [D1, '0.00'],
      ],
    ],
    [
      'a negative latest close',
      [
        [D0, '50.00'],
        [D1, '-1.00'],
      ],
    ],
  ] as const)('AC-OR-17: a MARKET order with %s is 422 price-unavailable', async (_, closes) => {
    const { account, stock } = await accountWith(1000, null);
    for (const [date, close] of closes) await account.close(stock, date, close);

    await expectRefused(
      account,
      { instrumentId: stock, side: 'BUY', type: 'MARKET', quantity: 1 },
      422,
      'price-unavailable',
    );
  });

  it('AC-OR-19: amounts of 99.99 at 100 and 21474836.48 at 0.01 are refused', async () => {
    const { account, stock } = await accountWith(1000, '100.00');

    await expectRefused(
      account,
      { instrumentId: stock, side: 'BUY', type: 'MARKET', amount: 99.99 },
      422,
      'zero-quantity',
    );
    await expectRefused(
      account,
      { instrumentId: stock, side: 'BUY', type: 'LIMIT', amount: 21474836.48, price: 0.01 },
      422,
      'quantity-out-of-range',
    );
  });

  it('D44: amounts of 0.30 and 0.29 at 0.10 are 3 and 2 shares; 21474836.47 at 0.01 is 2147483647', async () => {
    const { account, stock } = await accountWith(1000, '0.10');

    const three = await submit(account, {
      instrumentId: stock,
      side: 'BUY',
      type: 'MARKET',
      amount: 0.3,
    });
    const two = await submit(account, {
      instrumentId: stock,
      side: 'BUY',
      type: 'MARKET',
      amount: 0.29,
    });
    const maximum = await submit(account, {
      instrumentId: stock,
      side: 'BUY',
      type: 'LIMIT',
      amount: 21474836.47,
      price: 0.01,
    });

    expect(three.quantity).toBe(3);
    expect(two.quantity).toBe(2);
    expect(maximum).toMatchObject({ status: 'REJECTED', quantity: 2147483647, price: 0.01 });
  });
});

describe('invalid stored data (ADR 0006; PF-01, SO-02)', () => {
  const INTERNAL = {
    type: 'about:blank',
    title: 'Internal Server Error',
    status: 500,
    code: 'internal-error',
  };

  // A NaN latest close is invalid stored data, not "no price" (AC-OR-17): a
  // MARKET order fails closed. Reevaluate in Phase 3 with PF-01: once the
  // marketdata.close constraint excludes NaN (D38), it can no longer be seeded.
  it('a MARKET order whose latest close is NaN is 500 and persists nothing; a LIMIT order is evaluated normally', async () => {
    const { account, stock } = await accountWith(1000, 'NaN');
    const counts = await persistedCounts(fixtures.db);
    const stored = await storedOrders(fixtures.db, account.userId);
    const before = await portfolio(account);

    const market = await postOrder(
      application.app,
      account.userId,
      { instrumentId: stock, side: 'BUY', type: 'MARKET', quantity: 1 },
      'K',
    );

    expect(market.status).toBe(500);
    expect(JSON.parse(market.text)).toStrictEqual(INTERNAL);
    expect(await persistedCounts(fixtures.db)).toEqual(counts);
    expect(await storedOrders(fixtures.db, account.userId)).toEqual(stored);
    expect(await portfolio(account)).toEqual(before);

    // The same key: the failed attempt consumed no identity.
    const limit = await postOrder(
      application.app,
      account.userId,
      { instrumentId: stock, side: 'BUY', type: 'LIMIT', quantity: 1, price: 10 },
      'K',
    );

    expect(limit.status, limit.text).toBe(201);
    expect(limit.body).toMatchObject({ status: 'NEW', quantity: 1, price: 10 });
    expect(await persistedCounts(fixtures.db)).toEqual({
      orders: counts.orders + 1,
      submissions: counts.submissions + 1,
    });
    expect(await portfolio(account)).toMatchObject({
      cashBalance: 1000,
      reservedCash: 10,
      availableCash: 990,
    });
  });
});

describe('tradable instruments (AC-OR-25)', () => {
  it.each([null, 'moneda'])('an instrument with type %j is tradable', async (type) => {
    const { account } = await accountWith(1000, null);
    const instrumentId = await createInstrument(fixtures.db, { ticker: 'ODD', name: 'Odd', type });

    const order = await submit(account, {
      instrumentId,
      side: 'BUY',
      type: 'LIMIT',
      quantity: 1,
      price: 10,
    });

    expect(order.status).toBe('NEW');
  });
});
