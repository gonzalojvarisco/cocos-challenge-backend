import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
import type { TransactionalRepositories } from '../../../src/application/ports/transaction-runner.js';
import type { Application } from '../../../src/composition-root.js';
import {
  createDatabase,
  type DatabaseConnection,
} from '../../../src/infrastructure/persistence/database.js';
import { CommitAckProxy } from '../../support/commit-ack-proxy.js';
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
  pausedBackend,
  terminateBackend,
  track,
  waitUntil,
  withApplicationName,
} from '../../support/order-sync.js';
import { createAccount, getPortfolio, type Account } from '../../support/portfolio-app.js';
import { silentLogger } from '../../support/silent-logger.js';

/*
 * Atomicity and transactional failures of order submission over HTTP, on
 * PostgreSQL 18 (invariants: CS-10; spec: SO-C5, AC-OR-37, AC-OR-38; plan,
 * section 10, "Three kinds of lost outcome"; D45). Every failure is injected
 * through the test-only runner decorator (T16), a real backend termination or
 * the commit-confirmation proxy (V8); what persisted is always checked from an
 * independent connection, and through the portfolio.
 *
 * The classification of D45 is asserted as the client sees it: a failed
 * connection acquisition is 503; a connection lost before the COMMIT, a failed
 * rollback and an unconfirmed COMMIT are 500. No retry is automatic.
 */

const databaseUrl = inject('databaseUrl');
const APP = 'submit-order-failures';
const POOL_APP = 'submit-order-failures-pool';
const PROXY_APP = 'submit-order-failures-proxy';
const D1 = '2026-01-02';
const INTERNAL = {
  type: 'about:blank',
  title: 'Internal Server Error',
  status: 500,
  code: 'internal-error',
};
const UNAVAILABLE = {
  type: 'about:blank',
  title: 'Service Unavailable',
  status: 503,
  code: 'temporarily-unavailable',
};
const CONNECTION_FAILED = 'database connection failed during a transaction';

type OrderResponse = Awaited<ReturnType<typeof postOrder>>;
type Body = Record<string, unknown>;

let fixtures: DatabaseConnection;
let application: Application;
let log: MemoryLogger;
const runner = controllableRunner();
/** One pooled connection, acquired within 300 ms or 503. */
let poolApplication: Application;
const poolRunner = controllableRunner();
const gates: Gate[] = [];

beforeAll(() => {
  fixtures = createDatabase({ url: databaseUrl, poolMax: 2, logger: silentLogger() });
  log = memoryLogger();
  application = startOrderApplication(withApplicationName(databaseUrl, APP), {
    logger: log.logger,
    decorateTransactionRunner: runner.decorate,
  });
  poolApplication = startOrderApplication(withApplicationName(databaseUrl, POOL_APP), {
    decorateTransactionRunner: poolRunner.decorate,
    env: { DB_POOL_MAX: '1', DB_CONNECTION_TIMEOUT_MS: '300' },
  });
});

afterAll(async () => {
  await application.close();
  await poolApplication.close();
  await fixtures.close();
});

beforeEach(async () => {
  await truncateDataTables(databaseUrl);
});

afterEach(() => {
  for (const gate of gates) gate.release();
  gates.length = 0;
  runner.reset();
  poolRunner.reset();
});

/** A user with cash 1000 and a stock whose latest close is 100. */
async function trader(): Promise<{ account: Account; stock: number }> {
  const account = await createAccount(fixtures.db);
  const stock = await account.stock();
  await account.cashIn(1000);
  await account.close(stock, D1, '100.00');
  return { account, stock };
}

const buy = (stock: number, quantity = 2): Body => ({
  instrumentId: stock,
  side: 'BUY',
  type: 'MARKET',
  quantity,
});

async function portfolio(app: Application, account: Account): Promise<unknown> {
  const response = await getPortfolio(app.app, account.userId);
  expect(response.status).toBe(200);
  return response.body;
}

/** The log lines with `msg`, in order. */
function logged(msg: string): Record<string, unknown>[] {
  return log.entries().filter((entry) => entry['msg'] === msg);
}

function gate(hooks: { beforeCommit?: () => Promise<void> }): Gate {
  const created = new Gate();
  gates.push(created);
  hooks.beforeCommit = () => created.pass();
  return created;
}

/** The stored order and identity of a user, read from an independent connection. */
async function persistedFor(account: Account) {
  const orders = (await storedOrders(fixtures.db, account.userId)).filter((o) => o.side === 'BUY');
  return { orders, counts: await persistedCounts(fixtures.db) };
}

/** The retry after a failure: evaluated normally, it creates the one order. */
async function expectRetryCreatesTheOrder(
  app: Application,
  account: Account,
  stock: number,
  before: { orders: number; submissions: number },
): Promise<void> {
  const retry = await postOrder(app.app, account.userId, buy(stock), 'K');
  expect(retry.status).toBe(201);
  expect(retry.body).toMatchObject({ status: 'FILLED', quantity: 2, price: 100 });
  expect(await persistedCounts(fixtures.db)).toEqual({
    orders: before.orders + 1,
    submissions: before.submissions + 1,
  });
  expect(await portfolio(app, account)).toMatchObject({ cashBalance: 800, availableCash: 800 });
}

describe('atomicity: a failure inside the transaction persists nothing (CS-10, AC-OR-37, AC-NF-04)', () => {
  const injected = (): Error => new Error('injected failure');

  it.each([
    [
      'after the order is written and before its identity is',
      (repositories: TransactionalRepositories): TransactionalRepositories => ({
        ...repositories,
        submissions: {
          find: (userId, key) => repositories.submissions.find(userId, key),
          record: () => Promise.reject(injected()),
        },
      }),
    ],
    [
      'right after the order is written',
      (repositories: TransactionalRepositories): TransactionalRepositories => ({
        ...repositories,
        orders: {
          findByUserInChronologicalOrder: (userId) =>
            repositories.orders.findByUserInChronologicalOrder(userId),
          insert: async (order) => {
            await repositories.orders.insert(order);
            throw injected();
          },
          findOwned: (userId, orderId) => repositories.orders.findOwned(userId, orderId),
          cancel: (userId, orderId) => repositories.orders.cancel(userId, orderId),
        },
      }),
    ],
    [
      'right after the identity is written',
      (repositories: TransactionalRepositories): TransactionalRepositories => ({
        ...repositories,
        submissions: {
          find: (userId, key) => repositories.submissions.find(userId, key),
          record: async (submission) => {
            await repositories.submissions.record(submission);
            throw injected();
          },
        },
      }),
    ],
  ])(
    'a failure %s: 500, no order, no identity, portfolio unchanged; the retry creates it',
    async (_, wrap) => {
      const { account, stock } = await trader();
      const before = await persistedCounts(fixtures.db);
      const portfolioBefore = await portfolio(application, account);
      runner.hooks.repositories = wrap;

      const response = await postOrder(application.app, account.userId, buy(stock), 'K');

      expect(response.status).toBe(500);
      expect(JSON.parse(response.text)).toStrictEqual(INTERNAL);
      expect(await persistedCounts(fixtures.db)).toEqual(before);
      expect((await persistedFor(account)).orders).toEqual([]);
      expect(await portfolio(application, account)).toStrictEqual(portfolioBefore);
      runner.reset();
      await expectRetryCreatesTheOrder(application, account, stock, before);
    },
  );

  it('a failure after both writes, before the COMMIT: both are rolled back', async () => {
    const { account, stock } = await trader();
    const before = await persistedCounts(fixtures.db);
    runner.hooks.beforeCommit = () =>
      Promise.reject(new Error('injected failure before the commit'));

    const response = await postOrder(application.app, account.userId, buy(stock), 'K');

    expect(response.status).toBe(500);
    expect(await persistedCounts(fixtures.db)).toEqual(before);
    runner.reset();
    await expectRetryCreatesTheOrder(application, account, stock, before);
  });
});

describe('connection acquisition (AC-OR-29 scope; T4)', () => {
  it('with the only connection held, another user is 503, persists nothing, and its key stays free', async () => {
    const holder = await trader();
    const other = await trader();
    const before = await persistedCounts(fixtures.db);
    const paused = gate(poolRunner.hooks);
    const first = track(
      postOrder(poolApplication.app, holder.account.userId, buy(holder.stock), 'A'),
    );
    let refused: OrderResponse | undefined;
    try {
      await pausedBackend(databaseUrl, POOL_APP, paused, first);
      refused = await postOrder(poolApplication.app, other.account.userId, buy(other.stock), 'K');
    } finally {
      paused.release();
    }

    expect((await first.promise).status).toBe(201);
    expect(refused.status).toBe(503);
    expect(JSON.parse(refused.text)).toStrictEqual(UNAVAILABLE);
    expect(refused.headers['retry-after']).toBeUndefined();
    expect(await persistedCounts(fixtures.db)).toEqual({
      orders: before.orders + 1,
      submissions: before.submissions + 1,
    });
    await expectRetryCreatesTheOrder(poolApplication, other.account, other.stock, {
      orders: before.orders + 1,
      submissions: before.submissions + 1,
    });
  });
});

describe('lost outcomes (SO-C5, AC-OR-38)', () => {
  it('A. lost response: the COMMIT succeeded, the response failed; the retry gets the stored order', async () => {
    const { account, stock } = await trader();
    const before = await persistedCounts(fixtures.db);
    runner.hooks.afterCommit = () => {
      throw new Error('injected: the response is lost after the commit');
    };

    const original = await postOrder(application.app, account.userId, buy(stock), 'K');

    expect(original.status).toBe(500);
    const { orders, counts } = await persistedFor(account);
    expect(counts).toEqual({ orders: before.orders + 1, submissions: before.submissions + 1 });
    expect(orders).toHaveLength(1);
    runner.reset();
    const retry = await postOrder(application.app, account.userId, buy(stock), 'K');
    const stored = orders[0];
    expect(retry.status).toBe(201);
    expect(retry.body).toStrictEqual({
      id: stored?.id,
      userId: account.userId,
      instrumentId: stock,
      side: 'BUY',
      type: 'MARKET',
      status: 'FILLED',
      quantity: 2,
      price: 100,
      datetime: stored?.datetime.toISOString(),
    });
    expect(await persistedCounts(fixtures.db)).toEqual(counts);
    expect(await portfolio(application, account)).toMatchObject({ cashBalance: 800 });
  });

  it.each([
    ['released: the COMMIT is never sent (connection lost)', 'release', 'ConnectionLostError'],
    ['failed: the rollback cannot be confirmed', 'fail', 'RollbackFailedError'],
  ] as const)(
    'B. the backend is terminated before the COMMIT; the gate is %s: 500, nothing committed, the retry creates the order (V6)',
    async (_, end, errorType) => {
      const { account, stock } = await trader();
      const before = await persistedCounts(fixtures.db);
      const paused = gate(runner.hooks);
      const failedBefore = logged(CONNECTION_FAILED).length;
      const unexpectedBefore = logged('unexpected error').length;
      const original = track(postOrder(application.app, account.userId, buy(stock), 'K'));
      try {
        const pid = await pausedBackend(databaseUrl, APP, paused, original);
        await terminateBackend(databaseUrl, pid);
        // The lease's listener saw the disconnection: the process is still up (V6).
        const warning = await waitUntil(
          () => logged(CONNECTION_FAILED)[failedBefore],
          'the lease logs the failure',
        );
        expect(warning).toMatchObject({ level: 40, err: { code: '57P01' } });
      } finally {
        if (end === 'fail') paused.fail(new Error('injected failure after the termination'));
        else paused.release();
      }

      const response = await original.promise;
      expect(response.status).toBe(500);
      expect(JSON.parse(response.text)).toStrictEqual(INTERNAL);
      const entry = await waitUntil(
        () => logged('unexpected error')[unexpectedBefore],
        'the 500 is logged',
      );
      expect(entry).toMatchObject({ err: { type: errorType } });
      expect(await persistedCounts(fixtures.db)).toEqual(before);
      runner.reset();
      await expectRetryCreatesTheOrder(application, account, stock, before);
    },
  );

  it('C. lost COMMIT confirmation (proxy, V8): the server committed, the client gets 500; the retry gets the stored order', async () => {
    const target = new URL(databaseUrl);
    const proxy = await CommitAckProxy.start({ host: target.hostname, port: Number(target.port) });
    const proxyLog = memoryLogger();
    const proxyRunner = controllableRunner();
    const proxied = startOrderApplication(proxy.url(withApplicationName(databaseUrl, PROXY_APP)), {
      logger: proxyLog.logger,
      decorateTransactionRunner: proxyRunner.decorate,
    });
    const paused = new Gate();
    try {
      const { account, stock } = await trader();
      const before = await persistedCounts(fixtures.db);
      proxyRunner.hooks.beforeCommit = () => paused.pass();
      const original = track(postOrder(proxied.app, account.userId, buy(stock), 'K'));
      let observation: Awaited<ReturnType<CommitAckProxy['arm']>> | undefined;
      try {
        const pid = await pausedBackend(databaseUrl, PROXY_APP, paused, original);
        const armed = proxy.arm(pid);
        armed.catch(() => undefined);
        paused.release();
        observation = await armed;
      } finally {
        paused.release();
      }

      // The server's confirmation was observed, then withheld from the client.
      expect(observation).toEqual({ tag: 'COMMIT', transactionStatus: 'I', withheld: ['C', 'Z'] });
      const response = await original.promise;
      expect(response.status).toBe(500);
      expect(JSON.parse(response.text)).toStrictEqual(INTERNAL);
      const entry = await waitUntil(
        () => proxyLog.entries().find((e) => e['msg'] === 'unexpected error'),
        'the 500 is logged',
      );
      expect(entry).toMatchObject({ err: { type: 'CommitOutcomeUnknownError' } });
      // An independent connection sees the committed order and its identity.
      const { orders, counts } = await persistedFor(account);
      expect(counts).toEqual({ orders: before.orders + 1, submissions: before.submissions + 1 });
      expect(orders).toEqual([
        expect.objectContaining({ side: 'BUY', status: 'FILLED', size: 2, price: '100.00' }),
      ]);

      proxyRunner.reset();
      const retry = await postOrder(proxied.app, account.userId, buy(stock), 'K');
      expect(retry.status).toBe(201);
      expect(retry.body).toStrictEqual({
        id: orders[0]?.id,
        userId: account.userId,
        instrumentId: stock,
        side: 'BUY',
        type: 'MARKET',
        status: 'FILLED',
        quantity: 2,
        price: 100,
        datetime: orders[0]?.datetime.toISOString(),
      });
      expect(await persistedCounts(fixtures.db)).toEqual(counts);
      expect(await portfolio(application, account)).toMatchObject({
        cashBalance: 800,
        availableCash: 800,
      });
    } finally {
      paused.release();
      await proxied.close();
      await proxy.close();
    }
  });
});
