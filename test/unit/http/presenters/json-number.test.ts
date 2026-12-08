import { describe, expect, it } from 'vitest';
import {
  decimalToJsonNumber,
  formatHundredths,
  integerToJsonNumber,
  UnrepresentableNumberError,
} from '../../../../src/http/presenters/json-number.js';

/*
 * The JSON number check of the ADR 0002 implementation note (Q14). Values are
 * given in hundredths, as the presenter passes them: cents, or hundredths of a
 * percentage point.
 */

/** '1234.56' → 123456n, written exactly, never through `number`. */
function hundredths(decimal: string): bigint {
  const [units = '', fraction = ''] = decimal.replace('-', '').split('.');
  const magnitude = BigInt(units) * 100n + BigInt(fraction.padEnd(2, '0'));
  return decimal.startsWith('-') ? -magnitude : magnitude;
}

function expectRefused(action: () => unknown): void {
  let caught: unknown;
  try {
    action();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(UnrepresentableNumberError);
  const error = caught as UnrepresentableNumberError;
  expect(error.message).toBe('value cannot be represented exactly as a JSON number');
  expect(error.name).toBe('UnrepresentableNumberError');
  // No property holds the value: `name` is its only own property.
  expect(Object.keys(error)).toEqual(['name']);
}

describe('formatHundredths', () => {
  it.each([
    [0n, '0', '0.00'],
    [1n, '0.01', '0.01'],
    [10n, '0.1', '0.10'],
    [13n, '0.13', '0.13'],
    [100n, '1', '1.00'],
    [123456n, '1234.56', '1234.56'],
    [120000n, '1200', '1200.00'],
    [-1n, '-0.01', '-0.01'],
    [-13n, '-0.13', '-0.13'],
    [-120050n, '-1200.5', '-1200.50'],
  ])('%s hundredths → %s (canonical) and %s (2 decimals)', (value, canonical, twoDecimals) => {
    expect(formatHundredths(value)).toEqual({ canonical, twoDecimals });
  });

  it('formats zero as 0, never -0 (D34, AC-PF-26)', () => {
    expect(formatHundredths(-0n).canonical).toBe('0');
  });
});

describe('decimalToJsonNumber: values that pass', () => {
  it.each([
    '0',
    '0.1',
    '0.13',
    '-0.13',
    '0.3',
    '1100',
    '-400',
    '99999999.99',
    '9999999999999.99', // just below 10^13: within the conservative limit
    '-9999999999999.99',
  ])('emits %s exactly', (decimal) => {
    const value = decimalToJsonNumber(hundredths(decimal));
    expect(JSON.stringify(value)).toBe(decimal);
  });

  it('emits 0.10 + 0.20 as 0.3: the decimal is exact although the double is not (AC-PF-10)', () => {
    const value = decimalToJsonNumber(10n + 20n);
    expect(JSON.stringify(value)).toBe('0.3');
    expect(value.toFixed(2)).toBe('0.30');
  });

  it('emits 199999999980000000 exactly, above 10^13: a check, not a threshold (AC-PF-35)', () => {
    const value = decimalToJsonNumber(hundredths('199999999980000000'));
    expect(JSON.stringify(value)).toBe('199999999980000000');
    expect(JSON.stringify(decimalToJsonNumber(hundredths('-199999999980000000')))).toBe(
      '-199999999980000000',
    );
  });

  it('never returns -0', () => {
    expect(Object.is(decimalToJsonNumber(0n), 0)).toBe(true);
    expect(Object.is(decimalToJsonNumber(-0n), 0)).toBe(true);
  });
});

describe('decimalToJsonNumber: values that are refused (ADR 0002 counterexamples)', () => {
  it('refuses 1234567890123456.75: condition 2 holds, but its JSON text is 1234567890123456.8', () => {
    const value = Number('1234567890123456.75');
    expect(value.toFixed(2)).toBe('1234567890123456.75');
    expect(JSON.stringify(value)).toBe('1234567890123456.8');
    expectRefused(() => decimalToJsonNumber(hundredths('1234567890123456.75')));
  });

  it('refuses 1234567890123456.80: condition 1 holds, but it formats as 1234567890123456.75', () => {
    const value = Number('1234567890123456.8');
    expect(JSON.stringify(value)).toBe('1234567890123456.8');
    expect(value.toFixed(2)).toBe('1234567890123456.75');
    expectRefused(() => decimalToJsonNumber(hundredths('1234567890123456.80')));
  });

  it('refuses 214748364678525163.53, whose JSON text would be 214748364678525150 (AC-PF-27)', () => {
    expect(JSON.stringify(Number('214748364678525163.53'))).toBe('214748364678525150');
    expectRefused(() => decimalToJsonNumber(hundredths('214748364678525163.53')));
    expectRefused(() => decimalToJsonNumber(hundredths('-214748364678525163.53')));
  });

  it('refuses values whose double needs an exponent', () => {
    expectRefused(() => decimalToJsonNumber(10n ** 23n));
  });
});

describe('integerToJsonNumber', () => {
  const MAX = BigInt(Number.MAX_SAFE_INTEGER);

  it.each([0n, 1n, -1n, 2147483647n, MAX, -MAX])('emits %s', (value) => {
    expect(integerToJsonNumber(value)).toBe(Number(value));
  });

  it('refuses MAX_SAFE_INTEGER + 1 and -(MAX_SAFE_INTEGER + 1)', () => {
    expectRefused(() => integerToJsonNumber(MAX + 1n));
    expectRefused(() => integerToJsonNumber(-MAX - 1n));
  });
});
