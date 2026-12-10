import { describe, expect, it } from 'vitest';
import type { StoredOrder } from '../../../src/application/ports/order-cancellation-repository.js';
import {
  assertValidCancelledOrder,
  InvalidCancelledOrderError,
} from '../../../src/application/use-cases/cancelled-order.js';
import { MAX_ORDER_SIZE, MAX_PRICE_CENTS } from '../../../src/domain/order/order-evaluation.js';
import { Money } from '../../../src/domain/shared/money.js';
import {
  decimalToJsonNumber,
  integerToJsonNumber,
} from '../../../src/http/presenters/json-number.js';

/*
 * The checks of a cancellation result before the COMMIT (cancel-order plan,
 * P5): the invariants against the request and the order read, the known
 * values, and the ranges that make every number an exact JSON number.
 */

const MAX_ID = 2147483647;
const REQUEST = { userId: 3, orderId: 12 };

const READ: StoredOrder = {
  id: 12,
  userId: 3,
  instrumentId: 47,
  side: 'BUY',
  type: 'LIMIT',
  status: 'NEW',
  size: 10n,
  price: Money.parse('900.50'),
  datetime: new Date('2026-12-09T15:04:05.123Z'),
};

const UPDATED: StoredOrder = { ...READ, status: 'CANCELLED' };

function check(
  updated: Partial<StoredOrder>,
  read: Partial<StoredOrder> = updated,
  request: { userId: number; orderId: number } = REQUEST,
) {
  return assertValidCancelledOrder(
    { ...UPDATED, ...updated },
    { ...READ, ...read, status: 'NEW' },
    request,
  );
}

function rejects(
  message: string,
  updated: Partial<StoredOrder>,
  read: Partial<StoredOrder> = updated,
  request?: { userId: number; orderId: number },
): void {
  expect(() => check(updated, read, request)).toThrow(new InvalidCancelledOrderError(message));
}

describe('assertValidCancelledOrder: a valid result (AC-CN-07)', () => {
  it('returns the order as CANCELLED, with every attribute as read', () => {
    expect(check({})).toStrictEqual({ ...READ, status: 'CANCELLED' });
  });

  it.each([
    ['a historical NEW MARKET order', { type: 'MARKET' }],
    ['a historical NEW CASH_IN', { side: 'CASH_IN', type: 'MARKET', price: Money.parse('1') }],
    ['a historical NEW CASH_OUT', { side: 'CASH_OUT', type: 'MARKET', price: Money.parse('1') }],
    ['a SELL', { side: 'SELL' }],
  ] as const)('accepts %s (AC-CN-11)', (_, values) => {
    expect(check(values)).toMatchObject({ ...values, status: 'CANCELLED' });
  });
});

describe('assertValidCancelledOrder: invariants (INV-O5, INV-O6, D20)', () => {
  it('refuses a status other than CANCELLED', () => {
    for (const status of ['NEW', 'FILLED', 'REJECTED'] as const) {
      expect(() => assertValidCancelledOrder({ ...UPDATED, status }, READ, REQUEST)).toThrow(
        new InvalidCancelledOrderError('cancelled order status is not CANCELLED'),
      );
    }
  });

  it.each([
    ['another order id', { orderId: 13, userId: 3 }],
    ['another user', { orderId: 12, userId: 4 }],
  ])('refuses a result that is not the requested order: %s', (_, request) => {
    rejects('cancelled order is not the requested order', {}, {}, request);
  });

  it.each([
    ['instrumentId', { instrumentId: 48 }],
    ['side', { side: 'SELL' }],
    ['type', { type: 'MARKET' }],
    ['size', { size: 11n }],
    ['price', { price: Money.parse('900.51') }],
    ['datetime', { datetime: new Date('2026-12-09T15:04:05.124Z') }],
  ] as const)('refuses a result whose %s differs from the order read', (_, changed) => {
    rejects('cancelled order differs from the order read', changed, {});
  });

  it('refuses a result whose id or user differs from the order read', () => {
    rejects('cancelled order differs from the order read', {}, { id: 99 });
    rejects('cancelled order differs from the order read', {}, { userId: 99 });
  });
});

describe('assertValidCancelledOrder: known values', () => {
  it.each([
    ['side', { side: 'SHORT' as StoredOrder['side'] }],
    ['type', { type: 'STOP' as StoredOrder['type'] }],
  ])('refuses an unknown %s', (_, values) => {
    rejects('cancelled order side or type is invalid', values);
  });
});

describe('assertValidCancelledOrder: lower and upper bounds (P5)', () => {
  it('accepts every value at both ends of its range', () => {
    for (const values of [
      { id: 1, userId: 1, instrumentId: 1, size: 1n, price: Money.fromCents(1n) },
      {
        id: MAX_ID,
        userId: MAX_ID,
        instrumentId: MAX_ID,
        size: MAX_ORDER_SIZE,
        price: Money.fromCents(MAX_PRICE_CENTS),
      },
    ]) {
      expect(check(values, values, { userId: values.userId, orderId: values.id })).toMatchObject({
        ...values,
        status: 'CANCELLED',
      });
    }
  });

  it.each([
    ['id', 0],
    ['id', MAX_ID + 1],
    ['id', 1.5],
    ['userId', 0],
    ['userId', MAX_ID + 1],
    ['instrumentId', 0],
    ['instrumentId', MAX_ID + 1],
  ] as const)('refuses %s = %s', (field, value) => {
    const values = { [field]: value };
    const request = {
      userId: field === 'userId' ? value : REQUEST.userId,
      orderId: field === 'id' ? value : REQUEST.orderId,
    };
    rejects('cancelled order id is out of range', values, values, request);
  });

  it.each([0n, -1n, MAX_ORDER_SIZE + 1n])('refuses a size of %s', (size) => {
    rejects('cancelled order size is out of range', { size });
  });

  it.each([0n, -1n, MAX_PRICE_CENTS + 1n])('refuses price cents of %s', (cents) => {
    rejects('cancelled order price is out of range', { price: Money.fromCents(cents) });
  });

  it('refuses an invalid date', () => {
    rejects('cancelled order datetime is invalid', { datetime: new Date(Number.NaN) });
  });
});

describe('the accepted ranges are exact JSON numbers (ADR 0002)', () => {
  it('ids and sizes at both ends', () => {
    for (const value of [1n, BigInt(MAX_ID), MAX_ORDER_SIZE]) {
      expect(BigInt(integerToJsonNumber(value))).toBe(value);
    }
  });

  it('prices at both ends, and at the largest value of every decimal shape', () => {
    for (const cents of [1n, 10n, 99n, 100n, 999999999n, MAX_PRICE_CENTS - 1n, MAX_PRICE_CENTS]) {
      const value = decimalToJsonNumber(cents);
      expect(Money.parse(value.toFixed(2)).cents).toBe(cents);
    }
  });

  it('a valid date has an ISO 8601 form', () => {
    const { datetime } = check({});
    expect(datetime.toISOString()).toBe('2026-12-09T15:04:05.123Z');
  });
});
