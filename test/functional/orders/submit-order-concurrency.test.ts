import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
import type { Application } from '../../../src/composition-root.js';
import {
  createDatabase,
  type DatabaseConnection,
} from '../../../src/infrastructure/persistence/database.js';
import { truncateDataTables } from '../../support/database.js';
import { memoryLogger, type MemoryLogger } from '../../support/memory-logger.js';
import {
  persistedCounts,
  postOrder,
  startOrderApplication,
  storedOrders,
} from '../../support/order-app.js';
import {
  controllableRunner,
  Gate,
  holdUserLock,
  observeWaitingOn,
  pausedBackend,
  track,
  USER_LOCK_QUERY,
  waitUntil,
  withApplicationName,
  type Backend,
  type Tracked,
} from '../../support/order-sync.js';
import { createAccount, getPortfolio, type Account } from '../../support/portfolio-app.js';
import { silentLogger } from '../../support/silent-logger.js';

/*
 * The concurrency scenarios of order submission (invariants, section 8: CS-01,
 * 02, 03, 06, 07, 08, 09, 11, 12, 14, 15, 17; spec, section 9: SO-C1 to SO-C3;
 * AC-OR-29), end to end over HTTP on PostgreSQL 18, with the rules of the plan
 * (section 10):
 *
 * - N concurrent requests are made to compete for real: an independent
 *   session holds the user's row lock until every request is observed waiting
 *   on it (pg_stat_activity, pg_blocking_pids). Only aggregate outcomes are
 *   asserted: no lock-queue order (FIFO) is assumed.
 * - A forced order pauses the first request before its COMMIT, with the lock
 *   held (a Gate in the test-only runner decorator, T16); the second is
 *   observed waiting on exactly that backend (V9) before the release.
 * - Financial outcomes are asserted first (statuses, quantities, prices,
 *   stored rows, identities, the portfolio), then the observed waits.
 */

const databaseUrl = inject('databaseUrl');
const APP = 'submit-order-concurrency';
const SHORT_APP = 'submit-order-concurrency-short';
const D1 = '2026-01-02';
const D2 = '2026-01-03';
const UNAVAILABLE = {
  type: 'about:blank',
  title: 'Service Unavailable',
  status: 503,
  code: 'temporarily-unavailable',
};

type OrderResponse = Awaited<ReturnType<typeof postOrder>>;
type Body = Record<string, unknown>;

interface Portfolio {
  readonly cashBalance: number;
  readonly reservedCash: number;
  readonly availableCash: number;
  readonly positions: readonly { readonly instrumentId: number; readonly quantity: number }[];
}

let fixtures: DatabaseConnection;
let application: Application;
/** Same database, lock timeout of 300 ms, no decorator. */
let shortApplication: Application;
let shortLog: MemoryLogger;
const runner = controllableRunner();
const gates: Gate[] = [];

beforeAll(() => {
  fixtures = createDatabase({ url: databaseUrl, poolMax: 2, logger: silentLogger() });
  application = startOrderApplication(withApplicationName(databaseUrl, APP), {
    decorateTransactionRunner: runner.decorate,
    env: { DB_POOL_MAX: '16', DB_LOCK_TIMEOUT_MS: '20000' },
  });
  shortLog = memoryLogger();
  shortApplication = startOrderApplication(withApplicationName(databaseUrl, SHORT_APP), {
    logger: shortLog.logger,
    env: { DB_LOCK_TIMEOUT_MS: '300' },
  });
});

afterAll(async () => {
  await application.close();
  await shortApplication.close();
  await fixtures.close();
});

beforeEach(async () => {
  await truncateDataTables(databaseUrl);
});

afterEach(() => {
  for (const gate of gates) gate.release();
  gates.length = 0;
  runner.reset();
});

/** A user with `cash` pesos, `shares` shares of one stock bought at 1, and its latest close. */
async function trader(
  cash: number,
  close: string,
  shares = 0,
): Promise<{ account: Account; stock: number }> {
  const account = await createAccount(fixtures.db);
  const stock = await account.stock();
  if (cash > 0) await account.cashIn(cash);
  if (shares > 0) {
    await account.cashIn(shares);
    await account.buy(stock, shares, '1.00');
  }
  await account.close(stock, D1, close);
  return { account, stock };
}

/** The 503 log lines of the short application, in order. */
function retryableLogs(): Record<string, unknown>[] {
  return shortLog
    .entries()
    .filter((entry) => entry['msg'] === 'request failed with a retryable error');
}

function submit(app: Application, userId: number, body: Body, key: string): Tracked<OrderResponse> {
  return track(postOrder(app.app, userId, body, key));
}

/** A gate that pauses the next request of `application` before its COMMIT. */
function gateBeforeCommit(): Gate {
  const gate = new Gate();
  gates.push(gate);
  runner.hooks.beforeCommit = () => gate.pass();
  return gate;
}

async function portfolio(account: Account): Promise<Portfolio> {
  const response = await getPortfolio(application.app, account.userId);
  expect(response.status).toBe(200);
  return response.body as Portfolio;
}

const statusOf = (response: OrderResponse): unknown =>
  (response.body as { status?: unknown }).status;

/**
 * Sends every request while an independent session holds the user's lock,
 * waits until all of them wait on it (or settle), then releases it.
 */
async function contend(
  userId: number,
  requests: readonly { body: Body; key: string }[],
): Promise<{ responses: OrderResponse[]; waiting: Backend[] }> {
  const holder = await holdUserLock(databaseUrl, userId);
  const tracked: Tracked<OrderResponse>[] = [];
  let waiting: Backend[];
  try {
    for (const { body, key } of requests) tracked.push(submit(application, userId, body, key));
    waiting = await observeWaitingOn(databaseUrl, APP, holder.pid, requests.length, tracked);
  } finally {
    await holder.release();
  }
  const responses = await Promise.all(tracked.map((request) => request.promise));
  return { responses, waiting };
}

/**
 * Every request was observed waiting, at the same time, for the user's row
 * lock, in the queue rooted at the holder (observeWaitingOn).
 */
function expectAllWaitedForTheUserLock(waiting: readonly Backend[], count: number): void {
  expect(waiting).toHaveLength(count);
  for (const backend of waiting) expect(backend.query).toMatch(USER_LOCK_QUERY);
}

/**
 * Forces the order: `first` is paused before its COMMIT with the lock held;
 * `second` is sent and observed waiting on that backend; then the gate ends
 * (`release`, or `fail` to roll the first back).
 */
async function inOrder(
  userId: number,
  first: { body: Body; key: string },
  second: { body: Body; key: string; app?: Application },
  end: 'release' | 'fail' = 'release',
  /** `settled`: the gate is held until the second request has settled (it must time out). */
  holdUntil: 'waiting' | 'settled' = 'waiting',
): Promise<{
  first: OrderResponse;
  second: OrderResponse;
  waiter: Backend | undefined;
  pausedPid: number;
}> {
  const gate = gateBeforeCommit();
  const a = submit(application, userId, first.body, first.key);
  let b: Tracked<OrderResponse> | undefined;
  let waiter: Backend | undefined;
  let pausedPid: number | undefined;
  try {
    pausedPid = await pausedBackend(databaseUrl, APP, gate, a);
    b = submit(second.app ?? application, userId, second.body, second.key);
    const appName = second.app === shortApplication ? SHORT_APP : APP;
    [waiter] = await observeWaitingOn(databaseUrl, appName, pausedPid, 1, [b]);
    const sent = b;
    if (holdUntil === 'settled') {
      await waitUntil(() => (sent.settled() ? true : undefined), 'the second request settles');
    }
  } finally {
    if (end === 'fail') gate.fail(new Error('injected failure before the commit'));
    else gate.release();
  }
  if (b === undefined || pausedPid === undefined)
    throw new Error('the second request was not sent');
  return { first: await a.promise, second: await b.promise, waiter, pausedPid };
}

/** V9: the second request waited for the users-row lock held by exactly the paused backend. */
function expectWaitedOnPaused(waiter: Backend | undefined, pausedPid: number): void {
  expect(waiter, 'the second request was observed waiting').toBeDefined();
  expect(waiter?.blockers).toEqual([pausedPid]);
  expect(waiter?.query).toMatch(USER_LOCK_QUERY);
}

const marketBuy = (stock: number, quantity: number): Body => ({
  instrumentId: stock,
  side: 'BUY',
  type: 'MARKET',
  quantity,
});
const marketSell = (stock: number, quantity: number): Body => ({
  instrumentId: stock,
  side: 'SELL',
  type: 'MARKET',
  quantity,
});

describe('competing for cash and shares (CS-01, CS-02, CS-07, CS-14)', () => {
  it('CS-01, AC-NF-01: with 550 available, 10 concurrent BUYs costing 100 each: exactly 5 FILLED', async () => {
    const { account, stock } = await trader(550, '100.00');

    const { responses, waiting } = await contend(
      account.userId,
      Array.from({ length: 10 }, (_, index) => ({ body: marketBuy(stock, 1), key: `k${index}` })),
    );

    expect(responses.map((response) => response.status)).toEqual(Array(10).fill(201));
    expect(responses.map(statusOf).sort()).toEqual([
      ...Array<string>(5).fill('FILLED'),
      ...Array<string>(5).fill('REJECTED'),
    ]);
    for (const response of responses) {
      expect(response.body).toMatchObject({ quantity: 1, price: 100 });
    }
    const buys = (await storedOrders(fixtures.db, account.userId)).filter(
      (o) => o.side === 'BUY' && o.instrumentId === stock,
    );
    expect(buys.filter((o) => o.status === 'FILLED')).toHaveLength(5);
    expect(buys.filter((o) => o.status === 'REJECTED')).toHaveLength(5);
    expect((await persistedCounts(fixtures.db)).submissions).toBe(10);
    const after = await portfolio(account);
    expect(after).toMatchObject({ cashBalance: 50, reservedCash: 0, availableCash: 50 });
    expect(after.positions).toEqual([
      expect.objectContaining({ instrumentId: stock, quantity: 5 }),
    ]);
    expectAllWaitedForTheUserLock(waiting, 10);
  });

  it('CS-02, AC-NF-02: with 10 shares, 3 concurrent SELLs of 5: exactly 2 FILLED', async () => {
    const { account, stock } = await trader(0, '50.00', 10);

    const { responses, waiting } = await contend(
      account.userId,
      [0, 1, 2].map((index) => ({ body: marketSell(stock, 5), key: `k${index}` })),
    );

    expect(responses.map(statusOf).sort()).toEqual(['FILLED', 'FILLED', 'REJECTED']);
    const sells = (await storedOrders(fixtures.db, account.userId)).filter(
      (o) => o.side === 'SELL',
    );
    expect(sells.map((o) => o.status).sort()).toEqual(['FILLED', 'FILLED', 'REJECTED']);
    const after = await portfolio(account);
    expect(after).toMatchObject({ cashBalance: 500, availableCash: 500 });
    expect(after.positions).toEqual([]);
    expectAllWaitedForTheUserLock(waiting, 3);
  });

  it('CS-07: with 10 shares and a NEW SELL reserving 5, 2 concurrent SELLs of 5: exactly 1 FILLED', async () => {
    const { account, stock } = await trader(0, '50.00', 10);
    await account.sell(stock, 5, '60.00', 'NEW');

    const { responses, waiting } = await contend(account.userId, [
      { body: marketSell(stock, 5), key: 'k0' },
      { body: marketSell(stock, 5), key: 'k1' },
    ]);

    expect(responses.map(statusOf).sort()).toEqual(['FILLED', 'REJECTED']);
    // No shares are available any more: a SELL of 1 is REJECTED.
    const next = await postOrder(application.app, account.userId, marketSell(stock, 1), 'k2');
    expect(statusOf(next)).toBe('REJECTED');
    const after = await portfolio(account);
    expect(after).toMatchObject({ cashBalance: 250 });
    expect(after.positions).toEqual([
      expect.objectContaining({ instrumentId: stock, quantity: 5 }),
    ]);
    expectAllWaitedForTheUserLock(waiting, 2);
  });

  it('CS-14: 2 concurrent BUYs with identical content and different identities: both FILLED', async () => {
    const { account, stock } = await trader(1000, '100.00');

    const { responses, waiting } = await contend(account.userId, [
      { body: marketBuy(stock, 2), key: 'k0' },
      { body: marketBuy(stock, 2), key: 'k1' },
    ]);

    expect(responses.map(statusOf)).toEqual(['FILLED', 'FILLED']);
    const ids = responses.map((response) => (response.body as { id: number }).id);
    expect(new Set(ids).size).toBe(2);
    expect(await persistedCounts(fixtures.db)).toMatchObject({ submissions: 2 });
    expect(await portfolio(account)).toMatchObject({ availableCash: 600 });
    expectAllWaitedForTheUserLock(waiting, 2);
  });
});

describe('one identity, concurrent retries (CS-06, CS-15, AC-NF-03)', () => {
  it('CS-06: the same submission sent 6 times concurrently: one order, 6 identical 201', async () => {
    const { account, stock } = await trader(1000, '100.00');

    const { responses, waiting } = await contend(
      account.userId,
      Array.from({ length: 6 }, () => ({ body: marketBuy(stock, 2), key: 'same' })),
    );

    expect(responses.map((response) => response.status)).toEqual(Array(6).fill(201));
    expect(new Set(responses.map((response) => response.text)).size).toBe(1);
    expect(responses[0]?.body).toMatchObject({ status: 'FILLED', quantity: 2, price: 100 });
    const buys = (await storedOrders(fixtures.db, account.userId)).filter((o) => o.side === 'BUY');
    expect(buys).toHaveLength(1);
    expect((await persistedCounts(fixtures.db)).submissions).toBe(1);
    expect(await portfolio(account)).toMatchObject({ availableCash: 800 });
    expectAllWaitedForTheUserLock(waiting, 6);
  });

  it('CS-15: concurrent retries of a REJECTED BUY, after the cash became enough, replay the REJECTED order', async () => {
    const { account, stock } = await trader(100, '100.00');
    const original = await postOrder(application.app, account.userId, marketBuy(stock, 2), 'K');
    expect(statusOf(original)).toBe('REJECTED');
    await account.cashIn(1000);

    const { responses, waiting } = await contend(
      account.userId,
      Array.from({ length: 5 }, () => ({ body: marketBuy(stock, 2), key: 'K' })),
    );

    expect(responses.map((response) => response.text)).toEqual(Array(5).fill(original.text));
    const buys = (await storedOrders(fixtures.db, account.userId)).filter((o) => o.side === 'BUY');
    expect(buys.map((o) => o.status)).toEqual(['REJECTED']);
    const after = await portfolio(account);
    expect(after).toMatchObject({ cashBalance: 1100, availableCash: 1100 });
    expect(after.positions).toEqual([]);
    expectAllWaitedForTheUserLock(waiting, 5);
  });
});

describe('forced orders, both ways (CS-03, CS-11, CS-12, CS-17; V9)', () => {
  it('CS-03: SELL first, then BUY: both FILLED', async () => {
    const { account, stock } = await trader(0, '50.00', 10);

    const run = await inOrder(
      account.userId,
      { body: marketSell(stock, 10), key: 'sell' },
      { body: marketBuy(stock, 10), key: 'buy' },
    );

    expect([statusOf(run.first), statusOf(run.second)]).toEqual(['FILLED', 'FILLED']);
    const after = await portfolio(account);
    expect(after).toMatchObject({ cashBalance: 0, availableCash: 0 });
    expect(after.positions).toEqual([
      expect.objectContaining({ instrumentId: stock, quantity: 10 }),
    ]);
    expectWaitedOnPaused(run.waiter, run.pausedPid);
  });

  it('CS-03: BUY first, then SELL: BUY REJECTED, SELL FILLED, never negative', async () => {
    const { account, stock } = await trader(0, '50.00', 10);

    const run = await inOrder(
      account.userId,
      { body: marketBuy(stock, 10), key: 'buy' },
      { body: marketSell(stock, 10), key: 'sell' },
    );

    expect([statusOf(run.first), statusOf(run.second)]).toEqual(['REJECTED', 'FILLED']);
    const after = await portfolio(account);
    expect(after).toMatchObject({ cashBalance: 500, availableCash: 500 });
    expect(after.positions).toEqual([]);
    expectWaitedOnPaused(run.waiter, run.pausedPid);
  });

  const limitBuy = (stock: number): Body => ({
    instrumentId: stock,
    side: 'BUY',
    type: 'LIMIT',
    quantity: 5,
    price: 150,
  });

  it('CS-11: MARKET BUY of 8 first, then LIMIT BUY of 5 @ 150: MARKET FILLED, LIMIT REJECTED', async () => {
    const { account, stock } = await trader(1000, '100.00');

    const run = await inOrder(
      account.userId,
      { body: marketBuy(stock, 8), key: 'market' },
      { body: limitBuy(stock), key: 'limit' },
    );

    expect([statusOf(run.first), statusOf(run.second)]).toEqual(['FILLED', 'REJECTED']);
    expect(await portfolio(account)).toMatchObject({ reservedCash: 0, availableCash: 200 });
    expectWaitedOnPaused(run.waiter, run.pausedPid);
  });

  it('CS-11: LIMIT BUY first, then MARKET BUY: LIMIT NEW, MARKET REJECTED', async () => {
    const { account, stock } = await trader(1000, '100.00');

    const run = await inOrder(
      account.userId,
      { body: limitBuy(stock), key: 'limit' },
      { body: marketBuy(stock, 8), key: 'market' },
    );

    expect([statusOf(run.first), statusOf(run.second)]).toEqual(['NEW', 'REJECTED']);
    expect(await portfolio(account)).toMatchObject({
      cashBalance: 1000,
      reservedCash: 750,
      availableCash: 250,
    });
    expectWaitedOnPaused(run.waiter, run.pausedPid);
  });

  const limitSell = (stock: number): Body => ({
    instrumentId: stock,
    side: 'SELL',
    type: 'LIMIT',
    quantity: 6,
    price: 60,
  });

  it('CS-12: MARKET SELL of 7 first, then LIMIT SELL of 6: MARKET FILLED, LIMIT REJECTED', async () => {
    const { account, stock } = await trader(0, '50.00', 10);

    const run = await inOrder(
      account.userId,
      { body: marketSell(stock, 7), key: 'market' },
      { body: limitSell(stock), key: 'limit' },
    );

    expect([statusOf(run.first), statusOf(run.second)]).toEqual(['FILLED', 'REJECTED']);
    const after = await portfolio(account);
    expect(after).toMatchObject({ cashBalance: 350 });
    expect(after.positions).toEqual([
      expect.objectContaining({ instrumentId: stock, quantity: 3 }),
    ]);
    expectWaitedOnPaused(run.waiter, run.pausedPid);
  });

  it('CS-12: LIMIT SELL of 6 first, then MARKET SELL of 7: LIMIT NEW, MARKET REJECTED', async () => {
    const { account, stock } = await trader(0, '50.00', 10);

    const run = await inOrder(
      account.userId,
      { body: limitSell(stock), key: 'limit' },
      { body: marketSell(stock, 7), key: 'market' },
    );

    expect([statusOf(run.first), statusOf(run.second)]).toEqual(['NEW', 'REJECTED']);
    const after = await portfolio(account);
    expect(after).toMatchObject({ cashBalance: 0 });
    expect(after.positions).toEqual([
      expect.objectContaining({ instrumentId: stock, quantity: 10 }),
    ]);
    // 4 shares remain available: a SELL of 5 is REJECTED, one of 4 is FILLED.
    expect(
      statusOf(await postOrder(application.app, account.userId, marketSell(stock, 5), 'k5')),
    ).toBe('REJECTED');
    expect(
      statusOf(await postOrder(application.app, account.userId, marketSell(stock, 4), 'k4')),
    ).toBe('FILLED');
    expectWaitedOnPaused(run.waiter, run.pausedPid);
  });

  it.each([2, 3])(
    'CS-17, AC-OR-36: same identity, BUY %d first, then the other content: 201 then 409',
    async (first) => {
      const { account, stock } = await trader(1000, '100.00');
      const other = first === 2 ? 3 : 2;

      const run = await inOrder(
        account.userId,
        { body: marketBuy(stock, first), key: 'K' },
        { body: marketBuy(stock, other), key: 'K' },
      );

      expect(run.first.status).toBe(201);
      expect(run.first.body).toMatchObject({ status: 'FILLED', quantity: first });
      expect(run.second.status).toBe(409);
      expect(JSON.parse(run.second.text)).toMatchObject({ code: 'idempotency-key-reused' });
      const buys = (await storedOrders(fixtures.db, account.userId)).filter(
        (o) => o.side === 'BUY',
      );
      expect(buys.map((o) => o.size)).toEqual([first]);
      expect((await persistedCounts(fixtures.db)).submissions).toBe(1);
      expect(await portfolio(account)).toMatchObject({ availableCash: 1000 - 100 * first });
      expectWaitedOnPaused(run.waiter, run.pausedPid);
    },
  );
});

describe('reads after the lock (plan, M16 and M18)', () => {
  it('a BUY waiting on the lock sees the committed order of the holder and is REJECTED', async () => {
    const { account, stock } = await trader(1000, '100.00');

    const run = await inOrder(
      account.userId,
      { body: marketBuy(stock, 6), key: 'first' },
      { body: marketBuy(stock, 6), key: 'second' },
    );

    expect([statusOf(run.first), statusOf(run.second)]).toEqual(['FILLED', 'REJECTED']);
    expect(await portfolio(account)).toMatchObject({ availableCash: 400 });
    expectWaitedOnPaused(run.waiter, run.pausedPid);
  });

  it('a MARKET order waiting on the lock uses the price inserted while it waited', async () => {
    const { account, stock } = await trader(1000, '100.00');
    const holder = await holdUserLock(databaseUrl, account.userId);
    let request: Tracked<OrderResponse> | undefined;
    let waiting: Backend[];
    try {
      request = submit(application, account.userId, marketBuy(stock, 1), 'k');
      waiting = await observeWaitingOn(databaseUrl, APP, holder.pid, 1, [request]);
      await account.close(stock, D2, '120.00');
    } finally {
      await holder.release();
    }

    const response = await request.promise;
    expect(response.body).toMatchObject({ status: 'FILLED', price: 120 });
    expectAllWaitedForTheUserLock(waiting, 1);
  });
});

describe('independence and isolation (CS-08, CS-09, SO-C2)', () => {
  it('CS-08: B completes while A waits for its own lock; each result equals running alone', async () => {
    const a = await trader(1000, '100.00');
    const b = await trader(1000, '100.00');
    const holder = await holdUserLock(databaseUrl, a.account.userId);
    let requestA: Tracked<OrderResponse> | undefined;
    let waiting: Backend[];
    let responseB: OrderResponse | undefined;
    let aPendingWhenBDone: boolean;
    try {
      requestA = submit(application, a.account.userId, marketBuy(a.stock, 3), 'k');
      waiting = await observeWaitingOn(databaseUrl, APP, holder.pid, 1, [requestA]);
      responseB = await postOrder(application.app, b.account.userId, marketBuy(b.stock, 3), 'k');
      aPendingWhenBDone = !requestA.settled();
    } finally {
      await holder.release();
    }
    const responseA = await requestA.promise;

    for (const response of [responseA, responseB]) {
      expect(response.status).toBe(201);
      expect(response.body).toMatchObject({ status: 'FILLED', quantity: 3, price: 100 });
    }
    expect(await portfolio(a.account)).toMatchObject({ availableCash: 700 });
    expect(await portfolio(b.account)).toMatchObject({ availableCash: 700 });
    expect(aPendingWhenBDone).toBe(true);
    expectAllWaitedForTheUserLock(waiting, 1);
  });

  it('CS-09: a portfolio read during a paused submission sees the state before; after the release, after', async () => {
    const { account, stock } = await trader(1000, '100.00');
    const before = await portfolio(account);
    const gate = gateBeforeCommit();
    const request = submit(application, account.userId, marketBuy(stock, 3), 'k');
    let during: Portfolio | undefined;
    try {
      await pausedBackend(databaseUrl, APP, gate, request);
      during = await portfolio(account);
      expect(request.settled()).toBe(false);
    } finally {
      gate.release();
    }

    expect((await request.promise).status).toBe(201);
    expect(during).toStrictEqual(before);
    const after = await portfolio(account);
    expect(after).toMatchObject({ cashBalance: 700, availableCash: 700 });
    expect(after.positions).toEqual([
      expect.objectContaining({ instrumentId: stock, quantity: 3 }),
    ]);
  });

  it('SO-C2: two users submit with the same key at the same time: two independent orders', async () => {
    const a = await trader(1000, '100.00');
    const b = await trader(1000, '100.00');

    const [responseA, responseB] = await Promise.all([
      submit(application, a.account.userId, marketBuy(a.stock, 2), 'shared').promise,
      submit(application, b.account.userId, marketBuy(b.stock, 4), 'shared').promise,
    ]);

    expect(responseA.body).toMatchObject({
      userId: a.account.userId,
      status: 'FILLED',
      quantity: 2,
    });
    expect(responseB.body).toMatchObject({
      userId: b.account.userId,
      status: 'FILLED',
      quantity: 4,
    });
    expect((await persistedCounts(fixtures.db)).submissions).toBe(2);
    expect(await portfolio(a.account)).toMatchObject({ availableCash: 800 });
    expect(await portfolio(b.account)).toMatchObject({ availableCash: 600 });
  });
});

describe('a retry while the original holds the lock (SO-C1, SO-C3, AC-OR-29)', () => {
  it('SO-C1: the original commits: the waiting retry gets the identical replay', async () => {
    const { account, stock } = await trader(1000, '100.00');

    const run = await inOrder(
      account.userId,
      { body: marketBuy(stock, 2), key: 'K' },
      { body: marketBuy(stock, 2), key: 'K' },
    );

    expect(run.first.status).toBe(201);
    expect(run.second.status).toBe(201);
    expect(run.second.text).toBe(run.first.text);
    expect(
      (await storedOrders(fixtures.db, account.userId)).filter((o) => o.side === 'BUY'),
    ).toHaveLength(1);
    expect(await portfolio(account)).toMatchObject({ availableCash: 800 });
    expectWaitedOnPaused(run.waiter, run.pausedPid);
  });

  it('SO-C1: the original rolls back: the waiting retry is evaluated and creates the order', async () => {
    const { account, stock } = await trader(1000, '100.00');

    const run = await inOrder(
      account.userId,
      { body: marketBuy(stock, 2), key: 'K' },
      { body: marketBuy(stock, 2), key: 'K' },
      'fail',
    );

    expect(run.first.status).toBe(500);
    expect(run.second.status).toBe(201);
    expect(run.second.body).toMatchObject({ status: 'FILLED', quantity: 2 });
    const buys = (await storedOrders(fixtures.db, account.userId)).filter((o) => o.side === 'BUY');
    expect(buys.map((o) => o.id)).toEqual([(run.second.body as { id: number }).id]);
    expect((await persistedCounts(fixtures.db)).submissions).toBe(1);
    expect(await portfolio(account)).toMatchObject({ availableCash: 800 });
    expectWaitedOnPaused(run.waiter, run.pausedPid);
  });

  it.each(['release', 'fail'] as const)(
    'SO-C1, SO-C3: a retry beyond the lock timeout is 503; after the original ends (%s), a later retry gets its outcome',
    async (end) => {
      const { account, stock } = await trader(1000, '100.00');
      const before = await persistedCounts(fixtures.db);
      const logged = retryableLogs().length;

      const run = await inOrder(
        account.userId,
        { body: marketBuy(stock, 2), key: 'K' },
        { body: marketBuy(stock, 2), key: 'K', app: shortApplication },
        end,
        'settled',
      );

      expect(run.second.status).toBe(503);
      expect(JSON.parse(run.second.text)).toStrictEqual(UNAVAILABLE);
      expect(run.second.headers['retry-after']).toBeUndefined();
      // The 503 came from the lock timeout (55P03) of this very attempt.
      const entry = await waitUntil(() => retryableLogs()[logged], 'the 503 is logged');
      expect(JSON.stringify(entry)).toContain('55P03');
      const later = await postOrder(application.app, account.userId, marketBuy(stock, 2), 'K');
      expect(later.status).toBe(201);
      if (end === 'release') {
        expect(run.first.status).toBe(201);
        expect(later.text).toBe(run.first.text);
      } else {
        expect(run.first.status).toBe(500);
        expect(later.body).toMatchObject({ status: 'FILLED', quantity: 2 });
      }
      // At most one order: the 503 attempt persisted nothing.
      expect(await persistedCounts(fixtures.db)).toEqual({
        orders: before.orders + 1,
        submissions: before.submissions + 1,
      });
      expect(await portfolio(account)).toMatchObject({ availableCash: 800 });
    },
  );

  it('AC-OR-29: a lock held beyond the lock timeout is 503, persists nothing and leaves the key free', async () => {
    const { account, stock } = await trader(1000, '100.00');
    const before = await persistedCounts(fixtures.db);
    const holder = await holdUserLock(databaseUrl, account.userId);
    let refused: OrderResponse | undefined;
    try {
      refused = await postOrder(shortApplication.app, account.userId, marketBuy(stock, 2), 'K');
    } finally {
      await holder.release();
    }

    expect(refused.status).toBe(503);
    expect(JSON.parse(refused.text)).toStrictEqual(UNAVAILABLE);
    expect(refused.headers['retry-after']).toBeUndefined();
    expect(await persistedCounts(fixtures.db)).toEqual(before);
    const retry = await postOrder(shortApplication.app, account.userId, marketBuy(stock, 2), 'K');
    expect(retry.status).toBe(201);
    expect(retry.body).toMatchObject({ status: 'FILLED', quantity: 2 });
    expect(await portfolio(account)).toMatchObject({ availableCash: 800 });
  });
});
