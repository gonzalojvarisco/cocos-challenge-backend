import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
import { TemporarilyUnavailableError } from '../../../src/application/errors/application-errors.js';
import type { ReadRepositories } from '../../../src/application/ports/read-transaction-runner.js';
import {
  createDatabase,
  type DatabaseConnection,
} from '../../../src/infrastructure/persistence/database.js';
import {
  DrizzleReadTransactionRunner,
  runInReadOnlySnapshot,
} from '../../../src/infrastructure/persistence/drizzle-read-transaction-runner.js';
import { users } from '../../../src/infrastructure/persistence/schema.js';
import { truncateDataTables, withClient } from '../../support/database.js';
import {
  createInstrument,
  createMarketData,
  createOrder,
  createUser,
} from '../../support/portfolio-fixtures.js';
import { deferred, settlementWithin, type Settlement } from '../../support/promises.js';
import { silentLogger } from '../../support/silent-logger.js';

/*
 * The read-only snapshot of ADR 0005 §4 and the binding rules of the portfolio
 * plan (T1), against PostgreSQL 18. The pool has a single connection, so a
 * connection that was not released would make the next read wait forever.
 */

const databaseUrl = inject('databaseUrl');
const BINDING_CLOSED = 'transaction binding is closed';
let database: DatabaseConnection;
let runner: DrizzleReadTransactionRunner;

beforeAll(() => {
  database = createDatabase({ url: databaseUrl, poolMax: 1, logger: silentLogger() });
  runner = new DrizzleReadTransactionRunner(database.transactions);
});

afterAll(async () => {
  await database.close();
});

beforeEach(async () => {
  await truncateDataTables(databaseUrl);
});

/** The SQLSTATE of a database error, wherever it sits in the cause chain. */
function sqlState(error: unknown): unknown {
  let current = error;
  for (let depth = 0; depth < 5 && current instanceof Error; depth += 1) {
    if ('code' in current && typeof current.code === 'string') return current.code;
    current = current.cause;
  }
  return undefined;
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('Expected the promise to reject');
}

function expectPoolIdle(): void {
  expect(database.pool.waitingCount).toBe(0);
  expect(database.pool.idleCount).toBe(database.pool.totalCount);
}

/** Commits an order for the user and a newer price, from a separate connection. */
async function commitConcurrentChange(userId: number, instrumentId: number): Promise<void> {
  await withClient(databaseUrl, async (client) => {
    await client.query('BEGIN');
    await client.query(
      `INSERT INTO orders (instrumentid, userid, size, price, type, side, status, datetime)
       VALUES ($1, $2, 1000, 1, 'MARKET', 'CASH_IN', 'FILLED', now())`,
      [instrumentId, userId],
    );
    await client.query(
      `INSERT INTO marketdata (instrumentid, date, close) VALUES ($1, '2026-02-02', 120)`,
      [instrumentId],
    );
    await client.query('COMMIT');
  });
}

describe('runInReadOnlySnapshot (ADR 0005 §4)', () => {
  it('runs in a REPEATABLE READ READ ONLY transaction', async () => {
    const settings = await runInReadOnlySnapshot(database.transactions, async (binding) => {
      const tx = binding.transaction();
      const isolation = await tx.execute<{ transaction_isolation: string }>(
        sql`SHOW transaction_isolation`,
      );
      const readOnly = await tx.execute<{ transaction_read_only: string }>(
        sql`SHOW transaction_read_only`,
      );
      return [isolation.rows[0]?.transaction_isolation, readOnly.rows[0]?.transaction_read_only];
    });

    expect(settings).toEqual(['repeatable read', 'on']);
  });

  it('refuses writes (SQLSTATE 25006), and the database is unchanged', async () => {
    const error = await rejection(
      runInReadOnlySnapshot(database.transactions, (binding) =>
        binding.transaction().insert(users).values({}),
      ),
    );

    expect(sqlState(error)).toBe('25006');
    const count = await withClient(databaseUrl, (client) =>
      client.query('SELECT count(*)::int AS n FROM users'),
    );
    expect(count.rows[0]).toEqual({ n: 0 });
    expectPoolIdle();
  });

  it('rethrows an exception of the work unchanged, rolls back and releases the connection', async () => {
    const failure = new Error('work failed');

    const error = await rejection(
      runInReadOnlySnapshot(database.transactions, async (binding) => {
        await binding.transaction().execute(sql`SELECT 1`);
        throw failure;
      }),
    );

    expect(error).toBe(failure);
    expectPoolIdle();
    // With a single pooled connection, this read would wait forever if the
    // connection had not been released, or fail if it were still in a
    // transaction.
    expect(await runner.runReadOnly((r) => r.users.exists(1))).toBe(false);
  });

  it('rolls back after a failed statement, so the connection is reusable', async () => {
    const error = await rejection(
      runInReadOnlySnapshot(database.transactions, (binding) =>
        binding.transaction().execute(sql`SELECT 1 / 0`),
      ),
    );

    expect(sqlState(error)).toBe('22012');
    expectPoolIdle();
    expect(await runner.runReadOnly((r) => r.users.exists(1))).toBe(false);
  });
});

describe('DrizzleReadTransactionRunner: one snapshot', () => {
  it('does not see a change committed after its first query; the next read does', async () => {
    const userId = await createUser(database.db);
    const instrumentId = await createInstrument(database.db);
    await createMarketData(database.db, { instrumentId, date: '2026-02-01', close: '100.00' });

    const during = await runner.runReadOnly(async (r) => {
      expect(await r.users.exists(userId)).toBe(true); // the snapshot is taken here
      await commitConcurrentChange(userId, instrumentId);
      return {
        orders: await r.orders.findByUserInChronologicalOrder(userId),
        close: (await r.marketData.findLatestCloses([instrumentId])).get(instrumentId)?.cents,
      };
    });
    expect(during).toEqual({ orders: [], close: 10000n });

    const after = await runner.runReadOnly(async (r) => ({
      orders: await r.orders.findByUserInChronologicalOrder(userId),
      close: (await r.marketData.findLatestCloses([instrumentId])).get(instrumentId)?.cents,
    }));
    expect(after.orders).toHaveLength(1);
    expect(after.close).toBe(12000n);
  });
});

describe('DrizzleReadTransactionRunner: binding lifecycle (portfolio plan, T1)', () => {
  async function expectAllClosed(repositories: ReadRepositories): Promise<void> {
    await expect(repositories.users.exists(1)).rejects.toThrow(BINDING_CLOSED);
    await expect(repositories.orders.findByUserInChronologicalOrder(1)).rejects.toThrow(
      BINDING_CLOSED,
    );
    await expect(repositories.instruments.findByIds([1])).rejects.toThrow(BINDING_CLOSED);
    await expect(repositories.marketData.findLatestCloses([1])).rejects.toThrow(BINDING_CLOSED);
    // An empty list needs no query, but a closed binding still fails.
    await expect(repositories.instruments.findByIds([])).rejects.toThrow(BINDING_CLOSED);
    await expect(repositories.marketData.findLatestCloses([])).rejects.toThrow(BINDING_CLOSED);
    expectPoolIdle();
  }

  it('makes repositories kept after a successful read fail without querying', async () => {
    let kept: ReadRepositories | undefined;
    await runner.runReadOnly(async (r) => {
      kept = r;
      return r.users.exists(1);
    });

    await expectAllClosed(kept!);
  });

  it('makes repositories kept after a failed read fail without querying', async () => {
    let kept: ReadRepositories | undefined;
    await expect(
      runner.runReadOnly((r) => {
        kept = r;
        return Promise.reject(new Error('work failed'));
      }),
    ).rejects.toThrow('work failed');

    await expectAllClosed(kept!);
  });
});

describe('DrizzleReadTransactionRunner: no user lock (ADR 0005 §4)', () => {
  it('reads while another transaction holds the write lock on the user row', async () => {
    const userId = await createUser(database.db);
    const instrumentId = await createInstrument(database.db);
    await createOrder(database.db, {
      userId,
      instrumentId,
      side: 'CASH_IN',
      size: 100,
      price: '1.00',
    });

    await withClient(databaseUrl, async (locker) => {
      await locker.query('BEGIN');
      try {
        await locker.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [userId]);
        await locker.query(
          `INSERT INTO orders (instrumentid, userid, size, price, type, side, status, datetime)
           VALUES ($1, $2, 500, 1, 'MARKET', 'CASH_IN', 'FILLED', now())`,
          [instrumentId, userId],
        );

        const found = await runner.runReadOnly((r) =>
          r.orders.findByUserInChronologicalOrder(userId),
        );
        expect(found.map((o) => o.size)).toEqual([100n]); // the uncommitted insert is not visible
      } finally {
        await locker.query('ROLLBACK');
      }
    });
  });
});

describe('DrizzleReadTransactionRunner: pool exhaustion (PERS-02)', () => {
  it('answers 503 when no connection is free within the connection timeout, instead of waiting', async () => {
    const small = createDatabase({
      url: databaseUrl,
      poolMax: 1,
      logger: silentLogger(),
      connectionTimeoutMs: 200,
    });
    const reads = new DrizzleReadTransactionRunner(small.transactions);
    const firstHolding = deferred();
    const firstMayFinish = deferred();
    const first = reads.runReadOnly(async (r) => {
      const exists = await r.users.exists(1);
      firstHolding.resolve();
      await firstMayFinish.promise;
      return exists;
    });
    let attempted: Promise<boolean> | undefined;
    let second: Settlement<boolean>;
    try {
      await Promise.race([firstHolding.promise, first]);
      attempted = reads.runReadOnly((r) => r.users.exists(1));
      // Ten times the connection timeout: without one, the read would still be waiting.
      second = await settlementWithin(attempted, 2000);
    } finally {
      firstMayFinish.resolve();
      await Promise.allSettled([first, attempted]);
    }

    try {
      expect(second.status).toBe('rejected');
      const error = second.status === 'rejected' ? second.reason : undefined;
      expect(error).toBeInstanceOf(TemporarilyUnavailableError);
      expect(error).toMatchObject({ code: 'temporarily-unavailable' });
      expect(await first).toBe(false);
      // The pool recovers: the next read gets the connection back.
      expect(await reads.runReadOnly((r) => r.users.exists(1))).toBe(false);
    } finally {
      await small.close();
    }
  });
});
