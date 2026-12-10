import { describe, expect, it } from 'vitest';
import type { FieldError } from '../../../../src/http/problem-details.js';
import {
  cancelOrderRequestSchema,
  formatCancelOrderPath,
  hasRequestContent,
} from '../../../../src/http/schemas/cancel-order-schemas.js';
import { parseRequest, RequestValidationError } from '../../../../src/http/validation.js';

/*
 * The request of POST /users/{userId}/orders/{orderId}/cancel (cancel-order
 * spec, section 4; plan, P1 and P7), through parseRequest with the route's
 * path formatter, exactly as the controller calls it.
 */

const INTEGER = 'must be an integer between 1 and 2147483647';
const NO_BODY = 'must be absent: this request takes no body';

function errorsOf(input: unknown): readonly FieldError[] {
  try {
    parseRequest(cancelOrderRequestSchema, input, formatCancelOrderPath);
  } catch (error) {
    expect(error).toBeInstanceOf(RequestValidationError);
    return (error as RequestValidationError).errors;
  }
  throw new Error('Expected a validation error');
}

describe('hasRequestContent (P1; AC-CN-12)', () => {
  it.each([
    ['neither Transfer-Encoding nor Content-Length', {}, false],
    ['Content-Length: 0', { 'content-length': '0' }, false],
    ['Content-Length: 00', { 'content-length': '00' }, false],
    ['Content-Length: 1', { 'content-length': '1' }, true],
    ['Content-Length: 2', { 'content-length': '2' }, true],
    ['a large Content-Length', { 'content-length': '10241' }, true],
    ['Transfer-Encoding: chunked', { 'transfer-encoding': 'chunked' }, true],
    [
      'Transfer-Encoding with Content-Length: 0',
      { 'transfer-encoding': 'chunked', 'content-length': '0' },
      true,
    ],
    [
      'only other headers, Content-Type included',
      { 'content-type': 'application/json', 'idempotency-key': 'k' },
      false,
    ],
  ])('%s: %s', (_, headers, expected) => {
    expect(hasRequestContent(headers)).toBe(expected);
  });
});

describe('cancelOrderRequestSchema (P7)', () => {
  it('accepts a canonical path without a body', () => {
    expect(
      parseRequest(
        cancelOrderRequestSchema,
        { userId: '1', orderId: '2147483647', body: false },
        formatCancelOrderPath,
      ),
    ).toStrictEqual({ userId: 1, orderId: 2147483647, body: false });
  });

  it.each(['0', '01', '-1', '+1', '1.0', '1e3', ' 1', '0x1', 'abc', '2147483648', '99999999999'])(
    'refuses userId and orderId %j on each parameter, without echoing it (AC-CN-06)',
    (value) => {
      // Only the static message and the allowlisted path: nothing of the input.
      expect(errorsOf({ userId: value, orderId: value, body: false })).toStrictEqual([
        { path: 'userId', message: INTEGER },
        { path: 'orderId', message: INTEGER },
      ]);
    },
  );

  it('refuses a body with one static error on body (AC-CN-12)', () => {
    expect(errorsOf({ userId: '1', orderId: '2', body: true })).toStrictEqual([
      { path: 'body', message: NO_BODY },
    ]);
  });

  it('reports every error together, in the order path, then body (AC-CN-15)', () => {
    expect(errorsOf({ userId: 'x', orderId: 'y', body: true })).toStrictEqual([
      { path: 'userId', message: INTEGER },
      { path: 'orderId', message: INTEGER },
      { path: 'body', message: NO_BODY },
    ]);
  });
});

describe('formatCancelOrderPath (VAL-02)', () => {
  it.each([
    [['userId'], 'userId'],
    [['orderId'], 'orderId'],
    [['body'], 'body'],
    [[], 'body'],
    [['userId', 'x'], 'body'],
    [['Idempotency-Key'], 'body'],
    [['__proto__'], 'body'],
    [[0], 'body'],
  ] as const)('%j is reported as %s', (path, expected) => {
    expect(formatCancelOrderPath(path)).toBe(expected);
  });
});
