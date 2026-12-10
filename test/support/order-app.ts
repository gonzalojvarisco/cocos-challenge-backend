import { connect } from 'node:net';
import type { AddressInfo } from 'node:net';
import { eq, sql } from 'drizzle-orm';
import type { Express } from 'express';
import type { Logger } from 'pino';
import request from 'supertest';
import {
  buildApplication,
  type Application,
  type ApplicationOptions,
} from '../../src/composition-root.js';
import { loadConfig } from '../../src/infrastructure/config/env.js';
import type { Database } from '../../src/infrastructure/persistence/database.js';
import { orders, orderSubmissions } from '../../src/infrastructure/persistence/schema.js';
import { silentLogger } from './silent-logger.js';

/*
 * Helpers for the order functional tests: the real application, built by the
 * composition root (optionally with the test-only runner decorator of T16), a
 * POST helper, a raw HTTP client for what supertest cannot send, and queries
 * that observe what was persisted. Data is always created by the tests.
 */

export const ORDER_KEY = 'key-1';

/**
 * The application exactly as `main.ts` builds it, plus the test-only options.
 * `env` overrides configuration variables (pool size, timeouts), validated by
 * `loadConfig` as in production.
 */
export function startOrderApplication(
  databaseUrl: string,
  {
    logger = silentLogger(),
    env = {},
    ...options
  }: ApplicationOptions & { logger?: Logger; env?: Readonly<Record<string, string>> } = {},
): Application {
  const config = loadConfig({
    NODE_ENV: 'test',
    DATABASE_URL: databaseUrl,
    DB_POOL_MAX: '4',
    ...env,
  });
  return buildApplication(config, logger, options);
}

/**
 * `POST /users/{userId}/orders` with `Content-Type: application/json`. A string
 * body is sent as is (for exact JSON text); anything else as `JSON.stringify`.
 * A `null` key sends no `Idempotency-Key` header.
 */
export function postOrder(
  app: Express,
  userId: number | string,
  body: unknown,
  key: string | null = ORDER_KEY,
  query = '',
): request.Test {
  const test = request(app)
    .post(`/users/${userId}/orders${query}`)
    .set('Content-Type', 'application/json');
  if (key !== null) test.set('Idempotency-Key', key);
  return test.send(typeof body === 'string' ? body : JSON.stringify(body));
}

export interface RawResponse {
  readonly status: number;
  readonly headers: string;
  readonly body: unknown;
}

/**
 * `POST /users/{userId}/orders/{orderId}/cancel` with no body, as a client
 * sends it (cancel-order spec, section 4).
 */
export function postCancel(
  app: Express,
  userId: number | string,
  orderId: number | string,
  query = '',
): request.Test {
  return request(app).post(`/users/${userId}/orders/${orderId}/cancel${query}`);
}

/**
 * Sends a request byte for byte: the given header lines, in order (repeated
 * ones included), and the body if any. `Content-Length` is added only for a
 * body, and only when the header lines set no framing of their own
 * (`Content-Length` or `Transfer-Encoding`); without a body the request has
 * no framing at all, which is "no body".
 */
export async function rawRequest(
  app: Express,
  requestLine: string,
  headerLines: readonly string[],
  body?: string,
): Promise<RawResponse> {
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  try {
    const { port } = server.address() as AddressInfo;
    const lines = [requestLine, 'Host: 127.0.0.1', 'Connection: close', ...headerLines];
    const framed = headerLines.some((line) =>
      /^(content-length|transfer-encoding)\s*:/i.test(line),
    );
    if (body !== undefined && !framed) lines.push(`Content-Length: ${Buffer.byteLength(body)}`);
    const text = await new Promise<string>((resolve, reject) => {
      const socket = connect(port, '127.0.0.1');
      const chunks: Buffer[] = [];
      socket.on('data', (chunk: Buffer) => chunks.push(chunk));
      socket.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      socket.on('error', reject);
      socket.write(`${lines.join('\r\n')}\r\n\r\n${body ?? ''}`);
    });
    const separator = text.indexOf('\r\n\r\n');
    const head = text.slice(0, separator);
    const payload = text.slice(separator + 4);
    const status = Number(/^HTTP\/1\.1 (\d{3})/.exec(head)?.[1]);
    return { status, headers: head, body: payload === '' ? undefined : JSON.parse(payload) };
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

/** The orders of a user, as stored. */
export async function storedOrders(db: Database, userId: number) {
  return db.select().from(orders).where(eq(orders.userId, userId)).orderBy(orders.id);
}

/** The number of orders and of submission identities in the database. */
export async function persistedCounts(
  db: Database,
): Promise<{ orders: number; submissions: number }> {
  const [row] = await db
    .select({
      orders: sql<number>`(SELECT count(*)::int FROM ${orders})`,
      submissions: sql<number>`(SELECT count(*)::int FROM ${orderSubmissions})`,
    })
    .from(sql`(SELECT 1) AS one`);
  return row ?? { orders: -1, submissions: -1 };
}
