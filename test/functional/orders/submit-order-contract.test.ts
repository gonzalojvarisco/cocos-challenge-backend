import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
import type { Application } from '../../../src/composition-root.js';
import {
  createDatabase,
  type DatabaseConnection,
} from '../../../src/infrastructure/persistence/database.js';
import { truncateDataTables } from '../../support/database.js';
import {
  persistedCounts,
  postOrder,
  rawRequest,
  startOrderApplication,
  storedOrders,
} from '../../support/order-app.js';
import { createAccount, type Account } from '../../support/portfolio-app.js';
import { silentLogger } from '../../support/silent-logger.js';

/*
 * The HTTP contract of POST /users/{userId}/orders (spec, section 4): the
 * successful response, validation, media type, query string and precedence,
 * on the real application and PostgreSQL. Every test creates its own data.
 */

const databaseUrl = inject('databaseUrl');
const D1 = '2026-01-02';
const INTEGER = 'must be an integer between 1 and 2147483647';
const DECIMAL = 'must be a number between 0.01 and 99999999.99 with at most 2 decimals';
const KEY_MESSAGE =
  'must be one value of 1 to 255 characters among A-Z, a-z, 0-9, "-", ".", "_" and "~", optionally in double quotes';
const PROBLEM_JSON = 'application/problem+json; charset=utf-8';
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

/** A user with cash 10000, 100 shares of one stock, and a latest close of 50. */
async function tradingAccount(): Promise<{ account: Account; stock: number }> {
  const account = await createAccount(fixtures.db);
  const stock = await account.stock();
  await account.cashIn(10000);
  await account.buy(stock, 100, '1.00');
  await account.close(stock, D1, '50.00');
  return { account, stock };
}

const app = () => application.app;

function validationProblem(errors: readonly { path: string; message: string }[]) {
  return {
    type: 'about:blank',
    title: 'Bad Request',
    status: 400,
    code: 'validation-failed',
    errors,
  };
}

describe('successful response (AC-OR-13, AC-OR-12)', () => {
  it('201 JSON with exactly the fields of the contract, equal to the stored order', async () => {
    const account = await createAccount(fixtures.db);
    const stock = await account.stock();
    await account.cashIn(1000);
    await account.close(stock, D1, '300.00');
    const before = Date.now();

    const response = await postOrder(app(), account.userId, {
      instrumentId: stock,
      side: 'BUY',
      type: 'MARKET',
      amount: 1000,
    });

    const after = Date.now();
    expect(response.status).toBe(201);
    expect(response.headers['content-type']).toBe('application/json; charset=utf-8');
    expect(response.headers['location']).toBeUndefined();
    const stored = (await storedOrders(fixtures.db, account.userId)).find((o) => o.side === 'BUY');
    if (stored === undefined) throw new Error('order not stored');
    expect(response.body).toStrictEqual({
      id: stored.id,
      userId: account.userId,
      instrumentId: stock,
      side: 'BUY',
      type: 'MARKET',
      status: 'FILLED',
      quantity: 3,
      price: 300,
      datetime: stored.datetime.toISOString(),
    });
    expect(stored).toMatchObject({ size: 3, price: '300.00', status: 'FILLED', type: 'MARKET' });
    // AC-OR-12: the server time at creation, in UTC.
    const { datetime } = response.body as { datetime: string };
    expect(datetime).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(Date.parse(datetime)).toBeGreaterThanOrEqual(before);
    expect(Date.parse(datetime)).toBeLessThanOrEqual(after);
  });

  it.each([
    ['BUY', 'MARKET', { quantity: 2 }, 'FILLED', 2, 50],
    ['BUY', 'MARKET', { amount: 120 }, 'FILLED', 2, 50],
    ['BUY', 'LIMIT', { quantity: 2, price: 40 }, 'NEW', 2, 40],
    ['BUY', 'LIMIT', { amount: 120, price: 40 }, 'NEW', 3, 40],
    ['SELL', 'MARKET', { quantity: 2 }, 'FILLED', 2, 50],
    ['SELL', 'MARKET', { amount: 120 }, 'FILLED', 2, 50],
    ['SELL', 'LIMIT', { quantity: 2, price: 60.5 }, 'NEW', 2, 60.5],
    ['SELL', 'LIMIT', { amount: 130, price: 60.5 }, 'NEW', 2, 60.5],
  ] as const)(
    'a %s %s order by %j is 201 %s with quantity %d at %d',
    async (side, type, fields, status, quantity, price) => {
      const { account, stock } = await tradingAccount();

      const response = await postOrder(app(), account.userId, {
        instrumentId: stock,
        side,
        type,
        ...fields,
      });

      expect(response.status).toBe(201);
      expect(response.body).toMatchObject({ side, type, status, quantity, price });
    },
  );

  it('AC-OR-14: a REJECTED order is a 201 too', async () => {
    const { account, stock } = await tradingAccount();

    const response = await postOrder(app(), account.userId, {
      instrumentId: stock,
      side: 'SELL',
      type: 'MARKET',
      quantity: 101,
    });

    expect(response.status).toBe(201);
    expect(response.body).toMatchObject({ status: 'REJECTED', quantity: 101, price: 50 });
  });
});

describe('validation (AC-OR-11, AC-OR-20, AC-OR-21, AC-OR-30)', () => {
  it('a 400 is a Problem Details with static errors, and persists nothing', async () => {
    const { account, stock } = await tradingAccount();
    const before = await persistedCounts(fixtures.db);

    const response = await postOrder(app(), account.userId, {
      instrumentId: stock,
      side: 'buy',
      type: 'MARKET',
      quantity: 0,
      secret: 'do-not-echo',
    });

    expect(response.status).toBe(400);
    expect(response.headers['content-type']).toBe(PROBLEM_JSON);
    expect(JSON.parse(response.text)).toStrictEqual(
      validationProblem([
        { path: 'side', message: 'must be BUY or SELL' },
        { path: 'quantity', message: INTEGER },
        { path: 'body', message: 'must not contain unknown fields' },
      ]),
    );
    expect(response.text).not.toContain('do-not-echo');
    expect(response.text).not.toContain('secret');
    expect(await persistedCounts(fixtures.db)).toEqual(before);
  });

  it.each(['0', '01', 'abc', '2147483648', '-1'])('refuses the userId %s', async (userId) => {
    const response = await postOrder(app(), userId, {
      instrumentId: 1,
      side: 'BUY',
      type: 'MARKET',
      quantity: 1,
    });

    expect(response.status).toBe(400);
    expect(JSON.parse(response.text)).toStrictEqual(
      validationProblem([{ path: 'userId', message: INTEGER }]),
    );
  });

  it.each([
    ['missing', null],
    ['empty', ''],
    ['256 characters long', 'a'.repeat(256)],
    ['with a space', 'a b'],
    ['with a comma', 'a,b'],
    ['quoted twice', '""abc""'],
  ])('AC-OR-30: an Idempotency-Key that is %s is 400 on Idempotency-Key', async (_, key) => {
    const { account, stock } = await tradingAccount();

    const response = await postOrder(
      app(),
      account.userId,
      { instrumentId: stock, side: 'BUY', type: 'MARKET', quantity: 1 },
      key,
    );

    expect(response.status).toBe(400);
    expect(JSON.parse(response.text)).toStrictEqual(
      validationProblem([{ path: 'Idempotency-Key', message: KEY_MESSAGE }]),
    );
    expect((await persistedCounts(fixtures.db)).submissions).toBe(0);
  });

  it('AC-OR-30: a repeated header line is 400, even with equal values', async () => {
    const { account, stock } = await tradingAccount();
    const body = JSON.stringify({ instrumentId: stock, side: 'BUY', type: 'MARKET', quantity: 1 });

    for (const lines of [
      ['Idempotency-Key: abc', 'Idempotency-Key: abc'],
      ['Idempotency-Key: abc', 'Idempotency-Key: def'],
    ]) {
      const response = await rawRequest(
        app(),
        `POST /users/${account.userId}/orders HTTP/1.1`,
        ['Content-Type: application/json', ...lines],
        body,
      );
      expect(response.status).toBe(400);
      expect(response.body).toStrictEqual(
        validationProblem([{ path: 'Idempotency-Key', message: KEY_MESSAGE }]),
      );
    }
    expect((await persistedCounts(fixtures.db)).submissions).toBe(0);
  });

  it('accepts a 255-character key, bare or in quotes', async () => {
    const { account, stock } = await tradingAccount();
    const body = { instrumentId: stock, side: 'BUY', type: 'LIMIT', quantity: 1, price: 1 };

    expect((await postOrder(app(), account.userId, body, 'a'.repeat(255))).status).toBe(201);
    expect((await postOrder(app(), account.userId, body, `"${'b'.repeat(255)}"`)).status).toBe(201);
  });

  it.each([
    ['an array', '[]', [{ path: 'body', message: 'must be a JSON object' }]],
    [
      'empty',
      '{}',
      [
        { path: 'instrumentId', message: 'is required' },
        { path: 'side', message: 'is required' },
        { path: 'type', message: 'is required' },
        { path: 'body', message: 'must contain exactly one of quantity and amount' },
      ],
    ],
    [
      'with a null field',
      '{"instrumentId":1,"side":"BUY","type":"MARKET","quantity":null}',
      [{ path: 'quantity', message: INTEGER }],
    ],
    [
      'with both quantity and amount',
      '{"instrumentId":1,"side":"BUY","type":"MARKET","quantity":1,"amount":1}',
      [{ path: 'body', message: 'must contain exactly one of quantity and amount' }],
    ],
    [
      'LIMIT without a price',
      '{"instrumentId":1,"side":"BUY","type":"LIMIT","quantity":1}',
      [{ path: 'price', message: 'is required for LIMIT orders' }],
    ],
    [
      'MARKET with a price',
      '{"instrumentId":1,"side":"BUY","type":"MARKET","quantity":1,"price":1}',
      [{ path: 'price', message: 'must be absent for MARKET orders' }],
    ],
    [
      'with a price of 3 decimals',
      '{"instrumentId":1,"side":"BUY","type":"LIMIT","quantity":1,"price":99999999.995}',
      [{ path: 'price', message: DECIMAL }],
    ],
    [
      'with a price read as 100000000',
      '{"instrumentId":1,"side":"BUY","type":"LIMIT","quantity":1,"price":99999999.999999999}',
      [{ path: 'price', message: DECIMAL }],
    ],
    [
      'with a price of -0',
      '{"instrumentId":1,"side":"BUY","type":"LIMIT","quantity":1,"price":-0}',
      [{ path: 'price', message: DECIMAL }],
    ],
    [
      'with a price as a string',
      '{"instrumentId":1,"side":"BUY","type":"LIMIT","quantity":1,"price":"12.30"}',
      [{ path: 'price', message: DECIMAL }],
    ],
    [
      'with a quantity above the maximum',
      '{"instrumentId":1,"side":"BUY","type":"MARKET","quantity":2147483648}',
      [{ path: 'quantity', message: INTEGER }],
    ],
    [
      'with an amount too large for a double',
      '{"instrumentId":1,"side":"BUY","type":"MARKET","amount":1e400}',
      [{ path: 'amount', message: DECIMAL }],
    ],
  ])('a body %s is 400 with exactly its errors', async (_, text, errors) => {
    const account = await createAccount(fixtures.db);

    const response = await postOrder(app(), account.userId, text);

    expect(response.status).toBe(400);
    expect(JSON.parse(response.text)).toStrictEqual(validationProblem(errors));
    expect(({} as Record<string, unknown>)['x']).toBeUndefined();
    expect((await persistedCounts(fixtures.db)).submissions).toBe(0);
  });

  it.each(['__proto__', 'constructor'])(
    'VAL-01: %s alone, in an otherwise valid body, is 400 on body only',
    async (name) => {
      const { account, stock } = await tradingAccount();
      const valid = `{"instrumentId":${stock},"side":"BUY","type":"MARKET","quantity":1`;
      const prototypeKeys = Object.getOwnPropertyNames(Object.prototype);
      const before = await persistedCounts(fixtures.db);

      const refused = await postOrder(
        app(),
        account.userId,
        `${valid},"${name}":{"polluted":true}}`,
      );

      expect(refused.status).toBe(400);
      expect(JSON.parse(refused.text)).toStrictEqual(
        validationProblem([{ path: 'body', message: 'must not contain unknown fields' }]),
      );
      expect(await persistedCounts(fixtures.db)).toEqual(before);
      expect(Object.getOwnPropertyNames(Object.prototype)).toEqual(prototypeKeys);
      expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
      // Control: the same body without the property, under the same key, is accepted.
      expect((await postOrder(app(), account.userId, `${valid}}`)).status).toBe(201);
    },
  );

  it('no body at all is 400 on body; an empty body (Content-Length: 0) is read as {}', async () => {
    const account = await createAccount(fixtures.db);
    const lines = ['Content-Type: application/json', 'Idempotency-Key: abc'];
    const path = `POST /users/${account.userId}/orders HTTP/1.1`;

    const none = await rawRequest(app(), path, lines);
    const empty = await rawRequest(app(), path, lines, '');

    expect(none.status).toBe(400);
    expect(none.body).toStrictEqual(validationProblem([{ path: 'body', message: 'is required' }]));
    expect(empty.status).toBe(400);
    expect((empty.body as { errors: unknown[] }).errors).toHaveLength(4);
  });

  it('AC-OR-20: the boundaries are accepted, also in exponent form', async () => {
    const { account, stock } = await tradingAccount();
    const cases = [
      `{"instrumentId":${stock},"side":"BUY","type":"LIMIT","quantity":2147483647,"price":99999999.99}`,
      `{"instrumentId":${stock},"side":"BUY","type":"LIMIT","quantity":1,"price":0.01}`,
      `{"instrumentId":${stock},"side":"BUY","type":"LIMIT","quantity":1,"price":1E-2}`,
      `{"instrumentId":${stock},"side":"BUY","type":"LIMIT","amount":99999999.99,"price":99999999.99}`,
    ];

    for (const [index, text] of cases.entries()) {
      const response = await postOrder(app(), account.userId, text, `k${index}`);
      expect(response.status, text).toBe(201);
    }
    expect((await postOrder(app(), account.userId, cases[2] ?? '', 'k1')).body).toMatchObject({
      price: 0.01,
    });
  });
});

describe('media type (AC-OR-22)', () => {
  const body = (stock: number) =>
    JSON.stringify({ instrumentId: stock, side: 'BUY', type: 'LIMIT', quantity: 1, price: 1 });

  it.each(['text/plain', 'application/merge-patch+json'])(
    '%s is 415 unsupported-media-type',
    async (contentType) => {
      const { account, stock } = await tradingAccount();

      const response = await rawRequest(
        app(),
        `POST /users/${account.userId}/orders HTTP/1.1`,
        [`Content-Type: ${contentType}`, 'Idempotency-Key: abc'],
        body(stock),
      );

      expect(response.status).toBe(415);
      expect(response.body).toStrictEqual({
        type: 'about:blank',
        title: 'Unsupported Media Type',
        status: 415,
        code: 'unsupported-media-type',
      });
      expect((await persistedCounts(fixtures.db)).submissions).toBe(0);
    },
  );

  it('an absent Content-Type is 415 unsupported-media-type', async () => {
    const { account, stock } = await tradingAccount();

    const response = await rawRequest(
      app(),
      `POST /users/${account.userId}/orders HTTP/1.1`,
      ['Idempotency-Key: abc'],
      body(stock),
    );

    expect(response.status).toBe(415);
    expect(response.body).toMatchObject({ code: 'unsupported-media-type' });
    expect((await persistedCounts(fixtures.db)).submissions).toBe(0);
  });

  it.each([
    'application/json',
    'Application/JSON; Charset=UTF-8',
    'application/json; charset=utf-8',
  ])('%s is accepted', async (contentType) => {
    const { account, stock } = await tradingAccount();

    const response = await rawRequest(
      app(),
      `POST /users/${account.userId}/orders HTTP/1.1`,
      [`Content-Type: ${contentType}`, 'Idempotency-Key: abc'],
      body(stock),
    );

    expect(response.status).toBe(201);
  });
});

describe('query string (AC-OR-23)', () => {
  it('unknown query parameters are ignored, including ones named like fields', async () => {
    const { account, stock } = await tradingAccount();

    const response = await postOrder(
      app(),
      account.userId,
      { instrumentId: stock, side: 'BUY', type: 'MARKET', quantity: 1 },
      'abc',
      '?userId=999&quantity=5&debug=1',
    );

    expect(response.status).toBe(201);
    expect(response.body).toMatchObject({ userId: account.userId, quantity: 1 });
  });
});

describe('order of precedence (spec, section 4; AC-OR-24)', () => {
  it('step 1: malformed JSON wins over an invalid userId', async () => {
    const response = await postOrder(app(), 'abc', '{"instrumentId":');

    expect(response.status).toBe(400);
    expect(JSON.parse(response.text)).toMatchObject({ code: 'malformed-json' });
  });

  it.each(['null', '"text"', '1', ' '])(
    'step 1: a top-level %j is malformed-json',
    async (text) => {
      expect(JSON.parse((await postOrder(app(), 1, text)).text)).toMatchObject({
        status: 400,
        code: 'malformed-json',
      });
    },
  );

  it('step 1: a body over 10 KB is 413, and charset=latin1 is 415 unsupported-encoding', async () => {
    const big = await postOrder(app(), 1, JSON.stringify({ padding: 'a'.repeat(11 * 1024) }));
    const latin1 = await rawRequest(
      app(),
      'POST /users/1/orders HTTP/1.1',
      ['Content-Type: application/json; charset=latin1', 'Idempotency-Key: abc'],
      '{}',
    );

    expect(big.status).toBe(413);
    expect(JSON.parse(big.text)).toMatchObject({ code: 'payload-too-large' });
    expect(latin1.status).toBe(415);
    expect(latin1.body).toMatchObject({ code: 'unsupported-encoding' });
  });

  it('step 2: another method on the path is 404 route-not-found', async () => {
    const response = await rawRequest(app(), 'GET /users/1/orders HTTP/1.1', []);

    expect(response.status).toBe(404);
    expect(response.body).toMatchObject({ code: 'route-not-found' });
  });

  it('step 3: an absent Content-Type wins over an invalid userId and a missing key', async () => {
    const response = await rawRequest(app(), 'POST /users/abc/orders HTTP/1.1', [], '{}');

    expect(response.status).toBe(415);
    expect(response.body).toMatchObject({ code: 'unsupported-media-type' });
  });

  it('step 4: path, header and body errors appear together, in that order', async () => {
    const response = await postOrder(app(), '0', { side: 'BUY', type: 'MARKET', quantity: 1 }, '');

    expect(JSON.parse(response.text)).toStrictEqual(
      validationProblem([
        { path: 'userId', message: INTEGER },
        { path: 'Idempotency-Key', message: KEY_MESSAGE },
        { path: 'instrumentId', message: 'is required' },
      ]),
    );
  });

  it('step 4 before step 5: an invalid body for an unknown user is 400', async () => {
    const response = await postOrder(app(), 2147483647, { side: 'BUY' });

    expect(response.status).toBe(400);
  });

  it('step 5: an unknown user is 404 user-not-found, with a static detail', async () => {
    const response = await postOrder(app(), 2147483647, {
      instrumentId: 1,
      side: 'BUY',
      type: 'MARKET',
      quantity: 1,
    });

    expect(response.status).toBe(404);
    expect(JSON.parse(response.text)).toStrictEqual({
      type: 'about:blank',
      title: 'Not Found',
      status: 404,
      code: 'user-not-found',
      detail: 'User not found',
    });
  });
});

describe('functional errors (AC-OR-17, AC-OR-19, AC-OR-25)', () => {
  it.each([
    [
      'an unknown instrument',
      'unknown',
      { quantity: 1 },
      404,
      'instrument-not-found',
      'Instrument not found',
    ],
    [
      'the cash instrument',
      'cash',
      { quantity: 1 },
      422,
      'cash-instrument-not-tradable',
      'The cash instrument cannot be traded',
    ],
    [
      'a MARKET order without a price',
      'unpriced',
      { quantity: 1 },
      422,
      'price-unavailable',
      'No price is available for the instrument',
    ],
    [
      'an amount that yields 0 shares',
      'stock',
      { amount: 49.99 },
      422,
      'zero-quantity',
      'The amount yields zero shares',
    ],
  ] as const)(
    '%s (instrument %s, %j) is %d %s, with nothing persisted',
    async (_, target, fields, status, code, detail) => {
      const { account, stock } = await tradingAccount();
      const unpriced = await account.stock('NOP');
      const instrumentId = { unknown: 2147483647, cash: account.cashId, unpriced, stock }[target];
      const before = await persistedCounts(fixtures.db);

      const response = await postOrder(app(), account.userId, {
        instrumentId,
        side: 'BUY',
        type: 'MARKET',
        ...fields,
      });

      expect(response.status).toBe(status);
      expect(JSON.parse(response.text)).toStrictEqual({
        type: 'about:blank',
        title: status === 404 ? 'Not Found' : 'Unprocessable Entity',
        status,
        code,
        detail,
      });
      expect(await persistedCounts(fixtures.db)).toEqual(before);
    },
  );

  it('an amount that yields more than 2147483647 shares is 422 quantity-out-of-range', async () => {
    const { account, stock } = await tradingAccount();

    const response = await postOrder(app(), account.userId, {
      instrumentId: stock,
      side: 'BUY',
      type: 'LIMIT',
      amount: 21474836.48,
      price: 0.01,
    });

    expect(response.status).toBe(422);
    expect(JSON.parse(response.text)).toMatchObject({ code: 'quantity-out-of-range' });
  });
});
