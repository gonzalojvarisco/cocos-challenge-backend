import { describe, expect, it } from 'vitest';
import { DomainError } from '../../../../src/domain/shared/domain-error.js';
import { Fraction } from '../../../../src/domain/shared/fraction.js';
import { Money } from '../../../../src/domain/shared/money.js';
import { roundHalfUp } from '../../../../src/domain/shared/rounding.js';

const f = (numerator: bigint, denominator = 1n): Fraction => Fraction.of(numerator, denominator);
const ars = (text: string): Fraction => Money.parse(text).toFraction();
const HUNDRED = f(100n);

/** Return (%) = (market value − cost basis) / cost basis × 100 (D1). */
function returnPercent(marketValue: Fraction, costBasis: Fraction): Fraction {
  return marketValue.subtract(costBasis).divide(costBasis).multiply(HUNDRED);
}

describe('roundHalfUp to 2 decimals (D27, D34)', () => {
  it.each([
    ['0.125', f(1n, 8n), 13n],
    ['-0.125', f(-1n, 8n), -13n],
    ['0.005', f(1n, 200n), 1n],
    ['-0.005', f(-1n, 200n), -1n],
    ['0.1249…', f(1249n, 10000n), 12n],
    ['-0.1249…', f(-1249n, 10000n), -12n],
    ['1/3', f(1n, 3n), 33n],
    ['2/3', f(2n, 3n), 67n],
    ['-2/3', f(-2n, 3n), -67n],
    ['20', f(20n), 2000n],
    ['0', f(0n), 0n],
  ])('rounds %s to %s hundredths', (_label, value, expected) => {
    expect(roundHalfUp(value, 2)).toBe(expected);
  });

  it('rounds a tiny negative value to plain zero, never a negative zero (AC-PF-26)', () => {
    const rounded = roundHalfUp(f(-125n, 100000n), 2); // −0.00125
    expect(rounded).toBe(0n);
    expect(Object.is(rounded, 0n)).toBe(true);
  });

  it('rounds values far beyond 2^64', () => {
    const big = 2n ** 64n;
    expect(roundHalfUp(f(big * 1000n + 5n, 1000n), 2)).toBe(big * 100n + 1n); // …005 rounds up
    expect(roundHalfUp(f(-(big * 1000n + 5n), 1000n), 2)).toBe(-(big * 100n + 1n));
    expect(roundHalfUp(f(big * 1000n + 4n, 1000n), 2)).toBe(big * 100n);
  });

  it('rounds to other numbers of decimals', () => {
    expect(roundHalfUp(f(5n, 2n), 0)).toBe(3n);
    expect(roundHalfUp(f(-5n, 2n), 0)).toBe(-3n);
    expect(roundHalfUp(f(1n, 3n), 4)).toBe(3333n);
  });

  it.each([-1, 1.5, NaN, Infinity])('rejects %s decimal places', (decimals) => {
    expect(() => roundHalfUp(f(1n), decimals)).toThrow(DomainError);
  });
});

describe('returns computed exactly, then rounded once', () => {
  it('ADR 0002 worked example: average 800/801 after a partial sale gives 0.13, not 0.12', () => {
    // BUY 799 @ 1.00 and BUY 2 @ 0.50: average (799 × 1 + 2 × 0.5) / 801 = 800/801.
    const averageCost = ars('1.00')
      .multiply(f(799n))
      .add(ars('0.50').multiply(f(2n)))
      .divide(f(801n));
    expect([averageCost.numerator, averageCost.denominator]).toEqual([800n, 801n]);

    // SELL 267 leaves 534 shares at the same average; latest price 1.00.
    const quantity = f(534n);
    const exact = returnPercent(ars('1.00').multiply(quantity), averageCost.multiply(quantity));
    expect(exact.compare(f(1n, 8n))).toBe(0); // exactly 0.125 %
    expect(roundHalfUp(exact, 2)).toBe(13n);
  });

  it('AC-PF-24: the exact average 30.02 / 3 gives 0.13; a rounded average would give 0.10', () => {
    const quantity = f(3n);
    const averageCost = ars('10.00')
      .add(ars('10.01').multiply(f(2n)))
      .divide(quantity);
    const latestPrice = ars('10.02');

    const exact = returnPercent(latestPrice.multiply(quantity), averageCost.multiply(quantity));
    expect(roundHalfUp(exact, 2)).toBe(13n);

    const roundedAverage = ars('10.01');
    expect(roundHalfUp(returnPercent(latestPrice, roundedAverage), 2)).toBe(10n);
  });

  it('AC-PF-25: a tie at ±0.125 % rounds away from zero', () => {
    const cost = ars('800.00');
    expect(roundHalfUp(returnPercent(ars('799.00'), cost), 2)).toBe(-13n);
    expect(roundHalfUp(returnPercent(ars('801.00'), cost), 2)).toBe(13n);
  });

  it('AC-PF-02: the return is 20 percentage points, not 2000 or 0.2 (units)', () => {
    const quantity = f(5n);
    const exact = returnPercent(ars('120.00').multiply(quantity), ars('100.00').multiply(quantity));
    expect(exact.compare(f(20n))).toBe(0);
    expect(roundHalfUp(exact, 2)).toBe(2000n);
  });
});
