import { DrizzleQueryError } from 'drizzle-orm/errors';
import { describe, expect, it } from 'vitest';
import {
  InvalidRequestError,
  TemporarilyUnavailableError,
} from '../../../../src/application/errors/application-errors.js';
import { serializeError } from '../../../../src/infrastructure/logging/error-serializer.js';

/** Values that must never reach the logs (ADR 0008). */
const SENSITIVE = ['-123.45', 'jane@example.test', 'Failed query', 'insert into', 'Failing row'];

const ALLOWED_KEYS = ['type', 'code', 'constraint', 'message', 'stack', 'cause'];

/** A PostgreSQL error as `pg` builds it, with the data PostgreSQL puts in it. */
function databaseError(): Error {
  return Object.assign(
    new Error('new row for relation "orders" violates check constraint "orders_price_check"'),
    {
      code: '23514',
      constraint: 'orders_price_check',
      detail: 'Failing row contains (1, 1, 7, -123.45, LIMIT, BUY, NEW, 2026-01-15 12:00:00).',
      table: 'orders',
      where: 'jane@example.test',
    },
  );
}

/** The error Drizzle throws for a failed query: SQL and parameters in the message. */
function drizzleQueryError(): DrizzleQueryError {
  return new DrizzleQueryError(
    'insert into "orders" ("price", "email") values ($1, $2)',
    [-123.45, 'jane@example.test'],
    databaseError(),
  );
}

function expectNoSensitiveData(serialized: unknown): void {
  const text = JSON.stringify(serialized);
  for (const value of SENSITIVE) {
    expect(text).not.toContain(value);
  }
}

function expectOnlyAllowedKeys(serialized: object): void {
  for (const key of Object.keys(serialized)) {
    expect(ALLOWED_KEYS).toContain(key);
  }
}

describe('serializeError (audit SEC-01)', () => {
  it('drops the message, SQL and parameters of a DrizzleQueryError and its cause', () => {
    const serialized = serializeError(drizzleQueryError());

    expectNoSensitiveData(serialized);
    expect(serialized).toEqual({
      type: 'DrizzleQueryError',
      stack: expect.stringMatching(/^ {4}at /) as unknown,
      cause: {
        type: 'Error',
        code: '23514',
        constraint: 'orders_price_check',
        stack: expect.stringMatching(/^ {4}at /) as unknown,
      },
    });
  });

  it('keeps only the allowlisted properties at every level', () => {
    const error = Object.assign(new Error('x'), {
      code: 'E_TEST',
      params: ['jane@example.test'],
      query: 'select 1',
      detail: 'Failing row',
      email: 'jane@example.test',
      errors: [new Error('jane@example.test')],
    });
    error.cause = Object.assign(new Error('y'), { amount: '-123.45' });

    const serialized = serializeError(error);

    expectNoSensitiveData(serialized);
    expectOnlyAllowedKeys(serialized);
    expectOnlyAllowedKeys(serialized.cause ?? {});
  });

  it('keeps only stack frames, never message lines, even multi-line ones', () => {
    const serialized = serializeError(new Error('Failed query: insert into x\nparams: -123.45'));

    expectNoSensitiveData(serialized);
    for (const line of serialized.stack?.split('\n') ?? []) {
      expect(line).toMatch(/^ {4}at /);
    }
  });

  it('drops a message line that imitates a stack frame', () => {
    const serialized = serializeError(new Error('boom\n    at /tmp/jane@example.test:1:1'));

    expectNoSensitiveData(serialized);
    expect(serialized.stack).toBeDefined();
  });

  it('drops a stack that does not start with the current error header', () => {
    const changed = new Error('original');
    void changed.stack; // built now, with the original message
    changed.message = 'changed: jane@example.test';
    const replaced = new Error('x');
    replaced.stack = 'Something else\n    at /tmp/jane@example.test:1:1';

    expect(serializeError(changed).stack).toBeUndefined();
    expect(serializeError(replaced).stack).toBeUndefined();
  });

  it('keeps the static message of an ApplicationError but not of its cause', () => {
    const serialized = serializeError(
      new TemporarilyUnavailableError('lock-timeout', 'The account is busy', {
        cause: drizzleQueryError(),
      }),
    );

    expect(serialized).toMatchObject({
      type: 'TemporarilyUnavailableError',
      code: 'lock-timeout',
      message: 'The account is busy',
      cause: { type: 'DrizzleQueryError', cause: { code: '23514' } },
    });
    expectNoSensitiveData(serialized);
  });

  it('never logs the message of other errors, built-in or not', () => {
    for (const error of [
      new TypeError('jane@example.test'),
      new SyntaxError('Unexpected token in JSON: -123.45'),
      new RangeError('-123.45'),
    ]) {
      expect(serializeError(error)).not.toHaveProperty('message');
    }
    expect(serializeError(new InvalidRequestError('code', 'Static text'))).toHaveProperty(
      'message',
      'Static text',
    );
  });

  it('marks circular causes instead of looping', () => {
    const first = new Error('first');
    const second = new Error('second', { cause: first });
    first.cause = second;

    expect(serializeError(first)).toMatchObject({
      type: 'Error',
      cause: { type: 'Error', cause: { type: '[Circular]' } },
    });
  });

  it('truncates long cause chains', () => {
    let error = new Error('root');
    for (let i = 0; i < 10; i += 1) error = new Error(`level ${i}`, { cause: error });

    let serialized = serializeError(error);
    let depth = 0;
    while (serialized.cause !== undefined) {
      serialized = serialized.cause;
      depth += 1;
    }
    expect(depth).toBe(6);
    expect(serialized.type).toBe('[Truncated]');
  });

  it('reduces non-Error values to their type', () => {
    expect(serializeError('jane@example.test')).toEqual({ type: 'string' });
    expect(serializeError({ message: 'jane@example.test', code: '23514' })).toEqual({
      type: 'object',
    });
    expect(serializeError(null)).toEqual({ type: 'null' });
    expect(serializeError(new Error('x', { cause: 'jane@example.test' })).cause).toEqual({
      type: 'string',
    });
  });

  it('drops codes and constraint names that are not identifiers', () => {
    const error = Object.assign(new Error('x'), {
      code: 'jane@example.test',
      constraint: 'DROP TABLE orders; --',
    });

    expect(serializeError(error)).not.toHaveProperty('code');
    expect(serializeError(error)).not.toHaveProperty('constraint');
  });

  it('never throws, even with throwing getters', () => {
    const hostile = new Error('x');
    for (const key of ['code', 'constraint', 'cause', 'stack']) {
      Object.defineProperty(hostile, key, {
        get() {
          throw new Error('jane@example.test');
        },
      });
    }

    expect(() => serializeError(hostile)).not.toThrow();
    expect(serializeError(hostile)).toEqual({ type: 'Error' });
  });
});
