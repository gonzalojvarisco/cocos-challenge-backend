import { describe, expect, it } from 'vitest';
import type { SubmittedOrder } from '../../../../src/application/use-cases/submitted-order.js';
import { Money } from '../../../../src/domain/shared/money.js';
import { UnrepresentableNumberError } from '../../../../src/http/presenters/json-number.js';
import { presentSubmittedOrder } from '../../../../src/http/presenters/order-presenter.js';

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
