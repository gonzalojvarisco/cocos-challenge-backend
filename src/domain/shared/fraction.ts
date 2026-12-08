import { DomainError } from './domain-error.js';

/**
 * An exact rational number (ADR 0002), used for the average cost, the cost
 * basis and the return, whose divisions do not always terminate.
 *
 * Always canonical: the denominator is positive, the sign is carried by the
 * numerator, and both are reduced by their greatest common divisor. Equal
 * values therefore have equal numerators and denominators, and zero is 0/1.
 */
export class Fraction {
  private constructor(
    readonly numerator: bigint,
    readonly denominator: bigint,
  ) {}

  /** numerator / denominator, in canonical form. A zero denominator throws. */
  static of(numerator: bigint, denominator = 1n): Fraction {
    if (denominator === 0n) {
      throw new DomainError('fraction denominator must not be zero');
    }
    const sign = denominator < 0n ? -1n : 1n;
    const divisor = greatestCommonDivisor(abs(numerator), abs(denominator));
    return new Fraction((sign * numerator) / divisor, (sign * denominator) / divisor);
  }

  add(other: Fraction): Fraction {
    return Fraction.of(
      this.numerator * other.denominator + other.numerator * this.denominator,
      this.denominator * other.denominator,
    );
  }

  subtract(other: Fraction): Fraction {
    return Fraction.of(
      this.numerator * other.denominator - other.numerator * this.denominator,
      this.denominator * other.denominator,
    );
  }

  multiply(other: Fraction): Fraction {
    return Fraction.of(this.numerator * other.numerator, this.denominator * other.denominator);
  }

  /** Division by a zero fraction throws. */
  divide(other: Fraction): Fraction {
    if (other.numerator === 0n) {
      throw new DomainError('division by zero');
    }
    return Fraction.of(this.numerator * other.denominator, this.denominator * other.numerator);
  }

  /** -1, 0 or 1 as this value is less than, equal to or greater than `other`. */
  compare(other: Fraction): -1 | 0 | 1 {
    // Denominators are positive, so cross-multiplying keeps the order.
    return signOf(this.numerator * other.denominator - other.numerator * this.denominator);
  }

  /** -1, 0 or 1 as this value is negative, zero or positive. */
  sign(): -1 | 0 | 1 {
    return signOf(this.numerator);
  }
}

function signOf(value: bigint): -1 | 0 | 1 {
  if (value < 0n) return -1;
  return value > 0n ? 1 : 0;
}

function abs(value: bigint): bigint {
  return value < 0n ? -value : value;
}

/** Euclid's algorithm on non-negative values; gcd(0, d) is d. */
function greatestCommonDivisor(a: bigint, b: bigint): bigint {
  while (b !== 0n) {
    [a, b] = [b, a % b];
  }
  return a;
}
