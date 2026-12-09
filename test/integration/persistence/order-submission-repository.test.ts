import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
import type { NewSubmission } from '../../../src/application/ports/order-submission-repository.js';
import type { NewOrder } from '../../../src/application/ports/order-writer.js';
import type { TransactionalRepositories } from '../../../src/application/ports/transaction-runner.js';
import { Money } from '../../../src/domain/shared/money.js';
import {
  createDatabase,
  type DatabaseConnection,
} from '../../../src/infrastructure/persistence/database.js';
import { DrizzleTransactionRunner } from '../../../src/infrastructure/persistence/drizzle-transaction-runner.js';
import { truncateDataTables, withClient } from '../../support/database.js';
import { createInstrument, createUser } from '../../support/portfolio-fixtures.js';
import { silentLogger } from '../../support/silent-logger.js';

/*
 * The order writer and the submission identities (ADR 0007; order-submission
 * plan, T8, T9 and T10) against PostgreSQL 18, used as the use case will use
 * them: through the per-user runner, inside its transaction.
 */

const databaseUrl = inject('databaseUrl');
const BINDING_CLOSED = 'transaction binding is closed';

let database: DatabaseConnection;
let runner: DrizzleTransactionRunner;
let instrumentId: number;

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
});

function newOrder(userId: number, overrides: Partial<NewOrder> = {}): NewOrder {
  return {
    userId,
    instrumentId,
    side: 'BUY',
    type: 'LIMIT',
    status: 'NEW',
    size: 3n,
    price: Money.parse('12.34'),
    datetime: new Date('2026-03-04T05:06:07.123Z'),
    ...overrides,
  };
}

/** Inserts an order and records its identity in one transaction; returns the order id. */
function submit(
  userId: number,
  key: string,
  options: { order?: Partial<NewOrder>; amount?: Money | null } = {},
): Promise<number> {
  return runner.runForUser(userId, async ({ orders, submissions }) => {
    const order = newOrder(userId, options.order);
    const { id } = await orders.insert(order);
    await submissions.record({
      userId,
      idempotencyKey: key,
      orderId: id,
      amount: options.amount ?? null,
      status: order.status,
    });
    return id;
  });
}

function find(userId: number, key: string) {
  return runner.runForUser(userId, ({ submissions }) => submissions.find(userId, key));
}

async function count(table: 'orders' | 'order_submissions'): Promise<number> {
  const result = await withClient(databaseUrl, (client) =>
    client.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`),
  );
  return Number(result.rows[0]?.n);
}

async function failure(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('Expected the promise to reject');
}

/** The SQLSTATE of a database error, wherever it sits in the cause chain. */
function sqlState(error: unknown): unknown {
  let current = error;
  for (let depth = 0; depth < 5 && current instanceof Error; depth += 1) {
    if (
      'code' in current &&
      typeof current.code === 'string' &&
      /^[0-9A-Z]{5}$/.test(current.code)
    ) {
      return current.code;
    }
    current = current.cause;
  }
  return undefined;
}

describe('OrderWriter.insert', () => {
  it('stores every attribute exactly and returns the id and datetime as stored', async () => {
    const userId = await createUser(database.db);
    const order = newOrder(userId, {
      side: 'SELL',
      type: 'MARKET',
      status: 'FILLED',
      size: 2147483647n,
      price: Money.parse('99999999.99'),
    });

    const stored = await runner.runForUser(userId, ({ orders }) => orders.insert(order));

    expect(stored).toEqual({ id: expect.any(Number) as number, datetime: order.datetime });
    const row = await withClient(databaseUrl, (client) =>
      client.query(
        `SELECT userid, instrumentid, side, type, status, size, price::text AS price,
                datetime::text AS datetime
         FROM orders WHERE id = $1`,
        [stored.id],
      ),
    );
    expect(row.rows).toEqual([
      {
        userid: userId,
        instrumentid: instrumentId,
        side: 'SELL',
        type: 'MARKET',
        status: 'FILLED',
        size: 2147483647,
        price: '99999999.99',
        datetime: '2026-03-04 05:06:07.123',
      },
    ]);
  });

  it('keeps cents exact, including a single significant decimal', async () => {
    const userId = await createUser(database.db);

    const stored = await runner.runForUser(userId, ({ orders }) =>
      orders.insert(newOrder(userId, { price: Money.parse('1000.05') })),
    );

    const row = await withClient(databaseUrl, (client) =>
      client.query(`SELECT price::text AS price FROM orders WHERE id = $1`, [stored.id]),
    );
    expect(row.rows).toEqual([{ price: '1000.05' }]);
  });
});

describe('OrderSubmissionRepository', () => {
  it('records an identity in amount mode and finds it with its order, exactly', async () => {
    const userId = await createUser(database.db);
    const order = newOrder(userId, { size: 81n, price: Money.parse('12.34') });

    const orderId = await submit(userId, 'amount-mode', {
      order,
      amount: Money.parse('1000.05'),
    });
    const recorded = await find(userId, 'amount-mode');

    expect(recorded).not.toBeNull();
    expect(recorded?.order).toEqual({
      id: orderId,
      instrumentId,
      side: 'BUY',
      type: 'LIMIT',
      size: 81n,
      price: Money.parse('12.34'),
      datetime: order.datetime,
    });
    expect(recorded?.amount?.cents).toBe(100005n);
    expect(recorded?.originalStatus).toBe('NEW');
  });

  it('records an identity in quantity mode with no amount', async () => {
    const userId = await createUser(database.db);

    await submit(userId, 'quantity-mode', { order: { status: 'REJECTED' }, amount: null });
    const recorded = await find(userId, 'quantity-mode');

    expect(recorded?.amount).toBeNull();
    expect(recorded?.originalStatus).toBe('REJECTED');
    const stored = await withClient(databaseUrl, (client) =>
      client.query(`SELECT amount FROM order_submissions`),
    );
    expect(stored.rows).toEqual([{ amount: null }]);
  });

  it('keeps the largest stored values exact', async () => {
    const userId = await createUser(database.db);

    await submit(userId, 'largest', {
      order: { size: 2147483647n, price: Money.parse('99999999.99') },
      amount: Money.parse('99999999.99'),
    });
    const recorded = await find(userId, 'largest');

    expect(recorded?.order.size).toBe(2147483647n);
    expect(recorded?.order.price.cents).toBe(9999999999n);
    expect(recorded?.amount?.cents).toBe(9999999999n);
  });

  it('finds nothing for an unknown key', async () => {
    const userId = await createUser(database.db);
    await submit(userId, 'known');

    expect(await find(userId, 'unknown')).toBeNull();
  });

  it("scopes identities per user: one user never finds another user's identity", async () => {
    const userA = await createUser(database.db);
    const userB = await createUser(database.db);
    const orderA = await submit(userA, 'same-key');

    expect(await find(userB, 'same-key')).toBeNull();

    const orderB = await submit(userB, 'same-key');
    expect((await find(userA, 'same-key'))?.order.id).toBe(orderA);
    expect((await find(userB, 'same-key'))?.order.id).toBe(orderB);
  });

  it('compares keys exactly, with case', async () => {
    const userId = await createUser(database.db);
    const upper = await submit(userId, 'Key-1');

    expect(await find(userId, 'key-1')).toBeNull();
    expect(await find(userId, 'KEY-1')).toBeNull();
    expect((await find(userId, 'Key-1'))?.order.id).toBe(upper);

    const lower = await submit(userId, 'key-1');
    expect((await find(userId, 'key-1'))?.order.id).toBe(lower);
    expect(lower).not.toBe(upper);
  });

  it('rejects a second identity under the same key for the same user (23505), and keeps the first', async () => {
    const userId = await createUser(database.db);
    const first = await submit(userId, 'twice');

    const error = await failure(submit(userId, 'twice'));

    expect(sqlState(error)).toBe('23505');
    expect((await find(userId, 'twice'))?.order.id).toBe(first);
    // The second order was rolled back with its identity.
    expect(await count('orders')).toBe(1);
    expect(await count('order_submissions')).toBe(1);
  });

  it("returns the original status after the order's current status changes to CANCELLED", async () => {
    const userId = await createUser(database.db);
    const order = newOrder(userId, { status: 'NEW' });
    const orderId = await submit(userId, 'later-cancelled', { order });
    await withClient(databaseUrl, (client) =>
      client.query(`UPDATE orders SET status = 'CANCELLED' WHERE id = $1`, [orderId]),
    );

    const recorded = await find(userId, 'later-cancelled');

    expect(recorded?.originalStatus).toBe('NEW');
    expect(recorded?.order).toMatchObject({
      id: orderId,
      size: order.size,
      datetime: order.datetime,
    });
  });
});

describe('the order and its identity share the transaction', () => {
  it('rolls both back when the operation fails after recording them', async () => {
    const userId = await createUser(database.db);
    const failed = new Error('the operation failed after the writes');

    const error = await failure(
      runner.runForUser(userId, async ({ orders, submissions }) => {
        const { id } = await orders.insert(newOrder(userId));
        await submissions.record({
          userId,
          idempotencyKey: 'rolled-back',
          orderId: id,
          amount: Money.parse('50.00'),
          status: 'NEW',
        });
        // Visible inside the transaction, through the same binding.
        expect((await submissions.find(userId, 'rolled-back'))?.order.id).toBe(id);
        throw failed;
      }),
    );

    expect(error).toBe(failed);
    expect(await count('orders')).toBe(0);
    expect(await count('order_submissions')).toBe(0);
  });

  it('rejects an identity for an order the same transaction did not create for this user, and rolls back', async () => {
    const userA = await createUser(database.db);
    const userB = await createUser(database.db);
    const orderB = await runner.runForUser(userB, ({ orders }) => orders.insert(newOrder(userB)));

    const error = await failure(
      runner.runForUser(userA, async ({ orders, submissions }) => {
        await orders.insert(newOrder(userA));
        await submissions.record({
          userId: userA,
          idempotencyKey: 'cross-user',
          orderId: orderB.id,
          amount: null,
          status: 'NEW',
        });
      }),
    );

    expect(sqlState(error)).toBe('23503');
    expect(await count('orders')).toBe(1);
    expect(await count('order_submissions')).toBe(0);
  });

  it('makes the repositories unusable once the work settles', async () => {
    const userId = await createUser(database.db);
    let kept: TransactionalRepositories | undefined;
    await runner.runForUser(userId, (repositories) => {
      kept = repositories;
      return Promise.resolve();
    });
    const repositories = kept;
    if (repositories === undefined) throw new Error('the work did not run');
    const submission: NewSubmission = {
      userId,
      idempotencyKey: 'late',
      orderId: 1,
      amount: null,
      status: 'NEW',
    };

    await expect(repositories.orders.insert(newOrder(userId))).rejects.toThrow(BINDING_CLOSED);
    await expect(repositories.submissions.record(submission)).rejects.toThrow(BINDING_CLOSED);
    await expect(repositories.submissions.find(userId, 'late')).rejects.toThrow(BINDING_CLOSED);
    expect(await count('orders')).toBe(0);
    expect(await count('order_submissions')).toBe(0);
  });
});

describe('PERS-03: datetime under a non-UTC process time zone', () => {
  const ZONE = 'America/Argentina/Buenos_Aires';
  let previous: string | undefined;

  beforeAll(() => {
    previous = process.env['TZ'];
    process.env['TZ'] = ZONE;
  });

  afterAll(() => {
    if (previous === undefined) delete process.env['TZ'];
    else process.env['TZ'] = previous;
  });

  it('writes, returns and reads back the same instant, stored as UTC', async () => {
    // The zone is in effect: Buenos Aires is UTC-3 all year.
    expect(new Date('2026-07-01T12:00:00.000Z').getTimezoneOffset()).toBe(180);
    const userId = await createUser(database.db);
    const datetime = new Date('2026-01-02T23:30:00.456Z');

    const orderId = await submit(userId, 'tz', { order: { datetime } });
    const recorded = await find(userId, 'tz');
    const inserted = await runner.runForUser(userId, ({ orders }) =>
      orders.insert(newOrder(userId, { datetime })),
    );

    expect(recorded?.order.datetime.toISOString()).toBe('2026-01-02T23:30:00.456Z');
    expect(inserted.datetime.toISOString()).toBe('2026-01-02T23:30:00.456Z');
    const stored = await database.db.execute<{ text: string }>(
      sql`SELECT datetime::text AS text FROM orders WHERE id = ${orderId}`,
    );
    expect(stored.rows).toEqual([{ text: '2026-01-02 23:30:00.456' }]);
  });
});
