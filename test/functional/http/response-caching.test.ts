import { Router } from 'express';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
import { z } from 'zod';
import {
  ConflictError,
  InvalidRequestError,
  NotFoundError,
  TemporarilyUnavailableError,
} from '../../../src/application/errors/application-errors.js';
import type { Application } from '../../../src/composition-root.js';
import { createApp } from '../../../src/http/app.js';
import { parseRequest } from '../../../src/http/validation.js';
import {
  createDatabase,
  type DatabaseConnection,
} from '../../../src/infrastructure/persistence/database.js';
import { truncateDataTables } from '../../support/database.js';
import { postCancel, postOrder, startOrderApplication } from '../../support/order-app.js';
import { createAccount, getPortfolio } from '../../support/portfolio-app.js';
import { silentLogger } from '../../support/silent-logger.js';

/*
 * Audit findings PF-02 and SO-04, extended to the cancellation responses
 * (hardening plan, unit H1): no response of the API may be stored by a cache.
 * Every response carries `Cache-Control: no-store` and no `ETag`, whatever
 * produced it: a route, the validation, the JSON parser (which runs before any
 * route), the router, the 404 handler or the error handler.
 */

function expectNotCacheable(response: request.Response): void {
  expect(response.headers['cache-control']).toBe('no-store');
  expect(response.headers).not.toHaveProperty('etag');
}

describe('every kind of response', () => {
  function testRouter(): Router {
    const router = Router();
    router.get('/test/ok', (_req, res) => {
      res.status(200).json({ ok: true });
    });
    router.post('/test/echo', (req, res) => {
      const body = parseRequest(z.object({ quantity: z.number().int().positive() }), req.body);
      res.status(201).json(body);
    });
    router.get('/test/items/:itemId', (_req, res) => {
      res.status(200).json({ ok: true });
    });
    router.get('/test/invalid', () => {
      throw new InvalidRequestError('test-invalid', 'Invalid by business rule');
    });
    router.get('/test/not-found', () => {
      throw new NotFoundError('test-not-found', 'Missing resource');
    });
    router.get('/test/conflict', () => {
      throw new ConflictError('test-conflict', 'Conflicting state');
    });
    router.get('/test/unavailable', () => {
      throw new TemporarilyUnavailableError('test-unavailable', 'Temporarily unavailable');
    });
    router.get('/test/unexpected', () => {
      throw new Error('internal detail');
    });
    router.get('/test/async-unexpected', async () => {
      await Promise.resolve();
      throw new Error('async internal detail');
    });
    return router;
  }

  const app = createApp({ logger: silentLogger(), routers: [testRouter()] });
  const echo = () => request(app).post('/test/echo').set('Content-Type', 'application/json');

  it.each([
    { label: '200 from a route', send: () => request(app).get('/test/ok'), status: 200 },
    {
      label: '201 from a route',
      send: () => echo().send('{"quantity":1}'),
      status: 201,
    },
    {
      label: '400 validation-failed',
      send: () => echo().send('{"quantity":-1}'),
      status: 400,
      code: 'validation-failed',
    },
    {
      label: '400 malformed-json, from the JSON parser',
      send: () => echo().send('{"quantity":'),
      status: 400,
      code: 'malformed-json',
    },
    {
      label: '413 payload-too-large, from the JSON parser',
      send: () => echo().send(JSON.stringify({ padding: 'x'.repeat(20_000) })),
      status: 413,
      code: 'payload-too-large',
    },
    {
      label: '415 unsupported-encoding, from the JSON parser',
      send: () =>
        request(app)
          .post('/test/echo')
          .set('Content-Type', 'application/json; charset=klingon')
          .send('{"quantity":1}'),
      status: 415,
      code: 'unsupported-encoding',
    },
    {
      label: '400 malformed-url, from the router',
      send: () => request(app).get('/test/items/%E0%A4%A'),
      status: 400,
      code: 'malformed-url',
    },
    {
      label: '404 route-not-found',
      send: () => request(app).get('/does-not-exist'),
      status: 404,
      code: 'route-not-found',
    },
    {
      label: '422 from an application error',
      send: () => request(app).get('/test/invalid'),
      status: 422,
      code: 'test-invalid',
    },
    {
      label: '404 from an application error',
      send: () => request(app).get('/test/not-found'),
      status: 404,
      code: 'test-not-found',
    },
    {
      label: '409 from an application error',
      send: () => request(app).get('/test/conflict'),
      status: 409,
      code: 'test-conflict',
    },
    {
      label: '503 from an application error',
      send: () => request(app).get('/test/unavailable'),
      status: 503,
      code: 'test-unavailable',
    },
    {
      label: '500 internal-error, thrown synchronously',
      send: () => request(app).get('/test/unexpected'),
      status: 500,
      code: 'internal-error',
    },
    {
      label: '500 internal-error, rejected asynchronously',
      send: () => request(app).get('/test/async-unexpected'),
      status: 500,
      code: 'internal-error',
    },
  ])('$label carries Cache-Control: no-store and no ETag', async ({ send, status, code }) => {
    const response = await send();

    expect(response.status).toBe(status);
    if (code !== undefined) expect(response.body).toMatchObject({ code });
    expectNotCacheable(response);
  });

  it('answers a request conditional on an entity tag with the full response, not 304', async () => {
    const response = await request(app).get('/test/ok').set('If-None-Match', 'W/"d-anything"');

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ ok: true });
    expectNotCacheable(response);
  });
});

describe('the four endpoints', () => {
  const databaseUrl = inject('databaseUrl');
  let fixtures: DatabaseConnection;
  let application: Application;

  beforeAll(() => {
    fixtures = createDatabase({ url: databaseUrl, poolMax: 2, logger: silentLogger() });
    application = startOrderApplication(databaseUrl);
  });

  afterAll(async () => {
    await application.close();
    await fixtures.close();
  });

  beforeEach(async () => {
    await truncateDataTables(databaseUrl);
  });

  it('GET /users/{userId}/portfolio: 200 and 404', async () => {
    const account = await createAccount(fixtures.db);

    const found = await getPortfolio(application.app, account.userId);
    const unknown = await getPortfolio(application.app, account.userId + 1);

    expect([found.status, unknown.status]).toEqual([200, 404]);
    expectNotCacheable(found);
    expectNotCacheable(unknown);
  });

  it('GET /instruments: 200 and 400', async () => {
    const found = await request(application.app).get('/instruments?query=pa');
    const invalid = await request(application.app).get('/instruments');

    expect([found.status, invalid.status]).toEqual([200, 400]);
    expectNotCacheable(found);
    expectNotCacheable(invalid);
  });

  it('POST /users/{userId}/orders, then its cancellation: 201, 400, 200 and 409', async () => {
    const account = await createAccount(fixtures.db);
    const stock = await account.stock();
    await account.cashIn(100);
    const body = { instrumentId: stock, side: 'BUY', type: 'LIMIT', quantity: 1, price: 1 };

    const submitted = await postOrder(application.app, account.userId, body);
    const withoutKey = await postOrder(application.app, account.userId, body, null);
    const { id } = submitted.body as { id: number };
    const cancelled = await postCancel(application.app, account.userId, id);
    const again = await postCancel(application.app, account.userId, id);

    expect([submitted.status, withoutKey.status, cancelled.status, again.status]).toEqual([
      201, 400, 200, 409,
    ]);
    for (const response of [submitted, withoutKey, cancelled, again]) {
      expectNotCacheable(response);
    }
  });
});
