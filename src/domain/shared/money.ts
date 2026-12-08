import { DomainError } from './domain-error.js';
import { Fraction } from './fraction.js';

const CENTS_PER_UNIT = 100n;

/**
 * A decimal amount with at most 2 decimals: the form PostgreSQL returns for
 * `NUMERIC(10, 2)`. No exponent, no leading `+`, no leading zeros, no spaces.
 */
const DECIMAL_AMOUNT = /^(-?)(0|[1-9][0-9]*)(?:\.([0-9]{1,2}))?$/;

/**
 * An exact amount of ARS, held as an integer number of cents (ADR 0002).
 * It never goes through `number`, so binary floating point cannot alter it.
 *
 * Units (portfolio plan, section 6): `cents` are cents of ARS. `toFraction`
 * is the only conversion to ARS, and `fromWholeUnits` the only conversion from
 * whole pesos.
 */
export class Money {
  private constructor(readonly cents: bigint) {}

  static fromCents(cents: bigint): Money {
    return new Money(cents);
  }

  /** Whole pesos, as in the size of a cash movement (A6). */
  static fromWholeUnits(units: bigint): Money {
    return new Money(units * CENTS_PER_UNIT);
  }

  /**
   * Parses a decimal amount with at most 2 decimals, such as `NUMERIC` text.
   * Anything else is rejected, including `NaN`, `Infinity`, exponents and
   * non-string values. The error never contains the rejected input.
   */
  static parse(text: unknown): Money {
    const match = typeof text === 'string' ? DECIMAL_AMOUNT.exec(text) : null;
    if (match === null) {
      throw new DomainError('invalid decimal amount');
    }
    const [, sign, units = '', decimals = ''] = match;
    const cents = BigInt(units) * CENTS_PER_UNIT + BigInt(decimals.padEnd(2, '0'));
    return new Money(sign === '-' ? -cents : cents);
  }

  add(other: Money): Money {
    return new Money(this.cents + other.cents);
  }

  subtract(other: Money): Money {
    return new Money(this.cents - other.cents);
  }

  /** This amount times a whole quantity, such as size × price. */
  multiply(quantity: bigint): Money {
    return new Money(this.cents * quantity);
  }

  /** -1, 0 or 1 as this amount is less than, equal to or greater than `other`. */
  compare(other: Money): -1 | 0 | 1 {
    if (this.cents < other.cents) return -1;
    return this.cents > other.cents ? 1 : 0;
  }

  isNegative(): boolean {
    return this.cents < 0n;
  }

  isPositive(): boolean {
    return this.cents > 0n;
  }

  /** The amount in ARS as an exact fraction: cents / 100. */
  toFraction(): Fraction {
    return Fraction.of(this.cents, CENTS_PER_UNIT);
  }
}
