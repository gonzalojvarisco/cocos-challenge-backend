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
import type { Response } from 'supertest';
import type { Application } from '../../../src/composition-root.js';
import {
  createDatabase,
  type DatabaseConnection,
} from '../../../src/infrastructure/persistence/database.js';
import { truncateDataTables, withClient } from '../../support/database.js';
import { memoryLogger, type MemoryLogger } from '../../support/memory-logger.js';
import { createAccount, getPortfolio, startApplication } from '../../support/portfolio-app.js';
import { settlementWithin } from '../../support/promises.js';
import { silentLogger } from '../../support/silent-logger.js';

/*
 * The portfolio under pool exhaustion (PERS-02; order-submission plan, T2 and
 * T4): a read that cannot get a connection within DB_CONNECTION_TIMEOUT_MS is
 * a 503, instead of waiting indefinitely. The application's backends are
 * identified by their application_name.
 */

const databaseUrl = inject('databaseUrl');
const APPLICATION_NAME = 'portfolio_availability_test';
let fixtures: DatabaseConnection;
let log: MemoryLogger;
let application: Application;

beforeAll(() => {
  fixtures = createDatabase({ url: databaseUrl, poolMax: 2, logger: silentLogger() });
});

afterAll(async () => {
  await fixtures.close();
});

beforeEach(async () => {
  await truncateDataTables(databaseUrl);
  const url = new URL(databaseUrl);
  url.searchParams.set('application_name', APPLICATION_NAME);
  log = memoryLogger();
  application = startApplication(url.toString(), log.logger, {
    DB_POOL_MAX: '1',
    DB_CONNECTION_TIMEOUT_MS: '300',
  });
});

afterEach(async () => {
  await application.close();
});

/** Waits until one backend of the application is waiting for a lock. */
async function waitUntilApplicationWaitsOnLock(): Promise<void> {
  await vi.waitFor(
    async () => {
      const result = await withClient(databaseUrl, (client) =>
        client.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM pg_stat_activity
           WHERE application_name = $1 AND wait_event_type = 'Lock'`,
          [APPLICATION_NAME],
        ),
      );
      if (result.rows[0]?.n !== 1) throw new Error('the read is not waiting yet');
    },
    { timeout: 5000, interval: 25 },
  );
}

describe('portfolio under pool exhaustion (PERS-02)', () => {
  it('answers 503 temporarily-unavailable while the only connection is held, then recovers', async () => {
    const account = await createAccount(fixtures.db);
    await account.cashIn(1000);
    let first: Promise<Response> | undefined;

    const second = await withClient(databaseUrl, async (locker) => {
      await locker.query('BEGIN');
      let attempted: Promise<Response> | undefined;
      try {
        // The first read holds the pool's only connection, waiting on this lock.
        await locker.query('LOCK TABLE users IN ACCESS EXCLUSIVE MODE');
        first = getPortfolio(application.app, account.userId).then((response) => response);
        await waitUntilApplicationWaitsOnLock();
        attempted = getPortfolio(application.app, account.userId).then((response) => response);
        // Ten times DB_CONNECTION_TIMEOUT_MS: without that timeout the read would still wait.
        return await settlementWithin(attempted, 3000);
      } finally {
        // Releasing the lock lets the first read finish and a still queued one run.
        await locker.query('ROLLBACK');
        await Promise.allSettled([first, attempted]);
      }
    });

    expect(second.status).toBe('fulfilled');
    const response = second.status === 'fulfilled' ? second.value : undefined;
    expect(response?.status).toBe(503);
    expect(response?.headers['content-type']).toContain('application/problem+json');
    expect(response?.body).toMatchObject({ status: 503, code: 'temporarily-unavailable' });
    expect(response?.body).not.toHaveProperty('detail');
    expect(await log.waitForEntry('request failed with a retryable error')).toMatchObject({
      level: 40,
      errorCode: 'temporarily-unavailable',
      err: { type: 'TemporarilyUnavailableError', cause: { type: 'Error' } },
    });
    expect((await first)?.status).toBe(200);

    const third = await getPortfolio(application.app, account.userId);
    expect(third.status).toBe(200);
  });
});
