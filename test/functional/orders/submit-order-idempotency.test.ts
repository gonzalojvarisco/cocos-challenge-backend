import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
import type { Application } from '../../../src/composition-root.js';
import {
  createDatabase,
  type DatabaseConnection,
} from '../../../src/infrastructure/persistence/database.js';
import { orders } from '../../../src/infrastructure/persistence/schema.js';
import { truncateDataTables } from '../../support/database.js';
import {
  persistedCounts,
  postOrder,
  rawRequest,
  startOrderApplication,
  storedOrders,
} from '../../support/order-app.js';
import { createAccount, getPortfolio, type Account } from '../../support/portfolio-app.js';
import { silentLogger } from '../../support/silent-logger.js';

/*
 * The submission identity over HTTP (D41; spec, section 5): replay, conflict,
 * per-user scope and the outcomes that do not consume it. Concurrent and
 * failed submissions belong to unit 9.
 */

const databaseUrl = inject('databaseUrl');
const D1 = '2026-01-02';
const D2 = '2026-01-03';
const CONFLICT = {
  type: 'about:blank',
  title: 'Conflict',
  status: 409,
  code: 'idempotency-key-reused',
  detail: 'The idempotency key was already used with different content',
};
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

/** A user with cash 1000, 10 shares of a stock, and a latest close of 50. */
async function tradingAccount(): Promise<{ account: Account; stock: number }> {
  const account = await createAccount(fixtures.db);
  const stock = await account.stock();
  await account.cashIn(1000);
  await account.buy(stock, 10, '1.00');
  await account.close(stock, D1, '50.00');
  return { account, stock };
}

const post = (userId: number, body: unknown, key: string | null = 'key-1') =>
  postOrder(application.app, userId, body, key);

async function portfolioOf(account: Account): Promise<unknown> {
  return (await getPortfolio(application.app, account.userId)).body;
}

describe('replay (AC-OR-31, AC-NF-03)', () => {
  it.each([
    ['FILLED', { side: 'BUY', type: 'MARKET', quantity: 2 }],
    ['NEW', { side: 'BUY', type: 'LIMIT', quantity: 2, price: 40 }],
    ['REJECTED', { side: 'SELL', type: 'MARKET', quantity: 11 }],
  ] as const)(
    'a %s order is replayed with the same status and body, and no new effect',
    async (status, fields) => {
      const { account, stock } = await tradingAccount();
      const body = { instrumentId: stock, ...fields };

      const first = await post(account.userId, body);
      const counts = await persistedCounts(fixtures.db);
      const portfolio = await portfolioOf(account);
      const retry = await post(account.userId, body);

      expect(first.status).toBe(201);
      expect(first.body).toMatchObject({ status });
      expect(retry.status).toBe(201);
      expect(retry.text).toBe(first.text);
      expect(retry.headers['content-type']).toBe(first.headers['content-type']);
      expect(await persistedCounts(fixtures.db)).toEqual(counts);
      expect(await portfolioOf(account)).toStrictEqual(portfolio);
    },
  );

  it('CS-15: a REJECTED order is not evaluated again once the cash is enough', async () => {
    const { account, stock } = await tradingAccount();
    const body = { instrumentId: stock, side: 'BUY', type: 'MARKET', quantity: 30 };

    const first = await post(account.userId, body);
    await account.cashIn(5000);
    const retry = await post(account.userId, body);

    expect(first.body).toMatchObject({ status: 'REJECTED' });
    expect(retry.text).toBe(first.text);
    expect(
      (await storedOrders(fixtures.db, account.userId)).filter((o) => o.side === 'BUY'),
    ).toHaveLength(2);
  });

  it('AC-OR-32: the replay returns the original body after the order status changed', async () => {
    const { account, stock } = await tradingAccount();
    const body = { instrumentId: stock, side: 'BUY', type: 'LIMIT', quantity: 2, price: 40 };
    const first = await post(account.userId, body);
    const { id } = first.body as { id: number };
    await fixtures.db.update(orders).set({ status: 'CANCELLED' }).where(eq(orders.id, id));

    const retry = await post(account.userId, body);

    expect(retry.status).toBe(201);
    expect(retry.text).toBe(first.text);
    expect(retry.body).toMatchObject({ id, status: 'NEW' });
  });

  it('AC-OR-39: the replay of a MARKET order keeps its price after the marketdata changes', async () => {
    const { account, stock } = await tradingAccount();
    const body = { instrumentId: stock, side: 'BUY', type: 'MARKET', amount: 120 };
    const first = await post(account.userId, body);
    await account.close(stock, D2, '10.00');

    const retry = await post(account.userId, body);

    expect(first.body).toMatchObject({ quantity: 2, price: 50 });
    expect(retry.text).toBe(first.text);
  });

  it('AC-OR-33: a different property order, and 1000 versus 1000.00, are the same content', async () => {
    const { account, stock } = await tradingAccount();
    const first = await post(
      account.userId,
      `{"instrumentId":${stock},"side":"BUY","type":"LIMIT","amount":100,"price":40}`,
    );

    const reordered = await post(
      account.userId,
      `{"price":40.00,"amount":100.0,"type":"LIMIT","side":"BUY","instrumentId":${stock}}`,
    );

    expect(first.status).toBe(201);
    expect(reordered.status).toBe(201);
    expect(reordered.text).toBe(first.text);
  });

  it('AC-OR-30: "k" and k are the same identity', async () => {
    const { account, stock } = await tradingAccount();
    const body = { instrumentId: stock, side: 'BUY', type: 'LIMIT', quantity: 1, price: 40 };

    const quoted = await post(account.userId, body, '"k"');
    const bare = await post(account.userId, body, 'k');

    expect(bare.text).toBe(quoted.text);
    expect(await storedOrders(fixtures.db, account.userId)).toHaveLength(3);
  });
});

describe('conflict (AC-OR-33, AC-OR-24)', () => {
  const original = (stock: number) => ({
    instrumentId: stock,
    side: 'BUY',
    type: 'LIMIT',
    quantity: 2,
    price: 40,
  });

  it.each([
    [
      'another instrument',
      (stock: number, other: number) => ({ ...original(stock), instrumentId: other }),
    ],
    ['another side', (stock: number) => ({ ...original(stock), side: 'SELL' })],
    [
      'another type',
      (stock: number) => ({ instrumentId: stock, side: 'BUY', type: 'MARKET', quantity: 2 }),
    ],
    ['another quantity', (stock: number) => ({ ...original(stock), quantity: 3 })],
    ['another price', (stock: number) => ({ ...original(stock), price: 40.01 })],
    [
      'an amount that yields the same quantity',
      (stock: number) => ({
        instrumentId: stock,
        side: 'BUY',
        type: 'LIMIT',
        amount: 80,
        price: 40,
      }),
    ],
    [
      'an unknown instrument',
      (stock: number) => ({ ...original(stock), instrumentId: 2147483647 }),
    ],
  ])('%s under a used identity is 409, with no effect', async (_, change) => {
    const { account, stock } = await tradingAccount();
    const other = await account.stock('OTH');
    await account.close(other, D1, '50.00');
    const first = await post(account.userId, original(stock));
    const counts = await persistedCounts(fixtures.db);
    const portfolio = await portfolioOf(account);

    const conflict = await post(account.userId, change(stock, other));

    expect(first.status).toBe(201);
    expect(conflict.status).toBe(409);
    expect(conflict.headers['content-type']).toBe('application/problem+json; charset=utf-8');
    expect(JSON.parse(conflict.text)).toStrictEqual(CONFLICT);
    expect(await persistedCounts(fixtures.db)).toEqual(counts);
    expect(await portfolioOf(account)).toStrictEqual(portfolio);
    // The identity still holds the original content.
    expect((await post(account.userId, original(stock))).text).toBe(first.text);
  });

  it('keys differ in case: K and k are two identities', async () => {
    const { account, stock } = await tradingAccount();

    const lower = await post(account.userId, original(stock), 'k');
    const upper = await post(account.userId, { ...original(stock), quantity: 3 }, 'K');

    expect(lower.status).toBe(201);
    expect(upper.status).toBe(201);
    expect(upper.body).not.toMatchObject({ id: (lower.body as { id: number }).id });
  });
});

describe('scope (AC-OR-34)', () => {
  it('the same key under two users creates two independent orders', async () => {
    const first = await tradingAccount();
    const second = await tradingAccount();

    const a = await post(first.account.userId, {
      instrumentId: first.stock,
      side: 'BUY',
      type: 'MARKET',
      quantity: 1,
    });
    const b = await post(second.account.userId, {
      instrumentId: second.stock,
      side: 'SELL',
      type: 'MARKET',
      quantity: 1,
    });

    expect(a.status).toBe(201);
    expect(b.status).toBe(201);
    expect(a.body).toMatchObject({ userId: first.account.userId, side: 'BUY', status: 'FILLED' });
    expect(b.body).toMatchObject({ userId: second.account.userId, side: 'SELL', status: 'FILLED' });
    expect((await persistedCounts(fixtures.db)).submissions).toBe(2);
  });
});

describe('outcomes that persist nothing do not consume the identity (AC-OR-35, AC-OR-19)', () => {
  type Refusal = (account: Account, stock: number) => Promise<{ status: number }>;
  const valid = (stock: number) => ({
    instrumentId: stock,
    side: 'BUY',
    type: 'MARKET',
    quantity: 1,
  });

  it.each<[string, number, Refusal]>([
    [
      'an invalid body',
      400,
      (account, stock) => post(account.userId, { ...valid(stock), side: 'buy' }),
    ],
    [
      'an unknown instrument',
      404,
      (account) => post(account.userId, { ...valid(1), instrumentId: 2147483647 }),
    ],
    [
      'a text/plain body',
      415,
      (account, stock) =>
        rawRequest(
          application.app,
          `POST /users/${account.userId}/orders HTTP/1.1`,
          ['Content-Type: text/plain', 'Idempotency-Key: key-1'],
          JSON.stringify(valid(stock)),
        ),
    ],
    [
      'the cash instrument',
      422,
      (account) => post(account.userId, { ...valid(1), instrumentId: account.cashId }),
    ],
    [
      'an amount that yields 0 shares',
      422,
      (account, stock) =>
        post(account.userId, { instrumentId: stock, side: 'BUY', type: 'MARKET', amount: 0.01 }),
    ],
  ])('%s (%d) leaves the key free for a later submission', async (_, status, refuse) => {
    const { account, stock } = await tradingAccount();

    const refused = await refuse(account, stock);
    const counts = await persistedCounts(fixtures.db);
    const accepted = await post(account.userId, valid(stock));

    expect(refused.status).toBe(status);
    expect(counts.submissions).toBe(0);
    expect(accepted.status).toBe(201);
    expect(accepted.body).toMatchObject({ status: 'FILLED', quantity: 1 });
    expect(await persistedCounts(fixtures.db)).toEqual({
      orders: counts.orders + 1,
      submissions: 1,
    });
  });
});
