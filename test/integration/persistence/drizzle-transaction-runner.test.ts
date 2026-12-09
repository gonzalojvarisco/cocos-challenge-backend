import { DrizzleQueryError, sql } from 'drizzle-orm';
import pg from 'pg';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  inject,
  it,
  vi,
} from 'vitest';
import {
  NotFoundError,
  TemporarilyUnavailableError,
} from '../../../src/application/errors/application-errors.js';
import type { TransactionalRepositories } from '../../../src/application/ports/transaction-runner.js';
import { toProblem } from '../../../src/http/middlewares/error-handler.js';
import {
  createDatabase,
  type DatabaseConnection,
} from '../../../src/infrastructure/persistence/database.js';
import { DrizzleTransactionRunner } from '../../../src/infrastructure/persistence/drizzle-transaction-runner.js';
import {
  BEGIN_READ_COMMITTED,
  CommitOutcomeUnknownError,
  CommitRolledBackError,
  RollbackFailedError,
} from '../../../src/infrastructure/persistence/transaction-lifecycle.js';
import { truncateDataTables, withClient } from '../../support/database.js';
import { memoryLogger, type MemoryLogger } from '../../support/memory-logger.js';
import { createInstrument, createOrder, createUser } from '../../support/portfolio-fixtures.js';
import { deferred, settlementWithin, type Settlement } from '../../support/promises.js';

/*
 * The per-user runner (ADR 0005 §5 and §6; order-submission plan, T1, T3 and
 * T4) against PostgreSQL 18: the transaction setup and its order, the user's
 * lock, real lock timeouts and deadlocks, and which failures are a 503.
 *
 * Every checkout of a pooled connection is tracked: its backend pid, the
 * statements the application sent during it, and a probe that runs unrecorded
 * SQL on that same connection (inside the running transaction) to observe it
 * or to make one of its statements fail. Waits between sessions are observed in
 * pg_stat_activity and pg_blocking_pids, never assumed from a sleep; every
 * wait has a deadline, and every holder is released in a finally block.
 */

const databaseUrl = inject('databaseUrl');
const LOCK_TIMEOUT_MS = 300;
/** Ten times the lock timeout: an attempt still pending by then never timed out. */
const OUTCOME_WINDOW_MS = 3000;
const USER_LOCK = /^select "id" from "users" where "users"\."id" = \$1 for update$/;

interface Statement {
  readonly text: string;
  readonly values: readonly unknown[];
}

interface Checkout {
  readonly pid: number;
  /** The statements the application sent during this checkout, in order. */
  readonly statements: Statement[];
  /** Runs SQL on this connection without recording it. */
  probe<R extends pg.QueryResultRow>(text: string, values?: unknown[]): Promise<pg.QueryResult<R>>;
}

type Send = (...args: unknown[]) => Promise<unknown>;
type Interceptor = (statement: Statement, checkout: Checkout) => Promise<void>;

let database: DatabaseConnection;
let runner: DrizzleTransactionRunner;
let log: MemoryLogger;
/** The checkouts since the last resetCheckouts(), in order. */
let acquired: Checkout[];
/** Runs before a statement is sent: the hook that makes a COMMIT or ROLLBACK fail. */
let beforeStatement: Interceptor | undefined;

function open(options: { poolMax?: number; lockTimeoutMs?: number } = {}): void {
  log = memoryLogger();
  acquired = [];
  beforeStatement = undefined;
  database = createDatabase({
    url: databaseUrl,
    poolMax: options.poolMax ?? 1,
    logger: log.logger,
    connectionTimeoutMs: 2000,
  });
  const current = new WeakMap<pg.PoolClient, Checkout>();
  const senders = new WeakMap<pg.PoolClient, Send>();
  database.pool.on('acquire', (client: pg.PoolClient) => {
    let send = senders.get(client);
    if (send === undefined) {
      send = record(client, current);
      senders.set(client, send);
    }
    const sendProbe = send;
    const checkout: Checkout = {
      pid: (client as pg.PoolClient & { processID: number }).processID,
      statements: [],
      probe: <R extends pg.QueryResultRow>(text: string, values: unknown[] = []) =>
        sendProbe(text, values) as Promise<pg.QueryResult<R>>,
    };
    current.set(client, checkout);
    acquired.push(checkout);
  });
  runner = new DrizzleTransactionRunner(
    database.transactions,
    options.lockTimeoutMs ?? LOCK_TIMEOUT_MS,
  );
}

/** Records each statement sent on `client` in its current checkout; returns the unrecorded sender. */
function record(client: pg.PoolClient, current: WeakMap<pg.PoolClient, Checkout>): Send {
  const send = client.query.bind(client) as Send;
  Object.assign(client, {
    query: async (...args: unknown[]) => {
      const checkout = requireValue(current.get(client));
      const statement = toStatement(args[0], args[1]);
      checkout.statements.push(statement);
      await beforeStatement?.(statement, checkout);
      return send(...args);
    },
  });
  return send;
}

/** Forgets earlier checkouts, such as those of the fixtures. */
function resetCheckouts(): void {
  acquired = [];
}

/** Marks `promise` as handled now; the test still awaits or settles it later. */
function handled<T>(promise: Promise<T>): Promise<T> {
  promise.catch(() => undefined);
  return promise;
}

/** pg takes `(text, values)` or `(config, values)`; Drizzle sends the second form. */
function toStatement(first: unknown, second: unknown): Statement {
  const values = Array.isArray(second) ? (second as unknown[]) : [];
  if (typeof first === 'string') return { text: first, values };
  const config = first as { text: string; values?: unknown[] };
  return { text: config.text, values: config.values ?? values };
}

function requireValue<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('missing value');
  return value;
}

/** The connection of the n-th checkout (0-based), once the pool has handed it out. */
async function checkout(index: number): Promise<Checkout> {
  return vi.waitFor(() => requireValue(acquired[index]), { timeout: 5000, interval: 10 });
}

beforeEach(async () => {
  await truncateDataTables(databaseUrl);
});

afterEach(async () => {
  beforeStatement = undefined;
  await database.close();
});

async function failure(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('Expected the promise to reject');
}

function rejectionOf(settlement: Settlement<unknown>): unknown {
  if (settlement.status !== 'rejected') {
    throw new Error(`Expected a rejection, got ${settlement.status}`);
  }
  return settlement.reason;
}

/** The SQLSTATE of the database error in the cause chain, if any. */
function databaseCode(error: unknown): string | undefined {
  let current = error;
  for (let depth = 0; depth < 6 && current instanceof Error; depth += 1) {
    if (current instanceof pg.DatabaseError) return current.code;
    current = current.cause;
  }
  return undefined;
}

function expectPoolSettled(): void {
  expect(database.pool.waitingCount).toBe(0);
  expect(database.pool.idleCount).toBe(database.pool.totalCount);
}

/**
 * The pid and lock timeout of the connection the next transaction gets,
 * through the lifecycle alone (no runner, so no lock timeout of its own).
 */
async function nextConnection(): Promise<{ pid: number; lockTimeout: string }> {
  return database.transactions.run(BEGIN_READ_COMMITTED, async (binding) => {
    const result = await binding
      .transaction()
      .execute<{ pid: number; lock_timeout: string }>(
        sql`SELECT pg_backend_pid() AS pid, current_setting('lock_timeout') AS lock_timeout`,
      );
    const row = requireValue(result.rows[0]);
    return { pid: row.pid, lockTimeout: row.lock_timeout };
  });
}

async function userCount(): Promise<number> {
  const result = await withClient(databaseUrl, (client) =>
    client.query<{ n: number }>('SELECT count(*)::int AS n FROM users'),
  );
  return requireValue(result.rows[0]?.n);
}

/** Waits until `waiter` waits for a lock that `holder` holds. */
async function waitUntilBlockedBy(waiter: number, holder: number): Promise<void> {
  await vi.waitFor(
    async () => {
      const result = await withClient(databaseUrl, (client) =>
        client.query<{ wait_event_type: string | null; blockers: number[] }>(
          `SELECT wait_event_type, pg_blocking_pids(pid) AS blockers
           FROM pg_stat_activity WHERE pid = $1`,
          [waiter],
        ),
      );
      const row = result.rows[0];
      if (row?.wait_event_type !== 'Lock' || !row.blockers.includes(holder)) {
        throw new Error(`backend ${waiter} is not waiting for ${holder}`);
      }
    },
    { timeout: 5000, interval: 20 },
  );
}

/** Waits until the server no longer lists the backend. */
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

/**
 * Runs `use` while another session holds, in an open transaction, the locks
 * that `lock` takes. The session always rolls back, even if `use` throws.
 */
async function whileAnotherSessionHolds<T>(
  lock: (other: pg.Client) => Promise<unknown>,
  use: (otherPid: number, other: pg.Client) => Promise<T>,
): Promise<T> {
  return withClient(databaseUrl, async (other) => {
    const pid = (await other.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]?.pid;
    await other.query('BEGIN');
    try {
      await lock(other);
      return await use(requireValue(pid), other);
    } finally {
      await other.query('ROLLBACK');
    }
  });
}

const lockUserRow = (userId: number) => (other: pg.Client) =>
  other.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [userId]);
const lockOrdersTable = (other: pg.Client) =>
  other.query('LOCK TABLE orders IN ACCESS EXCLUSIVE MODE');

/** A statement that fails with `code`, as a real server error. */
const RAISE = (code: string) =>
  `DO $$ BEGIN RAISE EXCEPTION 'probe failure' USING ERRCODE = '${code}'; END $$`;

const PROBE_EMAIL = 'runner-probe@example.test';
const INSERT_PROBE_USER = `INSERT INTO users (email) VALUES ('${PROBE_EMAIL}')`;

describe('T3: the transaction setup, in order', () => {
  beforeEach(() => open());

  it('begins READ COMMITTED, sets the local lock timeout as a parameter, locks the user, and only then runs the work', async () => {
    const userId = await createUser(database.db);
    const instrumentId = await createInstrument(database.db);
    await createOrder(database.db, { userId, instrumentId, side: 'CASH_IN', size: 1, price: '10' });

    resetCheckouts();
    const seen = await runner.runForUser(userId, async (repositories) => {
      const connection = requireValue(acquired[0]);
      const statementsBeforeWork = connection.statements.map((s) => s.text);
      const setting = await connection.probe<{ isolation: string; lock_timeout: string }>(
        `SELECT current_setting('transaction_isolation') AS isolation,
                current_setting('lock_timeout') AS lock_timeout`,
      );
      const lockHeld = await failure(
        withClient(databaseUrl, (other) =>
          other.query('SELECT id FROM users WHERE id = $1 FOR UPDATE NOWAIT', [userId]),
        ),
      );
      const history = await repositories.orders.findByUserInChronologicalOrder(userId);
      return { statementsBeforeWork, setting: setting.rows[0], lockHeld, history };
    });

    expect(seen.setting).toEqual({ isolation: 'read committed', lock_timeout: '300ms' });
    expect(databaseCode(seen.lockHeld)).toBe('55P03');
    expect(seen.history).toHaveLength(1);

    const statements = requireValue(acquired[0]).statements;
    expect(statements.map((s) => s.text)).toEqual([
      BEGIN_READ_COMMITTED,
      "SELECT set_config('lock_timeout', $1, true)",
      expect.stringMatching(USER_LOCK),
      expect.stringMatching(/^select .* from "orders"/),
      'COMMIT',
    ]);
    expect(seen.statementsBeforeWork).toHaveLength(3);
    // The timeout travels as a bind parameter, the user id as another.
    expect(statements[1]?.values).toEqual(['300']);
    expect(statements[2]?.values).toEqual([userId]);
    expectPoolSettled();
  });

  it('PERS-04: the lock timeout is local to the transaction and never reaches the reused connection', async () => {
    const userId = await createUser(database.db);
    const pid = (await nextConnection()).pid;
    resetCheckouts();

    await runner.runForUser(userId, () => Promise.resolve());

    expect(await nextConnection()).toEqual({ pid, lockTimeout: '0' });
  });

  it('PostgreSQL takes the largest configurable lock timeout, 2^31 - 1 ms', async () => {
    await database.close();
    open({ lockTimeoutMs: 2_147_483_647 });
    const userId = await createUser(database.db);

    resetCheckouts();
    const setting = await runner.runForUser(userId, async () => {
      const result = await requireValue(acquired[0]).probe<{ value: string }>(
        `SELECT current_setting('lock_timeout') AS value`,
      );
      return result.rows[0]?.value;
    });

    expect(setting).toBe('2147483647ms');
  });
});

describe('T3: unknown user', () => {
  beforeEach(() => open());

  it('rejects with user-not-found (404), never runs the work, and reuses the connection', async () => {
    const missing = (await createUser(database.db)) + 1000;
    const pid = (await nextConnection()).pid;
    resetCheckouts();
    const work = vi.fn(() => Promise.resolve('ran'));

    const error = await failure(runner.runForUser(missing, work));

    expect(error).toBeInstanceOf(NotFoundError);
    expect(error).toMatchObject({ code: 'user-not-found', message: 'User not found' });
    expect(toProblem(error)).toMatchObject({ status: 404, code: 'user-not-found' });
    expect(work).not.toHaveBeenCalled();
    const statements = requireValue(acquired[0]).statements.map((s) => s.text);
    expect(statements.at(-2)).toMatch(USER_LOCK);
    expect(statements.at(-1)).toBe('ROLLBACK');
    expectPoolSettled();
    expect((await nextConnection()).pid).toBe(pid);
  });
});

describe('ADR 0005 §5: one operation at a time per user', () => {
  beforeEach(() => open({ poolMax: 3, lockTimeoutMs: 10_000 }));

  it('makes a second operation of the same user wait for the first to end before its work runs', async () => {
    const userId = await createUser(database.db);
    const events: string[] = [];
    const firstEntered = deferred();
    const firstMayEnd = deferred();
    resetCheckouts();
    const first = handled(
      runner.runForUser(userId, async () => {
        events.push('first work started');
        firstEntered.resolve();
        await firstMayEnd.promise;
        events.push('first work ended');
      }),
    );
    let second: Promise<void> | undefined;
    try {
      await Promise.race([firstEntered.promise, first]);
      second = handled(
        runner.runForUser(userId, () => {
          events.push('second work started');
          return Promise.resolve();
        }),
      );
      const firstPid = (await checkout(0)).pid;
      const secondPid = (await checkout(1)).pid;
      await waitUntilBlockedBy(secondPid, firstPid);
      // The second waits on the user's lock: its work has not started.
      expect(requireValue(acquired[1]).statements.at(-1)?.text).toMatch(USER_LOCK);
      expect(events).toEqual(['first work started']);
    } finally {
      firstMayEnd.resolve();
      await Promise.allSettled([first, second]);
    }

    await expect(first).resolves.toBeUndefined();
    await expect(second).resolves.toBeUndefined();
    expect(events).toEqual(['first work started', 'first work ended', 'second work started']);
    expectPoolSettled();
  });

  it('never makes operations of different users wait for each other', async () => {
    const holderUser = await createUser(database.db);
    const otherUser = await createUser(database.db);
    const holderEntered = deferred();
    const holderMayEnd = deferred();
    const holder = handled(
      runner.runForUser(holderUser, async () => {
        holderEntered.resolve();
        await holderMayEnd.promise;
      }),
    );
    let other: Settlement<string>;
    try {
      await Promise.race([holderEntered.promise, holder]);
      other = await settlementWithin(
        runner.runForUser(otherUser, () => Promise.resolve('the other user ran')),
        OUTCOME_WINDOW_MS,
      );
    } finally {
      holderMayEnd.resolve();
      await Promise.allSettled([holder]);
    }

    expect(other).toEqual({ status: 'fulfilled', value: 'the other user ran' });
    await expect(holder).resolves.toBeUndefined();
    expectPoolSettled();
  });
});

describe('T4: lock timeouts (55P03) are a 503 only after a confirmed rollback', () => {
  beforeEach(() => open());

  it('V4: times out waiting for the user lock, without running the work; the connection is reused with no lock timeout left', async () => {
    const userId = await createUser(database.db);
    const pid = (await nextConnection()).pid;
    resetCheckouts();
    const work = vi.fn(() => Promise.resolve('ran'));
    let elapsedMs = 0;

    const outcome = await whileAnotherSessionHolds(lockUserRow(userId), async () => {
      const started = performance.now();
      const attempt = await settlementWithin(runner.runForUser(userId, work), OUTCOME_WINDOW_MS);
      elapsedMs = performance.now() - started;
      return attempt;
    });

    const error = rejectionOf(outcome);
    expect(error).toBeInstanceOf(TemporarilyUnavailableError);
    expect(toProblem(error)).toMatchObject({ status: 503, code: 'temporarily-unavailable' });
    // The lock statement failed through Drizzle, with the server's SQLSTATE.
    const cause = (error as Error).cause;
    expect(cause).toBeInstanceOf(DrizzleQueryError);
    expect((cause as Error).cause).toBeInstanceOf(pg.DatabaseError);
    expect(databaseCode(error)).toBe('55P03');
    expect(elapsedMs).toBeGreaterThanOrEqual(LOCK_TIMEOUT_MS - 50);
    expect(work).not.toHaveBeenCalled();
    expect(
      requireValue(acquired[0])
        .statements.map((s) => s.text)
        .slice(-2),
    ).toEqual([expect.stringMatching(USER_LOCK), 'ROLLBACK']);
    expectPoolSettled();
    expect(await nextConnection()).toEqual({ pid, lockTimeout: '0' });
  });

  it('times out in the work: its writes are rolled back and the connection is reused', async () => {
    const userId = await createUser(database.db);
    const pid = (await nextConnection()).pid;
    resetCheckouts();

    const outcome = await whileAnotherSessionHolds(lockOrdersTable, () =>
      settlementWithin(
        runner.runForUser(userId, async (repositories) => {
          await requireValue(acquired[0]).probe(INSERT_PROBE_USER);
          return repositories.orders.findByUserInChronologicalOrder(userId);
        }),
        OUTCOME_WINDOW_MS,
      ),
    );

    const error = rejectionOf(outcome);
    expect(error).toBeInstanceOf(TemporarilyUnavailableError);
    expect(databaseCode(error)).toBe('55P03');
    expect(await userCount()).toBe(1);
    expect(log.output()).not.toContain('transaction rollback');
    expectPoolSettled();
    expect((await nextConnection()).pid).toBe(pid);
  });

  it('V7: a lock timeout the work swallows makes the COMMIT answer ROLLBACK: a 500, nothing persisted, the connection discarded', async () => {
    const userId = await createUser(database.db);
    const pid = (await nextConnection()).pid;
    resetCheckouts();

    const outcome = await whileAnotherSessionHolds(lockOrdersTable, () =>
      settlementWithin(
        runner.runForUser(userId, async (repositories) => {
          await requireValue(acquired[0]).probe(INSERT_PROBE_USER);
          await repositories.orders.findByUserInChronologicalOrder(userId).catch(() => []); // a bug
          return 'not a success';
        }),
        OUTCOME_WINDOW_MS,
      ),
    );

    const error = rejectionOf(outcome);
    expect(error).toBeInstanceOf(CommitRolledBackError);
    expect(error).not.toBeInstanceOf(TemporarilyUnavailableError);
    expect(toProblem(error)).toBeUndefined();
    expect(requireValue(acquired[0]).statements.at(-1)?.text).toBe('COMMIT');
    expect(await userCount()).toBe(1);
    expectPoolSettled();
    expect((await nextConnection()).pid).not.toBe(pid);
  });
});

describe('T4: deadlocks (40P01) are a 503 only after a confirmed rollback', () => {
  it('a deadlock between the runner and another session ends one of them with 40P01, whichever the victim', async () => {
    // Longer than deadlock_timeout (1 s): the deadlock is detected before any lock timeout.
    open({ lockTimeoutMs: 10_000 });
    const userId = await createUser(database.db);
    const work = vi.fn((repositories: TransactionalRepositories) =>
      repositories.orders.findByUserInChronologicalOrder(userId),
    );

    const { runnerOutcome, otherOutcome, runnerPid } = await withClient(
      databaseUrl,
      async (other) => {
        const otherPid = requireValue(
          (await other.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]?.pid,
        );
        await other.query('BEGIN');
        await other.query("SET LOCAL lock_timeout = '10s'");
        let operation: Promise<unknown> | undefined;
        let otherLock: Promise<unknown> | undefined;
        try {
          await other.query('LOCK TABLE orders IN ACCESS EXCLUSIVE MODE');
          // The runner locks the user, then its work waits for the orders table.
          resetCheckouts();
          operation = handled(runner.runForUser(userId, work));
          const pid = (await checkout(0)).pid;
          await waitUntilBlockedBy(pid, otherPid);
          // The other session now waits for the user's row: a cycle.
          otherLock = handled(
            other.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [userId]),
          );
          const otherSettled = await settlementWithin(otherLock, OUTCOME_WINDOW_MS * 2);
          // Ending the other transaction releases the table if the runner is still waiting.
          await other.query('ROLLBACK');
          const runnerSettled = await settlementWithin(operation, OUTCOME_WINDOW_MS * 2);
          return { runnerOutcome: runnerSettled, otherOutcome: otherSettled, runnerPid: pid };
        } finally {
          await other.query('ROLLBACK').catch(() => undefined);
          await Promise.allSettled([operation, otherLock]);
        }
      },
    );

    expect(work).toHaveBeenCalledOnce();
    const victims = [runnerOutcome, otherOutcome].filter((o) => o.status === 'rejected');
    expect(victims).toHaveLength(1);
    expect(databaseCode(rejectionOf(requireValue(victims[0])))).toBe('40P01');
    if (runnerOutcome.status === 'rejected') {
      // The runner was the victim: a 503, after a confirmed rollback.
      expect(runnerOutcome.reason).toBeInstanceOf(TemporarilyUnavailableError);
      expect(toProblem(runnerOutcome.reason)).toMatchObject({ status: 503 });
      expect(otherOutcome.status).toBe('fulfilled');
      expect((await nextConnection()).pid).toBe(runnerPid);
    } else {
      // The other session was the victim: the runner's operation completed.
      expect(runnerOutcome.status).toBe('fulfilled');
    }
    expectPoolSettled();
  });

  it('a deadlock in the work is a 503 after a confirmed rollback: its writes are undone and the connection is reused', async () => {
    open();
    const userId = await createUser(database.db);
    const pid = (await nextConnection()).pid;
    resetCheckouts();

    const error = await failure(
      runner.runForUser(userId, async () => {
        const connection = requireValue(acquired[0]);
        await connection.probe(INSERT_PROBE_USER);
        await connection.probe(RAISE('40P01'));
      }),
    );

    expect(error).toBeInstanceOf(TemporarilyUnavailableError);
    expect(databaseCode(error)).toBe('40P01');
    expect(await userCount()).toBe(1);
    expectPoolSettled();
    expect((await nextConnection()).pid).toBe(pid);
  });
});

describe('T4: application errors after a confirmed rollback', () => {
  beforeEach(() => open());

  it('rethrows an application error of the work unchanged, even with a lock conflict as its cause', async () => {
    const userId = await createUser(database.db);
    const pid = (await nextConnection()).pid;
    resetCheckouts();
    const lockConflict = new pg.DatabaseError('lock timeout', 0, 'error');
    lockConflict.code = '55P03';
    const original = new NotFoundError('instrument-not-found', 'Instrument not found', {
      cause: lockConflict,
    });

    const error = await failure(
      runner.runForUser(userId, async () => {
        await requireValue(acquired[0]).probe(INSERT_PROBE_USER);
        throw original;
      }),
    );

    expect(error).toBe(original);
    expect(await userCount()).toBe(1);
    expect((await nextConnection()).pid).toBe(pid);
  });
});

describe('T4: lock conflicts under an uncertain outcome are never a 503', () => {
  beforeAll(async () => {
    // A deferred foreign key, checked at COMMIT, and a constraint trigger that
    // fails at COMMIT: real commit-phase failures.
    await withClient(databaseUrl, (client) =>
      client.query(`
        DROP SCHEMA IF EXISTS runner_probe CASCADE;
        CREATE SCHEMA runner_probe;
        CREATE TABLE runner_probe.deferred_ref (
          user_id int NOT NULL REFERENCES public.users (id) DEFERRABLE INITIALLY DEFERRED);
        CREATE TABLE runner_probe.deadlock_at_commit (id int);
        CREATE FUNCTION runner_probe.raise_deadlock() RETURNS trigger LANGUAGE plpgsql AS
          $$ BEGIN RAISE EXCEPTION 'probe deadlock' USING ERRCODE = '40P01'; END $$;
        CREATE CONSTRAINT TRIGGER deadlock_at_commit
          AFTER INSERT ON runner_probe.deadlock_at_commit
          DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
          EXECUTE FUNCTION runner_probe.raise_deadlock();`),
    );
  });

  afterAll(async () => {
    await withClient(databaseUrl, (client) =>
      client.query('DROP SCHEMA IF EXISTS runner_probe CASCADE'),
    );
  });

  beforeEach(() => open());

  /** Makes the next ROLLBACK fail: its connection is terminated just before it is sent. */
  function failTheRollback(): void {
    beforeStatement = async (statement, checkout) => {
      if (statement.text !== 'ROLLBACK') return;
      beforeStatement = undefined;
      await withClient(databaseUrl, (admin) =>
        admin.query('SELECT pg_terminate_backend($1)', [checkout.pid]),
      );
      await waitUntilBackendEnded(checkout.pid);
    };
  }

  // The other session's lock is taken and always released outside the runner,
  // so a work that never times out cannot keep it forever.
  it.each([
    [
      '55P03 (a real lock timeout)',
      '55P03',
      lockOrdersTable,
      (userId: number, repositories: TransactionalRepositories) =>
        repositories.orders.findByUserInChronologicalOrder(userId),
    ],
    [
      '40P01',
      '40P01',
      () => Promise.resolve(),
      () => requireValue(acquired[0]).probe(RAISE('40P01')),
    ],
  ])(
    'a failed rollback after %s is a 500: RollbackFailedError, the connection discarded',
    async (_case, code, hold, fail) => {
      const userId = await createUser(database.db);
      const pid = (await nextConnection()).pid;
      resetCheckouts();
      failTheRollback();

      const outcome = await whileAnotherSessionHolds(hold, () =>
        settlementWithin(
          runner.runForUser(userId, async (repositories) => {
            await requireValue(acquired[0]).probe(INSERT_PROBE_USER);
            await fail(userId, repositories);
          }),
          OUTCOME_WINDOW_MS,
        ),
      );

      const error = rejectionOf(outcome);
      expect(error).toBeInstanceOf(RollbackFailedError);
      expect(error).not.toBeInstanceOf(TemporarilyUnavailableError);
      expect(toProblem(error)).toBeUndefined();
      // The classified conflict stays as the cause, for the logs only.
      expect((error as Error).cause).toBeInstanceOf(TemporarilyUnavailableError);
      expect(databaseCode(error)).toBe(code);
      expect(await log.waitForEntry('transaction rollback failed')).toMatchObject({ level: 50 });
      expectPoolSettled();
      expect((await nextConnection()).pid).not.toBe(pid);
    },
  );

  it('a COMMIT that fails with a real lock timeout (55P03) is a 500: CommitOutcomeUnknownError', async () => {
    const userId = await createUser(database.db);
    const referenced = await createUser(database.db);
    const pid = (await nextConnection()).pid;
    resetCheckouts();

    // The deferred foreign key check at COMMIT waits for the referenced row.
    const outcome = await whileAnotherSessionHolds(lockUserRow(referenced), () =>
      settlementWithin(
        runner.runForUser(userId, async () => {
          const connection = requireValue(acquired[0]);
          await connection.probe(INSERT_PROBE_USER);
          await connection.probe('INSERT INTO runner_probe.deferred_ref (user_id) VALUES ($1)', [
            referenced,
          ]);
          return 'the work finished';
        }),
        OUTCOME_WINDOW_MS,
      ),
    );

    const error = rejectionOf(outcome);
    expect(error).toBeInstanceOf(CommitOutcomeUnknownError);
    expect(error).not.toBeInstanceOf(TemporarilyUnavailableError);
    expect(toProblem(error)).toBeUndefined();
    expect(databaseCode(error)).toBe('55P03');
    expect(requireValue(acquired[0]).statements.at(-1)?.text).toBe('COMMIT');
    expect(await userCount()).toBe(2);
    expectPoolSettled();
    expect((await nextConnection()).pid).not.toBe(pid);
  });

  it('a COMMIT that fails with 40P01 is a 500: CommitOutcomeUnknownError', async () => {
    const userId = await createUser(database.db);
    const pid = (await nextConnection()).pid;
    resetCheckouts();

    const error = await failure(
      runner.runForUser(userId, async () => {
        const connection = requireValue(acquired[0]);
        await connection.probe(INSERT_PROBE_USER);
        await connection.probe('INSERT INTO runner_probe.deadlock_at_commit VALUES (1)');
      }),
    );

    expect(error).toBeInstanceOf(CommitOutcomeUnknownError);
    expect(error).not.toBeInstanceOf(TemporarilyUnavailableError);
    expect(toProblem(error)).toBeUndefined();
    expect(databaseCode(error)).toBe('40P01');
    expect(await userCount()).toBe(1);
    expectPoolSettled();
    expect((await nextConnection()).pid).not.toBe(pid);
  });
});

describe('the repositories after the transaction', () => {
  beforeEach(() => open());

  it('are unusable once the work settles, whether it succeeded or failed, and the pool is settled', async () => {
    const userId = await createUser(database.db);
    let afterSuccess: TransactionalRepositories | undefined;
    let afterFailure: TransactionalRepositories | undefined;

    await runner.runForUser(userId, (repositories) => {
      afterSuccess = repositories;
      return Promise.resolve();
    });
    await failure(
      runner.runForUser(userId, (repositories) => {
        afterFailure = repositories;
        return Promise.reject(new Error('work failed'));
      }),
    );

    for (const repositories of [afterSuccess, afterFailure]) {
      const kept = requireValue(repositories);
      await expect(kept.orders.findByUserInChronologicalOrder(userId)).rejects.toThrow(
        'transaction binding is closed',
      );
      await expect(kept.instruments.findByIds([1])).rejects.toThrow(
        'transaction binding is closed',
      );
      await expect(kept.marketData.findLatestCloses([1])).rejects.toThrow(
        'transaction binding is closed',
      );
      await expect(kept.submissions.find(userId, 'late-key')).rejects.toThrow(
        'transaction binding is closed',
      );
    }
    expectPoolSettled();
  });
});
