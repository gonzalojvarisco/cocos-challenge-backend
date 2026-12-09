import { describe, expect, it } from 'vitest';
import { DomainError } from '../../../../src/domain/shared/domain-error.js';
import { Money } from '../../../../src/domain/shared/money.js';
import {
  toIntegerColumn,
  toNumericText,
  UnrepresentableValueError,
} from '../../../../src/infrastructure/persistence/repositories/column-values.js';
import { InvalidStoredDataError } from '../../../../src/infrastructure/persistence/repositories/drizzle-order-repository.js';
import {
  toRecordedSubmission,
  type SubmissionRow,
} from '../../../../src/infrastructure/persistence/repositories/drizzle-order-submission-repository.js';

/*
 * Values written to and read from orders and order_submissions (ADR 0002,
 * ADR 0007). The constraints keep invalid rows out of the database, so the
 * read-side checks are tested here rather than through PostgreSQL.
 */

describe('toNumericText', () => {
  it.each([
    ['0.01', '0.01'],
    ['0.10', '0.10'],
    ['1000.05', '1000.05'],
    ['1000', '1000.00'],
    ['99999999.99', '99999999.99'],
    ['-0.13', '-0.13'],
    ['-12.30', '-12.30'],
    ['0', '0.00'],
  ])('writes %s as %s, exactly', (input, expected) => {
    expect(toNumericText(Money.parse(input))).toBe(expected);
  });

  it('round-trips through Money.parse for any cents', () => {
    for (const cents of [1n, 5n, 9n, 10n, 99n, 100n, 101n, 123456789n, 9999999999n, -7n]) {
      expect(Money.parse(toNumericText(Money.fromCents(cents))).cents).toBe(cents);
    }
  });
});

describe('toIntegerColumn', () => {
  it.each([1n, 2147483647n, -2147483648n, 0n])('converts %s exactly', (value) => {
    expect(toIntegerColumn(value)).toBe(Number(value));
  });

  it.each([2147483648n, -2147483649n, 9007199254740993n])(
    'refuses %s, outside the INTEGER range, without echoing it',
    (value) => {
      expect(() => toIntegerColumn(value)).toThrow(UnrepresentableValueError);
      expect(() => toIntegerColumn(value)).toThrow(/^value does not fit an INTEGER column$/);
    },
  );
});

const VALID: SubmissionRow = {
  orderId: 11,
  instrumentId: 7,
  side: 'SELL',
  type: 'MARKET',
  size: 5,
  price: '100.25',
  datetime: new Date('2026-03-04T05:06:07.123Z'),
  amount: '505.00',
  status: 'FILLED',
};

describe('toRecordedSubmission', () => {
  it('maps a valid row exactly', () => {
    const recorded = toRecordedSubmission(VALID);

    expect(recorded.order).toMatchObject({
      id: 11,
      instrumentId: 7,
      side: 'SELL',
      type: 'MARKET',
      size: 5n,
      datetime: VALID.datetime,
    });
    expect(recorded.order.price.cents).toBe(10025n);
    expect(recorded.amount?.cents).toBe(50500n);
    expect(recorded.originalStatus).toBe('FILLED');
  });

  it('maps a NULL amount to null (quantity mode)', () => {
    expect(toRecordedSubmission({ ...VALID, amount: null }).amount).toBeNull();
  });

  it.each([
    ['a zero size', { size: 0 }, 'stored order size is not a positive integer'],
    ['a fractional size', { size: 1.5 }, 'stored order size is not a positive integer'],
    ['a zero price', { price: '0.00' }, 'stored order price is not positive'],
    ['a zero amount', { amount: '0.00' }, 'stored submission amount is not positive'],
    ['a negative amount', { amount: '-1.00' }, 'stored submission amount is not positive'],
    ['a cash side', { side: 'CASH_IN' }, 'stored submitted order side is not a trade side'],
    [
      'a cancelled status',
      { status: 'CANCELLED' },
      'stored submission status is not an original status',
    ],
  ])('refuses %s', (_case, override, message) => {
    expect(() => toRecordedSubmission({ ...VALID, ...override })).toThrow(InvalidStoredDataError);
    expect(() => toRecordedSubmission({ ...VALID, ...override })).toThrow(message);
  });

  it.each([
    ['an unknown side', { side: 'HOLD' }],
    ['an unknown type', { type: 'STOP' }],
    ['an unknown status', { status: 'PENDING' }],
    ['a NaN price', { price: 'NaN' }],
    ['a NaN amount', { amount: 'NaN' }],
  ])('refuses %s as invalid domain data', (_case, override) => {
    expect(() => toRecordedSubmission({ ...VALID, ...override })).toThrow(DomainError);
  });
});
