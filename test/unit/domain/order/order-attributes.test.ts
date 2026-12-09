import { describe, expect, it } from 'vitest';
import {
  parseOrderSide,
  parseOrderStatus,
  parseOrderType,
} from '../../../../src/domain/order/order-attributes.js';
import { DomainError } from '../../../../src/domain/shared/domain-error.js';

describe('parseOrderSide', () => {
  it.each(['BUY', 'SELL', 'CASH_IN', 'CASH_OUT'])('accepts %s', (side) => {
    expect(parseOrderSide(side)).toBe(side);
  });

  it.each(['buy', ' BUY', 'BUY ', '', 'MARKET', 'NEW', 'CASH'])('rejects %j', (value) => {
    expect(() => parseOrderSide(value)).toThrow(DomainError);
  });

  it('never echoes the rejected value', () => {
    expect(() => parseOrderSide('SHORT_SELL')).toThrow(/^unknown order side$/);
  });
});

describe('parseOrderStatus', () => {
  it.each(['NEW', 'FILLED', 'REJECTED', 'CANCELLED'])('accepts %s', (status) => {
    expect(parseOrderStatus(status)).toBe(status);
  });

  it.each(['filled', 'FILLED ', '', 'CANCELED', 'BUY', 'PARTIALLY_FILLED'])(
    'rejects %j',
    (value) => {
      expect(() => parseOrderStatus(value)).toThrow(DomainError);
    },
  );

  it('never echoes the rejected value', () => {
    expect(() => parseOrderStatus('EXPIRED')).toThrow(/^unknown order status$/);
  });
});

describe('parseOrderType', () => {
  it.each(['MARKET', 'LIMIT'])('accepts %s', (type) => {
    expect(parseOrderType(type)).toBe(type);
  });

  it.each(['market', 'LIMIT ', '', 'STOP', 'BUY', 'NEW'])('rejects %j', (value) => {
    expect(() => parseOrderType(value)).toThrow(DomainError);
  });

  it('never echoes the rejected value', () => {
    expect(() => parseOrderType('STOP_LIMIT')).toThrow(/^unknown order type$/);
  });
});
