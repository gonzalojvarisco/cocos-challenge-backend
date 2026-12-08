import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
import type { Application } from '../../../src/composition-root.js';
import {
  createDatabase,
  type DatabaseConnection,
} from '../../../src/infrastructure/persistence/database.js';
import { truncateDataTables } from '../../support/database.js';
import {
  createAccount,
  getPortfolio,
  startApplication,
  type Account,
} from '../../support/portfolio-app.js';
import { silentLogger } from '../../support/silent-logger.js';

/*
 * The values of the portfolio through the HTTP API (requirements AC-PF-01 to
 * AC-PF-12; spec, section 9). Every test creates its own data.
 */

const databaseUrl = inject('databaseUrl');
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

interface PositionBody {
  instrumentId: number;
  ticker: string | null;
  name: string | null;
  quantity: number;
  marketValue: number | null;
  totalReturnPercent: number | null;
}

interface PortfolioBody {
  userId: number;
  totalValue: number;
  cashBalance: number;
  reservedCash: number;
  availableCash: number;
  positions: PositionBody[];
  partialValuation: boolean;
  financialInconsistency: boolean;
}

async function portfolioOf(account: Account): Promise<PortfolioBody> {
  const response = await getPortfolio(application.app, account.userId);
  expect(response.status).toBe(200);
  return response.body as PortfolioBody;
}

const D1 = '2026-01-02';
const D2 = '2026-01-03';

describe('cash and positions (requirements)', () => {
  it('AC-PF-01: a FILLED CASH_IN of 1000 only', async () => {
    const account = await createAccount(fixtures.db);
    await account.cashIn(1000);

    expect(await portfolioOf(account)).toStrictEqual({
      userId: account.userId,
      totalValue: 1000,
      cashBalance: 1000,
      reservedCash: 0,
      availableCash: 1000,
      positions: [],
      partialValuation: false,
      financialInconsistency: false,
    });
  });

  it('AC-PF-02: cash 1000, BUY 5 @ 100, latest price 120', async () => {
    const account = await createAccount(fixtures.db);
    const stock = await account.stock();
    await account.cashIn(1000);
    await account.buy(stock, 5, '100');
    await account.close(stock, D1, '120');

    const portfolio = await portfolioOf(account);

    expect(portfolio).toMatchObject({ availableCash: 500, totalValue: 1100 });
    expect(portfolio.positions).toMatchObject([
      { instrumentId: stock, quantity: 5, marketValue: 600, totalReturnPercent: 20 },
    ]);
  });

  it('AC-PF-03: BUYs of 10 @ 100 and 10 @ 200, latest price 180: average 150, return 20%', async () => {
    const account = await createAccount(fixtures.db);
    const stock = await account.stock();
    await account.cashIn(3000);
    await account.buy(stock, 10, '100');
    await account.buy(stock, 10, '200');
    await account.close(stock, D1, '180');

    expect((await portfolioOf(account)).positions).toMatchObject([
      { quantity: 20, marketValue: 3600, totalReturnPercent: 20 },
    ]);
  });

  it('AC-PF-04: BUY 10 @ 100, SELL 4 @ 150, latest price 120: the average stays 100', async () => {
    const account = await createAccount(fixtures.db);
    const stock = await account.stock();
    await account.cashIn(1000);
    await account.buy(stock, 10, '100');
    await account.sell(stock, 4, '150');
    await account.close(stock, D1, '120');

    expect((await portfolioOf(account)).positions).toMatchObject([
      { quantity: 6, marketValue: 720, totalReturnPercent: 20 },
    ]);
  });

  it('AC-PF-05: after selling out, the average restarts from the new purchase (200)', async () => {
    const account = await createAccount(fixtures.db);
    const stock = await account.stock();
    await account.cashIn(2000);
    await account.buy(stock, 10, '100');
    await account.sell(stock, 10, '100');
    await account.buy(stock, 5, '200');
    await account.close(stock, D1, '240');

    // A return of 20% at 240 means an average cost of 200.
    expect((await portfolioOf(account)).positions).toMatchObject([
      { quantity: 5, marketValue: 1200, totalReturnPercent: 20 },
    ]);
  });

  it('AC-PF-06: a NEW BUY of 10 @ 100 lowers available cash by 1000, not the total', async () => {
    const account = await createAccount(fixtures.db);
    const stock = await account.stock();
    await account.cashIn(2000);
    await account.buy(stock, 10, '100', 'NEW');
    await account.close(stock, D1, '120');

    expect(await portfolioOf(account)).toMatchObject({
      cashBalance: 2000,
      reservedCash: 1000,
      availableCash: 1000,
      totalValue: 2000,
      positions: [],
    });
  });

  it('AC-PF-07: CANCELLED and REJECTED orders change nothing', async () => {
    const account = await createAccount(fixtures.db);
    const stock = await account.stock();
    await account.cashIn(1000);
    await account.close(stock, D1, '120');
    for (const status of ['CANCELLED', 'REJECTED'] as const) {
      await account.cashIn(500, status);
      await account.cashOut(300, status);
      await account.buy(stock, 3, '100', status);
      await account.sell(stock, 2, '110', status);
    }

    expect(await portfolioOf(account)).toMatchObject({
      cashBalance: 1000,
      reservedCash: 0,
      availableCash: 1000,
      totalValue: 1000,
      positions: [],
      financialInconsistency: false,
    });
  });

  it('AC-PF-08: an instrument with holding ≤ 0 is not listed and adds nothing', async () => {
    const account = await createAccount(fixtures.db);
    const stock = await account.stock();
    await account.cashIn(1000);
    await account.buy(stock, 5, '100');
    await account.sell(stock, 5, '110');
    await account.close(stock, D1, '120');

    expect(await portfolioOf(account)).toMatchObject({
      cashBalance: 1050,
      totalValue: 1050,
      positions: [],
    });
  });

  it('AC-PF-09: a position without a latest price: null value and return, partial valuation', async () => {
    const account = await createAccount(fixtures.db);
    const priced = await account.stock('PRC');
    const unpriced = await account.stock('NOP');
    await account.cashIn(1000);
    await account.buy(priced, 2, '100');
    await account.buy(unpriced, 3, '100');
    await account.close(priced, D1, '150');

    expect(await portfolioOf(account)).toMatchObject({
      cashBalance: 500,
      totalValue: 800,
      positions: [
        { instrumentId: priced, quantity: 2, marketValue: 300, totalReturnPercent: 50 },
        { instrumentId: unpriced, quantity: 3, marketValue: null, totalReturnPercent: null },
      ],
      partialValuation: true,
      financialInconsistency: false,
    });
  });

  it('AC-PF-10: NEW BUYs of 1 @ 0.10 and 1 @ 0.20 reserve exactly 0.3', async () => {
    const account = await createAccount(fixtures.db);
    const stock = await account.stock();
    await account.cashIn(1);
    await account.buy(stock, 1, '0.10', 'NEW');
    await account.buy(stock, 1, '0.20', 'NEW');

    const response = await getPortfolio(application.app, account.userId);

    expect(response.text).toContain('"reservedCash":0.3,');
    expect(response.text).toContain('"availableCash":0.7,');
  });

  it.each([
    ['a negative cash balance', 'cash'],
    ['a negative holding', 'holding'],
    ['reservations above the holding', 'reservation'],
  ] as const)(
    'AC-PF-12: %s sets financialInconsistency only, not partialValuation',
    async (_, kind) => {
      const account = await createAccount(fixtures.db);
      const stock = await account.stock();
      await account.cashIn(100);
      await account.close(stock, D1, '10');
      if (kind === 'cash') await account.cashOut(150);
      if (kind === 'holding') await account.sell(stock, 1, '10');
      if (kind === 'reservation') {
        await account.buy(stock, 2, '10');
        await account.sell(stock, 3, '10', 'NEW');
      }

      expect(await portfolioOf(account)).toMatchObject({
        partialValuation: false,
        financialInconsistency: true,
      });
    },
  );
});

describe('values (spec, section 9)', () => {
  it('AC-PF-18: a NEW SELL changes neither the quantity, the market value nor the total', async () => {
    const account = await createAccount(fixtures.db);
    const stock = await account.stock();
    await account.cashIn(1000);
    await account.buy(stock, 10, '50');
    await account.close(stock, D1, '60');
    const before = await portfolioOf(account);

    await account.sell(stock, 4, '70', 'NEW');
    const after = await portfolioOf(account);

    expect(after.positions).toMatchObject([{ quantity: 10, marketValue: 600 }]);
    expect(after.totalValue).toBe(before.totalValue);
    expect(after).toStrictEqual(before);
  });

  it('AC-PF-19: only FILLED cash movements count', async () => {
    const account = await createAccount(fixtures.db);
    await account.cashIn(1000);
    await account.cashOut(300);
    for (const status of ['NEW', 'REJECTED', 'CANCELLED'] as const) {
      await account.cashIn(5000, status);
      await account.cashOut(200, status);
    }

    expect(await portfolioOf(account)).toMatchObject({ cashBalance: 700, availableCash: 700 });
  });

  it.each([
    ['older row first', [D1, D2]],
    ['newer row first', [D2, D1]],
  ] as const)(
    'AC-PF-20: the most recent date decides the price (%s)',
    async (_, insertionOrder) => {
      const account = await createAccount(fixtures.db);
      const stock = await account.stock();
      await account.cashIn(1000);
      await account.buy(stock, 1, '100');
      const closes: Record<string, string> = { [D1]: '100', [D2]: '120' };
      for (const date of insertionOrder) await account.close(stock, date, closes[date] ?? null);

      expect((await portfolioOf(account)).positions).toMatchObject([
        { marketValue: 120, totalReturnPercent: 20 },
      ]);
    },
  );

  it.each([
    ['AC-PF-21', 'NULL', null],
    ['AC-PF-33', '0', '0'],
    ['AC-PF-34', '−5', '-5'],
  ] as const)(
    '%s: a most recent close of %s means no price; the older price is not used',
    async (_, __, latest) => {
      const account = await createAccount(fixtures.db);
      const stock = await account.stock();
      await account.cashIn(1000);
      await account.buy(stock, 2, '100');
      await account.close(stock, D1, '100');
      await account.close(stock, D2, latest);

      expect(await portfolioOf(account)).toMatchObject({
        totalValue: 800,
        positions: [{ quantity: 2, marketValue: null, totalReturnPercent: null }],
        partialValuation: true,
      });
    },
  );

  it('AC-PF-22: orders of another user have no effect', async () => {
    const account = await createAccount(fixtures.db);
    const stock = await account.stock();
    await account.cashIn(1000);
    await account.buy(stock, 5, '100');
    await account.close(stock, D1, '120');
    const before = await getPortfolio(application.app, account.userId);

    const other = await createAccount(fixtures.db);
    await other.cashIn(9000);
    await other.buy(stock, 7, '90');
    await other.sell(stock, 2, '95', 'NEW');
    await other.buy(account.cashId, 1, '1');
    const after = await getPortfolio(application.app, account.userId);

    expect(after.text).toBe(before.text);
  });

  it('AC-PF-23: two consecutive reads return identical bodies', async () => {
    const account = await createAccount(fixtures.db);
    const a = await account.stock('AAA');
    const b = await account.stock('BBB');
    await account.cashIn(1000);
    await account.buy(a, 3, '33.33');
    await account.buy(b, 7, '10.01', 'NEW');
    await account.close(a, D1, '35.17');

    const first = await getPortfolio(application.app, account.userId);
    const second = await getPortfolio(application.app, account.userId);

    expect(second.text).toBe(first.text);
  });
});

describe('inconsistent historical data (spec, section 9)', () => {
  it('AC-PF-28: reservations above the cash balance', async () => {
    const account = await createAccount(fixtures.db);
    const stock = await account.stock();
    await account.cashIn(100);
    await account.buy(stock, 5, '100', 'NEW');

    expect(await portfolioOf(account)).toMatchObject({
      cashBalance: 100,
      reservedCash: 500,
      availableCash: -400,
      totalValue: 100,
      financialInconsistency: true,
    });
  });

  it('AC-PF-29: BUY 20 then SELL 30: not listed, not in the total, inconsistent', async () => {
    const account = await createAccount(fixtures.db);
    const stock = await account.stock();
    await account.cashIn(1000);
    await account.buy(stock, 20, '10');
    await account.sell(stock, 30, '12');
    await account.close(stock, D1, '15');

    expect(await portfolioOf(account)).toMatchObject({
      cashBalance: 1160,
      totalValue: 1160,
      positions: [],
      financialInconsistency: true,
    });
  });

  it('AC-PF-30: both indicators at once, each from its own condition', async () => {
    const account = await createAccount(fixtures.db);
    const unpriced = await account.stock('NOP');
    const negative = await account.stock('NEG');
    await account.cashIn(1000);
    await account.buy(unpriced, 1, '10');
    await account.sell(negative, 1, '10');

    expect(await portfolioOf(account)).toMatchObject({
      positions: [{ instrumentId: unpriced, marketValue: null }],
      partialValuation: true,
      financialInconsistency: true,
    });
  });

  it.each([
    {
      example: 'E2',
      buys: [
        [4, '20'],
        [4, '30'],
        [6, '40'],
      ],
      latest: '50',
      expected: { quantity: 4, marketValue: 200, totalReturnPercent: 25, cashBalance: 720 },
    },
    {
      example: 'E5',
      buys: [
        [10, '20'],
        [5, '30'],
      ],
      latest: '36',
      expected: { quantity: 5, marketValue: 180, totalReturnPercent: 20, cashBalance: 810 },
    },
    {
      example: 'E6',
      buys: [[20, '5']],
      latest: '6',
      expected: { quantity: 10, marketValue: 60, totalReturnPercent: 20, cashBalance: 1060 },
    },
  ] as const)(
    'AC-PF-31: $example, the average cost restarts after a negative holding (D37)',
    async ({ buys, latest, expected }) => {
      const account = await createAccount(fixtures.db);
      const stock = await account.stock();
      await account.cashIn(1000);
      await account.buy(stock, 20, '10');
      await account.sell(stock, 30, '12');
      for (const [size, price] of buys) await account.buy(stock, size, price);
      await account.close(stock, D1, latest);

      const { quantity, marketValue, totalReturnPercent, cashBalance } = expected;
      expect(await portfolioOf(account)).toMatchObject({
        cashBalance,
        positions: [{ quantity, marketValue, totalReturnPercent }],
        financialInconsistency: false,
      });
    },
  );

  it('AC-PF-39: a historical SELL on the cash instrument: not listed, cash per A6, inconsistent', async () => {
    const account = await createAccount(fixtures.db);
    await account.cashIn(1000);
    await account.sell(account.cashId, 10, '1');

    expect(await portfolioOf(account)).toMatchObject({
      cashBalance: 1010,
      positions: [],
      financialInconsistency: true,
    });
  });
});
