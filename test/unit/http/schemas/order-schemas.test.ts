import { describe, expect, it } from 'vitest';
import {
  formatSubmitOrderPath,
  normalizeIdempotencyKey,
  submitOrderRequestSchema,
} from '../../../../src/http/schemas/order-schemas.js';
import type { FieldError } from '../../../../src/http/problem-details.js';
import { parseRequest, RequestValidationError } from '../../../../src/http/validation.js';

/*
 * The request schema of POST /users/{userId}/orders (spec, sections 4 to 6;
 * plan, T15), through parseRequest with the route's path formatter, exactly as
 * the controller calls it. Bodies come from JSON.parse, as the global parser
 * produces them.
 */

const REQUIRED = 'is required';
const INTEGER = 'must be an integer between 1 and 2147483647';
const DECIMAL = 'must be a number between 0.01 and 99999999.99 with at most 2 decimals';
const UNKNOWN = 'must not contain unknown fields';
const EXACTLY_ONE = 'must contain exactly one of quantity and amount';
const KEY =
  'must be one value of 1 to 255 characters among A-Z, a-z, 0-9, "-", ".", "_" and "~", optionally in double quotes';
const ALLOWED_PATHS = new Set([
  'userId',
  'Idempotency-Key',
  'body',
  'instrumentId',
  'side',
  'type',
  'quantity',
  'amount',
  'price',
]);

const MARKET_QUANTITY = '{"instrumentId":10,"side":"BUY","type":"MARKET","quantity":3}';

function request(
  body: unknown,
  overrides: { userId?: unknown; key?: unknown } = {},
): Record<string, unknown> {
  return {
    userId: 'userId' in overrides ? overrides.userId : '7',
    'Idempotency-Key': 'key' in overrides ? overrides.key : ['key-1'],
    body,
  };
}

const json = (text: string): unknown => JSON.parse(text);

function parse(input: Record<string, unknown>) {
  return parseRequest(submitOrderRequestSchema, input, formatSubmitOrderPath);
}

/** The field errors of an invalid request, or a failure if it is valid. */
function errorsOf(input: Record<string, unknown>): readonly FieldError[] {
  try {
    parse(input);
  } catch (error) {
    if (error instanceof RequestValidationError) {
      for (const { path } of error.errors) {
        expect(ALLOWED_PATHS.has(path), `path ${path}`).toBe(true);
      }
      return error.errors;
    }
    throw error;
  }
  throw new Error('expected a validation error');
}

const bodyWith = (fields: Record<string, unknown>): unknown =>
  json(JSON.stringify({ instrumentId: 10, side: 'BUY', type: 'MARKET', quantity: 3, ...fields }));

describe('a valid request becomes the typed command parts', () => {
  it('MARKET by quantity: the size as bigint and no price', () => {
    expect(parse(request(json(MARKET_QUANTITY)))).toEqual({
      userId: 7,
      'Idempotency-Key': 'key-1',
      body: {
        instrumentId: 10,
        side: 'BUY',
        type: 'MARKET',
        size: { kind: 'quantity', quantity: 3n },
      },
    });
  });

  it('LIMIT by amount: the amount and the limit price as exact cents', () => {
    const parsed = parse(
      request(
        json('{"type":"LIMIT","price":99999999.99,"side":"SELL","amount":0.29,"instrumentId":1}'),
      ),
    );
    expect(parsed.body).toMatchObject({ instrumentId: 1, side: 'SELL', type: 'LIMIT' });
    if (parsed.body.type !== 'LIMIT' || parsed.body.size.kind !== 'amount') {
      throw new Error('expected a LIMIT order by amount');
    }
    expect(parsed.body.limitPrice.cents).toBe(9999999999n);
    expect(parsed.body.size.amount.cents).toBe(29n);
  });
});

describe('AC-OR-20: numeric inputs (D42)', () => {
  it.each(['1', '2147483647'])('accepts the quantity %s', (text) => {
    const parsed = parse(request(bodyWith({ quantity: json(text) })));
    expect(parsed.body.size).toEqual({ kind: 'quantity', quantity: BigInt(text) });
  });

  it.each(['0', '-1', '2147483648', '1.5', '-0', '1e400', '"1"', 'true', 'null', '[]', '{}'])(
    'refuses the quantity %s with one error, on quantity',
    (text) => {
      expect(errorsOf(request(bodyWith({ quantity: json(text) })))).toEqual([
        { path: 'quantity', message: INTEGER },
      ]);
    },
  );

  it.each([
    ['0.01', 1n],
    ['99999999.99', 9999999999n],
    ['1E-2', 1n],
    ['12.3', 1230n],
    ['1000', 100000n],
    ['1000.00', 100000n],
    ['10.0', 1000n],
    // D42, accepted limitation: digits beyond a double's precision are lost by JSON.parse.
    ['100.0000000000000001', 10000n],
  ])('accepts the amount %s exactly, as %s cents', (text, cents) => {
    const parsed = parse(request(bodyWith({ quantity: undefined, amount: json(text) })));
    expect(parsed.body.size).toMatchObject({ kind: 'amount' });
    if (parsed.body.size.kind !== 'amount') throw new Error('expected an amount');
    expect(parsed.body.size.amount.cents).toBe(cents);
  });

  it.each([
    '0',
    '-0',
    '-0.01',
    '0.001',
    '0.009',
    '99999999.995',
    '100000000',
    '99999999.999999999',
    '1e-7',
    '1e400',
    '-1e400',
    '"12.30"',
    'true',
    'null',
  ])('refuses the amount and the price %s with one error each', (text) => {
    expect(errorsOf(request(bodyWith({ quantity: undefined, amount: json(text) })))).toEqual([
      { path: 'amount', message: DECIMAL },
    ]);
    expect(errorsOf(request(bodyWith({ type: 'LIMIT', price: json(text) })))).toEqual([
      { path: 'price', message: DECIMAL },
    ]);
  });

  it('accepts the price limits', () => {
    for (const text of ['0.01', '99999999.99']) {
      const parsed = parse(request(bodyWith({ type: 'LIMIT', price: json(text) })));
      expect(parsed.body.type).toBe('LIMIT');
    }
  });

  it.each(['0', '2147483648', '1.5', '"10"', 'null'])('refuses the instrumentId %s', (text) => {
    expect(errorsOf(request(bodyWith({ instrumentId: json(text) })))).toEqual([
      { path: 'instrumentId', message: INTEGER },
    ]);
  });

  it('refuses non-finite numbers even if a caller passes them', () => {
    for (const value of [Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(
        errorsOf(request({ instrumentId: 1, side: 'BUY', type: 'MARKET', quantity: value })),
      ).toEqual([{ path: 'quantity', message: INTEGER }]);
    }
  });
});

describe('AC-OR-21: the body rules', () => {
  it.each(['buy', 'Buy', 'CASH_IN', 'CASH_OUT', '', 1, null])('refuses the side %j', (side) => {
    expect(errorsOf(request(bodyWith({ side })))).toEqual([
      { path: 'side', message: 'must be BUY or SELL' },
    ]);
  });

  it.each(['market', 'STOP', null])('refuses the type %j, and then no price rule runs', (type) => {
    expect(errorsOf(request(bodyWith({ type, price: 10 })))).toEqual([
      { path: 'type', message: 'must be MARKET or LIMIT' },
    ]);
  });

  it('{}: one error per required field, then one on body', () => {
    expect(errorsOf(request({}))).toEqual([
      { path: 'instrumentId', message: REQUIRED },
      { path: 'side', message: REQUIRED },
      { path: 'type', message: REQUIRED },
      { path: 'body', message: EXACTLY_ONE },
    ]);
  });

  it.each([
    ['an array', []],
    ['a string', 'text'],
    ['a number', 1],
    ['null', null],
  ])('a body that is %s is one error on body', (_, body) => {
    expect(errorsOf(request(body))).toEqual([{ path: 'body', message: 'must be a JSON object' }]);
  });

  it('no body at all is "is required" on body', () => {
    expect(errorsOf(request(undefined))).toEqual([{ path: 'body', message: REQUIRED }]);
  });

  it('both quantity and amount, or neither, is one error on body', () => {
    expect(errorsOf(request(bodyWith({ amount: 10 })))).toEqual([
      { path: 'body', message: EXACTLY_ONE },
    ]);
    expect(errorsOf(request(bodyWith({ quantity: undefined })))).toEqual([
      { path: 'body', message: EXACTLY_ONE },
    ]);
  });

  it('V5: presence decides "exactly one", whatever the validity of the fields', () => {
    // An invalid quantity is still present: with an amount, both rules fail.
    expect(errorsOf(request(bodyWith({ quantity: 0.5, amount: 10 })))).toEqual([
      { path: 'quantity', message: INTEGER },
      { path: 'body', message: EXACTLY_ONE },
    ]);
    // A null quantity is present and invalid: one error, on quantity only.
    expect(errorsOf(request(bodyWith({ quantity: null })))).toEqual([
      { path: 'quantity', message: INTEGER },
    ]);
  });

  it('LIMIT needs a price, and MARKET must not have one: the error is on price', () => {
    expect(errorsOf(request(bodyWith({ type: 'LIMIT' })))).toEqual([
      { path: 'price', message: 'is required for LIMIT orders' },
    ]);
    expect(errorsOf(request(bodyWith({ price: 10 })))).toEqual([
      { path: 'price', message: 'must be absent for MARKET orders' },
    ]);
  });

  it('V5: the price rule uses presence: an invalid price on LIMIT is one error, on MARKET two', () => {
    expect(errorsOf(request(bodyWith({ type: 'LIMIT', price: null })))).toEqual([
      { path: 'price', message: DECIMAL },
    ]);
    expect(errorsOf(request(bodyWith({ price: null })))).toEqual([
      { path: 'price', message: DECIMAL },
      { path: 'price', message: 'must be absent for MARKET orders' },
    ]);
  });

  it('VAL-01: unknown fields are one static error on body, which never names them', () => {
    const errors = errorsOf(request(bodyWith({ secretField: 1, another: 'x', userId: 9 })));
    expect(errors).toEqual([{ path: 'body', message: UNKNOWN }]);
  });

  it.each([
    '__proto__',
    'constructor',
    'prototype',
    'toString',
    'hasOwnProperty',
    'valueOf',
    '__defineGetter__',
    'isPrototypeOf',
  ])('VAL-01: the special property %s is an unknown field, and pollutes nothing', (name) => {
    const body = json(
      `{"instrumentId":10,"side":"BUY","type":"MARKET","quantity":3,"${name}":{"polluted":true}}`,
    );
    expect(errorsOf(request(body))).toEqual([{ path: 'body', message: UNKNOWN }]);
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
    expect(Object.hasOwn(body as object, name)).toBe(true);
  });

  it('with duplicate properties the last one wins (JSON.parse, D42)', () => {
    const parsed = parse(
      request(json('{"instrumentId":10,"side":"BUY","type":"MARKET","quantity":1,"quantity":2}')),
    );
    expect(parsed.body.size).toEqual({ kind: 'quantity', quantity: 2n });
  });
});

describe('AC-OR-30: Idempotency-Key (D41)', () => {
  const allowed = 'AZaz09-._~';

  it.each([
    [['abc'], 'abc'],
    [['"abc"'], 'abc'],
    [['AbC'], 'AbC'],
    [[allowed], allowed],
    [['a'.repeat(255)], 'a'.repeat(255)],
    [[`"${'a'.repeat(255)}"`], 'a'.repeat(255)],
    [['8e03978e-40d5-43e8-bc93-6894a57f9324'], '8e03978e-40d5-43e8-bc93-6894a57f9324'],
  ])('accepts %j as %s: one layer of quotes removed, case kept', (values, key) => {
    expect(normalizeIdempotencyKey(values)).toBe(key);
  });

  it.each([
    ['absent', undefined],
    ['a string instead of the distinct list', 'abc'],
    ['no value', []],
    ['repeated', ['abc', 'abc']],
    ['two values', ['abc', 'def']],
    ['empty', ['']],
    ['empty quotes', ['""']],
    ['a lone quote', ['"']],
    ['an opening quote only', ['"abc']],
    ['a closing quote only', ['abc"']],
    ['two layers of quotes', ['""abc""']],
    ['a comma', ['a,b']],
    ['a space', ['a b']],
    ['a percent sign', ['%41']],
    ['a slash', ['a/b']],
    ['a non-ASCII letter', ['ñ']],
    ['256 characters', ['a'.repeat(256)]],
    ['256 characters in quotes', [`"${'a'.repeat(256)}"`]],
    ['a non-string value', [1]],
  ])('refuses a key that is %s', (_, values) => {
    expect(normalizeIdempotencyKey(values)).toBeUndefined();
    expect(errorsOf(request(json(MARKET_QUANTITY), { key: values }))).toEqual([
      { path: 'Idempotency-Key', message: KEY },
    ]);
  });
});

describe('the order of errors and the paths (plan, T15; VAL-02)', () => {
  it('AC-OR-24: path, then header, then body fields, unknown fields, "exactly one" and the price rule', () => {
    const body = json(
      '{"zz":1,"amount":1,"quantity":0,"type":"LIMIT","side":"x","instrumentId":0}',
    );
    const expected = [
      { path: 'userId', message: INTEGER },
      { path: 'Idempotency-Key', message: KEY },
      { path: 'instrumentId', message: INTEGER },
      { path: 'side', message: 'must be BUY or SELL' },
      { path: 'quantity', message: INTEGER },
      { path: 'body', message: UNKNOWN },
      { path: 'body', message: EXACTLY_ONE },
      { path: 'price', message: 'is required for LIMIT orders' },
    ];
    expect(errorsOf(request(body, { userId: '0', key: [] }))).toEqual(expected);
    // The same with the JSON properties and the request parts in another order.
    const reordered = json(
      '{"instrumentId":0,"side":"x","type":"LIMIT","quantity":0,"amount":1,"zz":1}',
    );
    expect(errorsOf({ body: reordered, 'Idempotency-Key': [], userId: '0' })).toEqual(expected);
  });

  it.each(['0', '01', '-1', '+1', '1.0', '1e3', ' 1', '2147483648', 'abc'])(
    'refuses the userId %j with the portfolio message',
    (userId) => {
      expect(errorsOf(request(json(MARKET_QUANTITY), { userId }))).toEqual([
        { path: 'userId', message: INTEGER },
      ]);
    },
  );

  it('no message contains request text', () => {
    const marker = 'SECRET-MARKER';
    const errors = errorsOf(
      request(
        {
          [marker]: marker,
          instrumentId: marker,
          side: marker,
          type: marker,
          quantity: marker,
          amount: marker,
          price: marker,
        },
        { userId: marker, key: [marker + ' x'] },
      ),
    );
    expect(errors.length).toBeGreaterThan(0);
    expect(JSON.stringify(errors)).not.toContain(marker);
  });

  it.each([
    [['userId'], 'userId'],
    [['Idempotency-Key'], 'Idempotency-Key'],
    [['body'], 'body'],
    [[], 'body'],
    [['body', 'price'], 'price'],
    [['body', 'quantity'], 'quantity'],
    [['body', '__proto__'], 'body'],
    [['body', 'secretField'], 'body'],
    [['body', 'quantity', 'nested'], 'body'],
    [['body', 0], 'body'],
    [['other'], 'body'],
    [['userId', 'x'], 'body'],
  ] as const)('formatSubmitOrderPath(%j) is %s: an allowlist', (path, expected) => {
    expect(formatSubmitOrderPath(path)).toBe(expected);
  });
});
