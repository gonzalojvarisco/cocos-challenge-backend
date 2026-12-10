import { connect, type AddressInfo } from 'node:net';
import type { Express } from 'express';
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
import type { Application } from '../../../src/composition-root.js';
import {
  createDatabase,
  type DatabaseConnection,
} from '../../../src/infrastructure/persistence/database.js';
import { truncateDataTables } from '../../support/database.js';
import { memoryLogger } from '../../support/memory-logger.js';
import {
  postCancel,
  rawRequest,
  startOrderApplication,
  storedOrders,
} from '../../support/order-app.js';
import { createAccount, type Account } from '../../support/portfolio-app.js';
import { createOrder } from '../../support/portfolio-fixtures.js';
import { silentLogger } from '../../support/silent-logger.js';

/*
 * The HTTP contract of POST /users/{userId}/orders/{orderId}/cancel
 * (cancel-order spec, section 4; plan, P1, P6 and P7): the response, the
 * refusals, the absence of a body judged from the framing headers, the order
 * of precedence and the logs, on the real application and PostgreSQL. Every
 * test creates its own data.
 */

const databaseUrl = inject('databaseUrl');
const DATETIME = new Date('2026-03-04T05:06:07.123Z');
const INTEGER = 'must be an integer between 1 and 2147483647';
const NO_BODY = 'must be absent: this request takes no body';
const UNKNOWN_ID = 2147483647;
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

const app = () => application.app;

type Status = 'NEW' | 'FILLED' | 'REJECTED' | 'CANCELLED';

/** A user with cash and one stock. */
async function trader(): Promise<{ account: Account; stock: number }> {
  const account = await createAccount(fixtures.db);
  const stock = await account.stock();
  await account.cashIn(10000);
  return { account, stock };
}

/** A LIMIT BUY of 10 at 90.50 by default; returns its id. */
function order(
  owner: { account: Account; stock: number },
  values: {
    status?: Status;
    side?: 'BUY' | 'SELL' | 'CASH_IN' | 'CASH_OUT';
    type?: 'MARKET' | 'LIMIT';
  } = {},
): Promise<number> {
  return createOrder(fixtures.db, {
    userId: owner.account.userId,
    instrumentId: owner.stock,
    side: 'BUY',
    type: 'LIMIT',
    status: 'NEW',
    size: 10,
    price: '90.50',
    datetime: DATETIME,
    ...values,
  });
}

async function storedOrder(userId: number, id: number) {
  return (await storedOrders(fixtures.db, userId)).find((row) => row.id === id);
}

function problem(status: number, code: string, detail?: string) {
  const title = { 404: 'Not Found', 409: 'Conflict' }[status as 404 | 409];
  return detail === undefined
    ? { type: 'about:blank', title, status, code }
    : { type: 'about:blank', title, status, code, detail };
}

function validationProblem(errors: readonly { path: string; message: string }[]) {
  return {
    type: 'about:blank',
    title: 'Bad Request',
    status: 400,
    code: 'validation-failed',
    errors,
  };
}

const ORDER_NOT_FOUND = problem(404, 'order-not-found', 'Order not found');
const ALREADY_CANCELLED = problem(409, 'order-already-cancelled', 'The order is already cancelled');
const NOT_CANCELLABLE = problem(409, 'order-not-cancellable', 'Only NEW orders can be cancelled');
const BODY_REFUSED = validationProblem([{ path: 'body', message: NO_BODY }]);

/** Sends raw requests on one keep-alive connection and returns the status of each response. */
async function pipelined(application: Express, requests: readonly string[]): Promise<number[]> {
  const server = application.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  try {
    const { port } = server.address() as AddressInfo;
    const text = await new Promise<string>((resolve, reject) => {
      const socket = connect(port, '127.0.0.1');
      const chunks: Buffer[] = [];
      socket.on('data', (chunk: Buffer) => chunks.push(chunk));
      socket.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      socket.on('error', reject);
      socket.write(requests.join(''));
    });
    // A response may follow the previous body on the same line: no line anchor.
    return [...text.matchAll(/HTTP\/1\.1 (\d{3}) /g)].map((match) => Number(match[1]));
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe('successful response (AC-CN-07)', () => {
  it('200 JSON with the contract; only the status changes, datetime included', async () => {
    const owner = await trader();
    const id = await order(owner);
    const before = await storedOrder(owner.account.userId, id);

    const response = await postCancel(app(), owner.account.userId, id);

    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toBe('application/json; charset=utf-8');
    expect(response.headers['location']).toBeUndefined();
    expect(response.body).toStrictEqual({
      id,
      userId: owner.account.userId,
      instrumentId: owner.stock,
      side: 'BUY',
      type: 'LIMIT',
      status: 'CANCELLED',
      quantity: 10,
      price: 90.5,
      datetime: DATETIME.toISOString(),
    });
    expect(await storedOrder(owner.account.userId, id)).toStrictEqual({
      ...before,
      status: 'CANCELLED',
    });
  });

  it('a SELL is cancelled the same way', async () => {
    const owner = await trader();
    await owner.account.buy(owner.stock, 10, '50.00');
    const id = await order(owner, { side: 'SELL' });

    const response = await postCancel(app(), owner.account.userId, id);

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ id, side: 'SELL', status: 'CANCELLED' });
  });
});

describe('refusals (AC-CN-03, AC-CN-04, AC-CN-05, AC-CN-06, AC-CN-08)', () => {
  it('an order already CANCELLED is 409 order-already-cancelled, unchanged', async () => {
    const owner = await trader();
    const id = await order(owner, { status: 'CANCELLED' });
    const before = await storedOrder(owner.account.userId, id);

    const response = await postCancel(app(), owner.account.userId, id);

    expect(response.status).toBe(409);
    expect(response.headers['content-type']).toBe('application/problem+json; charset=utf-8');
    expect(JSON.parse(response.text)).toStrictEqual(ALREADY_CANCELLED);
    expect(await storedOrder(owner.account.userId, id)).toStrictEqual(before);
  });

  it.each(['FILLED', 'REJECTED'] as const)(
    'a %s order is 409 order-not-cancellable, unchanged',
    async (status) => {
      const owner = await trader();
      const id = await order(owner, { status, type: 'MARKET' });
      const before = await storedOrder(owner.account.userId, id);

      const response = await postCancel(app(), owner.account.userId, id);

      expect(response.status).toBe(409);
      expect(JSON.parse(response.text)).toStrictEqual(NOT_CANCELLABLE);
      expect(await storedOrder(owner.account.userId, id)).toStrictEqual(before);
    },
  );

  it('a second cancellation of the same order is 409 order-already-cancelled (D47)', async () => {
    const owner = await trader();
    const id = await order(owner);

    const first = await postCancel(app(), owner.account.userId, id);
    const second = await postCancel(app(), owner.account.userId, id);

    expect([first.status, second.status]).toEqual([200, 409]);
    expect(JSON.parse(second.text)).toStrictEqual(ALREADY_CANCELLED);
  });

  it('an unknown order and an order of another user get the same 404; the other order is unchanged', async () => {
    const owner = await trader();
    const other = await trader();
    const othersOrder = await order(other);
    const before = await storedOrder(other.account.userId, othersOrder);

    const unknown = await postCancel(app(), owner.account.userId, UNKNOWN_ID);
    const foreign = await postCancel(app(), owner.account.userId, othersOrder);

    expect([unknown.status, foreign.status]).toEqual([404, 404]);
    expect(JSON.parse(unknown.text)).toStrictEqual(ORDER_NOT_FOUND);
    expect(JSON.parse(foreign.text)).toStrictEqual(ORDER_NOT_FOUND);
    expect(await storedOrder(other.account.userId, othersOrder)).toStrictEqual(before);
  });

  it('an unknown user is 404 user-not-found, whatever the order', async () => {
    const other = await trader();
    const othersOrder = await order(other);

    const response = await postCancel(app(), UNKNOWN_ID, othersOrder);

    expect(response.status).toBe(404);
    expect(JSON.parse(response.text)).toStrictEqual(
      problem(404, 'user-not-found', 'User not found'),
    );
  });

  it.each(['0', '01', '-1', '1.5', '1e3', 'abc', '2147483648'])(
    'an invalid userId or orderId %j is 400 on that parameter, never echoed',
    async (value) => {
      const owner = await trader();
      const id = await order(owner);

      const badUser = await postCancel(app(), value, id);
      const badOrder = await postCancel(app(), owner.account.userId, value);

      expect(JSON.parse(badUser.text)).toStrictEqual(
        validationProblem([{ path: 'userId', message: INTEGER }]),
      );
      expect(JSON.parse(badOrder.text)).toStrictEqual(
        validationProblem([{ path: 'orderId', message: INTEGER }]),
      );
      expect((await storedOrder(owner.account.userId, id))?.status).toBe('NEW');
    },
  );
});

describe('no body (P1; AC-CN-12; V1 to V3)', () => {
  /** A cancellation sent byte for byte. */
  async function raw(owner: { account: Account }, id: number, headers: string[], body?: string) {
    return rawRequest(
      app(),
      `POST /users/${owner.account.userId}/orders/${id}/cancel HTTP/1.1`,
      headers,
      body,
    );
  }

  it.each([
    ['neither Transfer-Encoding nor Content-Length', [], undefined],
    ['Content-Length: 0', ['Content-Length: 0'], ''],
    [
      'Content-Length: 0 with Content-Type: application/json (V1: parsed as {})',
      ['Content-Type: application/json', 'Content-Length: 0'],
      '',
    ],
    [
      'Content-Length: 0 with Content-Type: text/plain',
      ['Content-Type: text/plain', 'Content-Length: 0'],
      '',
    ],
  ] as const)('%s is accepted', async (_, headers, body) => {
    const owner = await trader();
    const id = await order(owner);

    const response = await raw(owner, id, [...headers], body);

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ id, status: 'CANCELLED' });
  });

  it.each([
    ['{} as JSON', ['Content-Type: application/json'], '{}'],
    ['[] as JSON', ['Content-Type: application/json'], '[]'],
    ['a JSON object with fields', ['Content-Type: application/json'], '{"status":"CANCELLED"}'],
    ['text/plain content (V1: never parsed)', ['Content-Type: text/plain'], 'hello'],
    ['content without Content-Type (V1: never parsed)', [], 'hello'],
    ['a form body', ['Content-Type: application/x-www-form-urlencoded'], 'a=1'],
    [
      'chunked JSON {} (V3)',
      ['Content-Type: application/json', 'Transfer-Encoding: chunked'],
      '2\r\n{}\r\n0\r\n\r\n',
    ],
    ['chunked with empty content (V3)', ['Transfer-Encoding: chunked'], '0\r\n\r\n'],
    [
      'chunked JSON with empty content (V3)',
      ['Content-Type: application/json', 'Transfer-Encoding: chunked'],
      '0\r\n\r\n',
    ],
  ] as const)('%s is 400 on body; the order stays NEW', async (_, headers, body) => {
    const owner = await trader();
    const id = await order(owner);

    const response = await raw(owner, id, [...headers], body);

    expect(response.status).toBe(400);
    expect(response.body).toStrictEqual(BODY_REFUSED);
    expect((await storedOrder(owner.account.userId, id))?.status).toBe('NEW');
  });

  it.each([
    ['a malformed Content-Length', ['Content-Length: abc'], 'x'],
    ['two conflicting Content-Length lines', ['Content-Length: 1', 'Content-Length: 2'], 'xy'],
    [
      'Content-Length together with Transfer-Encoding',
      ['Content-Length: 5', 'Transfer-Encoding: chunked'],
      '0\r\n\r\n',
    ],
  ] as const)(
    'V2: %s is refused by Node before the application; the order stays NEW',
    async (_, headers, body) => {
      const owner = await trader();
      const id = await order(owner);

      const response = await raw(owner, id, [...headers], body);

      expect(response.status).toBe(400);
      expect(response.headers).not.toContain('application/problem+json');
      expect((await storedOrder(owner.account.userId, id))?.status).toBe('NEW');
    },
  );

  it('V3: an unread body does not reach the next request on the same connection', async () => {
    const owner = await trader();
    const refused = await order(owner);
    const accepted = await order(owner);
    const path = (id: number) => `/users/${owner.account.userId}/orders/${id}/cancel`;

    const statuses = await pipelined(app(), [
      `POST ${path(refused)} HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: text/plain\r\nContent-Length: 18\r\n\r\nPOST /x HTTP/1.1\r\n`,
      `POST ${path(accepted)} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`,
    ]);

    expect(statuses).toEqual([400, 200]);
    expect((await storedOrder(owner.account.userId, refused))?.status).toBe('NEW');
    expect((await storedOrder(owner.account.userId, accepted))?.status).toBe('CANCELLED');
  });
});

describe('ignored input (spec, section 4; D47)', () => {
  it('the query string is ignored', async () => {
    const owner = await trader();
    const id = await order(owner);

    const response = await postCancel(app(), owner.account.userId, id, '?status=FILLED&userId=x');

    expect(response.status).toBe(200);
  });

  it('Idempotency-Key is ignored: the same key cancels two orders', async () => {
    const owner = await trader();
    const first = await order(owner);
    const second = await order(owner);

    const responses = [
      await postCancel(app(), owner.account.userId, first).set('Idempotency-Key', 'same'),
      await postCancel(app(), owner.account.userId, second).set('Idempotency-Key', 'same'),
      await postCancel(app(), owner.account.userId, second).set('Idempotency-Key', 'same'),
    ];

    expect(responses.map((response) => response.status)).toEqual([200, 200, 409]);
  });
});

describe('order of precedence (AC-CN-15)', () => {
  it.each([
    [
      'the global parser first: malformed JSON with an invalid path',
      'POST /users/x/orders/y/cancel HTTP/1.1',
      ['Content-Type: application/json'],
      '{',
      400,
      'malformed-json',
    ],
    [
      'the global parser first: a JSON body over 10 KB with an invalid path',
      'POST /users/x/orders/y/cancel HTTP/1.1',
      ['Content-Type: application/json'],
      JSON.stringify({ padding: 'x'.repeat(10 * 1024) }),
      413,
      'payload-too-large',
    ],
    [
      'the global parser first: a top-level null, refused by its strict mode',
      'POST /users/x/orders/y/cancel HTTP/1.1',
      ['Content-Type: application/json'],
      'null',
      400,
      'malformed-json',
    ],
    [
      'the global parser first: an unsupported charset with an invalid path',
      'POST /users/x/orders/y/cancel HTTP/1.1',
      ['Content-Type: application/json; charset=latin1'],
      '{}',
      415,
      'unsupported-encoding',
    ],
    [
      'routing: another method',
      'GET /users/1/orders/1/cancel HTTP/1.1',
      [],
      undefined,
      404,
      'route-not-found',
    ],
    [
      'routing: a longer path',
      'POST /users/1/orders/1/cancel/x HTTP/1.1',
      [],
      undefined,
      404,
      'route-not-found',
    ],
  ] as const)('%s', async (_, requestLine, headers, body, status, code) => {
    const response = await rawRequest(app(), requestLine, [...headers], body);

    expect(response.status).toBe(status);
    expect(response.body).toMatchObject({ status, code });
  });

  it('validation: the path and the body are reported together', async () => {
    const response = await rawRequest(
      app(),
      'POST /users/x/orders/y/cancel HTTP/1.1',
      ['Content-Type: text/plain'],
      'hello',
    );

    expect(response.status).toBe(400);
    expect(response.body).toStrictEqual(
      validationProblem([
        { path: 'userId', message: INTEGER },
        { path: 'orderId', message: INTEGER },
        { path: 'body', message: NO_BODY },
      ]),
    );
  });

  it('a body is refused before the user and the order are looked up', async () => {
    const response = await rawRequest(
      app(),
      `POST /users/${UNKNOWN_ID}/orders/${UNKNOWN_ID}/cancel HTTP/1.1`,
      ['Content-Type: application/json'],
      '{}',
    );

    expect(response.body).toStrictEqual(BODY_REFUSED);
  });

  it('the user before the order, and the order before its status', async () => {
    const owner = await trader();
    const cancelled = await order(owner, { status: 'CANCELLED' });

    const unknownUser = await postCancel(app(), UNKNOWN_ID, UNKNOWN_ID);
    const unknownOrder = await postCancel(app(), owner.account.userId, UNKNOWN_ID);
    const conflict = await postCancel(app(), owner.account.userId, cancelled);

    expect(JSON.parse(unknownUser.text)).toMatchObject({ code: 'user-not-found' });
    expect(JSON.parse(unknownOrder.text)).toMatchObject({ code: 'order-not-found' });
    expect(JSON.parse(conflict.text)).toMatchObject({ code: 'order-already-cancelled' });
  });
});

describe('logs (ADR 0008; spec, section 8)', () => {
  it('log the route pattern only: never the path values, the query or the body', async () => {
    const log = memoryLogger();
    const logged = startOrderApplication(databaseUrl, { logger: log.logger });
    try {
      const owner = await trader();
      const id = await order(owner);
      const statuses = [
        (await postCancel(logged.app, owner.account.userId, id, '?Zq7Query=Zq7Value')).status,
        (await postCancel(logged.app, owner.account.userId, 2147483646)).status,
        (await postCancel(logged.app, 'Zq7User', 'Zq7Order')).status,
        (
          await rawRequest(
            logged.app,
            `POST /users/${owner.account.userId}/orders/${id}/cancel HTTP/1.1`,
            ['Content-Type: text/plain'],
            'Zq7Body',
          )
        ).status,
      ];

      expect(statuses).toEqual([200, 404, 400, 400]);
      await log.waitForEntry('request completed');
      const accessLines = log.entries().filter((entry) => entry['msg'] === 'request completed');
      expect(accessLines).toHaveLength(statuses.length);
      for (const entry of accessLines) {
        expect(entry).toMatchObject({
          method: 'POST',
          route: '/users/:userId/orders/:orderId/cancel',
        });
      }
      const output = log.output();
      for (const value of [
        'Zq7Query',
        'Zq7Value',
        '2147483646',
        'Zq7User',
        'Zq7Order',
        'Zq7Body',
      ]) {
        expect(output).not.toContain(value);
      }
    } finally {
      await logged.close();
    }
  });
});
