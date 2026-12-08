import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
import type { Application } from '../../../src/composition-root.js';
import {
  createDatabase,
  type DatabaseConnection,
} from '../../../src/infrastructure/persistence/database.js';
import { truncateDataTables } from '../../support/database.js';
import { createAccount, getPortfolio, startApplication } from '../../support/portfolio-app.js';
import { silentLogger } from '../../support/silent-logger.js';

/* The HTTP contract of GET /users/{userId}/portfolio (spec, section 4). */

const databaseUrl = inject('databaseUrl');
const USER_ID_MESSAGE = 'must be an integer between 1 and 2147483647';
let fixtures: DatabaseConnection;
let application: Application;

beforeAll(() => {
  fixtures = createDatabase({ url: databaseUrl, poolMax: 2, logger: silentLogger() });
  application = startApplication(databaseUrl);
});

afterAll(async () => {
  await application.close();
  await fixtures.close();
});

beforeEach(async () => {
  await truncateDataTables(databaseUrl);
});

describe('successful response', () => {
  it('AC-PF-13: 200 JSON with exactly the fields of the contract', async () => {
    const account = await createAccount(fixtures.db);
    const abc = await account.stock('ABC', 'ABC S.A.');
    await account.cashIn(1000);
    await account.buy(abc, 5, '100.00');
    await account.close(abc, '2026-01-02', '120.00');

    const response = await getPortfolio(application.app, account.userId);

    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toBe('application/json; charset=utf-8');
    expect(response.body).toStrictEqual({
      userId: account.userId,
      totalValue: 1100,
      cashBalance: 500,
      reservedCash: 0,
      availableCash: 500,
      positions: [
        {
          instrumentId: abc,
          ticker: 'ABC',
          name: 'ABC S.A.',
          quantity: 5,
          marketValue: 600,
          totalReturnPercent: 20,
        },
      ],
      partialValuation: false,
      financialInconsistency: false,
    });
  });

  it('AC-PF-16: positions by instrumentId ascending, whatever the tickers or the order of purchase', async () => {
    const account = await createAccount(fixtures.db);
    const x = await account.stock('ZZZ');
    const y = await account.stock(null, null);
    const z = await account.stock('AAA');
    await account.cashIn(1000);
    for (const instrumentId of [z, y, x]) {
      await account.buy(instrumentId, 1, '10.00');
      await account.close(instrumentId, '2026-01-02', '10.00');
    }

    const response = await getPortfolio(application.app, account.userId);

    const { positions } = response.body as {
      positions: { instrumentId: number; ticker: string | null }[];
    };
    expect(positions.map((p) => p.instrumentId)).toEqual([x, y, z]);
    expect(positions.map((p) => p.ticker)).toEqual(['ZZZ', null, 'AAA']);
  });

  it('AC-PF-17: a historical FILLED BUY on the cash instrument is not listed', async () => {
    const account = await createAccount(fixtures.db);
    await account.cashIn(1000);
    await account.buy(account.cashId, 10, '1.00');

    const response = await getPortfolio(application.app, account.userId);

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ positions: [] });
  });

  it('T8: ignores the query string', async () => {
    const account = await createAccount(fixtures.db);
    await account.cashIn(1000);

    const plain = await getPortfolio(application.app, account.userId);
    const withQuery = await getPortfolio(
      application.app,
      account.userId,
      '?userId=abc&limit=1&positions=all',
    );

    expect(withQuery.status).toBe(200);
    expect(withQuery.text).toBe(plain.text);
  });

  it('decodes a percent-encoded id before validating it: %31 reads as 1', async () => {
    const account = await createAccount(fixtures.db);
    await account.cashIn(1000);
    expect(account.userId).toBe(1); // the identity restarts with each truncation

    const response = await getPortfolio(application.app, '%31');

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ userId: 1, cashBalance: 1000 });
  });
});

describe('errors (RFC 9457)', () => {
  it.each([
    'abc',
    '0',
    '-1',
    '01',
    '+1',
    '1.0',
    '1e2',
    '0x10',
    '%201',
    '2147483648',
    '123456789012345678901234567890',
  ])('AC-PF-14: 400 validation-failed for userId %j, without echoing it', async (userId) => {
    const response = await getPortfolio(application.app, userId);

    expect(response.status).toBe(400);
    expect(response.headers['content-type']).toBe('application/problem+json; charset=utf-8');
    expect(response.body).toStrictEqual({
      type: 'about:blank',
      title: 'Bad Request',
      status: 400,
      code: 'validation-failed',
      errors: [{ path: 'userId', message: USER_ID_MESSAGE }],
    });
  });

  it('AC-PF-11, AC-PF-15: 404 user-not-found for an unknown user', async () => {
    const response = await getPortfolio(application.app, 42);

    expect(response.status).toBe(404);
    expect(response.headers['content-type']).toBe('application/problem+json; charset=utf-8');
    expect(response.body).toStrictEqual({
      type: 'about:blank',
      title: 'Not Found',
      status: 404,
      code: 'user-not-found',
      detail: 'User not found',
    });
  });

  it('AC-PF-38: 2147483647 is a valid id: 404 for a user that does not exist, not 400', async () => {
    const response = await getPortfolio(application.app, 2147483647);

    expect(response.status).toBe(404);
    expect(response.body).toMatchObject({ code: 'user-not-found' });
  });

  it('400 malformed-url for invalid percent-encoding (audit ERR-01)', async () => {
    const response = await getPortfolio(application.app, '%E0%A4%A');

    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({ code: 'malformed-url' });
  });
});
