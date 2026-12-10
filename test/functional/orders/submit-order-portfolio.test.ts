import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
import type { Application } from '../../../src/composition-root.js';
import {
  createDatabase,
  type DatabaseConnection,
} from '../../../src/infrastructure/persistence/database.js';
import { truncateDataTables } from '../../support/database.js';
import { postOrder, startOrderApplication } from '../../support/order-app.js';
import { createAccount, getPortfolio, type Account } from '../../support/portfolio-app.js';
import { silentLogger } from '../../support/silent-logger.js';

/*
 * Consistency between submission and the portfolio (AC-OR-26, AC-OR-27,
 * AC-NF-05, and the portfolio part of AC-OR-01 and AC-OR-10): both derive the
 * account state from the same history, so what the portfolio reports as
 * available is exactly what a submission may use.
 */

const databaseUrl = inject('databaseUrl');
const D1 = '2026-01-02';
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

interface Position {
  readonly instrumentId: number;
  readonly quantity: number;
}

interface Portfolio {
  readonly totalValue: number;
  readonly cashBalance: number;
  readonly reservedCash: number;
  readonly availableCash: number;
  readonly positions: readonly Position[];
  readonly financialInconsistency: boolean;
}

let keys = 0;

async function submit(account: Account, fields: Record<string, unknown>): Promise<string> {
  keys += 1;
  const response = await postOrder(application.app, account.userId, fields, `key-${keys}`);
  expect(response.status, response.text).toBe(201);
  return (response.body as { status: string }).status;
}

async function portfolio(account: Account): Promise<Portfolio> {
  const response = await getPortfolio(application.app, account.userId);
  expect(response.status).toBe(200);
  return response.body as Portfolio;
}

function quantityOf(snapshot: Portfolio, instrumentId: number): number | undefined {
  return snapshot.positions.find((position) => position.instrumentId === instrumentId)?.quantity;
}

describe('consistency with the portfolio (AC-OR-26)', () => {
  it('a BUY costing the reported availableCash is accepted; 0.01 above is REJECTED', async () => {
    const account = await createAccount(fixtures.db);
    const stock = await account.stock();
    const other = await account.stock('OTH');
    await account.cashIn(1000);
    await account.buy(other, 1, '0.30');
    await account.buy(other, 1, '100.00', 'NEW');
    const { availableCash } = await portfolio(account);
    expect(availableCash).toBe(899.7);

    const above = await submit(account, {
      instrumentId: stock,
      side: 'BUY',
      type: 'LIMIT',
      quantity: 1,
      price: Math.round(availableCash * 100 + 1) / 100,
    });
    const equal = await submit(account, {
      instrumentId: stock,
      side: 'BUY',
      type: 'LIMIT',
      quantity: 1,
      price: availableCash,
    });

    expect(above).toBe('REJECTED');
    expect(equal).toBe('NEW');
    expect(await portfolio(account)).toMatchObject({ availableCash: 0 });
  });

  it('AC-OR-01: a FILLED BUY moves cash into the position', async () => {
    const account = await createAccount(fixtures.db);
    const stock = await account.stock();
    await account.cashIn(1000);
    await account.close(stock, D1, '300.00');

    await submit(account, { instrumentId: stock, side: 'BUY', type: 'MARKET', quantity: 2 });

    const after = await portfolio(account);
    expect(after).toMatchObject({
      cashBalance: 400,
      availableCash: 400,
      reservedCash: 0,
      totalValue: 1000,
    });
    expect(quantityOf(after, stock)).toBe(2);
  });

  it('AC-OR-10: a FILLED SELL moves the position into cash', async () => {
    const account = await createAccount(fixtures.db);
    const stock = await account.stock();
    await account.cashIn(100);
    await account.buy(stock, 100, '1.00');
    await account.close(stock, D1, '50.00');

    await submit(account, { instrumentId: stock, side: 'SELL', type: 'MARKET', quantity: 30 });

    const after = await portfolio(account);
    expect(after).toMatchObject({ cashBalance: 1500, availableCash: 1500 });
    expect(quantityOf(after, stock)).toBe(70);
  });

  it('a NEW BUY changes reservedCash and availableCash, not totalValue', async () => {
    const account = await createAccount(fixtures.db);
    const stock = await account.stock();
    await account.cashIn(1000);
    await account.close(stock, D1, '50.00');
    const before = await portfolio(account);

    expect(
      await submit(account, {
        instrumentId: stock,
        side: 'BUY',
        type: 'LIMIT',
        quantity: 4,
        price: 45,
      }),
    ).toBe('NEW');

    const after = await portfolio(account);
    expect(after).toStrictEqual({ ...before, reservedCash: 180, availableCash: 820 });
  });

  it('a NEW SELL leaves the portfolio unchanged, and a SELL above the remaining shares is REJECTED', async () => {
    const account = await createAccount(fixtures.db);
    const stock = await account.stock();
    await account.cashIn(100);
    await account.buy(stock, 10, '1.00');
    await account.close(stock, D1, '50.00');
    const before = await portfolio(account);

    const reserving = await submit(account, {
      instrumentId: stock,
      side: 'SELL',
      type: 'LIMIT',
      quantity: 7,
      price: 60,
    });
    const unchanged = await portfolio(account);
    const above = await submit(account, {
      instrumentId: stock,
      side: 'SELL',
      type: 'MARKET',
      quantity: 4,
    });
    const within = await submit(account, {
      instrumentId: stock,
      side: 'SELL',
      type: 'MARKET',
      quantity: 3,
    });

    expect(reserving).toBe('NEW');
    expect(unchanged).toStrictEqual(before);
    expect([above, within]).toEqual(['REJECTED', 'FILLED']);
  });
});

describe('historical inconsistencies (AC-OR-27, AC-NF-05, D30)', () => {
  it('with negative available cash, a BUY is REJECTED and a SELL within the shares is accepted', async () => {
    const account = await createAccount(fixtures.db);
    const stock = await account.stock();
    await account.cashIn(1000);
    await account.buy(stock, 10, '100.00');
    await account.cashOut(50);
    await account.close(stock, D1, '100.00');
    expect(await portfolio(account)).toMatchObject({
      availableCash: -50,
      financialInconsistency: true,
    });

    const buy = await submit(account, {
      instrumentId: stock,
      side: 'BUY',
      type: 'LIMIT',
      quantity: 1,
      price: 0.01,
    });
    const sell = await submit(account, {
      instrumentId: stock,
      side: 'SELL',
      type: 'MARKET',
      quantity: 2,
    });

    expect([buy, sell]).toEqual(['REJECTED', 'FILLED']);
    // The SELL corrected the only inconsistency.
    expect(await portfolio(account)).toMatchObject({
      availableCash: 150,
      financialInconsistency: false,
    });
  });

  it('with a negative holding, a SELL is REJECTED, a MARKET BUY raises it, a LIMIT BUY only reserves cash', async () => {
    const account = await createAccount(fixtures.db);
    const stock = await account.stock();
    await account.cashIn(1000);
    await account.sell(stock, 5, '10.00');
    await account.close(stock, D1, '100.00');

    const sell = await submit(account, {
      instrumentId: stock,
      side: 'SELL',
      type: 'MARKET',
      quantity: 1,
    });
    const market = await submit(account, {
      instrumentId: stock,
      side: 'BUY',
      type: 'MARKET',
      quantity: 2,
    });
    const afterMarket = await portfolio(account);
    const limit = await submit(account, {
      instrumentId: stock,
      side: 'BUY',
      type: 'LIMIT',
      quantity: 3,
      price: 90,
    });
    const afterLimit = await portfolio(account);

    // A holding at or below zero is not listed as a position (get-portfolio).
    expect([sell, market, limit]).toEqual(['REJECTED', 'FILLED', 'NEW']);
    expect(quantityOf(afterMarket, stock)).toBeUndefined();
    expect(afterMarket).toMatchObject({ cashBalance: 850, financialInconsistency: true });
    expect(quantityOf(afterLimit, stock)).toBeUndefined();
    expect(afterLimit).toMatchObject({
      cashBalance: 850,
      reservedCash: 270,
      availableCash: 580,
      financialInconsistency: true,
    });

    // Buying the 3 missing shares corrects every inconsistency: the MARKET BUY
    // raised the holding from -5 to -3, and the LIMIT BUY did not change it.
    expect(
      await submit(account, { instrumentId: stock, side: 'BUY', type: 'MARKET', quantity: 3 }),
    ).toBe('FILLED');
    const corrected = await portfolio(account);
    expect(corrected).toMatchObject({ availableCash: 280, financialInconsistency: false });
    expect(quantityOf(corrected, stock)).toBeUndefined();
    expect(
      await submit(account, { instrumentId: stock, side: 'BUY', type: 'MARKET', quantity: 1 }),
    ).toBe('FILLED');
    expect(quantityOf(await portfolio(account), stock)).toBe(1);
  });
});
