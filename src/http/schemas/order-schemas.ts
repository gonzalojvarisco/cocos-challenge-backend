import { z } from 'zod';
import type { SubmitOrderSize } from '../../application/use-cases/submit-order.js';
import { Money } from '../../domain/shared/money.js';
import type { PathFormatter } from '../validation.js';
import { userIdParam } from './user-id-schema.js';

/** The largest `INT`: instrument ids and quantities (D42). */
const MAX_INT = 2147483647;

/** The key format of D41: 1 to 255 URI unreserved characters, compared with case. */
const IDEMPOTENCY_KEY = /^[A-Za-z0-9._~-]{1,255}$/;

/** One layer of surrounding double quotes, removed before the format check (D41). */
const QUOTED = /^"(.*)"$/;

/**
 * An amount or a price as `String(n)` writes it (D42, ADR 0002): 1 to 8 integer
 * digits and at most 2 decimals, never an exponent or a sign. Together with
 * the 0.01 minimum, this is exactly 0.01 to 99999999.99 with at most 2 decimals.
 */
const DECIMAL = /^\d{1,8}(\.\d{1,2})?$/;

/** Static messages: none contains a value, a field name or any other request text. */
const MESSAGES = {
  required: 'is required',
  object: 'must be a JSON object',
  unknownFields: 'must not contain unknown fields',
  integer: `must be an integer between 1 and ${MAX_INT}`,
  decimal: 'must be a number between 0.01 and 99999999.99 with at most 2 decimals',
  side: 'must be BUY or SELL',
  type: 'must be MARKET or LIMIT',
  exactlyOneSize: 'must contain exactly one of quantity and amount',
  priceRequired: 'is required for LIMIT orders',
  priceForbidden: 'must be absent for MARKET orders',
  idempotencyKey:
    'must be one value of 1 to 255 characters among A-Z, a-z, 0-9, "-", ".", "_" and "~", optionally in double quotes',
} as const;

/** The only paths a field error of this route can have (spec, section 4; VAL-02). */
const BODY_FIELDS: ReadonlySet<PropertyKey> = new Set([
  'instrumentId',
  'side',
  'type',
  'quantity',
  'amount',
  'price',
]);

/**
 * The key from the `Idempotency-Key` values in `req.headersDistinct`, or
 * `undefined`: exactly one header line, at most one layer of surrounding
 * double quotes removed, then the format of D41. Bare and quoted forms are the
 * same identity; nothing else is normalized, and letter case is kept.
 */
export function normalizeIdempotencyKey(values: unknown): string | undefined {
  if (!Array.isArray(values) || values.length !== 1) {
    return undefined;
  }
  const value: unknown = values[0];
  if (typeof value !== 'string') {
    return undefined;
  }
  const key = QUOTED.exec(value)?.[1] ?? value;
  return IDEMPOTENCY_KEY.test(key) ? key : undefined;
}

/** A JSON number; a missing field is "required", anything else gets the field's message. */
const jsonNumber = (message: string) =>
  z.number({ error: (issue) => (issue.input === undefined ? MESSAGES.required : message) });

/** An integer from 1 to 2147483647: one issue at most. */
const intInRange = jsonNumber(MESSAGES.integer).refine(
  (value) => Number.isInteger(value) && value >= 1 && value <= MAX_INT,
  MESSAGES.integer,
);

/**
 * An amount or a price (D42): valid if and only if `String(n)` has the form of
 * `DECIMAL` and the value is at least 0.01, which also refuses `-0`. Converted
 * exactly with `Money.parse(String(n))`: nothing is rounded.
 */
const decimal = jsonNumber(MESSAGES.decimal)
  .refine((value) => DECIMAL.test(String(value)) && value >= 0.01, MESSAGES.decimal)
  .transform((value) => Money.parse(String(value)));

const enumField = <const Values extends readonly [string, ...string[]]>(
  values: Values,
  message: string,
) =>
  z.enum(values, {
    error: (issue) => (issue.input === undefined ? MESSAGES.required : message),
  });

/** Whether the parsed body is an object whose own keys can be inspected. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The body (spec, section 4). Field order fixes the error order. Unknown
 * fields, including `__proto__` and `constructor`, produce one static error on
 * `body` (VAL-01). No field is nullable.
 *
 * The cross-field rules decide by the **presence** of a field, not by its
 * validity: zod keeps the key of an invalid field in the value that `when`
 * sees (V5), so they run even when other fields are invalid.
 */
const submitOrderBody = z
  .strictObject(
    {
      instrumentId: intInRange,
      side: enumField(['BUY', 'SELL'], MESSAGES.side),
      type: enumField(['MARKET', 'LIMIT'], MESSAGES.type),
      quantity: intInRange.transform((value) => BigInt(value)).optional(),
      amount: decimal.optional(),
      price: decimal.optional(),
    },
    {
      error: (issue) => {
        if (issue.code === 'unrecognized_keys') return MESSAGES.unknownFields;
        return issue.input === undefined ? MESSAGES.required : MESSAGES.object;
      },
    },
  )
  .refine((body) => Object.hasOwn(body, 'quantity') !== Object.hasOwn(body, 'amount'), {
    error: MESSAGES.exactlyOneSize,
    when: ({ value }) => isRecord(value),
  })
  .refine((body) => Object.hasOwn(body, 'price'), {
    path: ['price'],
    error: MESSAGES.priceRequired,
    when: ({ value }) => isRecord(value) && value['type'] === 'LIMIT',
  })
  .refine((body) => !Object.hasOwn(body, 'price'), {
    path: ['price'],
    error: MESSAGES.priceForbidden,
    when: ({ value }) => isRecord(value) && value['type'] === 'MARKET',
  })
  .transform(({ instrumentId, side, type, quantity, amount, price }) => {
    // Runs only on a valid body, so exactly one size, and a price iff LIMIT.
    const size: SubmitOrderSize =
      quantity !== undefined
        ? { kind: 'quantity', quantity }
        : { kind: 'amount', amount: required(amount) };
    return type === 'LIMIT'
      ? { instrumentId, side, size, type, limitPrice: required(price) }
      : { instrumentId, side, size, type };
  });

function required<T>(value: T | undefined): T {
  if (value === undefined) {
    throw new Error('a validated order body lacks a field its rules require');
  }
  return value;
}

/**
 * The whole request of `POST /users/{userId}/orders`, validated together
 * (plan, T15). The key order fixes the error order: path, header, body.
 */
export const submitOrderRequestSchema = z.object({
  userId: userIdParam,
  'Idempotency-Key': z.unknown().transform((values, context) => {
    const key = normalizeIdempotencyKey(values);
    if (key === undefined) {
      context.issues.push({ code: 'custom', message: MESSAGES.idempotencyKey, input: undefined });
      return z.NEVER;
    }
    return key;
  }),
  body: submitOrderBody,
});

/**
 * The paths of this route's field errors, as an allowlist (VAL-02): `userId`,
 * `Idempotency-Key`, `body` or one of the body fields. Any other shape is
 * reported on `body`, the root marker, so no key of the input reaches a path.
 */
export const formatSubmitOrderPath: PathFormatter = (path) => {
  const [first, second] = path;
  if (path.length === 1 && (first === 'userId' || first === 'Idempotency-Key')) {
    return first;
  }
  if (path.length === 2 && first === 'body' && second !== undefined && BODY_FIELDS.has(second)) {
    return String(second);
  }
  return 'body';
};
