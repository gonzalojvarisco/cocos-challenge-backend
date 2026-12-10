import { describe, expect, it } from 'vitest';
import { DomainError } from '../../../../src/domain/shared/domain-error.js';
import {
  InvalidStoredDataError,
  toAccountOrder,
  toStoredOrder,
  type OrderRow,
  type StoredOrderRow,
} from '../../../../src/infrastructure/persistence/repositories/drizzle-order-repository.js';

/*
 * The preconditions of AccountOrder, checked when a row is mapped. The ADR 0006
 * constraints keep such rows out of the database, so they are tested here
 * rather than through PostgreSQL.
 */

const VALID: OrderRow = {
  instrumentId: 7,
  side: 'BUY',
  status: 'FILLED',
  size: 5,
  price: '100.25',
};

describe('toAccountOrder', () => {
  it('maps a valid row exactly', () => {
    const order = toAccountOrder(VALID);
    expect(order).toMatchObject({ instrumentId: 7, side: 'BUY', status: 'FILLED', size: 5n });
    expect(order.price.cents).toBe(10025n);
  });

  it('keeps the largest INT size and NUMERIC(10, 2) price exact', () => {
    const order = toAccountOrder({ ...VALID, size: 2147483647, price: '99999999.99' });
    expect(order.size).toBe(2147483647n);
    expect(order.price.cents).toBe(9999999999n);
  });

  it.each([0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])(
    'rejects a size of %s',
    (size) => {
      expect(() => toAccountOrder({ ...VALID, size })).toThrow(
        new InvalidStoredDataError('stored order size is not a positive integer'),
      );
    },
  );

  it.each(['0', '0.00', '-1.00'])('rejects a price of %s, which is not positive', (price) => {
    expect(() => toAccountOrder({ ...VALID, price })).toThrow(
      new InvalidStoredDataError('stored order price is not positive'),
    );
  });

  it.each(['abc', '', '1e2', '1.234', 'NaN', ' 1.00'])(
    'rejects a price text of %j without reading it as a number',
    (price) => {
      expect(() => toAccountOrder({ ...VALID, price })).toThrow(DomainError);
    },
  );

  it.each([
    ['side', { side: 'SHORT' }],
    ['status', { status: 'EXPIRED' }],
  ])('rejects an unknown %s', (_label, change) => {
    expect(() => toAccountOrder({ ...VALID, ...change })).toThrow(DomainError);
  });

  it('never puts the stored value in the error', () => {
    for (const row of [
      { ...VALID, size: -987654 },
      { ...VALID, price: '-987654.32' },
      { ...VALID, price: '987654.321' },
      { ...VALID, side: 'X987654' },
    ]) {
      let error: unknown;
      try {
        toAccountOrder(row);
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(Error);
      expect(String((error as Error).stack)).not.toContain('987654');
      expect(JSON.stringify({ ...(error as Error) })).not.toContain('987654');
    }
  });

  it('does not modify the row', () => {
    const row = Object.freeze({ ...VALID });
    toAccountOrder(row);
    expect(row).toEqual(VALID);
  });
});

describe('toStoredOrder (cancel-order plan, P2)', () => {
  const ROW: StoredOrderRow = {
    ...VALID,
    id: 12,
    userId: 3,
    type: 'LIMIT',
    status: 'NEW',
    datetime: new Date('2026-12-09T15:04:05.123Z'),
  };

  it('maps every column exactly', () => {
    const order = toStoredOrder(ROW);
    expect(order).toMatchObject({
      id: 12,
      userId: 3,
      instrumentId: 7,
      side: 'BUY',
      type: 'LIMIT',
      status: 'NEW',
      size: 5n,
      datetime: ROW.datetime,
    });
    expect(order.price.cents).toBe(10025n);
  });

  it.each([
    ['a cash movement', { side: 'CASH_IN', type: 'MARKET', price: '1.00' }],
    ['the largest INT size and NUMERIC(10, 2) price', { size: 2147483647, price: '99999999.99' }],
  ])('keeps a valid historical row: %s', (_label, change) => {
    expect(() => toStoredOrder({ ...ROW, ...change })).not.toThrow();
  });

  it('applies the checks of toAccountOrder', () => {
    expect(() => toStoredOrder({ ...ROW, size: 0 })).toThrow(
      new InvalidStoredDataError('stored order size is not a positive integer'),
    );
    expect(() => toStoredOrder({ ...ROW, price: '0.00' })).toThrow(
      new InvalidStoredDataError('stored order price is not positive'),
    );
    expect(() => toStoredOrder({ ...ROW, side: 'SHORT' })).toThrow(DomainError);
  });

  it('rejects an invalid datetime, such as a timestamp outside the range of a JavaScript date', () => {
    expect(() => toStoredOrder({ ...ROW, datetime: new Date(Number.NaN) })).toThrow(
      new InvalidStoredDataError('stored order datetime is not a valid date'),
    );
  });

  it('rejects an unknown type without echoing it', () => {
    expect(() => toStoredOrder({ ...ROW, type: 'X987654' })).toThrow(
      new DomainError('unknown order type'),
    );
  });
});
