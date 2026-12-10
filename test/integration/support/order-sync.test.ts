import pg from 'pg';
import { afterEach, beforeEach, describe, expect, inject, it } from 'vitest';
import { truncateDataTables, withClient } from '../../support/database.js';
import {
  holdUserLock,
  observeWaitingOn,
  track,
  USER_LOCK_QUERY,
  WAIT_DEADLINE_MS,
  WaitDeadlineError,
  withApplicationName,
  type Tracked,
  type UserLockHolder,
} from '../../support/order-sync.js';

/*
 * observeWaitingOn against PostgreSQL 18 (U9-F01): when its deadline passes it
 * returns the queue it last observed, so the test can still make its financial
 * assertions; an error of the observation itself is never mistaken for that
 * deadline and propagates.
 */

const databaseUrl = inject('databaseUrl');
const APP = 'order-sync-observation';
/** Short, so the deadline cases end quickly; long enough for a few observations. */
const SHORT_DEADLINE_MS = 300;

/** A session of the application that waits for the user's lock, as a request would. */
interface Waiter {
  readonly locked: Tracked<unknown>;
  end(): Promise<void>;
}

async function waitForUserLock(userId: number): Promise<Waiter> {
  const client = new pg.Client({ connectionString: withApplicationName(databaseUrl, APP) });
  await client.connect();
  await client.query('BEGIN');
  const locked = track(
    client.query('select "id" from "users" where "users"."id" = $1 for update', [userId]),
  );
  return {
    locked,
    end: async () => {
      await locked.promise.catch(() => undefined);
      await client.end();
    },
  };
}

let userId: number;
let holder: UserLockHolder | undefined;
const waiters: Waiter[] = [];

function holderPid(): number {
  if (holder === undefined) throw new Error('no lock holder');
  return holder.pid;
}

beforeEach(async () => {
  await truncateDataTables(databaseUrl);
  const result = await withClient(databaseUrl, (client) =>
    client.query<{ id: number }>('INSERT INTO users DEFAULT VALUES RETURNING id'),
  );
  userId = result.rows[0]?.id ?? 0;
  holder = await holdUserLock(databaseUrl, userId);
});

afterEach(async () => {
  await holder?.release();
  await Promise.all(waiters.splice(0).map((waiter) => waiter.end()));
});

describe('observeWaitingOn', () => {
  it('returns as soon as the queue has the expected waiters', async () => {
    const waiter = await waitForUserLock(userId);
    waiters.push(waiter);
    const started = Date.now();
    const observed = await observeWaitingOn(databaseUrl, APP, holderPid(), 1, [waiter.locked]);
    expect(Date.now() - started).toBeLessThan(WAIT_DEADLINE_MS);
    expect(observed).toHaveLength(1);
    expect(observed[0]?.blockers).toEqual([holderPid()]);
    expect(observed[0]?.query).toMatch(USER_LOCK_QUERY);
    expect(waiter.locked.settled()).toBe(false);
  });

  it('at its deadline, returns the queue last observed instead of throwing', async () => {
    const waiter = await waitForUserLock(userId);
    waiters.push(waiter);
    const started = Date.now();
    // Two waiters expected, one ever waits: only the deadline ends the observation.
    const observed = await observeWaitingOn(
      databaseUrl,
      APP,
      holderPid(),
      2,
      [waiter.locked],
      SHORT_DEADLINE_MS,
    );
    expect(Date.now() - started).toBeGreaterThanOrEqual(SHORT_DEADLINE_MS);
    expect(observed).toHaveLength(1);
    expect(observed[0]?.blockers).toEqual([holderPid()]);
    expect(waiter.locked.settled()).toBe(false);
  });

  it('at its deadline, with nobody waiting, returns an empty queue', async () => {
    const never = track(new Promise<never>(() => undefined));
    await expect(
      observeWaitingOn(databaseUrl, APP, holderPid(), 1, [never], SHORT_DEADLINE_MS),
    ).resolves.toEqual([]);
  });

  it('an error of the observation propagates at once and is not taken for the deadline', async () => {
    const missing = new URL(databaseUrl);
    missing.pathname = '/order_sync_missing_database';
    const never = track(new Promise<never>(() => undefined));
    const started = Date.now();
    const error: unknown = await observeWaitingOn(
      missing.toString(),
      APP,
      holderPid(),
      1,
      [never],
      WAIT_DEADLINE_MS,
    ).then(
      () => undefined,
      (reason: unknown) => reason,
    );
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(WaitDeadlineError);
    expect(error).toMatchObject({ code: '3D000' });
    expect(Date.now() - started).toBeLessThan(WAIT_DEADLINE_MS);
  });
});
