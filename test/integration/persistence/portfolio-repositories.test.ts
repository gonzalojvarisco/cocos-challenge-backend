import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
import type { ReadRepositories } from '../../../src/application/ports/read-transaction-runner.js';
import type { Money } from '../../../src/domain/shared/money.js';
import {
  createDatabase,
  type DatabaseConnection,
} from '../../../src/infrastructure/persistence/database.js';
import {
  DrizzleReadTransactionRunner,
  runInReadOnlySnapshot,
} from '../../../src/infrastructure/persistence/drizzle-read-transaction-runner.js';
import { DrizzleOrderRepository } from '../../../src/infrastructure/persistence/repositories/drizzle-order-repository.js';
import { truncateDataTables, withClient } from '../../support/database.js';
import {
  createInstrument,
  createMarketData,
  createOrder,
  createUser,
} from '../../support/portfolio-fixtures.js';
import { silentLogger } from '../../support/silent-logger.js';

/*
 * The portfolio repositories against PostgreSQL 18, through the read-only
 * snapshot runner, the only way they are built (portfolio plan, T1).
 */

const databaseUrl = inject('databaseUrl');
let database: DatabaseConnection;
let runner: DrizzleReadTransactionRunner;

beforeAll(() => {
  database = createDatabase({ url: databaseUrl, poolMax: 2, logger: silentLogger() });
  runner = new DrizzleReadTransactionRunner(database.transactions);
});

afterAll(async () => {
  await database.close();
});

beforeEach(async () => {
  await truncateDataTables(databaseUrl);
});

const read = <T>(work: (repositories: ReadRepositories) => Promise<T>): Promise<T> =>
  runner.runReadOnly(work);

const centsOf = (closes: ReadonlyMap<number, Money | null>): Record<number, bigint | null> =>
  Object.fromEntries([...closes].map(([id, close]) => [id, close === null ? null : close.cents]));

describe('UserRepository', () => {
  it('reports whether a user exists', async () => {
    const userId = await createUser(database.db);

    expect(await read((r) => r.users.exists(userId))).toBe(true);
    expect(await read((r) => r.users.exists(userId + 1000))).toBe(false);
  });
});

describe('OrderRepository', () => {
  it('returns the orders by datetime, then id, whatever the insertion order (D35)', async () => {
    const userId = await createUser(database.db);
    const instrumentId = await createInstrument(database.db);
    const later = new Date('2026-03-02T10:00:00Z');
    const earlier = new Date('2026-03-01T10:00:00Z');
    const order = (size: number, datetime: Date) =>
      createOrder(database.db, {
        userId,
        instrumentId,
        side: 'BUY',
        size,
        price: '1.00',
        datetime,
      });

    const lowerId = await order(1, later); // same datetime as size 3, lower id
    await order(2, earlier);
    await order(3, later);
    // Rewriting the row moves it physically after the others, so the storage
    // order no longer matches the id order.
    await withClient(databaseUrl, (client) =>
      client.query('UPDATE orders SET size = size WHERE id = $1', [lowerId]),
    );

    // With whatever plan PostgreSQL chooses.
    const found = await read((r) => r.orders.findByUserInChronologicalOrder(userId));
    expect(found.map((o) => o.size)).toEqual([2n, 1n, 3n]);

    // Without index scans, which would return equal timestamps by id anyway:
    // only the `ORDER BY …, id` of the query can put the rewritten row first.
    const withoutIndexes = await runInReadOnlySnapshot(database.transactions, async (binding) => {
      await binding.transaction().execute(sql`SET LOCAL enable_indexscan = off`);
      await binding.transaction().execute(sql`SET LOCAL enable_bitmapscan = off`);
      await binding.transaction().execute(sql`SET LOCAL enable_indexonlyscan = off`);
      return new DrizzleOrderRepository(binding).findByUserInChronologicalOrder(userId);
    });
    expect(withoutIndexes.map((o) => o.size)).toEqual([2n, 1n, 3n]);
  });

  it("returns only the requested user's orders, and none for a user without orders", async () => {
    const userId = await createUser(database.db);
    const otherId = await createUser(database.db);
    const instrumentId = await createInstrument(database.db);
    await createOrder(database.db, {
      userId: otherId,
      instrumentId,
      side: 'BUY',
      size: 9,
      price: '1.00',
    });

    expect(await read((r) => r.orders.findByUserInChronologicalOrder(userId))).toEqual([]);
    expect(await read((r) => r.orders.findByUserInChronologicalOrder(otherId))).toHaveLength(1);
  });

  it('maps every column exactly: NUMERIC from its text, INT to bigint, side and status parsed', async () => {
    const userId = await createUser(database.db);
    const instrumentId = await createInstrument(database.db);
    await createOrder(database.db, {
      userId,
      instrumentId,
      side: 'SELL',
      status: 'NEW',
      size: 2147483647,
      price: '99999999.99',
      type: 'LIMIT',
    });

    const [found] = await read((r) => r.orders.findByUserInChronologicalOrder(userId));
    expect(found).toMatchObject({
      instrumentId,
      side: 'SELL',
      status: 'NEW',
      size: 2147483647n,
    });
    expect(found?.price.cents).toBe(9999999999n);
  });

  it('keeps cents exact: 0.10 and 0.20 stay 10 and 20 cents', async () => {
    const userId = await createUser(database.db);
    const instrumentId = await createInstrument(database.db);
    for (const price of ['0.10', '0.20']) {
      await createOrder(database.db, { userId, instrumentId, side: 'BUY', size: 1, price });
    }

    const found = await read((r) => r.orders.findByUserInChronologicalOrder(userId));
    expect(found.map((o) => o.price.cents)).toEqual([10n, 20n]);
  });
});

describe('InstrumentRepository', () => {
  it('returns only the requested instruments, by id, with NULL columns as null', async () => {
    const first = await createInstrument(database.db, { ticker: 'AAA', name: 'Aaa S.A.' });
    await createInstrument(database.db, { ticker: 'BBB' });
    const third = await createInstrument(database.db, { ticker: null, name: null, type: null });

    const found = await read((r) => r.instruments.findByIds([third, first]));
    expect(found).toEqual([
      { id: first, ticker: 'AAA', name: 'Aaa S.A.', type: 'ACCIONES' },
      { id: third, ticker: null, name: null, type: null },
    ]);
  });

  it('returns nothing for unknown ids', async () => {
    expect(await read((r) => r.instruments.findByIds([999999]))).toEqual([]);
  });
});

describe('MarketDataRepository', () => {
  it('AC-PF-20: returns the close of the most recent row by date, whatever the insertion order', async () => {
    const newerFirst = await createInstrument(database.db);
    const olderFirst = await createInstrument(database.db);
    await createMarketData(database.db, {
      instrumentId: newerFirst,
      date: '2026-02-02',
      close: '120.00',
    });
    await createMarketData(database.db, {
      instrumentId: newerFirst,
      date: '2026-02-01',
      close: '100.00',
    });
    await createMarketData(database.db, {
      instrumentId: olderFirst,
      date: '2026-02-01',
      close: '100.00',
    });
    await createMarketData(database.db, {
      instrumentId: olderFirst,
      date: '2026-02-02',
      close: '120.00',
    });

    const closes = await read((r) => r.marketData.findLatestCloses([newerFirst, olderFirst]));
    expect(centsOf(closes)).toEqual({ [newerFirst]: 12000n, [olderFirst]: 12000n });
  });

  it.each([
    ['NULL (AC-PF-21)', null, null],
    ['0 (AC-PF-33)', '0.00', 0n],
    ['−5 (AC-PF-34)', '-5.00', -500n],
  ])(
    'returns a latest close of %s as stored, never an older row',
    async (_label, latest, expected) => {
      const instrumentId = await createInstrument(database.db);
      await createMarketData(database.db, { instrumentId, date: '2026-02-01', close: '100.00' });
      await createMarketData(database.db, { instrumentId, date: '2026-02-02', close: latest });

      const closes = await read((r) => r.marketData.findLatestCloses([instrumentId]));
      expect(centsOf(closes)).toEqual({ [instrumentId]: expected });
    },
  );

  it('leaves out instruments without marketdata rows and instruments not requested (DB3)', async () => {
    const priced = await createInstrument(database.db);
    const unpriced = await createInstrument(database.db);
    const notRequested = await createInstrument(database.db);
    await createMarketData(database.db, {
      instrumentId: priced,
      date: '2026-02-01',
      close: '1.50',
    });
    await createMarketData(database.db, {
      instrumentId: notRequested,
      date: '2026-02-01',
      close: '9.00',
    });

    const closes = await read((r) => r.marketData.findLatestCloses([priced, unpriced]));
    expect(centsOf(closes)).toEqual({ [priced]: 150n });
  });

  it('reads NUMERIC closes exactly', async () => {
    const instrumentId = await createInstrument(database.db);
    await createMarketData(database.db, { instrumentId, date: '2026-02-01', close: '99999999.99' });

    const closes = await read((r) => r.marketData.findLatestCloses([instrumentId]));
    expect(centsOf(closes)).toEqual({ [instrumentId]: 9999999999n });
  });
});
