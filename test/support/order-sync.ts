import pg from 'pg';
import type {
  TransactionalRepositories,
  TransactionRunner,
} from '../../src/application/ports/transaction-runner.js';
import { withClient } from './database.js';
import { deferred } from './promises.js';

/*
 * Deterministic synchronization for the order concurrency and failure tests
 * (order-submission plan, section 10). Nothing here waits a fixed time:
 * every wait polls an observable condition (a promise, or pg_stat_activity and
 * pg_blocking_pids) and fails with a descriptive error at its deadline, well
 * before the test timeout. Gates and lock holders are released in `finally`.
 */

/** The deadline of every condition wait; the test timeout is 30 s. */
export const WAIT_DEADLINE_MS = 10_000;
const POLL_INTERVAL_MS = 20;

/** The SQL of the user's row lock, as Drizzle sends it (DrizzleTransactionRunner). */
export const USER_LOCK_QUERY = /^select "id" from "users" where "users"\."id" = \$1 for update$/;

/** The deadline of a condition wait passed; any other error comes from its probe. */
export class WaitDeadlineError extends Error {
  override readonly name = 'WaitDeadlineError';
}

/**
 * Polls `probe` until it returns a value other than `undefined`, and returns
 * it. At the deadline it throws a `WaitDeadlineError` with `description`: a
 * condition wait with a safety deadline, never a sleep that decides an outcome.
 * An error of `probe` propagates as it is, at once.
 */
export async function waitUntil<T>(
  probe: () => Promise<T | undefined> | T | undefined,
  description: string,
  deadlineMs = WAIT_DEADLINE_MS,
): Promise<T> {
  const deadline = Date.now() + deadlineMs;
  for (;;) {
    const value = await probe();
    if (value !== undefined) return value;
    if (Date.now() >= deadline) {
      throw new WaitDeadlineError(
        `waitUntil: ${description} (not observed within ${deadlineMs} ms)`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
  }
}

/** A promise whose rejection is handled now; its settlement can be read synchronously. */
export interface Tracked<T> {
  readonly promise: Promise<T>;
  settled(): boolean;
}

/** Tracks `promise` and marks its rejection as handled at once (the test awaits it later). */
export function track<T>(promise: PromiseLike<T>): Tracked<T> {
  let done = false;
  const settled = Promise.resolve(promise);
  settled.then(
    () => {
      done = true;
    },
    () => {
      done = true;
    },
  );
  return { promise: settled, settled: () => done };
}

/**
 * Pauses one unit of work at a known point and releases it from the test. The
 * first `pass()` pauses: it resolves `entered`, then waits for `release()` (or
 * throws the error given to `fail()`). Later passes go straight through.
 */
export class Gate {
  readonly #entered = deferred();
  readonly #released = deferred();
  #used = false;
  #failure: Error | undefined;

  /** Resolves once a unit of work is paused at the gate. */
  get entered(): Promise<void> {
    return this.#entered.promise;
  }

  async pass(): Promise<void> {
    if (this.#used) return;
    this.#used = true;
    this.#entered.resolve();
    await this.#released.promise;
    if (this.#failure !== undefined) throw this.#failure;
  }

  /** Lets the paused work continue. Idempotent; safe in `finally`. */
  release(): void {
    this.#released.resolve();
  }

  /** Lets the paused work continue by throwing `error`: its transaction rolls back. */
  fail(error: Error): void {
    this.#failure = error;
    this.#released.resolve();
  }
}

/** Test-only behavior around the real runner (plan, T16). Every hook is optional. */
export interface RunnerHooks {
  /** Replaces the repositories given to the work: failure injection. */
  repositories?: (repositories: TransactionalRepositories) => TransactionalRepositories;
  /** Runs inside the transaction after the work, before the COMMIT, with the lock held. */
  beforeCommit?: () => Promise<void>;
  /** Runs after the runner returned, that is, after a successful COMMIT. */
  afterCommit?: () => void;
}

/**
 * A runner decorator whose hooks the tests set and reset; built once per
 * application. With no hook set, it is the real runner.
 */
export function controllableRunner(): {
  readonly hooks: RunnerHooks;
  readonly decorate: (runner: TransactionRunner) => TransactionRunner;
  reset(): void;
} {
  const hooks: RunnerHooks = {};
  return {
    hooks,
    reset: () => {
      delete hooks.repositories;
      delete hooks.beforeCommit;
      delete hooks.afterCommit;
    },
    decorate: (runner) => ({
      runForUser: async (userId, work) => {
        const result = await runner.runForUser(userId, async (repositories) => {
          const value = await work(hooks.repositories?.(repositories) ?? repositories);
          await hooks.beforeCommit?.();
          return value;
        });
        hooks.afterCommit?.();
        return result;
      },
    }),
  };
}

/** `url` with `application_name`, which identifies the backends of one application. */
export function withApplicationName(url: string, name: string): string {
  const withName = new URL(url);
  withName.searchParams.set('application_name', name);
  return withName.toString();
}

export interface Backend {
  readonly pid: number;
  readonly state: string | null;
  readonly waitEventType: string | null;
  readonly query: string;
  readonly blockers: readonly number[];
}

/** The client backends of an application, from pg_stat_activity. */
export async function backendsOf(databaseUrl: string, applicationName: string): Promise<Backend[]> {
  const result = await withClient(databaseUrl, (client) =>
    client.query<{
      pid: number;
      state: string | null;
      wait_event_type: string | null;
      query: string;
      blockers: number[];
    }>(
      `SELECT pid, state, wait_event_type, query, pg_blocking_pids(pid) AS blockers
       FROM pg_stat_activity
       WHERE application_name = $1 AND backend_type = 'client backend'
       ORDER BY pid`,
      [applicationName],
    ),
  );
  return result.rows.map((row) => ({
    pid: row.pid,
    state: row.state,
    waitEventType: row.wait_event_type,
    query: row.query,
    blockers: row.blockers,
  }));
}

/**
 * Waits until `gate` holds a unit of work, then returns the backend of that
 * paused request: the single `idle in transaction` backend of the
 * application. Fails if the request settles first, or if that backend is not
 * unique.
 */
export async function pausedBackend(
  databaseUrl: string,
  applicationName: string,
  gate: Gate,
  request: Tracked<unknown>,
): Promise<number> {
  let entered = false;
  void gate.entered.then(() => {
    entered = true;
  });
  await waitUntil(
    () => (entered ? true : request.settled() ? false : undefined),
    'the request reaches the gate',
  ).then((reached) => {
    if (!reached) throw new Error('the request settled before reaching the gate');
  });
  const idle = await waitUntil(async () => {
    const backends = (await backendsOf(databaseUrl, applicationName)).filter(
      (backend) => backend.state === 'idle in transaction',
    );
    return backends.length > 0 ? backends : undefined;
  }, `a paused backend of ${applicationName}`);
  if (idle.length !== 1) {
    throw new Error(`expected 1 paused backend of ${applicationName}, found ${idle.length}`);
  }
  return (idle[0] as Backend).pid;
}

/**
 * Waits until `count` backends of the application wait in the lock queue
 * rooted at `holder`, or until every request has settled (none can wait any
 * more), or until the deadline. Returns the waiting backends last observed
 * (see lockQueue): the caller asserts on them after its financial assertions.
 * Only the deadline is absorbed; an error of the observation itself (the
 * query to pg_stat_activity) propagates.
 */
export async function observeWaitingOn(
  databaseUrl: string,
  applicationName: string,
  holder: number,
  count: number,
  requests: readonly Tracked<unknown>[],
  deadlineMs = WAIT_DEADLINE_MS,
): Promise<Backend[]> {
  let observed: Backend[] = [];
  try {
    await waitUntil(
      async () => {
        observed = lockQueue(await backendsOf(databaseUrl, applicationName), holder);
        if (observed.length >= count) return true;
        return requests.every((request) => request.settled()) ? true : undefined;
      },
      `${count} requests of ${applicationName} waiting on backend ${holder}`,
      deadlineMs,
    );
  } catch (error) {
    if (!(error instanceof WaitDeadlineError)) throw error;
    // The deadline passed: the observation is returned as it is and asserted by the caller.
  }
  return observed;
}

/**
 * The backends waiting in the lock queue of `holder`, in the order given.
 *
 * PostgreSQL queues the waiters of one row on its tuple lock: only the first
 * is blocked by the holder itself, the others by the waiters ahead of them.
 * The queue is built outwards from the holder: a backend waiting for a lock
 * joins it once every one of its blockers is the holder or a backend already
 * in it. So each member is connected to the holder through the queue, and a
 * member has no blocker outside it. A waiter blocked by anything else, or only
 * by waiters outside the queue (a separate chain or a cycle), is left out.
 */
export function lockQueue(backends: readonly Backend[], holder: number): Backend[] {
  const waiting = backends.filter(
    (backend) =>
      backend.pid !== holder && backend.waitEventType === 'Lock' && backend.blockers.length > 0,
  );
  const members = new Set([holder]);
  for (let grew = true; grew;) {
    grew = false;
    for (const backend of waiting) {
      if (!members.has(backend.pid) && backend.blockers.every((pid) => members.has(pid))) {
        members.add(backend.pid);
        grew = true;
      }
    }
  }
  return waiting.filter((backend) => members.has(backend.pid));
}

/** A session holding a user's row lock (`FOR UPDATE`) in an open transaction. */
export interface UserLockHolder {
  readonly pid: number;
  /** Rolls back and disconnects. Idempotent; safe in `finally`. */
  release(): Promise<void>;
}

/** Locks the user's row from an independent session, as a request would. */
export async function holdUserLock(databaseUrl: string, userId: number): Promise<UserLockHolder> {
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  let released = false;
  try {
    const pid = (await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]
      ?.pid;
    await client.query('BEGIN');
    await client.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [userId]);
    if (pid === undefined) throw new Error('no backend pid');
    return {
      pid,
      release: async () => {
        if (released) return;
        released = true;
        try {
          await client.query('ROLLBACK');
        } finally {
          await client.end();
        }
      },
    };
  } catch (error) {
    await client.end();
    throw error;
  }
}

/** Terminates a backend from an independent session and waits until it is gone. */
export async function terminateBackend(databaseUrl: string, pid: number): Promise<void> {
  await withClient(databaseUrl, (client) => client.query('SELECT pg_terminate_backend($1)', [pid]));
  await waitUntil(async () => {
    const result = await withClient(databaseUrl, (client) =>
      client.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM pg_stat_activity WHERE pid = $1',
        [pid],
      ),
    );
    return result.rows[0]?.n === 0 ? true : undefined;
  }, `backend ${pid} ends`);
}
