import { eq, sql } from 'drizzle-orm';
import type pg from 'pg';
import { afterEach, beforeEach, describe, expect, inject, it, vi } from 'vitest';
import {
  NotFoundError,
  TemporarilyUnavailableError,
} from '../../../src/application/errors/application-errors.js';
import { loadConfig } from '../../../src/infrastructure/config/env.js';
import {
  createApplicationDatabase,
  createDatabase,
  type DatabaseConnection,
} from '../../../src/infrastructure/persistence/database.js';
import type {
  DbTransaction,
  TransactionBinding,
} from '../../../src/infrastructure/persistence/repositories/transaction-binding.js';
import { orders, users } from '../../../src/infrastructure/persistence/schema.js';
import {
  BEGIN_READ_COMMITTED,
  CommitOutcomeUnknownError,
  CommitRolledBackError,
  ConnectionLostError,
  RollbackFailedError,
} from '../../../src/infrastructure/persistence/transaction-lifecycle.js';
import { truncateDataTables, withClient } from '../../support/database.js';
import { memoryLogger, type MemoryLogger } from '../../support/memory-logger.js';
import { deferred, settlementWithin, type Settlement } from '../../support/promises.js';
import { createInstrument, createOrder, createUser } from '../../support/portfolio-fixtures.js';

/*
 * The explicit transaction lifecycle (ADR 0005 §6; order-submission plan, T2
 * and section 5) against PostgreSQL 18: every outcome, the connection kept or
 * discarded, the bounded waits, and connections that fail while checked out.
 *
 * The pool has one connection, so a leaked connection makes the next run wait
 * and fail with the connection timeout. Connections are identified by their
 * backend pid: the same pid means the connection was reused, a new one that it
 * was discarded.
 */

const databaseUrl = inject('databaseUrl');
const CONNECTION_FAILED = 'database connection failed during a transaction';

let database: DatabaseConnection;
let log: MemoryLogger;

function open(options: { poolMax?: number; idleInTransactionTimeoutMs?: number } = {}): void {
  log = memoryLogger();
  database = createDatabase({
    url: databaseUrl,
    poolMax: options.poolMax ?? 1,
    logger: log.logger,
    connectionTimeoutMs: 2000,
    ...(options.idleInTransactionTimeoutMs === undefined
      ? {}
      : { idleInTransactionTimeoutMs: options.idleInTransactionTimeoutMs }),
  });
}

beforeEach(async () => {
  await truncateDataTables(databaseUrl);
});

afterEach(async () => {
  await database.close();
});

function run<T>(work: (tx: DbTransaction, binding: TransactionBinding) => Promise<T>): Promise<T> {
  return database.transactions.run(BEGIN_READ_COMMITTED, (binding) =>
    work(binding.transaction(), binding),
  );
}

async function backendPid(tx: DbTransaction): Promise<number> {
  const result = await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);
  return requireValue(result.rows[0]?.pid);
}

/** The pid of the connection the next transaction gets. */
const nextPid = (): Promise<number> => run(backendPid);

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
    if ('code' in current && typeof current.code === 'string') return current.code;
    current = current.cause;
  }
  return undefined;
}

function requireValue<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('missing value');
  return value;
}

function expectPoolSettled(): void {
  expect(database.pool.waitingCount).toBe(0);
  expect(database.pool.idleCount).toBe(database.pool.totalCount);
}

async function userCount(): Promise<number> {
  const result = await withClient(databaseUrl, (client) =>
    client.query<{ n: number }>('SELECT count(*)::int AS n FROM users'),
  );
  return requireValue(result.rows[0]?.n);
}

/** Waits until the server no longer lists the backend (a condition wait with a deadline). */
async function waitUntilBackendEnded(pid: number): Promise<void> {
  await vi.waitFor(
    async () => {
      const result = await withClient(databaseUrl, (client) =>
        client.query<{ n: number }>(
          'SELECT count(*)::int AS n FROM pg_stat_activity WHERE pid = $1',
          [pid],
        ),
      );
      if (result.rows[0]?.n !== 0) throw new Error(`backend ${pid} still running`);
    },
    { timeout: 5000, interval: 25 },
  );
}

/** Runs queries through `tx` until one fails: the client has seen its connection fail. */
async function waitUntilConnectionFails(tx: DbTransaction): Promise<void> {
  await vi.waitFor(
    async () => {
      const failed = await tx.execute(sql`SELECT 1`).then(
        () => false,
        () => true,
      );
      if (!failed) throw new Error('the connection still answers');
    },
    { timeout: 5000, interval: 25 },
  );
}

/** Ten times the 200 ms connection timeout of the pool-exhaustion tests. */
const ATTEMPT_WINDOW_MS = 2000;

/**
 * Holds the pool's only connection in a transaction that runs `hold` and then
 * waits, starts `attempt` meanwhile, and observes it for ATTEMPT_WINDOW_MS:
 * `pending` if it neither succeeded nor failed by then, as it would without a
 * connection timeout. The holder is always released and both are awaited before
 * returning, so nothing is left pending and pool.end() never blocks. Assertions
 * go after it, on the returned outcomes.
 */
async function whileHoldingTheOnlyConnection(
  hold: (tx: DbTransaction) => Promise<void>,
  attempt: () => Promise<unknown>,
): Promise<{ holder: PromiseSettledResult<void>; second: Settlement<unknown> }> {
  const holding = deferred();
  const mayFinish = deferred();
  const holder = run(async (tx) => {
    await hold(tx);
    holding.resolve();
    await mayFinish.promise;
  });
  let attempted: Promise<unknown> | undefined;
  let second: Settlement<unknown>;
  try {
    await Promise.race([holding.promise, holder]);
    attempted = attempt();
    second = await settlementWithin(attempted, ATTEMPT_WINDOW_MS);
  } finally {
    mayFinish.resolve();
    // Once the holder commits, a still queued acquisition gets the connection.
    await Promise.allSettled([holder, attempted]);
  }
  const [holderOutcome] = await Promise.allSettled([holder]);
  return { holder: holderOutcome, second };
}

describe('V4: Drizzle on a checked-out connection behaves as through the pool', () => {
  beforeEach(() => open({ poolMax: 2 }));

  it('maps rows the same way, returns inserted rows, and runs every query on that connection', async () => {
    const userId = await createUser(database.db);
    const instrumentId = await createInstrument(database.db);
    await createOrder(database.db, {
      userId,
      instrumentId,
      side: 'BUY',
      size: 3,
      price: '12.34',
      datetime: new Date('2026-03-04T05:06:07.123Z'),
    });
    const throughPool = await database.db.select().from(orders).where(eq(orders.userId, userId));

    const inside = await run(async (tx) => {
      const pid = await backendPid(tx);
      const rows = await tx.select().from(orders).where(eq(orders.userId, userId));
      const inserted = await tx
        .insert(users)
        .values({ email: 'v4@example.test', accountNumber: 'V4-1' })
        .returning({ id: users.id, email: users.email });
      const visible = await tx
        .select({ id: users.id })
        .from(users)
        .where(eq(users.email, 'v4@example.test'));
      return { pid, samePid: (await backendPid(tx)) === pid, rows, inserted, visible };
    });

    expect(inside.rows).toEqual(throughPool);
    expect(inside.rows[0]).toMatchObject({ price: '12.34', size: 3 });
    expect(inside.rows[0]?.datetime).toEqual(new Date('2026-03-04T05:06:07.123Z'));
    expect(inside.inserted).toEqual([
      { id: expect.any(Number) as number, email: 'v4@example.test' },
    ]);
    expect(inside.visible).toEqual([{ id: inside.inserted[0]?.id }]);
    expect(inside.samePid).toBe(true);
  });

  it("locks rows with .for('update') until the transaction ends", async () => {
    const userId = await createUser(database.db);

    await withClient(databaseUrl, async (other) => {
      await run(async (tx) => {
        const locked = await tx
          .select({ id: users.id })
          .from(users)
          .where(eq(users.id, userId))
          .for('update');
        expect(locked).toEqual([{ id: userId }]);
        const attempt = await failure(
          other.query('SELECT id FROM users WHERE id = $1 FOR UPDATE NOWAIT', [userId]),
        );
        expect(sqlState(attempt)).toBe('55P03');
      });
      const after = await other.query('SELECT id FROM users WHERE id = $1 FOR UPDATE NOWAIT', [
        userId,
      ]);
      expect(after.rows).toEqual([{ id: userId }]);
    });
  });
});

describe('TransactionLifecycle: outcomes and connection reuse', () => {
  beforeEach(() => open());

  it('commits, and returns the healthy connection to the pool', async () => {
    const pid = await run(async (tx) => {
      await createUser(tx);
      return backendPid(tx);
    });

    expect(await userCount()).toBe(1);
    expectPoolSettled();
    expect(await nextPid()).toBe(pid);
  });

  it.each([
    ['an application error', () => new NotFoundError('user-not-found', 'User not found')],
    ['an unexpected error', () => new Error('work failed')],
  ])(
    'rethrows %s unchanged after a confirmed rollback, and reuses the connection',
    async (_case, make) => {
      const original = make();
      let pid: number | undefined;

      const error = await failure(
        run(async (tx) => {
          await createUser(tx);
          pid = await backendPid(tx);
          throw original;
        }),
      );

      expect(error).toBe(original);
      expect(await userCount()).toBe(0);
      expectPoolSettled();
      expect(await nextPid()).toBe(pid);
    },
  );

  it('rolls back after a failed statement, keeping its error, and reuses the connection', async () => {
    let pid: number | undefined;

    const error = await failure(
      run(async (tx) => {
        pid = await backendPid(tx);
        await tx.execute(sql`SELECT 1 / 0`);
      }),
    );

    // pg reports the error before the server's ReadyForQuery: the status may
    // still read 'T' when the rollback starts. Both 'T' and 'E' are accepted,
    // and the rollback is confirmed with the status updated by its own reply.
    expect(sqlState(error)).toBe('22012');
    expect(error).not.toBeInstanceOf(RollbackFailedError);
    expect(await nextPid()).toBe(pid);
  });

  it('U3-01: does not confirm a rollback when the work ended the transaction itself; its writes stay and the connection is discarded', async () => {
    const original = new NotFoundError('user-not-found', 'User not found');
    let pid: number | undefined;

    const error = await failure(
      run(async (tx) => {
        pid = await backendPid(tx);
        await createUser(tx);
        await tx.execute(sql`COMMIT`); // a bug: the transaction ends outside the lifecycle
        throw original;
      }),
    );

    expect(error).toBeInstanceOf(RollbackFailedError);
    expect((error as Error).cause).toBe(original);
    // The work committed its write: no ROLLBACK could undo it, so none is claimed.
    expect(await userCount()).toBe(1);
    expect(await log.waitForEntry('transaction rollback not confirmed')).toMatchObject({
      level: 50,
    });
    expectPoolSettled();
    expect(await nextPid()).not.toBe(pid);
  });

  it('V7: a COMMIT answered ROLLBACK (an error the work swallowed) fails with nothing persisted, and the connection is discarded', async () => {
    let pid: number | undefined;

    const error = await failure(
      run(async (tx) => {
        await createUser(tx);
        pid = await backendPid(tx);
        await tx.execute(sql`SELECT 1 / 0`).catch(() => undefined); // swallowed: a bug
        return 'not a success';
      }),
    );

    expect(error).toBeInstanceOf(CommitRolledBackError);
    expect(await userCount()).toBe(0);
    expectPoolSettled();
    expect(await nextPid()).not.toBe(pid);
  });

  it('reports a failed COMMIT as an unknown outcome, never 503, and discards the connection', async () => {
    let pid: number | undefined;

    // A deferred unique constraint is checked at COMMIT: a real commit-phase failure.
    const error = await failure(
      run(async (tx) => {
        pid = await backendPid(tx);
        await tx.execute(sql`
          CREATE TEMP TABLE deferred_check (id int,
            CONSTRAINT deferred_check_id_key UNIQUE (id) DEFERRABLE INITIALLY DEFERRED)
          ON COMMIT DROP`);
        await tx.execute(sql`INSERT INTO deferred_check VALUES (1), (1)`);
        await createUser(tx);
      }),
    );

    expect(error).toBeInstanceOf(CommitOutcomeUnknownError);
    expect(error).not.toBeInstanceOf(TemporarilyUnavailableError);
    expect(sqlState(error)).toBe('23505');
    expect(await userCount()).toBe(0);
    expectPoolSettled();
    expect(await nextPid()).not.toBe(pid);
  });

  it('closes the binding when the transaction ends', async () => {
    let kept: TransactionBinding | undefined;
    await run((_tx, binding) => {
      kept = binding;
      return Promise.resolve();
    });

    expect(() => kept?.transaction()).toThrow('transaction binding is closed');
  });
});

describe('TransactionLifecycle: connections that fail while checked out', () => {
  beforeEach(() => open());

  it('survives its backend being terminated during the work; the rollback is not confirmed and the connection is discarded', async () => {
    const original = await failure(
      run(async (tx) => {
        await createUser(tx);
        await tx.execute(sql`SELECT pg_terminate_backend(pg_backend_pid())`);
      }),
    );

    // The original error (57P01, delivered to the running query) is the cause.
    expect(original).toBeInstanceOf(RollbackFailedError);
    expect(sqlState(original)).toBe('57P01');
    expect(await log.waitForEntry(CONNECTION_FAILED)).toMatchObject({ level: 40 });
    expect(await userCount()).toBe(0);
    expectPoolSettled();
    expect(await nextPid()).toEqual(expect.any(Number));
  });

  it('survives a termination by another session before the commit: connection lost, nothing committed', async () => {
    const error = await failure(
      run(async (tx) => {
        await createUser(tx);
        const pid = await backendPid(tx);
        await withClient(databaseUrl, (admin) =>
          admin.query('SELECT pg_terminate_backend($1)', [pid]),
        );
        await waitUntilBackendEnded(pid);
        await waitUntilConnectionFails(tx);
        return 'the work finished';
      }),
    );

    expect(error).toBeInstanceOf(ConnectionLostError);
    expect(error).not.toBeInstanceOf(TemporarilyUnavailableError);
    expect(await userCount()).toBe(0);
    expectPoolSettled();
    expect(await nextPid()).toEqual(expect.any(Number));
  });

  it('rethrows a failed BEGIN (never 503) without running the work, and the pool recovers', async () => {
    // Queued before BEGIN on the acquired client: its own backend ends.
    database.pool.once('acquire', (client: pg.PoolClient) => {
      client.query('SELECT pg_terminate_backend(pg_backend_pid())').catch(() => undefined);
    });
    const work = vi.fn(() => Promise.resolve());

    const error = await failure(database.transactions.run(BEGIN_READ_COMMITTED, work));

    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(TemporarilyUnavailableError);
    expect(error).not.toBeInstanceOf(RollbackFailedError);
    expect(work).not.toHaveBeenCalled();
    expect(await log.waitForEntry(CONNECTION_FAILED)).toBeDefined();
    expectPoolSettled();
    expect(await nextPid()).toEqual(expect.any(Number));
  });
});

describe('TransactionLifecycle: idle_in_transaction_session_timeout (PERS-02)', () => {
  beforeEach(() => open({ idleInTransactionTimeoutMs: 300 }));

  it('sets the timeout on every pooled connection', async () => {
    const setting = await run(async (tx) => {
      const result = await tx.execute<{ value: string }>(
        sql`SELECT current_setting('idle_in_transaction_session_timeout') AS value`,
      );
      return result.rows[0]?.value;
    });
    expect(setting).toBe('300ms');
  });

  it('ends a session left idle inside a transaction: its locks are released, and the process stays up', async () => {
    const userId = await createUser(database.db);

    const error = await failure(
      run(async (tx) => {
        await tx.select({ id: users.id }).from(users).where(eq(users.id, userId)).for('update');
        const pid = await backendPid(tx);
        // Idle inside the transaction until the server ends the session.
        await waitUntilBackendEnded(pid);
        const lockFree = await withClient(databaseUrl, (other) =>
          other.query('SELECT id FROM users WHERE id = $1 FOR UPDATE NOWAIT', [userId]),
        );
        expect(lockFree.rows).toEqual([{ id: userId }]);
        await waitUntilConnectionFails(tx);
      }),
    );

    // The work finished after the session ended: COMMIT is never sent.
    expect(error).toBeInstanceOf(ConnectionLostError);
    expect(await log.waitForEntry(CONNECTION_FAILED)).toMatchObject({ err: { code: '25P03' } });
    expectPoolSettled();
    expect(await nextPid()).toEqual(expect.any(Number));
  });
});

describe('TransactionLifecycle: acquisition (503)', () => {
  it('answers 503 when the pool is exhausted beyond the connection timeout, and the held transaction still commits', async () => {
    log = memoryLogger();
    database = createDatabase({
      url: databaseUrl,
      poolMax: 1,
      logger: log.logger,
      connectionTimeoutMs: 200,
    });

    const { holder, second } = await whileHoldingTheOnlyConnection(
      async (tx) => {
        await createUser(tx);
      },
      () => run(() => Promise.resolve('the second transaction ran')),
    );

    expect(second.status).toBe('rejected');
    const error = second.status === 'rejected' ? second.reason : undefined;
    expect(error).toBeInstanceOf(TemporarilyUnavailableError);
    expect(error).toMatchObject({ code: 'temporarily-unavailable' });
    expect((error as Error).cause).toEqual(new Error('timeout exceeded when trying to connect'));
    expect(holder.status).toBe('fulfilled');
    expect(await userCount()).toBe(1);
    expectPoolSettled();
  });

  it('answers 503 when no connection can be established, and runs no work', async () => {
    const unreachable = new URL(databaseUrl);
    unreachable.port = '1';
    log = memoryLogger();
    database = createDatabase({
      url: unreachable.toString(),
      poolMax: 1,
      logger: log.logger,
      connectionTimeoutMs: 2000,
    });
    const work = vi.fn(() => Promise.resolve());

    const error = await failure(database.transactions.run(BEGIN_READ_COMMITTED, work));

    expect(error).toBeInstanceOf(TemporarilyUnavailableError);
    expect((error as Error).cause).toBeInstanceOf(Error);
    expect(work).not.toHaveBeenCalled();
  });

  it('answers 503 once the pool has ended', async () => {
    open();
    await database.close();
    database = { ...database, close: () => Promise.resolve() };

    const error = await failure(run(() => Promise.resolve()));

    expect(error).toBeInstanceOf(TemporarilyUnavailableError);
  });
});

describe('createApplicationDatabase: both timeouts come from the configuration (PERS-02)', () => {
  it('sets idle_in_transaction_session_timeout and the connection timeout from the environment', async () => {
    log = memoryLogger();
    const config = loadConfig({
      DATABASE_URL: databaseUrl,
      DB_POOL_MAX: '1',
      DB_CONNECTION_TIMEOUT_MS: '200',
      DB_IDLE_IN_TRANSACTION_TIMEOUT_MS: '4321',
    });
    database = createApplicationDatabase(config, log.logger);
    let setting: string | undefined;

    const { holder, second } = await whileHoldingTheOnlyConnection(
      async (tx) => {
        const result = await tx.execute<{ value: string }>(
          sql`SELECT current_setting('idle_in_transaction_session_timeout') AS value`,
        );
        setting = result.rows[0]?.value;
      },
      () => run(() => Promise.resolve('the second transaction ran')),
    );

    expect(setting).toBe('4321ms');
    // The only connection was held: the next one was refused after 200 ms.
    expect(second.status).toBe('rejected');
    expect(second.status === 'rejected' ? second.reason : undefined).toBeInstanceOf(
      TemporarilyUnavailableError,
    );
    expect(holder.status).toBe('fulfilled');
    expectPoolSettled();
  });
});
