import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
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
import {
  controllableRunner,
  Gate,
  holdUserLock,
  observeWaitingOn,
  pausedBackend,
  track,
  USER_LOCK_QUERY,
  withApplicationName,
  type Backend,
  type Tracked,
} from '../../support/order-sync.js';
import { createAccount, getPortfolio, type Account } from '../../support/portfolio-app.js';
import { silentLogger } from '../../support/silent-logger.js';

/*
 * The concurrency scenarios of order cancellation (invariants, section 8:
 * CS-04, CS-05, CS-13; cancel-order plan, section 6, CP-03), end to end over
 * HTTP on PostgreSQL 18, with the synchronization of order submission:
 *
 * - A forced order pauses the first request before its COMMIT, with the
 *   user's lock held (a Gate in the test-only runner decorator); the second is
 *   observed waiting on exactly that backend (pg_blocking_pids) before the
 *   release. CS-04 and CS-13 are run in both orders.
 * - Competing requests: an independent session holds the user's lock until
 *   every request is observed waiting on it; only aggregate outcomes are
 *   asserted, never a lock-queue order (FIFO).
 * - The fixtures leave nothing available, so the competing submission can be
 *   accepted only through the release of the cancelled reservation.
 * - Financial outcomes are asserted first (statuses, stored rows, counts, the
 *   portfolio), then the observed waits.
 */

const databaseUrl = inject('databaseUrl');
const APP = 'cancel-order-concurrency';
const D1 = '2026-01-02';
const ALREADY_CANCELLED = {
  type: 'about:blank',
  title: 'Conflict',
  status: 409,
  code: 'order-already-cancelled',
  detail: 'The order is already cancelled',
};

type HttpResponse = Awaited<ReturnType<typeof postCancel>>;
type Body = Record<string, unknown>;

interface Portfolio {
  readonly cashBalance: number;
  readonly reservedCash: number;
  readonly availableCash: number;
  readonly positions: readonly { readonly instrumentId: number; readonly quantity: number }[];
}

let fixtures: DatabaseConnection;
let application: Application;
const runner = controllableRunner();
const gates: Gate[] = [];
let keys = 0;

beforeAll(() => {
  fixtures = createDatabase({ url: databaseUrl, poolMax: 2, logger: silentLogger() });
  application = startOrderApplication(withApplicationName(databaseUrl, APP), {
    decorateTransactionRunner: runner.decorate,
    env: { DB_POOL_MAX: '16', DB_LOCK_TIMEOUT_MS: '20000' },
  });
});

afterAll(async () => {
  await application.close();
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

const limitBuy = (stock: number): Body => ({
  instrumentId: stock,
  side: 'BUY',
  type: 'LIMIT',
  quantity: 10,
  price: 100,
});
const limitSell = (stock: number): Body => ({
  instrumentId: stock,
  side: 'SELL',
  type: 'LIMIT',
  quantity: 10,
  price: 70,
});
const marketSell = (stock: number, quantity: number): Body => ({
  instrumentId: stock,
  side: 'SELL',
  type: 'MARKET',
  quantity,
});

const statusOf = (response: HttpResponse): unknown =>
  (response.body as { status?: unknown }).status;

function submit(account: Account, body: Body): Promise<HttpResponse> {
  keys += 1;
  return postOrder(application.app, account.userId, body, `key-${keys}`);
}

function cancel(account: Account, orderId: number): Promise<HttpResponse> {
  return postCancel(application.app, account.userId, orderId);
}

async function portfolio(account: Account): Promise<Portfolio> {
  const response = await getPortfolio(application.app, account.userId);
  expect(response.status).toBe(200);
  return response.body as Portfolio;
}

/** The statuses of the user's BUY and SELL orders, by id, read from an independent connection. */
async function tradeStatuses(account: Account): Promise<Record<number, string>> {
  const rows = await storedOrders(fixtures.db, account.userId);
  return Object.fromEntries(
    rows
      .filter((row) => row.side === 'BUY' || row.side === 'SELL')
      .map((row) => [row.id, row.status]),
  );
}

/**
 * Cash 1000 and a NEW LIMIT BUY of 10 at 100, submitted through the API, that
 * reserves all of it: available cash 0.
 */
async function buyer(): Promise<{ account: Account; stock: number; orderId: number }> {
  const account = await createAccount(fixtures.db);
  const stock = await account.stock();
  await account.cashIn(1000);
  await account.close(stock, D1, '100.00');
  const created = await submit(account, limitBuy(stock));
  expect(created.status, created.text).toBe(201);
  expect(statusOf(created)).toBe('NEW');
  expect(await portfolio(account)).toMatchObject({
    cashBalance: 1000,
    reservedCash: 1000,
    availableCash: 0,
  });
  return { account, stock, orderId: (created.body as { id: number }).id };
}

/**
 * A holding of 10 shares and a NEW LIMIT SELL of 10, submitted through the
 * API, that reserves all of them: available shares 0 (a MARKET SELL of 1 is
 * REJECTED; the portfolio shows holdings, not reserved shares).
 */
async function seller(): Promise<{ account: Account; stock: number; orderId: number }> {
  const account = await createAccount(fixtures.db);
  const stock = await account.stock();
  await account.cashIn(500);
  await account.buy(stock, 10, '50.00');
  await account.close(stock, D1, '60.00');
  const created = await submit(account, limitSell(stock));
  expect(created.status, created.text).toBe(201);
  expect(statusOf(created)).toBe('NEW');
  expect(statusOf(await submit(account, marketSell(stock, 1)))).toBe('REJECTED');
  return { account, stock, orderId: (created.body as { id: number }).id };
}

/** A gate that pauses the next request of the application before its COMMIT. */
function gateBeforeCommit(): Gate {
  const gate = new Gate();
  gates.push(gate);
  runner.hooks.beforeCommit = () => gate.pass();
  return gate;
}

/**
 * Forces the order: `first` is paused before its COMMIT with the user's lock
 * held; `second` is sent and observed waiting on that backend; then the gate
 * is released.
 */
async function inOrder(
  first: () => PromiseLike<HttpResponse>,
  second: () => PromiseLike<HttpResponse>,
): Promise<{
  first: HttpResponse;
  second: HttpResponse;
  waiter: Backend | undefined;
  pausedPid: number;
}> {
  const gate = gateBeforeCommit();
  const a = track(first());
  let b: Tracked<HttpResponse> | undefined;
  let waiter: Backend | undefined;
  let pausedPid: number | undefined;
  try {
    pausedPid = await pausedBackend(databaseUrl, APP, gate, a);
    b = track(second());
    [waiter] = await observeWaitingOn(databaseUrl, APP, pausedPid, 1, [b]);
  } finally {
    gate.release();
  }
  if (b === undefined || pausedPid === undefined) {
    throw new Error('the second request was not sent');
  }
  return { first: await a.promise, second: await b.promise, waiter, pausedPid };
}

/** The second request waited for the users-row lock held by exactly the paused backend. */
function expectWaitedOnPaused(waiter: Backend | undefined, pausedPid: number): void {
  expect(waiter, 'the second request was observed waiting').toBeDefined();
  expect(waiter?.blockers).toEqual([pausedPid]);
  expect(waiter?.query).toMatch(USER_LOCK_QUERY);
}

function expectNothingNegative(after: Portfolio): void {
  expect(after.availableCash).toBeGreaterThanOrEqual(0);
  for (const position of after.positions) expect(position.quantity).toBeGreaterThanOrEqual(0);
}

describe('CS-04: a cancellation against a BUY that needs its cash (both orders)', () => {
  it('cancellation first: 200, then the BUY of 1000 is accepted (NEW); available cash 0', async () => {
    const { account, stock, orderId } = await buyer();
    const before = await persistedCounts(fixtures.db);

    const run = await inOrder(
      () => cancel(account, orderId),
      () => submit(account, limitBuy(stock)),
    );

    expect(run.first.status).toBe(200);
    expect(run.first.body).toMatchObject({ id: orderId, status: 'CANCELLED' });
    expect(run.second.status).toBe(201);
    expect(statusOf(run.second)).toBe('NEW');
    const buyId = (run.second.body as { id: number }).id;
    expect(await tradeStatuses(account)).toStrictEqual({
      [orderId]: 'CANCELLED',
      [buyId]: 'NEW',
    });
    expect(await persistedCounts(fixtures.db)).toEqual({
      orders: before.orders + 1,
      submissions: before.submissions + 1,
    });
    const after = await portfolio(account);
    expect(after).toMatchObject({ cashBalance: 1000, reservedCash: 1000, availableCash: 0 });
    expectNothingNegative(after);
    expectWaitedOnPaused(run.waiter, run.pausedPid);
  });

  it('submission first: the BUY is REJECTED, then the cancellation is 200; available cash 1000', async () => {
    const { account, stock, orderId } = await buyer();
    const before = await persistedCounts(fixtures.db);

    const run = await inOrder(
      () => submit(account, limitBuy(stock)),
      () => cancel(account, orderId),
    );

    expect(run.first.status).toBe(201);
    expect(statusOf(run.first)).toBe('REJECTED');
    expect(run.second.status).toBe(200);
    expect(run.second.body).toMatchObject({ id: orderId, status: 'CANCELLED' });
    const buyId = (run.first.body as { id: number }).id;
    expect(await tradeStatuses(account)).toStrictEqual({
      [orderId]: 'CANCELLED',
      [buyId]: 'REJECTED',
    });
    expect(await persistedCounts(fixtures.db)).toEqual({
      orders: before.orders + 1,
      submissions: before.submissions + 1,
    });
    const after = await portfolio(account);
    expect(after).toMatchObject({ cashBalance: 1000, reservedCash: 0, availableCash: 1000 });
    expectNothingNegative(after);
    expectWaitedOnPaused(run.waiter, run.pausedPid);
  });
});

describe('CS-13: a cancellation against a SELL that needs its shares (both orders)', () => {
  it('cancellation first: 200, then the MARKET SELL of 10 is FILLED; no shares left', async () => {
    const { account, stock, orderId } = await seller();
    const before = await persistedCounts(fixtures.db);

    const run = await inOrder(
      () => cancel(account, orderId),
      () => submit(account, marketSell(stock, 10)),
    );

    expect(run.first.status).toBe(200);
    expect(run.first.body).toMatchObject({ id: orderId, status: 'CANCELLED' });
    expect(run.second.status).toBe(201);
    expect(run.second.body).toMatchObject({ status: 'FILLED', quantity: 10, price: 60 });
    const sellId = (run.second.body as { id: number }).id;
    expect(await tradeStatuses(account)).toMatchObject({
      [orderId]: 'CANCELLED',
      [sellId]: 'FILLED',
    });
    expect(await persistedCounts(fixtures.db)).toEqual({
      orders: before.orders + 1,
      submissions: before.submissions + 1,
    });
    const after = await portfolio(account);
    expect(after).toMatchObject({ cashBalance: 600, reservedCash: 0, availableCash: 600 });
    expect(after.positions).toEqual([]);
    expectNothingNegative(after);
    expectWaitedOnPaused(run.waiter, run.pausedPid);
  });

  it('submission first: the SELL is REJECTED, then the cancellation is 200; 10 shares available', async () => {
    const { account, stock, orderId } = await seller();
    const before = await persistedCounts(fixtures.db);

    const run = await inOrder(
      () => submit(account, marketSell(stock, 10)),
      () => cancel(account, orderId),
    );

    expect(run.first.status).toBe(201);
    expect(statusOf(run.first)).toBe('REJECTED');
    expect(run.second.status).toBe(200);
    expect(run.second.body).toMatchObject({ id: orderId, status: 'CANCELLED' });
    const sellId = (run.first.body as { id: number }).id;
    expect(await tradeStatuses(account)).toMatchObject({
      [orderId]: 'CANCELLED',
      [sellId]: 'REJECTED',
    });
    expect(await persistedCounts(fixtures.db)).toEqual({
      orders: before.orders + 1,
      submissions: before.submissions + 1,
    });
    const after = await portfolio(account);
    expect(after).toMatchObject({ cashBalance: 0, reservedCash: 0, availableCash: 0 });
    expect(after.positions).toEqual([
      expect.objectContaining({ instrumentId: stock, quantity: 10 }),
    ]);
    expectNothingNegative(after);
    // The 10 shares are available again: a MARKET SELL of all of them is FILLED.
    const sellAll = await submit(account, marketSell(stock, 10));
    expect(sellAll.body).toMatchObject({ status: 'FILLED', quantity: 10, price: 60 });
    expect(await portfolio(account)).toMatchObject({ cashBalance: 600, positions: [] });
    expectWaitedOnPaused(run.waiter, run.pausedPid);
  });
});

describe('CS-05: two cancellations of the same order', () => {
  /** The order is CANCELLED, nothing was written besides, and its cash was released once. */
  async function expectReleasedOnce(
    account: Account,
    orderId: number,
    before: { orders: number; submissions: number },
  ): Promise<void> {
    expect(await tradeStatuses(account)).toStrictEqual({ [orderId]: 'CANCELLED' });
    expect(await persistedCounts(fixtures.db)).toEqual(before);
    expect(await portfolio(account)).toMatchObject({
      cashBalance: 1000,
      reservedCash: 0,
      availableCash: 1000,
    });
  }

  it('forced order: the paused one is 200, the one waiting on it is 409 order-already-cancelled', async () => {
    const { account, orderId } = await buyer();
    const before = await persistedCounts(fixtures.db);

    const run = await inOrder(
      () => cancel(account, orderId),
      () => cancel(account, orderId),
    );

    expect(run.first.status).toBe(200);
    expect(run.first.body).toMatchObject({ id: orderId, status: 'CANCELLED' });
    expect(run.second.status).toBe(409);
    expect(JSON.parse(run.second.text)).toStrictEqual(ALREADY_CANCELLED);
    await expectReleasedOnce(account, orderId, before);
    expectWaitedOnPaused(run.waiter, run.pausedPid);
  });

  it('competing: both wait on the lock; exactly one 200 and one 409, whichever goes first', async () => {
    const { account, orderId } = await buyer();
    const before = await persistedCounts(fixtures.db);
    const holder = await holdUserLock(databaseUrl, account.userId);
    const requests: Tracked<HttpResponse>[] = [];
    let waiting: Backend[];
    try {
      requests.push(track(cancel(account, orderId)), track(cancel(account, orderId)));
      waiting = await observeWaitingOn(databaseUrl, APP, holder.pid, 2, requests);
    } finally {
      await holder.release();
    }
    const responses = await Promise.all(requests.map((request) => request.promise));

    expect(responses.map((response) => response.status).sort()).toEqual([200, 409]);
    const ok = responses.find((response) => response.status === 200);
    const conflict = responses.find((response) => response.status === 409);
    expect(ok?.body).toMatchObject({ id: orderId, status: 'CANCELLED' });
    expect(JSON.parse(conflict?.text ?? '')).toStrictEqual(ALREADY_CANCELLED);
    await expectReleasedOnce(account, orderId, before);
    expect(waiting).toHaveLength(2);
    for (const backend of waiting) expect(backend.query).toMatch(USER_LOCK_QUERY);
  });
});
