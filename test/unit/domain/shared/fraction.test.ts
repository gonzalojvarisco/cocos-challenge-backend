import { describe, expect, it } from 'vitest';
import { DomainError } from '../../../../src/domain/shared/domain-error.js';
import { Fraction } from '../../../../src/domain/shared/fraction.js';

const f = (numerator: bigint, denominator = 1n): Fraction => Fraction.of(numerator, denominator);

function expectParts(value: Fraction, numerator: bigint, denominator: bigint): void {
  expect([value.numerator, value.denominator]).toEqual([numerator, denominator]);
}

function expectSame(actual: Fraction, expected: Fraction): void {
  expectParts(actual, expected.numerator, expected.denominator);
}

const TWO_POW_53 = 2n ** 53n;
const TWO_POW_64 = 2n ** 64n;

/** Values with mixed signs, non-terminating decimals and magnitudes beyond 2^64. */
const SAMPLES: readonly Fraction[] = [
  f(0n),
  f(1n),
  f(-1n),
  f(1n, 3n),
  f(-2n, 7n),
  f(800n, 801n),
  f(3002n, 300n),
  f(TWO_POW_64 + 1n, 3n),
  f(-(TWO_POW_53 + 1n), TWO_POW_64 - 1n),
];
const NON_ZERO_SAMPLES = SAMPLES.filter((value) => value.sign() !== 0);

describe('Fraction normalization', () => {
  it('reduces numerator and denominator by their greatest common divisor', () => {
    expectParts(f(6n, 4n), 3n, 2n);
    expectParts(f(100n, 10n), 10n, 1n);
    expectParts(f(3002n, 300n), 1501n, 150n);
  });

  it('carries the sign in the numerator and keeps the denominator positive', () => {
    expectParts(f(1n, -2n), -1n, 2n);
    expectParts(f(-1n, -2n), 1n, 2n);
    expectParts(f(-1n, 2n), -1n, 2n);
  });

  it('represents zero as 0/1 whatever the denominator', () => {
    expectParts(f(0n), 0n, 1n);
    expectParts(f(0n, 5n), 0n, 1n);
    expectParts(f(0n, -7n), 0n, 1n);
  });

  it('gives equal values the same numerator and denominator', () => {
    expectSame(f(2n, 4n), f(-3n, -6n));
    expectSame(f(-10n, 20n), f(1n, -2n));
  });

  it('defaults the denominator to 1', () => {
    expectParts(f(42n), 42n, 1n);
  });

  it('rejects a zero denominator with a static message', () => {
    expect(() => f(1n, 0n)).toThrow(DomainError);
    expect(() => f(1n, 0n)).toThrow('fraction denominator must not be zero');
  });

  it('normalizes values far beyond 2^64', () => {
    const big = TWO_POW_64 * 3n;
    expectParts(f(big, 6n), TWO_POW_64 / 2n, 1n);
    expectParts(f(-big, big * 2n), -1n, 2n);
  });
});

describe('Fraction arithmetic', () => {
  it('adds, subtracts, multiplies and divides exactly', () => {
    expectSame(f(1n, 3n).add(f(1n, 6n)), f(1n, 2n));
    expectSame(f(1n, 3n).subtract(f(1n, 2n)), f(-1n, 6n));
    expectSame(f(2n, 3n).multiply(f(3n, 4n)), f(1n, 2n));
    expectSame(f(2n, 3n).divide(f(4n, 9n)), f(3n, 2n));
  });

  it('applies the rule of signs in every operation', () => {
    const negative = f(-1n, 2n);
    const positive = f(1n, 3n);
    expectSame(negative.add(positive), f(-1n, 6n));
    expectSame(negative.subtract(positive), f(-5n, 6n));
    expectSame(positive.subtract(negative), f(5n, 6n));
    expectSame(negative.multiply(positive), f(-1n, 6n));
    expectSame(negative.multiply(negative), f(1n, 4n));
    expectSame(negative.divide(positive), f(-3n, 2n));
    expectSame(negative.divide(negative), f(1n));
    expectSame(positive.divide(negative), f(-2n, 3n));
  });

  it('rejects division by zero with a static message', () => {
    expect(() => f(1n).divide(f(0n))).toThrow(DomainError);
    expect(() => f(1n).divide(f(0n, 5n))).toThrow('division by zero');
  });

  it('stays exact beyond 2^53 and 2^64', () => {
    const a = f(TWO_POW_64 + 1n);
    const b = f(TWO_POW_53 + 1n);
    expectSame(a.multiply(b), f((TWO_POW_64 + 1n) * (TWO_POW_53 + 1n)));
    expectSame(a.add(f(1n, TWO_POW_64)), f((TWO_POW_64 + 1n) * TWO_POW_64 + 1n, TWO_POW_64));
    expectSame(a.divide(b), f(TWO_POW_64 + 1n, TWO_POW_53 + 1n));
  });

  it('never mutates its operands', () => {
    const a = f(1n, 3n);
    const b = f(1n, 6n);
    a.add(b);
    a.subtract(b);
    a.multiply(b);
    a.divide(b);
    expectParts(a, 1n, 3n);
    expectParts(b, 1n, 6n);
  });
});

describe('Fraction identities and inverse operations', () => {
  it.each(SAMPLES)('a + 0 = a, a × 1 = a and a − a = 0 (sample %#)', (a) => {
    expectSame(a.add(f(0n)), a);
    expectSame(a.multiply(f(1n)), a);
    expectSame(a.subtract(a), f(0n));
  });

  it.each(NON_ZERO_SAMPLES)('a / a = 1 (sample %#)', (a) => {
    expectSame(a.divide(a), f(1n));
  });

  it('addition and multiplication are commutative', () => {
    for (const a of SAMPLES) {
      for (const b of SAMPLES) {
        expectSame(a.add(b), b.add(a));
        expectSame(a.multiply(b), b.multiply(a));
      }
    }
  });

  it('subtraction undoes addition and division undoes multiplication', () => {
    for (const a of SAMPLES) {
      for (const b of SAMPLES) {
        expectSame(a.add(b).subtract(b), a);
        if (b.sign() !== 0) expectSame(a.multiply(b).divide(b), a);
      }
    }
  });
});

describe('Fraction comparison', () => {
  it('compares by value, including negatives and equal values written differently', () => {
    expect(f(1n, 3n).compare(f(1n, 2n))).toBe(-1);
    expect(f(1n, 2n).compare(f(1n, 3n))).toBe(1);
    expect(f(2n, 4n).compare(f(1n, 2n))).toBe(0);
    expect(f(-1n, 2n).compare(f(-1n, 3n))).toBe(-1);
    expect(f(-1n, 3n).compare(f(1n, 3n))).toBe(-1);
  });

  it('distinguishes values that differ by less than 1 / 2^64', () => {
    const a = f(TWO_POW_64, TWO_POW_64 + 1n);
    const b = f(TWO_POW_64 + 1n, TWO_POW_64 + 2n);
    expect(a.compare(b)).toBe(-1);
    expect(b.compare(a)).toBe(1);
  });

  it('reports the sign', () => {
    expect(f(-3n, 4n).sign()).toBe(-1);
    expect(f(0n).sign()).toBe(0);
    expect(f(3n, -4n).sign()).toBe(-1);
    expect(f(-3n, -4n).sign()).toBe(1);
  });
});
