import { describe, expect, it } from 'vitest';
import type { CancelledOrder } from '../../../../src/application/use-cases/cancelled-order.js';
import type { SubmittedOrder } from '../../../../src/application/use-cases/submitted-order.js';
import { Money } from '../../../../src/domain/shared/money.js';
import { UnrepresentableNumberError } from '../../../../src/http/presenters/json-number.js';
import {
  presentCancelledOrder,
  presentSubmittedOrder,
} from '../../../../src/http/presenters/order-presenter.js';

const order: SubmittedOrder = {
  id: 12,
  userId: 1,
  instrumentId: 47,
  side: 'SELL',
  type: 'MARKET',
  status: 'FILLED',
  size: 3n,
  price: Money.parse('300'),
  datetime: new Date('2026-12-09T15:04:05.123Z'),
};

describe('presentSubmittedOrder (spec, section 4; AC-OR-13)', () => {
  it('has exactly the fields of the contract: size as quantity, the price as a JSON number', () => {
    expect(presentSubmittedOrder(order)).toStrictEqual({
      id: 12,
      userId: 1,
      instrumentId: 47,
      side: 'SELL',
      type: 'MARKET',
      status: 'FILLED',
      quantity: 3,
      price: 300,
      datetime: '2026-12-09T15:04:05.123Z',
    });
  });

  it.each(['NEW', 'REJECTED'] as const)('presents a %s order the same way', (status) => {
    const type = status === 'NEW' ? 'LIMIT' : 'MARKET';
    expect(presentSubmittedOrder({ ...order, type, status })).toMatchObject({ type, status });
  });

  it('keeps cents exact at the limits, never rounded', () => {
    const largest = presentSubmittedOrder({
      ...order,
      id: 2147483647,
      userId: 2147483647,
      instrumentId: 2147483647,
      size: 2147483647n,
      price: Money.parse('99999999.99'),
    });
    expect(largest).toMatchObject({
      id: 2147483647,
      quantity: 2147483647,
      price: 99999999.99,
    });
    expect(JSON.stringify(largest)).toContain('"price":99999999.99');
    expect(presentSubmittedOrder({ ...order, price: Money.parse('0.01') }).price).toBe(0.01);
    expect(presentSubmittedOrder({ ...order, price: Money.parse('12.30') }).price).toBe(12.3);
  });

  it('writes the datetime in UTC, whatever the offset the Date was built with', () => {
    const datetime = new Date('2026-12-09T12:04:05.123-03:00');
    expect(presentSubmittedOrder({ ...order, datetime }).datetime).toBe('2026-12-09T15:04:05.123Z');
  });

  it('keeps the ADR 0002 check as an extra defense: an unrepresentable integer throws', () => {
    expect(() => presentSubmittedOrder({ ...order, size: 2n ** 60n })).toThrow(
      UnrepresentableNumberError,
    );
  });
});

const cancelled: CancelledOrder = {
  id: 12,
  userId: 1,
  instrumentId: 47,
  side: 'BUY',
  type: 'LIMIT',
  status: 'CANCELLED',
  size: 10n,
  price: Money.parse('900.50'),
  datetime: new Date('2026-12-09T15:04:05.123Z'),
};

describe('presentCancelledOrder (cancel-order spec, section 4; plan, P6; AC-CN-07)', () => {
  it('has exactly the fields of the contract, with status CANCELLED and the creation datetime', () => {
    expect(presentCancelledOrder(cancelled)).toStrictEqual({
      id: 12,
      userId: 1,
      instrumentId: 47,
      side: 'BUY',
      type: 'LIMIT',
      status: 'CANCELLED',
      quantity: 10,
      price: 900.5,
      datetime: '2026-12-09T15:04:05.123Z',
    });
  });

  it.each([
    ['a historical MARKET order', 'BUY', 100],
    ['a historical CASH_IN', 'CASH_IN', 1],
    ['a historical CASH_OUT', 'CASH_OUT', 1],
  ] as const)('presents %s as stored (AC-CN-11)', (_, side, price) => {
    const body = presentCancelledOrder({
      ...cancelled,
      side,
      type: 'MARKET',
      price: Money.parse(String(price)),
    });
    expect(body).toMatchObject({ side, type: 'MARKET', status: 'CANCELLED', price });
  });

  it('the lower and upper bounds of P5 are exact JSON numbers, never rounded', () => {
    const lowest = presentCancelledOrder({
      ...cancelled,
      id: 1,
      userId: 1,
      instrumentId: 1,
      size: 1n,
      price: Money.fromCents(1n),
    });
    const largest = presentCancelledOrder({
      ...cancelled,
      id: 2147483647,
      userId: 2147483647,
      instrumentId: 2147483647,
      size: 2147483647n,
      price: Money.fromCents(9999999999n),
    });

    expect(lowest).toMatchObject({ id: 1, userId: 1, instrumentId: 1, quantity: 1, price: 0.01 });
    expect(largest).toMatchObject({
      id: 2147483647,
      userId: 2147483647,
      instrumentId: 2147483647,
      quantity: 2147483647,
      price: 99999999.99,
    });
    const text = JSON.stringify([lowest, largest]);
    expect(text).toContain('"price":0.01');
    expect(text).toContain('"price":99999999.99');
    expect(JSON.parse(text)).toStrictEqual([lowest, largest]);
  });

  it('keeps the ADR 0002 check as an extra defense: an unrepresentable value throws', () => {
    expect(() => presentCancelledOrder({ ...cancelled, size: 2n ** 60n })).toThrow(
      UnrepresentableNumberError,
    );
    expect(() =>
      presentCancelledOrder({ ...cancelled, price: Money.fromCents(2n ** 60n) }),
    ).toThrow(UnrepresentableNumberError);
  });
});
