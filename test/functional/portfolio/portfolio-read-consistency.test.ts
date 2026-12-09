import type { Express } from 'express';
import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
import type {
  ReadRepositories,
  ReadTransactionRunner,
} from '../../../src/application/ports/read-transaction-runner.js';
import { GetPortfolio } from '../../../src/application/use-cases/get-portfolio.js';
import type { Application } from '../../../src/composition-root.js';
import { createApp } from '../../../src/http/app.js';
import { portfolioRouter } from '../../../src/http/routes/portfolio-routes.js';
import {
  createDatabase,
  type DatabaseConnection,
} from '../../../src/infrastructure/persistence/database.js';
import { DrizzleReadTransactionRunner } from '../../../src/infrastructure/persistence/drizzle-read-transaction-runner.js';
import { truncateDataTables, withClient } from '../../support/database.js';
import {
  createAccount,
  getPortfolio,
  startApplication,
  withinTimeout,
  type Account,
} from '../../support/portfolio-app.js';
import { silentLogger } from '../../support/silent-logger.js';

/*
 * Read consistency (spec, section 6; ADR 0005 §4), with the deterministic
 * mechanisms of the plan (section 10). No timing decides an outcome: timeouts
 * only stop a test that would otherwise hang.
 */

const databaseUrl = inject('databaseUrl');
const SAFETY_TIMEOUT_MS = 10_000;
const D1 = '2026-01-02';
const D2 = '2026-01-03';

let fixtures: DatabaseConnection;
let application: Application;

beforeAll(() => {
  fixtures = createDatabase({ url: databaseUrl, poolMax: 2, logger: silentLogger() });
  application = startApplication(databaseUrl);
});

afterAll(async () => {
  await application.close();
  await fixtures.close();
});

beforeEach(async () => {
  await truncateDataTables(databaseUrl);
});

/** Cash 1000, BUY 5 @ 100 and a price of 120: cashBalance 500, marketValue 600. */
async function accountWithPosition(): Promise<{ account: Account; stock: number }> {
  const account = await createAccount(fixtures.db);
  const stock = await account.stock();
  await account.cashIn(1000);
  await account.buy(stock, 5, '100');
  await account.close(stock, D1, '120');
  return { account, stock };
}

/** A promise with its resolver, to hold and release a step from outside. */
function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/**
 * Wraps the real runner: inside the real snapshot, once `users.exists` has
 * returned, it signals `established` and waits for `release` before the use
 * case continues. Only test code; nothing is added to production code.
 */
class GatedRunner implements ReadTransactionRunner {
  gate: { established: () => void; release: Promise<void> } | undefined;

  constructor(private readonly inner: ReadTransactionRunner) {}

  runReadOnly<T>(work: (repositories: ReadRepositories) => Promise<T>): Promise<T> {
    const gate = this.gate;
    this.gate = undefined;
    return this.inner.runReadOnly((repositories) =>
      work({
        ...repositories,
        users: {
          exists: async (userId) => {
            const exists = await repositories.users.exists(userId);
            if (gate !== undefined) {
              gate.established();
              await gate.release;
            }
            return exists;
          },
        },
      }),
    );
  }
}

describe('AC-PF-36: one snapshot per read', () => {
  let database: DatabaseConnection;
  let runner: GatedRunner;
  let app: Express;

  beforeAll(() => {
    database = createDatabase({ url: databaseUrl, poolMax: 2, logger: silentLogger() });
    runner = new GatedRunner(new DrizzleReadTransactionRunner(database.transactions));
    app = createApp({
      logger: silentLogger(),
      routers: [portfolioRouter(new GetPortfolio(runner))],
    });
  });

  afterAll(async () => {
    await database.close();
  });

  it('AC-PF-36: changes committed after the snapshot is established are not seen; the next read sees them', async () => {
    const { account, stock } = await accountWithPosition();
    const established = deferred();
    const release = deferred();
    runner.gate = { established: established.resolve, release: release.promise };

    const firstRead = getPortfolio(app, account.userId).then((response) => response);
    try {
      await withinTimeout(established.promise, SAFETY_TIMEOUT_MS, 'the read never started');
      // The snapshot exists; another transaction now commits an order and a newer price.
      await withClient(databaseUrl, async (client) => {
        await client.query('BEGIN');
        try {
          await client.query(
            `INSERT INTO orders (instrumentid, userid, size, price, type, side, status, datetime)
             VALUES ($1, $2, 500, 1, 'MARKET', 'CASH_IN', 'FILLED', now())`,
            [account.cashId, account.userId],
          );
          await client.query(
            'INSERT INTO marketdata (instrumentid, date, close) VALUES ($1, $2, 150)',
            [stock, D2],
          );
          await client.query('COMMIT');
        } catch (error) {
          await client.query('ROLLBACK');
          throw error;
        }
      });
      release.resolve();

      const first = await withinTimeout(firstRead, SAFETY_TIMEOUT_MS, 'the read never finished');
      expect(first.status).toBe(200);
      expect(first.body).toMatchObject({
        cashBalance: 500,
        positions: [{ marketValue: 600 }],
      });

      const second = await getPortfolio(app, account.userId);
      expect(second.body).toMatchObject({
        cashBalance: 1000,
        positions: [{ marketValue: 750 }],
      });
    } finally {
      // Even if an assertion failed: no request or connection is left pending.
      release.resolve();
      await firstRead.catch(() => undefined);
    }
  });
});

describe('AC-PF-37: no user lock', () => {
  it('AC-PF-37: a read completes while another transaction holds the write lock on the user row', async () => {
    const { account } = await accountWithPosition();

    await withClient(databaseUrl, async (locker: pg.Client) => {
      await locker.query('BEGIN');
      try {
        // What an operation does (ADR 0005 §1): lock the user, then write.
        await locker.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [account.userId]);
        await locker.query(
          `INSERT INTO orders (instrumentid, userid, size, price, type, side, status, datetime)
           VALUES ($1, $2, 500, 1, 'MARKET', 'CASH_IN', 'FILLED', now())`,
          [account.cashId, account.userId],
        );

        // If the read waited for the lock, it would never finish while it is held.
        const response = await withinTimeout(
          getPortfolio(application.app, account.userId),
          SAFETY_TIMEOUT_MS,
          'the read waited for the user lock',
        );

        // Ordering: the lock is still held after the read has finished.
        const lockError: unknown = await withClient(databaseUrl, (client) =>
          client.query('SELECT id FROM users WHERE id = $1 FOR UPDATE NOWAIT', [account.userId]),
        ).then(
          () => undefined,
          (error: unknown) => error,
        );
        expect(lockError).toMatchObject({ code: '55P03' });

        // The state before that transaction: the uncommitted CASH_IN is not visible.
        expect(response.status).toBe(200);
        expect(response.body).toMatchObject({
          cashBalance: 500,
          positions: [{ marketValue: 600 }],
        });
      } finally {
        await locker.query('ROLLBACK');
      }
    });
  });
});
