import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
import type { Application } from '../../../src/composition-root.js';
import {
  createDatabase,
  type DatabaseConnection,
} from '../../../src/infrastructure/persistence/database.js';
import { truncateDataTables } from '../../support/database.js';
import { memoryLogger, type MemoryLogger } from '../../support/memory-logger.js';
import { startApplication } from '../../support/portfolio-app.js';
import { createInstrument } from '../../support/portfolio-fixtures.js';
import { silentLogger } from '../../support/silent-logger.js';

/*
 * The logging policy of ADR 0008 for the search, on the real application
 * logger (serializers and hooks included) and the real composition root. The
 * search text is a SQL parameter, so a failed query must not leak it either.
 */

const databaseUrl = inject('databaseUrl');
const SECRET = 'Zq7SearchSecret';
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
  log = memoryLogger();
  application = startApplication(databaseUrl, log.logger);
});

afterEach(async () => {
  await application.close();
});

function expectNotLogged(values: readonly string[]): void {
  const output = log.output();
  for (const value of values) {
    expect(output).not.toContain(value);
  }
}

describe('search logs (ADR 0008)', () => {
  it('AC-SR-18: the request line holds the route pattern only, never the query string', async () => {
    await createInstrument(fixtures.db, { ticker: 'ZQ7', name: SECRET, type: 'ACCIONES' });

    const response = await request(application.app).get(
      `/instruments?query=${SECRET}&token=tk-0193&email=jane@example.test`,
    );

    expect(response.status).toBe(200);
    const entry = await log.waitForEntry('request completed');
    expect(entry).toMatchObject({ level: 30, method: 'GET', route: '/instruments', status: 200 });
    // Only the access-line fields and pino's own (level, time, pid, hostname).
    expect(Object.keys(entry).sort()).toEqual(
      [
        'durationMs',
        'hostname',
        'level',
        'method',
        'msg',
        'pid',
        'requestId',
        'route',
        'status',
        'time',
      ].sort(),
    );
    expectNotLogged([SECRET, 'tk-0193', 'jane@example.test', 'query=', '?']);
  });

  it('logs the error code of a refused query, never the query', async () => {
    const response = await request(application.app).get(`/instruments?query=${SECRET}%00`);

    expect(response.status).toBe(400);
    expect(await log.waitForEntry('request completed')).toMatchObject({
      route: '/instruments',
      status: 400,
      errorCode: 'validation-failed',
    });
    expectNotLogged([SECRET]);
    expect(log.entries().filter((entry) => Number(entry['level']) >= 40)).toEqual([]);
  });

  it('AC-SR-19: a persistence failure is a generic 500, logged without the SQL or its parameters', async () => {
    // The pool is ended before the request, so the query itself fails.
    await application.close();
    const closed = application;
    application = startApplication(databaseUrl, silentLogger());

    const response = await request(closed.app).get(`/instruments?query=${SECRET}`);

    expect(response.status).toBe(500);
    expect(response.headers['content-type']).toBe('application/problem+json; charset=utf-8');
    expect(response.body).toStrictEqual({
      type: 'about:blank',
      title: 'Internal Server Error',
      status: 500,
      code: 'internal-error',
    });
    expect(response.text).not.toContain(SECRET);

    const entry = await log.waitForEntry('unexpected error');
    expect(entry).toMatchObject({
      level: 50,
      err: { stack: expect.stringMatching(/^ {4}at /) as unknown },
    });
    expect(entry['err']).not.toHaveProperty('message');
    expect(await log.waitForEntry('request completed')).toMatchObject({
      route: '/instruments',
      status: 500,
      errorCode: 'internal-error',
    });
    expectNotLogged([SECRET, 'Failed query', 'params', 'ILIKE', 'pg_c_utf8', 'select']);
  });
});
