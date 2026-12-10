import express, { type Express } from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { requireJsonMediaType } from '../../../../src/http/middlewares/require-json-media-type.js';

/*
 * AC-OR-22 on a minimal app with the global JSON parser, as in createApp: the
 * middleware either answers 415 or lets the route answer 204. Requests are
 * written byte for byte with `.set`, so supertest adds no Content-Type.
 */

function app(): Express {
  const instance = express();
  instance.use(express.json({ limit: '10kb', strict: true }));
  instance.post('/probe', requireJsonMediaType, (_req, res) => {
    res.status(204).end();
  });
  return instance;
}

describe('requireJsonMediaType (AC-OR-22, Q23)', () => {
  it.each([
    'application/json',
    'application/json; charset=utf-8',
    'Application/JSON; Charset=UTF-8',
    'APPLICATION/JSON',
    'application/json;charset=utf-8',
    ' application/json ; charset=utf-8',
    'application/json; foo=bar',
  ])('lets %j through', async (contentType) => {
    const response = await request(app())
      .post('/probe')
      .set('Content-Type', contentType)
      .send('{}');
    expect(response.status).toBe(204);
  });

  it.each([
    'text/plain',
    'application/merge-patch+json',
    'application/jsonx',
    'application/json-seq',
    'application/x-www-form-urlencoded',
    'json',
    '',
  ])('answers 415 unsupported-media-type to %j', async (contentType) => {
    const response = await request(app())
      .post('/probe')
      .set('Content-Type', contentType)
      .send('{}');
    expect(response.status).toBe(415);
    expect(response.headers['content-type']).toBe('application/problem+json; charset=utf-8');
    expect(JSON.parse(response.text)).toStrictEqual({
      type: 'about:blank',
      title: 'Unsupported Media Type',
      status: 415,
      code: 'unsupported-media-type',
    });
  });

  it('answers 415 when there is no Content-Type at all (supertest adds none without a body)', async () => {
    const response = await request(app()).post('/probe');
    expect(response.status).toBe(415);
  });

  it('lets an empty body through: "no body" is the schema\'s 400, not a 415', async () => {
    const response = await request(app()).post('/probe').set('Content-Type', 'application/json');
    expect(response.status).toBe(204);
  });
});
