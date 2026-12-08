import { Router } from 'express';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
import { createApp } from '../../../src/http/app.js';
import {
  createDatabase,
  type DatabaseConnection,
} from '../../../src/infrastructure/persistence/database.js';
import { instruments, orders, users } from '../../../src/infrastructure/persistence/schema.js';
import { truncateDataTables } from '../../support/database.js';
import { memoryLogger, type MemoryLogger } from '../../support/memory-logger.js';
import { silentLogger } from '../../support/silent-logger.js';

/*
 * Regression test for audit finding SEC-01, end to end: real queries fail in
 * PostgreSQL, Drizzle raises DrizzleQueryError (SQL and parameters in its
 * message), and the real error handler logs it. No query, parameter or row
 * data may reach the logs.
 */

const databaseUrl = inject('databaseUrl');
const EMAIL = 'jane@example.test';
const PRICE = '-123.45';
const FORBIDDEN_IN_LOGS = [EMAIL, PRICE, 'Failed query', 'params', 'insert into', 'Failing row'];

let database: DatabaseConnection;

function failingRoutes(): Router {
  const router = Router();
  router.post('/test/order-with-negative-price', async (_req, res) => {
    const [user] = await database.db
      .insert(users)
      .values({ email: 'user@example.test', accountNumber: 'A-1' })
      .returning();
    const [instrument] = await database.db
      .insert(instruments)
      .values({ ticker: 'TST', name: 'Test', type: 'ACCIONES' })
      .returning();
    await database.db.insert(orders).values({
      userId: user!.id,
      instrumentId: instrument!.id,
      size: 7,
      price: PRICE,
      type: 'LIMIT',
      side: 'BUY',
      status: 'NEW',
      datetime: new Date(),
    });
    res.status(201).end();
  });
  router.post('/test/user-with-long-account-number', async (_req, res) => {
    await database.db.insert(users).values({ email: EMAIL, accountNumber: 'X'.repeat(30) });
    res.status(201).end();
  });
  return router;
}

function expectNoQueryData(log: MemoryLogger): void {
  for (const value of FORBIDDEN_IN_LOGS) {
    expect(log.output()).not.toContain(value);
  }
}

describe('database errors in the logs (audit SEC-01)', () => {
  beforeAll(() => {
    database = createDatabase({ url: databaseUrl, poolMax: 2, logger: silentLogger() });
  });

  beforeEach(async () => {
    await truncateDataTables(databaseUrl);
  });

  afterAll(async () => {
    await database.close();
  });

  it('logs a check violation with its SQLSTATE and constraint, without query data', async () => {
    const log = memoryLogger();
    const app = createApp({ logger: log.logger, routers: [failingRoutes()] });

    const response = await request(app).post('/test/order-with-negative-price');

    expect(response.status).toBe(500);
    expect(response.body).toMatchObject({ code: 'internal-error' });
    expect(await log.waitForEntry('unexpected error')).toMatchObject({
      err: {
        type: 'DrizzleQueryError',
        cause: { type: 'DatabaseError', code: '23514', constraint: 'orders_price_check' },
      },
    });
    expectNoQueryData(log);
  });

  it('logs a value error without the personal data of the parameters', async () => {
    const log = memoryLogger();
    const app = createApp({ logger: log.logger, routers: [failingRoutes()] });

    const response = await request(app).post('/test/user-with-long-account-number');

    expect(response.status).toBe(500);
    expect(await log.waitForEntry('unexpected error')).toMatchObject({
      err: { type: 'DrizzleQueryError', cause: { type: 'DatabaseError', code: '22001' } },
    });
    expectNoQueryData(log);
  });
});
