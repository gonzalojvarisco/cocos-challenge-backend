import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
import type { StoredOrder } from '../../../src/application/ports/order-cancellation-repository.js';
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
  postCancel,
  postOrder,
  startOrderApplication,
  storedOrders,
} from '../../support/order-app.js';
import {
  controllableRunner,
  Gate,
  holdUserLock,
  pausedBackend,
  track,
  waitUntil,
  withApplicationName,
} from '../../support/order-sync.js';
import { createAccount, getPortfolio, type Account } from '../../support/portfolio-app.js';
import { silentLogger } from '../../support/silent-logger.js';

/*
 * Atomicity and transactional failures of order cancellation over HTTP, on
 * PostgreSQL 18 (invariants: CS-16; spec: AC-CN-13, AC-CN-14; cancel-order
 * plan, section 6). The cancellation runs on the runner of order submission,
 * unchanged; only its classification is shown for this route, not the
 * infrastructure already verified there. Every failure is injected through the
 * test-only runner decorator, an independent session holding the user's lock,
 * the only pooled connection held, or the commit-confirmation proxy. What
 * persisted is always read from an independent connection, and through the
 * portfolio.
 */

const databaseUrl = inject('databaseUrl');
const APP = 'cancel-order-failures';
const SHORT_APP = 'cancel-order-failures-short';
const POOL_APP = 'cancel-order-failures-pool';
const PROXY_APP = 'cancel-order-failures-proxy';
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
const ALREADY_CANCELLED = {
  type: 'about:blank',
  title: 'Conflict',
  status: 409,
  code: 'order-already-cancelled',
  detail: 'The order is already cancelled',
};
const RETRYABLE = 'request failed with a retryable error';

type HttpResponse = Awaited<ReturnType<typeof postCancel>>;
type Row = Awaited<ReturnType<typeof storedOrders>>[number];

let fixtures: DatabaseConnection;
let application: Application;
let log: MemoryLogger;
const runner = controllableRunner();
/** Same database, lock timeout of 300 ms, no decorator. */
let shortApplication: Application;
let shortLog: MemoryLogger;
/** One pooled connection, acquired within 300 ms or 503. */
let poolApplication: Application;
const poolRunner = controllableRunner();
const gates: Gate[] = [];
let keys = 0;

beforeAll(() => {
  fixtures = createDatabase({ url: databaseUrl, poolMax: 2, logger: silentLogger() });
  log = memoryLogger();
  application = startOrderApplication(withApplicationName(databaseUrl, APP), {
    logger: log.logger,
    decorateTransactionRunner: runner.decorate,
  });
  shortLog = memoryLogger();
  shortApplication = startOrderApplication(withApplicationName(databaseUrl, SHORT_APP), {
    logger: shortLog.logger,
    env: { DB_LOCK_TIMEOUT_MS: '300' },
  });
  poolApplication = startOrderApplication(withApplicationName(databaseUrl, POOL_APP), {
    decorateTransactionRunner: poolRunner.decorate,
    env: { DB_POOL_MAX: '1', DB_CONNECTION_TIMEOUT_MS: '300' },
  });
});

afterAll(async () => {
  await application.close();
  await shortApplication.close();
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

const RESERVED = { cashBalance: 1000, reservedCash: 400, availableCash: 600 };
const RELEASED = { cashBalance: 1000, reservedCash: 0, availableCash: 1000 };

interface Owner {
  readonly account: Account;
  readonly orderId: number;
  /** The order as stored before the cancellation, NEW. */
  readonly row: Row;
}

/**
 * Cash 1000 and a NEW LIMIT BUY of 4 at 100, submitted through the API, that
 * reserves 400.
 */
async function buyer(): Promise<Owner> {
  const account = await createAccount(fixtures.db);
  const stock = await account.stock();
  await account.cashIn(1000);
  await account.close(stock, D1, '100.00');
  keys += 1;
  const created = await postOrder(
    application.app,
    account.userId,
    { instrumentId: stock, side: 'BUY', type: 'LIMIT', quantity: 4, price: 100 },
    `key-${keys}`,
  );
  expect(created.status, created.text).toBe(201);
  expect(created.body).toMatchObject({ status: 'NEW' });
  const orderId = (created.body as { id: number }).id;
  const row = await stored(account, orderId);
  expect(row?.status).toBe('NEW');
  if (row === undefined) throw new Error('the order was not stored');
  expect(await portfolio(account)).toMatchObject(RESERVED);
  return { account, orderId, row };
}

/** The order as stored, read from an independent connection. */
async function stored(account: Account, orderId: number): Promise<Row | undefined> {
  return (await storedOrders(fixtures.db, account.userId)).find((row) => row.id === orderId);
}

async function portfolio(account: Account): Promise<unknown> {
  const response = await getPortfolio(application.app, account.userId);
  expect(response.status).toBe(200);
  return response.body;
}

function cancel(app: Application, owner: Owner): Promise<HttpResponse> {
  return postCancel(app.app, owner.account.userId, owner.orderId);
}

function gate(hooks: { beforeCommit?: () => Promise<void> }): Gate {
  const created = new Gate();
  gates.push(created);
  hooks.beforeCommit = () => created.pass();
  return created;
}

/** The failed attempt left the order NEW, byte for byte, with its reservation, and wrote nothing. */
async function expectUnchanged(
  owner: Owner,
  before: { orders: number; submissions: number },
): Promise<void> {
  expect(await stored(owner.account, owner.orderId)).toStrictEqual(owner.row);
  expect(await persistedCounts(fixtures.db)).toEqual(before);
  expect(await portfolio(owner.account)).toMatchObject(RESERVED);
}

/** The order was cancelled once: only its status changed, and its reservation was released. */
async function expectCancelled(
  owner: Owner,
  before: { orders: number; submissions: number },
): Promise<void> {
  expect(await stored(owner.account, owner.orderId)).toStrictEqual({
    ...owner.row,
    status: 'CANCELLED',
  });
  expect(await persistedCounts(fixtures.db)).toEqual(before);
  expect(await portfolio(owner.account)).toMatchObject(RELEASED);
}

/** The retry after a rolled-back attempt: evaluated normally, it cancels the order. */
async function expectRetryCancels(
  app: Application,
  owner: Owner,
  before: { orders: number; submissions: number },
): Promise<void> {
  const retry = await cancel(app, owner);
  expect(retry.status, retry.text).toBe(200);
  expect(retry.body).toMatchObject({ id: owner.orderId, status: 'CANCELLED' });
  await expectCancelled(owner, before);
}

/** The retry after a committed attempt: the order is already cancelled, nothing changes. */
async function expectRetryIsAlreadyCancelled(
  app: Application,
  owner: Owner,
  before: { orders: number; submissions: number },
): Promise<void> {
  const retry = await cancel(app, owner);
  expect(retry.status).toBe(409);
  expect(JSON.parse(retry.text)).toStrictEqual(ALREADY_CANCELLED);
  await expectCancelled(owner, before);
}

describe('CS-16: a failure inside the transaction cancels nothing', () => {
  const injected = (): Error => new Error('injected failure');

  it('a failure right after the UPDATE: 500, the order stays NEW with its reservation; the retry cancels it', async () => {
    const owner = await buyer();
    const before = await persistedCounts(fixtures.db);
    let updated: StoredOrder | null | undefined;
    runner.hooks.repositories = (repositories: TransactionalRepositories) => ({
      ...repositories,
      orders: {
        findByUserInChronologicalOrder: (userId) =>
          repositories.orders.findByUserInChronologicalOrder(userId),
        insert: (order) => repositories.orders.insert(order),
        findOwned: (userId, orderId) => repositories.orders.findOwned(userId, orderId),
        cancel: async (userId, orderId) => {
          updated = await repositories.orders.cancel(userId, orderId);
          throw injected();
        },
      },
    });

    const response = await cancel(application, owner);

    expect(response.status).toBe(500);
    expect(JSON.parse(response.text)).toStrictEqual(INTERNAL);
    // The UPDATE ran inside the transaction before the failure...
    expect(updated?.status).toBe('CANCELLED');
    // ...and was rolled back with it.
    await expectUnchanged(owner, before);
    runner.reset();
    await expectRetryCancels(application, owner, before);
  });

  it('a failure after the result check, before the COMMIT: 500, the order stays NEW; the retry cancels it', async () => {
    const owner = await buyer();
    const before = await persistedCounts(fixtures.db);
    runner.hooks.beforeCommit = () => Promise.reject(injected());

    const response = await cancel(application, owner);

    expect(response.status).toBe(500);
    expect(JSON.parse(response.text)).toStrictEqual(INTERNAL);
    await expectUnchanged(owner, before);
    runner.reset();
    await expectRetryCancels(application, owner, before);
  });
});

describe('AC-CN-13: the user lock not obtained in time', () => {
  it("the user's row locked beyond the lock timeout: 503 without Retry-After; the order stays NEW; the retry cancels it", async () => {
    const owner = await buyer();
    const before = await persistedCounts(fixtures.db);
    const logged = shortLog.entries().filter((e) => e['msg'] === RETRYABLE).length;
    const holder = await holdUserLock(databaseUrl, owner.account.userId);
    let refused: HttpResponse | undefined;
    try {
      refused = await cancel(shortApplication, owner);
    } finally {
      await holder.release();
    }

    expect(refused.status).toBe(503);
    expect(JSON.parse(refused.text)).toStrictEqual(UNAVAILABLE);
    expect(refused.headers['retry-after']).toBeUndefined();
    // The 503 came from the lock timeout (55P03) of this very attempt.
    const entry = await waitUntil(
      () => shortLog.entries().filter((e) => e['msg'] === RETRYABLE)[logged],
      'the 503 is logged',
    );
    expect(JSON.stringify(entry)).toContain('55P03');
    await expectUnchanged(owner, before);
    await expectRetryCancels(shortApplication, owner, before);
  });
});

describe('connection acquisition: the classification of the runner holds for this route', () => {
  it('with the only connection held, a cancellation of another user is 503 and changes nothing', async () => {
    const holding = await buyer();
    const other = await buyer();
    const before = await persistedCounts(fixtures.db);
    const paused = gate(poolRunner.hooks);
    const first = track(cancel(poolApplication, holding));
    let refused: HttpResponse | undefined;
    try {
      await pausedBackend(databaseUrl, POOL_APP, paused, first);
      refused = await cancel(poolApplication, other);
    } finally {
      paused.release();
    }

    expect((await first.promise).status).toBe(200);
    expect(refused.status).toBe(503);
    expect(JSON.parse(refused.text)).toStrictEqual(UNAVAILABLE);
    expect(refused.headers['retry-after']).toBeUndefined();
    await expectUnchanged(other, before);
    await expectCancelled(holding, before);
    await expectRetryCancels(poolApplication, other, before);
  });
});

describe('AC-CN-14: the outcome lost after the COMMIT', () => {
  it('(a) lost response: the COMMIT succeeded, the response failed: 500; the retry is 409 order-already-cancelled', async () => {
    const owner = await buyer();
    const before = await persistedCounts(fixtures.db);
    runner.hooks.afterCommit = () => {
      throw new Error('injected: the response is lost after the commit');
    };

    const original = await cancel(application, owner);

    expect(original.status).toBe(500);
    expect(JSON.parse(original.text)).toStrictEqual(INTERNAL);
    // An independent connection sees the committed cancellation.
    await expectCancelled(owner, before);
    runner.reset();
    await expectRetryIsAlreadyCancelled(application, owner, before);
  });

  it('(b) lost COMMIT confirmation (proxy): the server committed, the client gets 500; the retry is 409 order-already-cancelled', async () => {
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
      const owner = await buyer();
      const before = await persistedCounts(fixtures.db);
      proxyRunner.hooks.beforeCommit = () => paused.pass();
      const original = track(cancel(proxied, owner));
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
      // An independent connection sees the committed cancellation.
      await expectCancelled(owner, before);

      proxyRunner.reset();
      await expectRetryIsAlreadyCancelled(proxied, owner, before);
    } finally {
      paused.release();
      await proxied.close();
      await proxy.close();
    }
  });
});
