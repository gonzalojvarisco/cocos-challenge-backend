import { Router } from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  ConflictError,
  InvalidRequestError,
  NotFoundError,
  TemporarilyUnavailableError,
} from '../../../src/application/errors/application-errors.js';
import { createApp } from '../../../src/http/app.js';
import { PROBLEM_CONTENT_TYPE, type ProblemDetails } from '../../../src/http/problem-details.js';
import { parseRequest } from '../../../src/http/validation.js';
import { silentLogger } from '../../support/silent-logger.js';

/**
 * Exercises the global HTTP behavior (errors, validation, request id) through a
 * router that exists only in this test. The application exposes no business
 * routes yet.
 */
function testRouter(): Router {
  const router = Router();
  router.post('/test/echo', (req, res) => {
    const body = parseRequest(z.object({ quantity: z.number().int().positive() }), req.body);
    res.status(200).json(body);
  });
  router.get('/test/items/:itemId', (req, res) => {
    res.status(200).json({ itemId: req.params.itemId });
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
    throw new TemporarilyUnavailableError('test-unavailable', 'lock timeout: internal detail');
  });
  router.get('/test/unexpected', () => {
    throw new Error('database password is hunter2');
  });
  router.get('/test/async-unexpected', async () => {
    await Promise.resolve();
    throw new Error('async internal detail');
  });
  return router;
}

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const app = createApp({ logger: silentLogger(), routers: [testRouter()] });

describe('HTTP error handling (RFC 9457)', () => {
  it('returns 404 problem details for unknown routes', async () => {
    const response = await request(app).get('/does-not-exist');

    expect(response.status).toBe(404);
    expect(response.headers['content-type']).toContain(PROBLEM_CONTENT_TYPE);
    expect(response.body).toEqual({
      type: 'about:blank',
      title: 'Not Found',
      status: 404,
      code: 'route-not-found',
    });
  });

  it('returns 400 with field errors when validation fails', async () => {
    const response = await request(app).post('/test/echo').send({ quantity: -1 });

    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({ status: 400, code: 'validation-failed' });
    const { errors } = response.body as ProblemDetails;
    expect(errors?.map((error) => error.path)).toEqual(['quantity']);
    expect(errors?.[0]?.message).toBeTypeOf('string');
  });

  it('accepts valid input', async () => {
    const response = await request(app).post('/test/echo').send({ quantity: 3 });

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ quantity: 3 });
  });

  it('returns 400 for malformed JSON', async () => {
    const response = await request(app)
      .post('/test/echo')
      .set('Content-Type', 'application/json')
      .send('{"quantity":');

    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({ code: 'malformed-json' });
  });

  it('returns 413 when the body exceeds the size limit', async () => {
    const response = await request(app)
      .post('/test/echo')
      .set('Content-Type', 'application/json')
      .send(JSON.stringify({ padding: 'x'.repeat(20_000) }));

    expect(response.status).toBe(413);
    expect(response.body).toMatchObject({ code: 'payload-too-large' });
  });

  it('returns 400 malformed-url for a route parameter that is not valid percent-encoding (audit ERR-01)', async () => {
    const response = await request(app).get('/test/items/%E0%A4%A');

    expect(response.status).toBe(400);
    expect(response.body).toEqual({
      type: 'about:blank',
      title: 'Bad Request',
      status: 400,
      code: 'malformed-url',
    });
  });

  it('returns 415 for an unsupported body charset', async () => {
    const response = await request(app)
      .post('/test/echo')
      .set('Content-Type', 'application/json; charset=latin1')
      .send('{"quantity":1}');

    expect(response.status).toBe(415);
    expect(response.body).toMatchObject({ code: 'unsupported-encoding' });
  });
  it.each([
    ['/test/invalid', 422, 'test-invalid'],
    ['/test/not-found', 404, 'test-not-found'],
    ['/test/conflict', 409, 'test-conflict'],
  ])('maps %s to %i with its code and detail', async (path, status, code) => {
    const response = await request(app).get(path);

    expect(response.status).toBe(status);
    expect(response.body).toMatchObject({ status, code });
    expect((response.body as ProblemDetails).detail).toBeTypeOf('string');
  });

  it('maps temporary failures to a retryable 503 without internal detail', async () => {
    const response = await request(app).get('/test/unavailable');

    expect(response.status).toBe(503);
    expect(response.body).toEqual({
      type: 'about:blank',
      title: 'Service Unavailable',
      status: 503,
      code: 'test-unavailable',
    });
  });

  it.each(['/test/unexpected', '/test/async-unexpected'])(
    'returns a generic 500 for unexpected errors (%s)',
    async (path) => {
      const response = await request(app).get(path);

      expect(response.status).toBe(500);
      expect(response.body).toEqual({
        type: 'about:blank',
        title: 'Internal Server Error',
        status: 500,
        code: 'internal-error',
      });
      expect(JSON.stringify(response.body)).not.toContain('detail');
    },
  );
});

describe('request id', () => {
  it('generates a request id when none is provided', async () => {
    const response = await request(app).get('/does-not-exist');

    expect(response.headers['x-request-id']).toMatch(UUID_V4);
  });

  it('propagates a valid inbound request id', async () => {
    const response = await request(app).get('/does-not-exist').set('X-Request-Id', 'abc-123');

    expect(response.headers['x-request-id']).toBe('abc-123');
  });

  it('replaces an invalid inbound request id with a new UUID (audit TEST-03)', async () => {
    const response = await request(app)
      .get('/does-not-exist')
      .set('X-Request-Id', 'bad id with spaces');

    expect(response.headers['x-request-id']).toMatch(UUID_V4);
  });

  it('does not expose the framework', async () => {
    const response = await request(app).get('/does-not-exist');

    expect(response.headers['x-powered-by']).toBeUndefined();
  });
});
