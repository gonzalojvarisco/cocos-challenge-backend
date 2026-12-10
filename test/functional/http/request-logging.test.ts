import { once } from 'node:events';
import { connect, type AddressInfo } from 'node:net';
import { DrizzleQueryError } from 'drizzle-orm/errors';
import { Router, type Express } from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { TemporarilyUnavailableError } from '../../../src/application/errors/application-errors.js';
import { createApp } from '../../../src/http/app.js';
import { parseRequest } from '../../../src/http/validation.js';
import { memoryLogger, type MemoryLogger } from '../../support/memory-logger.js';
import { Gate } from '../../support/order-sync.js';
import { deferred } from '../../support/promises.js';

/*
 * Logging policy of ADR 0008, verified on the real application logger (audit
 * findings TEST-01 and SEC-01): one access line per request with the route
 * pattern, and never URLs, query strings, bodies, financial or personal data.
 */

const EMAIL = 'jane@example.test';
const PRICE = '777.77';
const USER_ID = '987654';

function testRouter(): Router {
  const router = Router();
  router.get('/users/:userId/portfolio', (_req, res) => {
    res.status(200).json({ ok: true });
  });
  router.post('/orders', (req, res) => {
    const body = parseRequest(z.object({ price: z.number(), email: z.string() }), req.body);
    res.status(201).json(body);
  });
  router.get('/test/unexpected', () => {
    throw new Error(`price ${PRICE} for ${EMAIL}`);
  });
  router.get('/test/unavailable', () => {
    throw new TemporarilyUnavailableError('test-unavailable', 'Temporarily unavailable', {
      cause: new DrizzleQueryError('select $1, $2', [EMAIL, PRICE], new Error('lock timeout')),
    });
  });
  router.get('/test/items/:itemId', (_req, res) => {
    res.status(200).end();
  });
  return router;
}

function setup(): { log: MemoryLogger; app: ReturnType<typeof createApp> } {
  const log = memoryLogger();
  return { log, app: createApp({ logger: log.logger, routers: [testRouter()] }) };
}

function expectNothingSensitive(log: MemoryLogger): void {
  const output = log.output();
  for (const value of [EMAIL, PRICE, USER_ID, 'Failed query', 'select $1']) {
    expect(output).not.toContain(value);
  }
}

describe('access log (ADR 0008)', () => {
  it('logs the route pattern, never the concrete URL or the query string', async () => {
    const { log, app } = setup();

    await request(app)
      .get(`/users/${USER_ID}/portfolio?email=${EMAIL}`)
      .set('X-Request-Id', 'req-1');

    const entry = await log.waitForEntry('request completed');
    expect(entry).toMatchObject({
      level: 30,
      requestId: 'req-1',
      method: 'GET',
      route: '/users/:userId/portfolio',
      status: 200,
      durationMs: expect.any(Number) as unknown,
    });
    expect(entry).not.toHaveProperty('errorCode');
    expectNothingSensitive(log);
  });

  it('never logs request or response bodies', async () => {
    const { log, app } = setup();

    const response = await request(app)
      .post('/orders')
      .send({ price: Number(PRICE), email: EMAIL });

    expect(response.status).toBe(201);
    await log.waitForEntry('request completed');
    expectNothingSensitive(log);
  });

  it('logs the error code of a failed request', async () => {
    const { log, app } = setup();

    await request(app).get('/does-not-exist');

    expect(await log.waitForEntry('request completed')).toMatchObject({
      route: '(unmatched)',
      status: 404,
      errorCode: 'route-not-found',
    });
  });
});

describe('error logs (ADR 0008, audit SEC-01)', () => {
  it('logs an unexpected error with its type and stack frames, never its message', async () => {
    const { log, app } = setup();

    const response = await request(app).get('/test/unexpected');

    expect(response.status).toBe(500);
    const entry = await log.waitForEntry('unexpected error');
    expect(entry).toMatchObject({
      level: 50,
      err: { type: 'Error', stack: expect.stringMatching(/^ {4}at /) as unknown },
    });
    expect(entry['err']).not.toHaveProperty('message');
    await log.waitForEntry('request completed');
    expectNothingSensitive(log);
  });

  it('logs a retryable failure without the query or parameters of its cause', async () => {
    const { log, app } = setup();

    const response = await request(app).get('/test/unavailable');

    expect(response.status).toBe(503);
    expect(await log.waitForEntry('request failed with a retryable error')).toMatchObject({
      level: 40,
      errorCode: 'test-unavailable',
      err: { type: 'TemporarilyUnavailableError', cause: { type: 'DrizzleQueryError' } },
    });
    expectNothingSensitive(log);
  });

  it('does not log client errors as server errors (audit ERR-01)', async () => {
    const { log, app } = setup();

    const response = await request(app).get('/test/items/%E0%A4%A');

    expect(response.status).toBe(400);
    expect(await log.waitForEntry('request completed')).toMatchObject({
      status: 400,
      errorCode: 'malformed-url',
    });
    expect(log.entries().filter((entry) => Number(entry['level']) >= 40)).toEqual([]);
  });
});

describe('aborted requests (audit ERR-02)', () => {
  /*
   * '/test/held' pauses at the gate, then responds with financial-looking
   * content. Each route resolves `closed` from its own 'close' listener,
   * registered after the access log's, so the access log has run by then.
   */
  function heldApp(log: MemoryLogger) {
    const gate = new Gate();
    const responded = deferred();
    const closed = deferred();
    const router = Router();
    router.get('/test/held', async (_req, res) => {
      res.once('close', () => {
        closed.resolve();
      });
      await gate.pass();
      res.status(200).json({ price: PRICE });
      responded.resolve();
    });
    router.get('/test/finished', (_req, res) => {
      res.once('close', () => {
        closed.resolve();
      });
      res.status(200).json({ ok: true });
    });
    return { app: createApp({ logger: log.logger, routers: [router] }), gate, responded, closed };
  }

  /** The app on an ephemeral port, for clients that close the connection themselves. */
  async function listen(app: Express): Promise<{ port: number; stop(): Promise<void> }> {
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return {
      port: (server.address() as AddressInfo).port,
      stop: () =>
        new Promise((resolve, reject) => {
          server.closeAllConnections();
          server.close((err) => {
            if (err === undefined) resolve();
            else reject(err);
          });
        }),
    };
  }

  const linesOf = (log: MemoryLogger, requestId: string) =>
    log.entries().filter((entry) => entry['requestId'] === requestId);

  it('logs a request whose connection closes before the response once, as aborted, with no status', async () => {
    const log = memoryLogger();
    const { app, gate, responded, closed } = heldApp(log);
    const server = await listen(app);
    try {
      const socket = connect(server.port, '127.0.0.1');
      await once(socket, 'connect');
      socket.write(
        `GET /test/held?email=${EMAIL} HTTP/1.1\r\nHost: localhost\r\nX-Request-Id: req-aborted\r\n\r\n`,
      );
      await gate.entered;

      socket.destroy();
      await closed.promise;
      gate.release();
      await responded.promise;
    } finally {
      gate.release();
      await server.stop();
    }

    const lines = linesOf(log, 'req-aborted');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      level: 30,
      msg: 'request aborted',
      method: 'GET',
      route: '/test/held',
      durationMs: expect.any(Number) as unknown,
    });
    expect(lines[0]).not.toHaveProperty('status');
    expect(lines[0]).not.toHaveProperty('errorCode');
    expectNothingSensitive(log);
  });

  it('logs a request aborted while its body is read, before any route, with no status', async () => {
    const log = memoryLogger();
    const { app } = heldApp(log);
    const server = await listen(app);
    try {
      const socket = connect(server.port, '127.0.0.1');
      await once(socket, 'connect');
      // Half the announced body, then the end of the connection: the JSON
      // parser fails with request.aborted, and its 400 can never be sent.
      socket.end(
        'POST /test/held HTTP/1.1\r\nHost: localhost\r\nX-Request-Id: req-cut\r\n' +
          `Content-Type: application/json\r\nContent-Length: 100\r\n\r\n{"price":${PRICE}`,
      );

      expect(await log.waitForEntry('request aborted')).toMatchObject({
        requestId: 'req-cut',
        method: 'POST',
        route: '(unmatched)',
      });
    } finally {
      await server.stop();
    }

    const lines = linesOf(log, 'req-cut');
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toHaveProperty('status');
    expect(lines[0]).not.toHaveProperty('errorCode');
    expectNothingSensitive(log);
  });

  it('logs a finished response once, as completed, although its close follows its finish', async () => {
    const log = memoryLogger();
    const { app, closed } = heldApp(log);

    const response = await request(app).get('/test/finished').set('X-Request-Id', 'req-finished');
    await closed.promise;

    expect(response.status).toBe(200);
    const lines = linesOf(log, 'req-finished');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ msg: 'request completed', status: 200 });
  });
});
