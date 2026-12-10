import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
import type { TransactionRunner } from '../../../src/application/ports/transaction-runner.js';
import type { Application } from '../../../src/composition-root.js';
import {
  createDatabase,
  type DatabaseConnection,
} from '../../../src/infrastructure/persistence/database.js';
import { truncateDataTables } from '../../support/database.js';
import { memoryLogger, type MemoryLogger } from '../../support/memory-logger.js';
import { persistedCounts, postOrder, startOrderApplication } from '../../support/order-app.js';
import { createAccount, type Account } from '../../support/portfolio-app.js';
import { silentLogger } from '../../support/silent-logger.js';

/*
 * The logging policy of ADR 0008 for order submission (AC-OR-28, SEC-01), on
 * the real application logger and composition root. The values below are
 * chosen so that none of them can appear in a log line by chance.
 */

const databaseUrl = inject('databaseUrl');
const D1 = '2026-01-02';
const KEY = 'Zq7OrderKey';
const PRICE = 4321.09;
const QUANTITY = 1234567;
const AMOUNT = 98765.43;
const FIELD = 'Zq7Field';
const ACCESS_LINE_KEYS = [
  'durationMs',
  'hostname',
  'level',
  'method',
  'msg',
  'pid',
  'requestId',
  'route',
  'status',
  'time',
].sort();
let fixtures: DatabaseConnection;
let log: MemoryLogger;
let application: Application | undefined;

beforeAll(() => {
  fixtures = createDatabase({ url: databaseUrl, poolMax: 2, logger: silentLogger() });
});

afterAll(async () => {
  await fixtures.close();
});

beforeEach(async () => {
  await truncateDataTables(databaseUrl);
  log = memoryLogger();
});

afterEach(async () => {
  await application?.close();
  application = undefined;
});

function start(
  decorateTransactionRunner?: (runner: TransactionRunner) => TransactionRunner,
): Application {
  application = startOrderApplication(databaseUrl, {
    logger: log.logger,
    decorateTransactionRunner,
  });
  return application;
}

async function richAccount(): Promise<{ account: Account; stock: number }> {
  const account = await createAccount(fixtures.db);
  const stock = await account.stock();
  await account.cashIn(100000);
  await account.close(stock, D1, '50.00');
  return { account, stock };
}

function expectNotLogged(values: readonly string[]): void {
  const output = log.output();
  for (const value of values) {
    expect(output).not.toContain(value);
  }
}

describe('submission logs (AC-OR-28)', () => {
  it('accepted, rejected and refused submissions log the route pattern only', async () => {
    const { app } = start();
    const { account, stock } = await richAccount();
    const limit = { instrumentId: stock, side: 'BUY', type: 'LIMIT', price: PRICE };

    const statuses = [
      // NEW, then its replay, then a conflict on the same key.
      await postOrder(app, account.userId, { ...limit, quantity: 7 }, KEY),
      await postOrder(app, account.userId, { ...limit, quantity: 7 }, KEY),
      await postOrder(app, account.userId, { ...limit, quantity: 8 }, KEY),
      // REJECTED.
      await postOrder(app, account.userId, { ...limit, quantity: QUANTITY }, `${KEY}2`),
      // 400 with an unknown field and an invalid key.
      await postOrder(app, account.userId, { ...limit, quantity: 1, [FIELD]: AMOUNT }, `${KEY} x`),
      // 404 and 422.
      await postOrder(
        app,
        account.userId,
        { instrumentId: 2147483647, side: 'BUY', type: 'MARKET', amount: AMOUNT },
        `${KEY}3`,
      ),
      await postOrder(
        app,
        account.userId,
        { instrumentId: stock, side: 'BUY', type: 'MARKET', amount: 0.01 },
        `${KEY}4`,
      ),
    ].map((response) => response.status);

    expect(statuses).toEqual([201, 201, 409, 201, 400, 404, 422]);
    await log.waitForEntry('request completed');
    const accessLines = log.entries().filter((entry) => entry['msg'] === 'request completed');
    expect(accessLines).toHaveLength(statuses.length);
    for (const entry of accessLines) {
      expect(entry).toMatchObject({ method: 'POST', route: '/users/:userId/orders' });
      const keys = Object.keys(entry).filter((key) => key !== 'errorCode');
      expect(keys.sort()).toEqual(ACCESS_LINE_KEYS);
    }
    // Refusals add only their static problem code.
    expect(accessLines.map((entry) => entry['errorCode'])).toEqual([
      undefined,
      undefined,
      'idempotency-key-reused',
      undefined,
      'validation-failed',
      'instrument-not-found',
      'zero-quantity',
    ]);
    expectNotLogged([
      KEY,
      String(PRICE),
      String(QUANTITY),
      String(AMOUNT),
      '30247.63',
      FIELD,
      `/users/${account.userId}/orders`,
      // Body keys; `zero-quantity` is a static problem code and may appear.
      '"quantity"',
      '"amount"',
      '"price"',
      '"side"',
      'Idempotency',
    ]);
  });
});

describe('unexpected database errors (SEC-01)', () => {
  it('a 23505 on the identity is a 500 that logs code and constraint, never the key or the detail', async () => {
    // Test-only decorator (T16): the identity is written twice in the same transaction.
    const { app } = start((runner) => ({
      runForUser: (userId, work) =>
        runner.runForUser(userId, (repositories) =>
          work({
            ...repositories,
            submissions: {
              find: (user, key) => repositories.submissions.find(user, key),
              record: async (submission) => {
                await repositories.submissions.record(submission);
                await repositories.submissions.record(submission);
              },
            },
          }),
        ),
    }));
    const { account, stock } = await richAccount();
    const before = await persistedCounts(fixtures.db);

    const response = await postOrder(
      app,
      account.userId,
      { instrumentId: stock, side: 'BUY', type: 'LIMIT', quantity: 7, price: PRICE },
      KEY,
    );

    expect(response.status).toBe(500);
    expect(JSON.parse(response.text)).toStrictEqual({
      type: 'about:blank',
      title: 'Internal Server Error',
      status: 500,
      code: 'internal-error',
    });
    const entry = await log.waitForEntry('unexpected error');
    const logged = JSON.stringify(entry);
    expect(logged).toContain('23505');
    expect(logged).toContain('order_submissions_pkey');
    expectNotLogged([KEY, String(PRICE), 'Key (', 'already exists']);
    expect(response.text).not.toContain(KEY);
    // The transaction rolled back: neither the order nor its identity persisted.
    expect(await persistedCounts(fixtures.db)).toEqual(before);
  });
});
