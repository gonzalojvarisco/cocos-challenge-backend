import { describe, expect, it } from 'vitest';
import { DomainError } from '../../../../src/domain/shared/domain-error.js';
import { Fraction } from '../../../../src/domain/shared/fraction.js';
import { Money } from '../../../../src/domain/shared/money.js';

const cents = (text: string): bigint => Money.parse(text).cents;

describe('Money.parse', () => {
  it.each([
    ['0', 0n],
    ['0.5', 50n],
    ['0.50', 50n],
    ['0.01', 1n],
    ['10.00', 1000n],
    ['123', 12300n],
    ['-5.00', -500n],
    ['-0.01', -1n],
    ['-0.00', 0n],
    ['99999999.99', 9999999999n],
    ['123456789012345678901234.56', 12345678901234567890123456n],
  ])('reads %s as %s cents', (text, expected) => {
    expect(cents(text)).toBe(expected);
  });

  it.each([
    'NaN',
    'Infinity',
    '-Infinity',
    '',
    ' 1',
    '1 ',
    ' 1.50 ',
    '\n1',
    '1\n',
    '1.50\n',
    '\r1',
    '1\r',
    '1\r\n',
    '\t1',
    '1\t',
    '1.\n50',
    '+1',
    '1e2',
    '1E2',
    '1.234',
    '1.',
    '.5',
    '01',
    '-',
    '--1',
    '1,50',
    '0x10',
    '١٢',
  ])('rejects the string %j', (text) => {
    expect(() => Money.parse(text)).toThrow(DomainError);
  });

  it.each([NaN, Infinity, 10, 10n, null, undefined, {}, ['1']])(
    'rejects the non-string value %s',
    (value) => {
      expect(() => Money.parse(value)).toThrow(DomainError);
    },
  );

  it('never puts the rejected input in the error', () => {
    const input = '777.777';
    let error: unknown;
    try {
      Money.parse(input);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(DomainError);
    const domainError = error as DomainError;
    expect(domainError.message).toBe('invalid decimal amount');
    expect(domainError.stack).not.toContain(input);
    expect(JSON.stringify({ ...domainError })).not.toContain(input);
  });
});

describe('Money arithmetic', () => {
  it('adds 0.10 and 0.20 exactly (AC-PF-10, INV-N1)', () => {
    expect(Money.parse('0.10').add(Money.parse('0.20')).cents).toBe(30n);
  });

  it('subtracts and adds with signs', () => {
    expect(Money.parse('1.00').subtract(Money.parse('2.50')).cents).toBe(-150n);
    expect(Money.parse('-1.00').add(Money.parse('-0.25')).cents).toBe(-125n);
    expect(Money.parse('-1.00').subtract(Money.parse('-0.25')).cents).toBe(-75n);
  });

  it('undoes an addition with a subtraction', () => {
    const amounts = ['0', '0.01', '-3.75', '99999999.99', '-99999999.99'].map((t) =>
      Money.parse(t),
    );
    for (const a of amounts) {
      for (const b of amounts) {
        expect(a.add(b).subtract(b).cents).toBe(a.cents);
      }
    }
  });

  it('multiplies by a quantity: 5 × 120.00 is 60000 cents', () => {
    expect(Money.parse('120.00').multiply(5n).cents).toBe(60000n);
    expect(Money.parse('-0.50').multiply(3n).cents).toBe(-150n);
    expect(Money.parse('10.00').multiply(0n).cents).toBe(0n);
  });

  it('multiplies exactly beyond 2^53', () => {
    // The largest price NUMERIC(10, 2) stores, times the largest INT size.
    const product = Money.parse('99999999.99').multiply(2147483647n);
    expect(product.cents).toBe(21474836467852516353n);
    expect(product.cents > 2n ** 53n).toBe(true);
  });

  it('never mutates its operands', () => {
    const a = Money.parse('1.00');
    a.add(Money.parse('2.00'));
    a.subtract(Money.parse('2.00'));
    a.multiply(3n);
    expect(a.cents).toBe(100n);
  });
});

describe('Money comparison', () => {
  it('compares amounts', () => {
    expect(Money.parse('1.00').compare(Money.parse('1.01'))).toBe(-1);
    expect(Money.parse('1.10').compare(Money.parse('1.1'))).toBe(0);
    expect(Money.parse('-1.00').compare(Money.parse('-2.00'))).toBe(1);
  });

  it('reports negative and positive amounts, and zero as neither', () => {
    expect(Money.parse('-0.01').isNegative()).toBe(true);
    expect(Money.parse('-0.01').isPositive()).toBe(false);
    expect(Money.parse('0.01').isPositive()).toBe(true);
    expect(Money.parse('0.01').isNegative()).toBe(false);
    expect(Money.parse('0').isNegative()).toBe(false);
    expect(Money.parse('0').isPositive()).toBe(false);
  });
});

describe('Money units (portfolio plan, section 6)', () => {
  it('converts cents to ARS only through toFraction: 10.00 is 10', () => {
    const value = Money.parse('10.00').toFraction();
    expect([value.numerator, value.denominator]).toEqual([10n, 1n]);
  });

  it('keeps the cents exact in ARS: 0.01 is 1/100 and -12.34 is -617/50', () => {
    expect(Money.parse('0.01').toFraction().compare(Fraction.of(1n, 100n))).toBe(0);
    const negative = Money.parse('-12.34').toFraction();
    expect([negative.numerator, negative.denominator]).toEqual([-617n, 50n]);
  });

  it('converts whole pesos to cents: 1000 pesos are 100000 cents', () => {
    expect(Money.fromWholeUnits(1000n).cents).toBe(100000n);
    expect(Money.fromWholeUnits(-300n).cents).toBe(-30000n);
  });

  it('keeps cents as given', () => {
    expect(Money.fromCents(12345n).cents).toBe(12345n);
    expect(Money.fromCents(12345n).toFraction().compare(Fraction.of(12345n, 100n))).toBe(0);
  });
});
