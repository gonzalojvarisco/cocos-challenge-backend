import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
import type { Application } from '../../../src/composition-root.js';
import {
  createDatabase,
  type DatabaseConnection,
} from '../../../src/infrastructure/persistence/database.js';
import { truncateDataTables } from '../../support/database.js';
import { createAccount, getPortfolio, startApplication } from '../../support/portfolio-app.js';
import { silentLogger } from '../../support/silent-logger.js';

/*
 * Exact arithmetic, the single rounding of the return and the JSON number
 * check, through the HTTP API (ADR 0002; spec, section 9). Assertions read the
 * response text, so a value altered by JSON parsing cannot hide a defect.
 */

const databaseUrl = inject('databaseUrl');
const D1 = '2026-01-02';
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

/** The response text of a single position bought at `buys` and priced at `latest`. */
async function readPosition(buys: [number, string][], latest: string): Promise<string> {
  const account = await createAccount(fixtures.db);
  const stock = await account.stock();
  await account.cashIn(10_000);
  for (const [size, price] of buys) await account.buy(stock, size, price);
  await account.close(stock, D1, latest);
  const response = await getPortfolio(application.app, account.userId);
  expect(response.status).toBe(200);
  return response.text;
}

describe('rounding of the return (D27, D28, D34)', () => {
  it('AC-PF-24: the return uses the exact average cost: 0.13, not 0.10', async () => {
    const text = await readPosition(
      [
        [1, '10.00'],
        [2, '10.01'],
      ],
      '10.02',
    );
    expect(text).toContain('"totalReturnPercent":0.13}');
  });

  it.each([
    ['799', '-0.13'],
    ['801', '0.13'],
  ])(
    'AC-PF-25: BUY 1 @ 800, latest %s: a tie rounds away from zero to %s',
    async (latest, expected) => {
      const text = await readPosition([[1, '800']], latest);
      expect(text).toContain(`"totalReturnPercent":${expected}}`);
    },
  );

  it('AC-PF-26: BUY 1 @ 800, latest 799.99: the return is 0, never -0', async () => {
    const text = await readPosition([[1, '800']], '799.99');
    expect(text).toContain('"marketValue":799.99,"totalReturnPercent":0}');
    expect(text).not.toContain('-0');
  });
});

describe('JSON number check (ADR 0002, Q14)', () => {
  it('AC-PF-27: an unrepresentable value (here the cash balance, −214748364678525163.53) is refused with a generic 500', async () => {
    // The market value is 214748364678525163.53, as in AC-PF-27, but without a CASH_IN
    // the cash balance is its opposite: totalValue is 0 and passes, and cashBalance is
    // the first value the presenter refuses. The refusal of the market value itself is
    // verified in test/unit/http/presenters/portfolio-presenter.test.ts ("throws instead
    // of emitting a market value that a JSON number cannot represent (AC-PF-27)").
    const account = await createAccount(fixtures.db);
    const stock = await account.stock();
    await account.buy(stock, 2147483647, '99999999.99');
    await account.close(stock, D1, '99999999.99');

    const response = await getPortfolio(application.app, account.userId);

    expect(response.status).toBe(500);
    expect(response.headers['content-type']).toBe('application/problem+json; charset=utf-8');
    expect(response.body).toStrictEqual({
      type: 'about:blank',
      title: 'Internal Server Error',
      status: 500,
      code: 'internal-error',
    });
    for (const value of ['214748364678525163', '214748364678525150', '99999999.99']) {
      expect(response.text).not.toContain(value);
    }
  });

  it('AC-PF-35: 199999999980000000 passes the check and is returned exactly', async () => {
    const account = await createAccount(fixtures.db);
    const stock = await account.stock();
    await account.buy(stock, 2000000000, '99999999.99');
    await account.close(stock, D1, '99999999.99');

    const response = await getPortfolio(application.app, account.userId);

    expect(response.status).toBe(200);
    expect(response.text).toContain('"cashBalance":-199999999980000000,');
    expect(response.text).toContain('"marketValue":199999999980000000,');
    expect(response.text).toContain('"totalValue":0,');
    expect(response.text).toContain('"financialInconsistency":true}');
  });
});
