import { afterEach, afterAll, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
import type { Application } from '../../../src/composition-root.js';
import {
  createDatabase,
  type DatabaseConnection,
} from '../../../src/infrastructure/persistence/database.js';
import { truncateDataTables } from '../../support/database.js';
import { memoryLogger, type MemoryLogger } from '../../support/memory-logger.js';
import { createAccount, getPortfolio, startApplication } from '../../support/portfolio-app.js';
import { silentLogger } from '../../support/silent-logger.js';

/*
 * The logging policy of ADR 0008 for the portfolio, on the real application
 * logger (serializers and hooks included) and the real composition root.
 */

const databaseUrl = inject('databaseUrl');
const D1 = '2026-01-02';
let fixtures: DatabaseConnection;
let log: MemoryLogger;
let application: Application;

beforeAll(() => {
  fixtures = createDatabase({ url: databaseUrl, poolMax: 2, logger: silentLogger() });
});

afterAll(async () => {
  await fixtures.close();
});

beforeEach(async () => {
  await truncateDataTables(databaseUrl);
  log = memoryLogger();
  application = startApplication(databaseUrl, log.logger);
});

afterEach(async () => {
  await application.close();
});

function expectNotLogged(values: readonly string[]): void {
  const output = log.output();
  for (const value of values) {
    expect(output).not.toContain(value);
  }
}

describe('portfolio logs (ADR 0008)', () => {
  it('AC-PF-32: the request line holds no financial value and no personal data', async () => {
    const account = await createAccount(fixtures.db);
    const stock = await account.stock('QWERTY', 'Qwerty Holdings');
    await account.cashIn(987654);
    await account.buy(stock, 4321, '123.45');
    await account.buy(stock, 13, '17.29', 'NEW');
    await account.close(stock, D1, '678.91');

    const response = await getPortfolio(
      application.app,
      account.userId,
      '?email=jane@example.test',
    );

    expect(response.status).toBe(200);
    const entry = await log.waitForEntry('request completed');
    expect(entry).toMatchObject({
      level: 30,
      method: 'GET',
      route: '/users/:userId/portfolio',
      status: 200,
    });
    // Only the access-line fields and pino's own (level, time, pid, hostname).
    expect(Object.keys(entry).sort()).toEqual(
      [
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
      ].sort(),
    );
    // Every amount, price, quantity, balance and return of the response, and the inputs.
    const body = response.body as Record<string, unknown>;
    expectNotLogged([
      ...['cashBalance', 'reservedCash', 'availableCash', 'totalValue'].map((key) =>
        String(body[key]),
      ),
      '987654',
      '4321',
      '123.45',
      '17.29',
      '678.91',
      '2933570.11', // market value: 4321 × 678.91
      'QWERTY',
      'Qwerty Holdings',
      'jane@example.test',
      `/users/${account.userId}/portfolio`,
    ]);
    expect(log.entries()).toHaveLength(1);
  });

  it('AC-PF-27: the 500 of an unrepresentable value is logged with its type only, no value', async () => {
    // The first value the presenter refuses here is the cash balance
    // (−214748364678525163.53), not the market value: see the AC-PF-27 case of
    // portfolio-precision.test.ts and the presenter unit test.
    const account = await createAccount(fixtures.db);
    const stock = await account.stock();
    await account.buy(stock, 2147483647, '99999999.99');
    await account.close(stock, D1, '99999999.99');

    const response = await getPortfolio(application.app, account.userId);

    expect(response.status).toBe(500);
    const entry = await log.waitForEntry('unexpected error');
    expect(entry).toMatchObject({
      level: 50,
      err: {
        type: 'UnrepresentableNumberError',
        stack: expect.stringMatching(/^ {4}at /) as unknown,
      },
    });
    expect(entry['err']).not.toHaveProperty('message');
    expect(await log.waitForEntry('request completed')).toMatchObject({
      route: '/users/:userId/portfolio',
      status: 500,
      errorCode: 'internal-error',
    });
    expectNotLogged(['2147483647', '99999999.99', '214748364678525163', '214748364678525150']);
  });

  it('logs the error code of a rejected id, never the input', async () => {
    const response = await getPortfolio(application.app, 'jane@example.test');

    expect(response.status).toBe(400);
    expect(await log.waitForEntry('request completed')).toMatchObject({
      route: '/users/:userId/portfolio',
      status: 400,
      errorCode: 'validation-failed',
    });
    expectNotLogged(['jane@example.test', 'jane']);
    expect(log.entries().filter((e) => Number(e['level']) >= 40)).toEqual([]);
  });

  it('logs an unknown user as 404 user-not-found, without the id in the line', async () => {
    const response = await getPortfolio(application.app, 918273645);

    expect(response.status).toBe(404);
    expect(await log.waitForEntry('request completed')).toMatchObject({
      status: 404,
      errorCode: 'user-not-found',
    });
    expectNotLogged(['918273645']);
    expect(log.entries().filter((e) => Number(e['level']) >= 40)).toEqual([]);
  });
});
