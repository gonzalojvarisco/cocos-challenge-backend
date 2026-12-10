import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
import type { StoredOrder } from '../../../src/application/ports/order-cancellation-repository.js';
import type { TransactionalRepositories } from '../../../src/application/ports/transaction-runner.js';
import { Money } from '../../../src/domain/shared/money.js';
import {
  createDatabase,
  type DatabaseConnection,
} from '../../../src/infrastructure/persistence/database.js';
import { DrizzleTransactionRunner } from '../../../src/infrastructure/persistence/drizzle-transaction-runner.js';
import { truncateDataTables, withClient } from '../../support/database.js';
import { createInstrument, createOrder, createUser } from '../../support/portfolio-fixtures.js';
import { silentLogger } from '../../support/silent-logger.js';

/*
 * The cancellation queries (cancel-order plan, P2 and P4) against PostgreSQL
 * 18, used as the use case uses them: through the per-user runner, inside its
 * transaction. Stored rows are compared as PostgreSQL holds them, independently
 * of the mapping.
 */

const databaseUrl = inject('databaseUrl');

let database: DatabaseConnection;
let runner: DrizzleTransactionRunner;
let instrumentId: number;
let userId: number;
let otherUserId: number;

beforeAll(() => {
  database = createDatabase({
    url: databaseUrl,
    poolMax: 2,
    logger: silentLogger(),
    connectionTimeoutMs: 2000,
  });
  runner = new DrizzleTransactionRunner(database.transactions, 2000);
});

afterAll(async () => {
  await database.close();
});

beforeEach(async () => {
  await truncateDataTables(databaseUrl);
  instrumentId = await createInstrument(database.db);
  userId = await createUser(database.db);
  otherUserId = await createUser(database.db);
});

const DATETIME = new Date('2026-03-04T05:06:07.123Z');

type Status = 'NEW' | 'FILLED' | 'REJECTED' | 'CANCELLED';

/** A LIMIT BUY of 3 at 12.34 by default; returns its id. */
function order(
  owner: number,
  values: Partial<Parameters<typeof createOrder>[1]> & { status?: Status } = {},
): Promise<number> {
  return createOrder(database.db, {
    userId: owner,
    instrumentId,
    side: 'BUY',
    type: 'LIMIT',
    status: 'NEW',
    size: 3,
    price: '12.34',
    datetime: DATETIME,
    ...values,
  });
}

function inTransaction<T>(
  owner: number,
  work: (orders: TransactionalRepositories['orders']) => Promise<T>,
): Promise<T> {
  return runner.runForUser(owner, ({ orders }) => work(orders));
}

/** Every column of an order row, as text, exactly as PostgreSQL stores it. */
async function storedRow(id: number): Promise<Record<string, string> | undefined> {
  const result = await withClient(databaseUrl, (client) =>
    client.query<Record<string, string>>(
      `SELECT id::text, userid::text, instrumentid::text, side, type, status, size::text,
              price::text, to_char(datetime, 'YYYY-MM-DD HH24:MI:SS.US') AS datetime
         FROM orders WHERE id = $1`,
      [id],
    ),
  );
  return result.rows[0];
}

async function storedRows(): Promise<Record<string, string>[]> {
  const result = await withClient(databaseUrl, (client) =>
    client.query<Record<string, string>>(
      `SELECT id::text, userid::text, instrumentid::text, side, type, status, size::text,
              price::text, datetime::text FROM orders ORDER BY id`,
    ),
  );
  return result.rows;
}

function expected(id: number, owner: number, values: Partial<StoredOrder> = {}): StoredOrder {
  return {
    id,
    userId: owner,
    instrumentId,
    side: 'BUY',
    type: 'LIMIT',
    status: 'NEW',
    size: 3n,
    price: Money.parse('12.34'),
    datetime: DATETIME,
    ...values,
  };
}

describe('OrderCancellationRepository.findOwned (D46)', () => {
  it('reads every column of an order of the user', async () => {
    const id = await order(userId);

    const found = await inTransaction(userId, (orders) => orders.findOwned(userId, id));

    expect(found).toStrictEqual(expected(id, userId));
  });

  it('does not find an order of another user, nor an unknown id (AC-CN-04, AC-CN-05)', async () => {
    const othersOrder = await order(otherUserId);

    const found = await inTransaction(userId, async (orders) => [
      await orders.findOwned(userId, othersOrder),
      await orders.findOwned(userId, othersOrder + 1000),
    ]);

    expect(found).toEqual([null, null]);
  });

  it.each([
    [
      'a NEW CASH_IN, historical',
      { side: 'CASH_IN', type: 'MARKET', size: 500, price: '1.00' },
      { side: 'CASH_IN', type: 'MARKET', size: 500n, price: Money.parse('1') },
    ],
    [
      'the largest INT size and NUMERIC(10, 2) price',
      { size: 2147483647, price: '99999999.99' },
      { size: 2147483647n, price: Money.fromCents(9999999999n) },
    ],
  ] as const)('maps a valid historical row exactly: %s (AC-CN-11)', async (_, values, mapped) => {
    const id = await order(userId, values);

    const found = await inTransaction(userId, (orders) => orders.findOwned(userId, id));

    expect(found).toStrictEqual(expected(id, userId, mapped));
  });
});

describe('OrderCancellationRepository.cancel (P4)', () => {
  it('cancels a NEW order of the user: only the status changes (INV-O5, INV-O6)', async () => {
    const id = await order(userId);
    const before = await storedRow(id);

    const updated = await inTransaction(userId, (orders) => orders.cancel(userId, id));

    expect(updated).toStrictEqual(expected(id, userId, { status: 'CANCELLED' }));
    expect(await storedRow(id)).toStrictEqual({ ...before, status: 'CANCELLED' });
  });

  it.each(['FILLED', 'REJECTED', 'CANCELLED'] as const)(
    'does not match a %s order, which stays unchanged',
    async (status) => {
      const id = await order(userId, { status });
      const before = await storedRow(id);

      const updated = await inTransaction(userId, (orders) => orders.cancel(userId, id));

      expect(updated).toBeNull();
      expect(await storedRow(id)).toStrictEqual(before);
    },
  );

  it('does not match a NEW order of another user, which stays unchanged', async () => {
    const othersOrder = await order(otherUserId);
    const before = await storedRow(othersOrder);

    const updated = await inTransaction(userId, (orders) => orders.cancel(userId, othersOrder));

    expect(updated).toBeNull();
    expect(await storedRow(othersOrder)).toStrictEqual(before);
  });

  it('does not match an unknown id', async () => {
    const id = await order(userId);

    const updated = await inTransaction(userId, (orders) => orders.cancel(userId, id + 1000));

    expect(updated).toBeNull();
  });

  it('changes no other order, of this user or another', async () => {
    const id = await order(userId);
    await order(userId);
    await order(userId, { side: 'SELL', status: 'FILLED' });
    await order(otherUserId);
    const before = await storedRows();

    await inTransaction(userId, (orders) => orders.cancel(userId, id));

    expect(await storedRows()).toStrictEqual(
      before.map((row) => (row['id'] === String(id) ? { ...row, status: 'CANCELLED' } : row)),
    );
  });

  it('cancels a historical NEW MARKET order and a NEW CASH_OUT (AC-CN-11)', async () => {
    const market = await order(userId, { type: 'MARKET' });
    const cashOut = await order(userId, { side: 'CASH_OUT', type: 'MARKET', price: '1.00' });

    const updated = await inTransaction(userId, async (orders) => [
      await orders.cancel(userId, market),
      await orders.cancel(userId, cashOut),
    ]);

    expect(updated).toStrictEqual([
      expected(market, userId, { type: 'MARKET', status: 'CANCELLED' }),
      expected(cashOut, userId, {
        side: 'CASH_OUT',
        type: 'MARKET',
        price: Money.parse('1'),
        status: 'CANCELLED',
      }),
    ]);
  });

  it('keeps the datetime returned at creation and the submission identity untouched (PERS-03, ADR 0007)', async () => {
    const created = await runner.runForUser(userId, async ({ orders, submissions }) => {
      const stored = await orders.insert({
        userId,
        instrumentId,
        side: 'BUY',
        type: 'LIMIT',
        status: 'NEW',
        size: 3n,
        price: Money.parse('12.34'),
        datetime: DATETIME,
      });
      await submissions.record({
        userId,
        idempotencyKey: 'key-1',
        orderId: stored.id,
        amount: null,
        status: 'NEW',
      });
      return stored;
    });
    const submissionsBefore = await withClient(databaseUrl, (client) =>
      client.query('SELECT * FROM order_submissions ORDER BY orderid'),
    );

    const [read, updated] = await inTransaction(userId, async (orders) => [
      await orders.findOwned(userId, created.id),
      await orders.cancel(userId, created.id),
    ]);

    expect(read?.datetime).toStrictEqual(created.datetime);
    expect(updated?.datetime).toStrictEqual(created.datetime);
    const submissionsAfter = await withClient(databaseUrl, (client) =>
      client.query('SELECT * FROM order_submissions ORDER BY orderid'),
    );
    expect(submissionsAfter.rows).toStrictEqual(submissionsBefore.rows);
    expect(submissionsAfter.rows).toHaveLength(1);
    expect(submissionsAfter.rows[0]).toMatchObject({ status: 'NEW' });
  });

  it('is rolled back with its transaction', async () => {
    const id = await order(userId);
    const before = await storedRow(id);

    await expect(
      inTransaction(userId, async (orders) => {
        await orders.cancel(userId, id);
        throw new Error('injected failure after the update');
      }),
    ).rejects.toThrow('injected failure after the update');

    expect(await storedRow(id)).toStrictEqual(before);
  });
});
