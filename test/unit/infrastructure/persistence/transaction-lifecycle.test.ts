import { EventEmitter } from 'node:events';
import type pg from 'pg';
import { describe, expect, it, vi } from 'vitest';
import {
  NotFoundError,
  TemporarilyUnavailableError,
} from '../../../../src/application/errors/application-errors.js';
import type { TransactionBinding } from '../../../../src/infrastructure/persistence/repositories/transaction-binding.js';
import {
  BEGIN_READ_COMMITTED,
  BEGIN_READ_ONLY_SNAPSHOT,
  CommitOutcomeUnknownError,
  CommitRolledBackError,
  ConnectionLease,
  ConnectionLostError,
  RollbackFailedError,
  TransactionLifecycle,
  TransactionStateError,
} from '../../../../src/infrastructure/persistence/transaction-lifecycle.js';
import { memoryLogger, type MemoryLogger } from '../../../support/memory-logger.js';

/*
 * Each phase of the explicit transaction lifecycle (ADR 0005 §6; order-submission
 * plan, section 5) with a fake client: classification, rollback confirmation,
 * command tags, transaction status, the listener, and the release decision.
 * The same paths run against PostgreSQL in the integration tests.
 */

/** As pg reports it: `null` before the first ReadyForQuery. */
type Status = 'I' | 'T' | 'E' | null;
type Handler = (client: FakeClient) => Promise<{ command: string }>;

const succeed =
  (command: string, status: Status): Handler =>
  (client) => {
    client.status = status;
    return Promise.resolve({ command });
  };

/** A pooled client as the lifecycle sees it; pg-pool's release throws on a second call. */
class FakeClient extends EventEmitter {
  status: Status = 'I';
  readonly queries: string[] = [];
  readonly handlers = new Map<string, Handler>([
    [BEGIN_READ_COMMITTED, succeed('BEGIN', 'T')],
    [BEGIN_READ_ONLY_SNAPSHOT, succeed('BEGIN', 'T')],
    ['COMMIT', succeed('COMMIT', 'I')],
    ['ROLLBACK', succeed('ROLLBACK', 'I')],
  ]);
  readonly release = vi.fn<(error?: Error) => void>(() => {
    if (this.release.mock.calls.length > 1) {
      throw new Error('Release called on client which has already been released to the pool.');
    }
  });

  query(text: string): Promise<{ command: string }> {
    this.queries.push(text);
    const handler = this.handlers.get(text);
    if (handler === undefined) return Promise.reject(new Error(`unexpected query: ${text}`));
    return handler(this);
  }

  getTransactionStatus(): Status {
    return this.status;
  }

  /** What pg does on an unexpected disconnection. */
  disconnect(): Error {
    const error = Object.assign(new Error('terminating connection'), { code: '57P01' });
    this.emit('error', error);
    return error;
  }
}

interface Setup {
  readonly client: FakeClient;
  readonly pool: pg.Pool;
  readonly log: MemoryLogger;
  readonly lifecycle: TransactionLifecycle;
}

function setup(connect?: () => Promise<FakeClient>): Setup {
  const client = new FakeClient();
  const pool = { connect: vi.fn(connect ?? (() => Promise.resolve(client))) };
  const log = memoryLogger();
  const lifecycle = new TransactionLifecycle(pool as unknown as pg.Pool, log.logger);
  return { client, pool: pool as unknown as pg.Pool, log, lifecycle };
}

async function failure(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('Expected the promise to reject');
}

function sqlError(code: string): Error {
  return Object.assign(new Error(`database error ${code}`), { code });
}

/** Released once, back to the pool: no error given to release(). */
function expectReturnedToPool(client: FakeClient): void {
  expect(client.release).toHaveBeenCalledTimes(1);
  expect(client.release.mock.calls[0]?.[0]).toBeUndefined();
  expect(client.listenerCount('error')).toBe(0);
}

/** Released once, discarded: release() given an error, which makes pg-pool end the client. */
function expectDiscarded(client: FakeClient): void {
  expect(client.release).toHaveBeenCalledTimes(1);
  expect(client.release.mock.calls[0]?.[0]).toBeInstanceOf(Error);
  expect(client.listenerCount('error')).toBe(0);
}

describe('TransactionLifecycle: acquire', () => {
  it.each([
    ['a queue timeout', new Error('timeout exceeded when trying to connect')],
    ['an authentication error', sqlError('28P01')],
    ['a pool that has ended', new Error('Cannot use a pool after calling end on the pool')],
  ])(
    'answers 503 for %s, keeping it as the cause, and never runs the work',
    async (_case, cause) => {
      const { lifecycle } = setup(() => Promise.reject(cause));
      const work = vi.fn();

      const error = await failure(lifecycle.run(BEGIN_READ_COMMITTED, work));

      expect(error).toBeInstanceOf(TemporarilyUnavailableError);
      expect(error).toMatchObject({ code: 'temporarily-unavailable', cause });
      expect(work).not.toHaveBeenCalled();
    },
  );
});

describe('TransactionLifecycle: precheck and begin', () => {
  it('refuses a connection that is not idle at checkout, and discards it', async () => {
    const { client, lifecycle } = setup();
    client.status = 'T';
    const work = vi.fn();

    const error = await failure(lifecycle.run(BEGIN_READ_COMMITTED, work));

    expect(error).toBeInstanceOf(TransactionStateError);
    expect(client.queries).toEqual([]);
    expect(work).not.toHaveBeenCalled();
    expectDiscarded(client);
  });

  it('sends the requested BEGIN statement', async () => {
    const { client, lifecycle } = setup();

    await lifecycle.run(BEGIN_READ_ONLY_SNAPSHOT, () => Promise.resolve(1));

    expect(client.queries).toEqual([BEGIN_READ_ONLY_SNAPSHOT, 'COMMIT']);
  });

  it('rethrows a BEGIN failure unchanged (500, never 503), sends nothing else and discards the connection', async () => {
    const { client, lifecycle } = setup();
    const beginError = sqlError('57P01');
    client.handlers.set(BEGIN_READ_COMMITTED, () => Promise.reject(beginError));
    const work = vi.fn();

    const error = await failure(lifecycle.run(BEGIN_READ_COMMITTED, work));

    expect(error).toBe(beginError);
    expect(error).not.toBeInstanceOf(TemporarilyUnavailableError);
    expect(client.queries).toEqual([BEGIN_READ_COMMITTED]);
    expect(work).not.toHaveBeenCalled();
    // pg reports a query error before the server's ReadyForQuery, so the status is unknown.
    expectDiscarded(client);
  });

  it('refuses a BEGIN that leaves no open transaction, and discards the connection', async () => {
    const { client, lifecycle } = setup();
    client.handlers.set(BEGIN_READ_COMMITTED, succeed('BEGIN', 'I'));
    const work = vi.fn();

    const error = await failure(lifecycle.run(BEGIN_READ_COMMITTED, work));

    expect(error).toBeInstanceOf(TransactionStateError);
    expect(work).not.toHaveBeenCalled();
    expectDiscarded(client);
  });
});

describe('TransactionLifecycle: commit', () => {
  it('commits, returns the result and returns the connection to the pool', async () => {
    const { client, lifecycle } = setup();

    const result = await lifecycle.run(BEGIN_READ_COMMITTED, () => Promise.resolve('done'));

    expect(result).toBe('done');
    expect(client.queries).toEqual([BEGIN_READ_COMMITTED, 'COMMIT']);
    expectReturnedToPool(client);
  });

  it.each([
    ['a connection error', sqlError('08006')],
    // A lock timeout or deadlock code in the commit phase is still never a 503 (D45).
    ['a lock timeout code', sqlError('55P03')],
    ['a deadlock code', sqlError('40P01')],
  ])(
    'reports a COMMIT failure with %s as an unknown outcome: no rollback, never 503, discarded',
    async (_case, commitError) => {
      const { client, lifecycle } = setup();
      client.handlers.set('COMMIT', () => Promise.reject(commitError));

      const error = await failure(lifecycle.run(BEGIN_READ_COMMITTED, () => Promise.resolve(1)));

      expect(error).toBeInstanceOf(CommitOutcomeUnknownError);
      expect(error).not.toBeInstanceOf(TemporarilyUnavailableError);
      expect((error as Error).cause).toBe(commitError);
      expect(client.queries).toEqual([BEGIN_READ_COMMITTED, 'COMMIT']);
      expectDiscarded(client);
    },
  );

  it('treats a COMMIT answered with the tag ROLLBACK as a failure, and discards the connection', async () => {
    const { client, lifecycle } = setup();
    client.handlers.set('COMMIT', succeed('ROLLBACK', 'I'));

    const error = await failure(lifecycle.run(BEGIN_READ_COMMITTED, () => Promise.resolve(1)));

    expect(error).toBeInstanceOf(CommitRolledBackError);
    expectDiscarded(client);
  });

  it('treats a COMMIT that leaves the transaction open as an unknown outcome', async () => {
    const { client, lifecycle } = setup();
    client.handlers.set('COMMIT', succeed('COMMIT', 'T'));

    const error = await failure(lifecycle.run(BEGIN_READ_COMMITTED, () => Promise.resolve(1)));

    expect(error).toBeInstanceOf(CommitOutcomeUnknownError);
    expectDiscarded(client);
  });

  it('does not send COMMIT when the connection failed during the work: connection lost', async () => {
    const { client, lifecycle } = setup();
    let connectionError: Error | undefined;

    const error = await failure(
      lifecycle.run(BEGIN_READ_COMMITTED, () => {
        connectionError = client.disconnect();
        return Promise.resolve(1);
      }),
    );

    expect(error).toBeInstanceOf(ConnectionLostError);
    expect((error as Error).cause).toBe(connectionError);
    expect(client.queries).toEqual([BEGIN_READ_COMMITTED]);
    expectDiscarded(client);
  });

  it('does not send COMMIT when the work ended the transaction itself', async () => {
    const { client, lifecycle } = setup();

    const error = await failure(
      lifecycle.run(BEGIN_READ_COMMITTED, () => {
        client.status = 'I';
        return Promise.resolve(1);
      }),
    );

    expect(error).toBeInstanceOf(TransactionStateError);
    expect(client.queries).toEqual([BEGIN_READ_COMMITTED]);
    expectDiscarded(client);
  });

  it('returns the result of a confirmed commit, but discards a connection that failed afterwards', async () => {
    const { client, lifecycle } = setup();
    client.handlers.set('COMMIT', (c) => {
      c.status = 'I';
      const result = Promise.resolve({ command: 'COMMIT' });
      c.disconnect();
      return result;
    });

    expect(await lifecycle.run(BEGIN_READ_COMMITTED, () => Promise.resolve('done'))).toBe('done');
    expectDiscarded(client);
  });
});

describe('TransactionLifecycle: rollback after a failed work', () => {
  it.each([
    ['an unexpected error', new Error('work failed')],
    ['an application error', new NotFoundError('user-not-found', 'User not found')],
    ['a database error', sqlError('22012')],
  ])(
    'rethrows %s unchanged after a confirmed rollback, and reuses the connection',
    async (_case, original) => {
      const { client, lifecycle } = setup();

      const error = await failure(
        lifecycle.run(BEGIN_READ_COMMITTED, () => Promise.reject(original)),
      );

      expect(error).toBe(original);
      expect(client.queries).toEqual([BEGIN_READ_COMMITTED, 'ROLLBACK']);
      expectReturnedToPool(client);
    },
  );

  it('keeps the original error as the cause when ROLLBACK fails, and logs the rollback error separately', async () => {
    const { client, lifecycle, log } = setup();
    const original = new NotFoundError('user-not-found', 'User not found');
    client.handlers.set('ROLLBACK', () => Promise.reject(sqlError('08006')));

    const error = await failure(
      lifecycle.run(BEGIN_READ_COMMITTED, () => Promise.reject(original)),
    );

    expect(error).toBeInstanceOf(RollbackFailedError);
    expect((error as Error).cause).toBe(original);
    expect(await log.waitForEntry('transaction rollback failed')).toMatchObject({
      level: 50,
      err: { code: '08006' },
    });
    expectDiscarded(client);
  });

  it.each([
    ['another command tag', succeed('COMMIT', 'I')],
    ['a transaction still open', succeed('ROLLBACK', 'T')],
    [
      'a connection error during the rollback',
      (c: FakeClient) => {
        c.status = 'I';
        c.disconnect();
        return Promise.resolve({ command: 'ROLLBACK' });
      },
    ],
  ])(
    'does not confirm a ROLLBACK with %s: RollbackFailedError with the original cause',
    async (_case, handler: Handler) => {
      const { client, lifecycle, log } = setup();
      const original = new Error('work failed');
      client.handlers.set('ROLLBACK', handler);

      const error = await failure(
        lifecycle.run(BEGIN_READ_COMMITTED, () => Promise.reject(original)),
      );

      expect(error).toBeInstanceOf(RollbackFailedError);
      expect((error as Error).cause).toBe(original);
      expect(await log.waitForEntry('transaction rollback not confirmed')).toMatchObject({
        level: 50,
      });
      expectDiscarded(client);
    },
  );

  it('sends no ROLLBACK on a failed connection: the rollback is not confirmed', async () => {
    const { client, lifecycle } = setup();
    const original = new Error('work failed');

    const error = await failure(
      lifecycle.run(BEGIN_READ_COMMITTED, () => {
        client.disconnect();
        return Promise.reject(original);
      }),
    );

    expect(error).toBeInstanceOf(RollbackFailedError);
    expect((error as Error).cause).toBe(original);
    expect(client.queries).toEqual([BEGIN_READ_COMMITTED]);
    expectDiscarded(client);
  });

  // U3-01: a ROLLBACK with no open transaction answers the tag ROLLBACK and
  // undoes nothing, so it must not count as a confirmed rollback.
  it.each([
    ['idle: the work ended the transaction itself', 'I' as const],
    ['unknown', null],
  ])(
    'sends no ROLLBACK when the status is %s: RollbackFailedError with the original cause',
    async (_case, status: Status) => {
      const { client, lifecycle, log } = setup();
      const original = new NotFoundError('user-not-found', 'User not found');

      const error = await failure(
        lifecycle.run(BEGIN_READ_COMMITTED, () => {
          client.status = status;
          return Promise.reject(original);
        }),
      );

      expect(error).toBeInstanceOf(RollbackFailedError);
      expect((error as Error).cause).toBe(original);
      expect(client.queries).toEqual([BEGIN_READ_COMMITTED]);
      expect(await log.waitForEntry('transaction rollback not confirmed')).toMatchObject({
        level: 50,
      });
      expectDiscarded(client);
    },
  );

  it('rolls back an aborted transaction (status E) and confirms it', async () => {
    const { client, lifecycle } = setup();
    const original = Object.assign(new Error('division by zero'), { code: '22012' });

    const error = await failure(
      lifecycle.run(BEGIN_READ_COMMITTED, () => {
        client.status = 'E';
        return Promise.reject(original);
      }),
    );

    expect(error).toBe(original);
    expect(client.queries).toEqual([BEGIN_READ_COMMITTED, 'ROLLBACK']);
    expectReturnedToPool(client);
  });
});

describe('TransactionLifecycle: binding', () => {
  it.each([
    ['COMMIT', () => Promise.resolve(1)],
    ['ROLLBACK', () => Promise.reject(new Error('work failed'))],
  ])('closes the binding before %s is sent', async (statement, outcome) => {
    const { client, lifecycle } = setup();
    let binding: TransactionBinding | undefined;
    let openWhenSent: boolean | undefined;
    const original = client.handlers.get(statement)!;
    client.handlers.set(statement, (c) => {
      openWhenSent = isOpen(binding!);
      return original(c);
    });

    await lifecycle
      .run(BEGIN_READ_COMMITTED, (b) => {
        binding = b;
        expect(isOpen(b)).toBe(true);
        return outcome();
      })
      .catch(() => undefined);

    expect(openWhenSent).toBe(false);
  });
});

function isOpen(binding: TransactionBinding): boolean {
  try {
    binding.transaction();
    return true;
  } catch {
    return false;
  }
}

describe('ConnectionLease', () => {
  it('listens for connection errors from the moment it is acquired, logs the first one and never throws', async () => {
    const { client, pool, log } = setup();

    const lease = await ConnectionLease.acquire(pool, log.logger);
    expect(client.listenerCount('error')).toBe(1);
    // Without a listener, EventEmitter would throw this error: in pg, the process crashes.
    const error = client.disconnect();
    client.emit('error', new Error('Connection terminated unexpectedly'));

    expect(lease.broken).toBe(true);
    expect(lease.failure).toBe(error);
    const logged = log
      .entries()
      .filter((entry) => entry['msg'] === 'database connection failed during a transaction');
    expect(logged).toHaveLength(1);
    expect(logged[0]).toMatchObject({ level: 40, err: { code: '57P01' } });
    lease.release(true);
    expectDiscarded(client);
  });

  it('releases exactly once, removing its listener first', async () => {
    const { client, pool, log } = setup();
    const lease = await ConnectionLease.acquire(pool, log.logger);

    lease.release(true);
    lease.release(true);
    lease.release(false);

    expectReturnedToPool(client);
  });

  it.each([
    ['an unverified outcome', false, 'I'],
    ['a transaction left open', true, 'T'],
    ['an aborted transaction', true, 'E'],
  ] as const)('discards the connection after %s', async (_case, verified, status: Status) => {
    const { client, pool, log } = setup();
    const lease = await ConnectionLease.acquire(pool, log.logger);
    client.status = status;

    lease.release(verified);

    expectDiscarded(client);
  });
});
