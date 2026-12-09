import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
import type { Application } from '../../../src/composition-root.js';
import {
  createDatabase,
  type DatabaseConnection,
} from '../../../src/infrastructure/persistence/database.js';
import { truncateDataTables } from '../../support/database.js';
import { startApplication } from '../../support/portfolio-app.js';
import { createInstrument } from '../../support/portfolio-fixtures.js';
import { silentLogger } from '../../support/silent-logger.js';

/*
 * The HTTP contract of GET /instruments (search spec, section 4), through the
 * real composition root and the real Express query parser (spec, section 6).
 * Query strings are written already encoded, exactly as they go on the wire.
 */

const databaseUrl = inject('databaseUrl');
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

/** `GET /instruments` with a raw query string, such as `?query=pa`. */
const search = (queryString: string): request.Test =>
  request(application.app).get(`/instruments${queryString}`);

const instrument = (ticker: string | null, name: string | null, type: string | null = 'ACCIONES') =>
  createInstrument(fixtures.db, { ticker, name, type });

const idsOf = (body: unknown): number[] =>
  (body as { instruments: { id: number }[] }).instruments.map((found) => found.id);

function expectValidationProblem(response: request.Response, message: string): void {
  expect(response.status).toBe(400);
  expect(response.headers['content-type']).toBe('application/problem+json; charset=utf-8');
  expect(response.body).toStrictEqual({
    type: 'about:blank',
    title: 'Bad Request',
    status: 400,
    code: 'validation-failed',
    errors: [{ path: 'query', message }],
  });
}

describe('successful response', () => {
  it('AC-SR-12: 200 JSON with an instruments array of exactly id, ticker, name and type', async () => {
    const id = await instrument('ABC', 'ABC S.A.');

    const response = await search('?query=abc');

    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toBe('application/json; charset=utf-8');
    expect(response.body).toStrictEqual({
      instruments: [{ id, ticker: 'ABC', name: 'ABC S.A.', type: 'ACCIONES' }],
    });
  });

  it('AC-SR-01: finds an instrument by part of its ticker, in any letter case', async () => {
    const id = await instrument('PAMP', 'Holding Uno');
    await instrument('GGAL', 'Banco Dos');

    for (const text of ['pam', 'PAM', 'aMp']) {
      expect(idsOf((await search(`?query=${text}`)).body), text).toEqual([id]);
    }
  });

  it('AC-SR-02: finds an instrument by part of its name, in any letter case', async () => {
    const id = await instrument('AAA', 'Banco Macro S.A.');
    await instrument('BBB', 'Loma Negra S.A.');

    expect(idsOf((await search('?query=MACRO')).body)).toEqual([id]);
    expect(idsOf((await search('?query=banco%20m')).body)).toEqual([id]);
    // In a query string, + is a space.
    expect(idsOf((await search('?query=Banco+Macro')).body)).toEqual([id]);
  });

  it('AC-SR-08: matches accented letters and ñ in any letter case, keeping accents', async () => {
    const compania = await instrument('CMP', 'Compañía');
    await instrument('CPN', 'Compania');

    // COMPAÑÍA, percent-encoded as UTF-8.
    expect(idsOf((await search('?query=COMPA%C3%91%C3%8DA')).body)).toEqual([compania]);
  });

  it('AC-SR-03: a query that matches only the cash instrument returns an empty list', async () => {
    await instrument('ARS', 'Pesos', 'MONEDA');

    const response = await search('?query=pesos');

    expect(response.status).toBe(200);
    expect(response.body).toStrictEqual({ instruments: [] });
  });

  it('AC-SR-05: a query without matches returns an empty list', async () => {
    await instrument('ABC', 'ABC S.A.');

    const response = await search('?query=zzz');

    expect(response.status).toBe(200);
    expect(response.body).toStrictEqual({ instruments: [] });
  });

  it('AC-SR-07: %, _ and \\ match literally', async () => {
    const percent = await instrument('PCT', '50% off');
    const underscore = await instrument('A_B', 'Underscore');
    const backslash = await instrument('BSL', 'back\\slash');
    await instrument('AXB', '50 off backslash');

    expect(idsOf((await search('?query=%25')).body)).toEqual([percent]);
    expect(idsOf((await search('?query=%5F')).body)).toEqual([underscore]);
    expect(idsOf((await search('?query=%5C')).body)).toEqual([backslash]);
  });

  it('AC-SR-09: NULL ticker and name are returned as null', async () => {
    const noTicker = await instrument(null, 'Sin Ticker');
    const noName = await instrument('NONM', null);

    expect((await search('?query=sin%20ticker')).body).toStrictEqual({
      instruments: [{ id: noTicker, ticker: null, name: 'Sin Ticker', type: 'ACCIONES' }],
    });
    expect((await search('?query=nonm')).body).toStrictEqual({
      instruments: [{ id: noName, ticker: 'NONM', name: null, type: 'ACCIONES' }],
    });
  });

  it('AC-SR-10: excludes every MONEDA instrument, and only those', async () => {
    await instrument('ARS', 'Peso uno', 'MONEDA');
    const noType = await instrument('PNT', 'Peso sin tipo', null);
    const lowercase = await instrument('PLC', 'Peso moneda', 'moneda');
    await instrument('USD', 'Peso dos', 'MONEDA');

    expect(idsOf((await search('?query=peso')).body)).toEqual([noType, lowercase]);
  });

  it('AC-SR-11: orders by id ascending and returns duplicate tickers separately', async () => {
    const first = await instrument('ZZZ', 'Zeta dup');
    const second = await instrument('DUP', 'Mid dup');
    const third = await instrument('DUP', 'Alpha dup');

    expect(idsOf((await search('?query=dup')).body)).toEqual([first, second, third]);
  });

  it('treats SQL injection attempts as text', async () => {
    const id = await instrument('SAFE', 'Safe S.A.');

    for (const text of ["' OR 1=1 --", "%' OR '1'='1", "'; DROP TABLE instruments; --"]) {
      const response = await search(`?query=${encodeURIComponent(text)}`);
      expect(response.status, text).toBe(200);
      expect(response.body, text).toStrictEqual({ instruments: [] });
    }
    expect(idsOf((await search('?query=safe')).body)).toEqual([id]);
  });

  it('AC-SR-18: ignores unknown query parameters', async () => {
    const id = await instrument('ABC', 'ABC S.A.');

    const response = await search('?query=abc&page=2&sort=name&type=MONEDA');

    expect(response.status).toBe(200);
    expect(idsOf(response.body)).toEqual([id]);
  });
});

describe('validation', () => {
  it('AC-SR-04: refuses a missing or empty query', async () => {
    expectValidationProblem(await search(''), 'is required');
    expectValidationProblem(await search('?query='), 'must not be empty');
    expectValidationProblem(await search('?query'), 'must not be empty');
  });

  it('AC-SR-13: trims surrounding whitespace, Unicode spaces included', async () => {
    const id = await instrument('PAX', 'Pa Uno');

    // NBSP + "pax" + EM SPACE.
    expect(idsOf((await search('?query=%C2%A0pax%E2%80%83')).body)).toEqual([id]);
    expectValidationProblem(await search('?query=%20%20'), 'must not be empty');
    expectValidationProblem(await search('?query=%C2%A0%E3%80%80'), 'must not be empty');
  });

  it('AC-SR-14: refuses a repeated query, and does not interpret bracket notation', async () => {
    const id = await instrument('ABC', 'ABC S.A.');

    expectValidationProblem(await search('?query=a&query=b'), 'must be a single text value');
    // `query[]` is another, unknown parameter: ignored, so `query` is missing.
    expectValidationProblem(await search('?query[]=abc'), 'is required');
    expectValidationProblem(await search('?query%5B%5D=abc'), 'is required');
    expectValidationProblem(await search('?query[x]=abc'), 'is required');
    // Parameter names are case-sensitive.
    expectValidationProblem(await search('?QUERY=abc'), 'is required');
    // Next to a valid `query`, `query[]` is ignored.
    expect(idsOf((await search('?query=abc&query[]=zzz')).body)).toEqual([id]);
  });

  it('AC-SR-15: accepts 255 code points and refuses 256, counted after trimming', async () => {
    expect((await search(`?query=${'a'.repeat(255)}`)).status).toBe(200);
    expect((await search(`?query=%20${'a'.repeat(255)}%20`)).status).toBe(200);
    expectValidationProblem(
      await search(`?query=${'a'.repeat(256)}`),
      'must have at most 255 characters',
    );
    // 255 characters outside the BMP: 510 UTF-16 units.
    const emoji = encodeURIComponent('😀');
    expect((await search(`?query=${emoji.repeat(255)}`)).status).toBe(200);
    expectValidationProblem(
      await search(`?query=${emoji.repeat(256)}`),
      'must have at most 255 characters',
    );
  });

  it('AC-SR-16: refuses a control character anywhere with 400, never 500', async () => {
    // NUL, TAB, LF at the end (never trimmed away), DEL, and NEL (C1).
    for (const queryString of [
      '?query=%00',
      '?query=a%09b',
      '?query=pa%0A',
      '?query=%7F',
      '?query=%C2%85',
    ]) {
      expectValidationProblem(await search(queryString), 'must not contain control characters');
    }
  });

  it('AC-SR-17: validation problems name query and never echo it', async () => {
    for (const queryString of [
      '?query=secret%00',
      `?query=${'secret'.repeat(60)}`,
      '?query=secret&query=secret',
    ]) {
      const response = await search(queryString);
      expect(response.status).toBe(400);
      expect(response.text).not.toContain('secret');
      expect(response.body).not.toHaveProperty('detail');
    }
  });

  it('AC-SR-20: invalid percent-encoding never causes a 500 by itself', async () => {
    await instrument('PCT', '50% off');

    for (const queryString of [
      '?query=%FF',
      '?query=%ED%A0%80',
      '?query=%E0%A4%A',
      '?query=%',
      '?query=%zz',
    ]) {
      const response = await search(queryString);
      expect(response.status, queryString).not.toBe(500);
      expect([200, 400], queryString).toContain(response.status);
    }
  });
});
