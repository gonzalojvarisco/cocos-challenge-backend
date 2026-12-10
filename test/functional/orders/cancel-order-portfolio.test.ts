import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
import type { Application } from '../../../src/composition-root.js';
import {
  createDatabase,
  type DatabaseConnection,
} from '../../../src/infrastructure/persistence/database.js';
import { truncateDataTables } from '../../support/database.js';
import {
  persistedCounts,
  postCancel,
  postOrder,
  startOrderApplication,
  storedOrders,
} from '../../support/order-app.js';
import { createAccount, getPortfolio, type Account } from '../../support/portfolio-app.js';
import { createOrder } from '../../support/portfolio-fixtures.js';
import { silentLogger } from '../../support/silent-logger.js';

/*
 * What a cancellation does to the account (cancel-order spec, sections 3 and
 * 5): the release of exactly its reservation, seen through the portfolio and
 * through the orders it lets through; the replay of the original submission;
 * users in financial inconsistency; historical orders. On the real
 * application and PostgreSQL; every test creates its own data.
 */

const databaseUrl = inject('databaseUrl');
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

interface Portfolio {
  readonly totalValue: number;
  readonly cashBalance: number;
  readonly reservedCash: number;
  readonly availableCash: number;
  readonly positions: readonly { readonly instrumentId: number; readonly quantity: number }[];
  readonly financialInconsistency: boolean;
}

let keys = 0;

/** Submits an order through the API; returns its 201 body. */
async function submit(
  account: Account,
  fields: Record<string, unknown>,
): Promise<{ id: number; status: string }> {
  keys += 1;
  const response = await postOrder(application.app, account.userId, fields, `key-${keys}`);
  expect(response.status, response.text).toBe(201);
  return response.body as { id: number; status: string };
}

async function cancel(account: Account, orderId: number): Promise<Record<string, unknown>> {
  const response = await postCancel(application.app, account.userId, orderId);
  expect(response.status, response.text).toBe(200);
  return response.body as Record<string, unknown>;
}

async function portfolio(account: Account): Promise<Portfolio> {
  const response = await getPortfolio(application.app, account.userId);
  expect(response.status).toBe(200);
  return response.body as Portfolio;
}

describe('the release of the reservation (AC-CN-01, AC-CN-02, AC-CN-07)', () => {
  it('a NEW BUY: the reserved cash returns to the available cash; nothing else changes', async () => {
    const account = await createAccount(fixtures.db);
    const stock = await account.stock();
    await account.cashIn(1000);
    await account.close(stock, D1, '80.00');
    const initial = await portfolio(account);
    const order = await submit(account, {
      instrumentId: stock,
      side: 'BUY',
      type: 'LIMIT',
      quantity: 10,
      price: 90.5,
    });
    expect(order.status).toBe('NEW');
    expect(await portfolio(account)).toMatchObject({ reservedCash: 905, availableCash: 95 });

    await cancel(account, order.id);

    expect(await portfolio(account)).toStrictEqual(initial);
    expect(initial).toMatchObject({ cashBalance: 1000, reservedCash: 0, availableCash: 1000 });
  });

  it('a NEW SELL: the reserved shares can be sold again; the holding and the cash do not change', async () => {
    // The portfolio shows holdings, not reserved shares: the release is seen
    // through a MARKET SELL that needs exactly those shares.
    const account = await createAccount(fixtures.db);
    const stock = await account.stock();
    await account.cashIn(1000);
    await account.buy(stock, 10, '50.00');
    await account.close(stock, D1, '60.00');
    const initial = await portfolio(account);
    const order = await submit(account, {
      instrumentId: stock,
      side: 'SELL',
      type: 'LIMIT',
      quantity: 10,
      price: 70,
    });
    expect(order.status).toBe('NEW');
    const sellAll = { instrumentId: stock, side: 'SELL', type: 'MARKET', quantity: 10 };
    expect((await submit(account, sellAll)).status).toBe('REJECTED');

    await cancel(account, order.id);

    expect(await portfolio(account)).toStrictEqual(initial);
    expect((await submit(account, sellAll)).status).toBe('FILLED');
    expect(await portfolio(account)).toMatchObject({ cashBalance: 1100, positions: [] });
  });

  it('only the cancelled order is released; another NEW order keeps its reservation', async () => {
    const account = await createAccount(fixtures.db);
    const stock = await account.stock();
    await account.cashIn(1000);
    const limit = { instrumentId: stock, side: 'BUY', type: 'LIMIT', quantity: 1 };
    const first = await submit(account, { ...limit, price: 100 });
    await submit(account, { ...limit, price: 250 });

    await cancel(account, first.id);

    expect(await portfolio(account)).toMatchObject({ reservedCash: 250, availableCash: 750 });
  });
});

describe('the original submission after a cancellation (AC-CN-09; D41, ADR 0007)', () => {
  it('a replay returns the original 201 body, status NEW; other content under the key is 409', async () => {
    const account = await createAccount(fixtures.db);
    const stock = await account.stock();
    await account.cashIn(1000);
    const fields = { instrumentId: stock, side: 'BUY', type: 'LIMIT', quantity: 2, price: 40 };
    const original = await postOrder(application.app, account.userId, fields, 'replay-key');
    expect(original.status).toBe(201);
    const { id } = original.body as { id: number };
    const cancelled = await cancel(account, id);
    expect(cancelled).toMatchObject({ id, status: 'CANCELLED' });
    const counts = await persistedCounts(fixtures.db);

    const replay = await postOrder(application.app, account.userId, fields, 'replay-key');
    const reused = await postOrder(
      application.app,
      account.userId,
      { ...fields, quantity: 3 },
      'replay-key',
    );

    expect(replay.status).toBe(201);
    expect(replay.body).toStrictEqual(original.body);
    expect(replay.body).toMatchObject({ status: 'NEW' });
    expect(cancelled).toStrictEqual({ ...(original.body as object), status: 'CANCELLED' });
    expect(reused.status).toBe(409);
    expect(JSON.parse(reused.text)).toMatchObject({ code: 'idempotency-key-reused' });
    expect(await persistedCounts(fixtures.db)).toEqual(counts);
    const stored = (await storedOrders(fixtures.db, account.userId)).find((o) => o.id === id);
    expect(stored?.status).toBe('CANCELLED');
  });
});

describe('a user in financial inconsistency (AC-CN-10; D29, D30, D31)', () => {
  it('can cancel a NEW order: exactly its reservation is released, and the user may stay inconsistent', async () => {
    const account = await createAccount(fixtures.db);
    const stock = await account.stock();
    await account.cashIn(100);
    // Historical reservations of 150 + 80 against a cash balance of 100.
    const reserve = (price: string) =>
      createOrder(fixtures.db, {
        userId: account.userId,
        instrumentId: stock,
        side: 'BUY',
        type: 'LIMIT',
        status: 'NEW',
        size: 1,
        price,
      });
    await reserve('150.00');
    const small = await reserve('80.00');
    expect(await portfolio(account)).toMatchObject({
      reservedCash: 230,
      availableCash: -130,
      financialInconsistency: true,
    });

    await cancel(account, small);

    expect(await portfolio(account)).toMatchObject({
      cashBalance: 100,
      reservedCash: 150,
      availableCash: -50,
      financialInconsistency: true,
    });
  });
});

describe('historical NEW orders (AC-CN-11; FR-4.1, A6)', () => {
  it('a NEW MARKET BUY: cancelled, and its reservation released', async () => {
    const account = await createAccount(fixtures.db);
    const stock = await account.stock();
    await account.cashIn(1000);
    const id = await createOrder(fixtures.db, {
      userId: account.userId,
      instrumentId: stock,
      side: 'BUY',
      type: 'MARKET',
      status: 'NEW',
      size: 2,
      price: '100.00',
    });
    expect(await portfolio(account)).toMatchObject({ reservedCash: 200 });

    const body = await cancel(account, id);

    expect(body).toMatchObject({ id, side: 'BUY', type: 'MARKET', status: 'CANCELLED' });
    expect(await portfolio(account)).toMatchObject({ reservedCash: 0, availableCash: 1000 });
  });

  it.each(['CASH_IN', 'CASH_OUT'] as const)(
    'a NEW %s: cancelled; no balance changes, because it reserves nothing',
    async (side) => {
      const account = await createAccount(fixtures.db);
      await account.cashIn(1000);
      const id = await createOrder(fixtures.db, {
        userId: account.userId,
        instrumentId: account.cashId,
        side,
        type: 'MARKET',
        status: 'NEW',
        size: 300,
        price: '1.00',
      });
      const before = await portfolio(account);

      const body = await cancel(account, id);

      expect(body).toStrictEqual({
        id,
        userId: account.userId,
        instrumentId: account.cashId,
        side,
        type: 'MARKET',
        status: 'CANCELLED',
        quantity: 300,
        price: 1,
        datetime: (await storedOrders(fixtures.db, account.userId))
          .find((o) => o.id === id)
          ?.datetime.toISOString(),
      });
      expect(await portfolio(account)).toStrictEqual(before);
    },
  );
});
