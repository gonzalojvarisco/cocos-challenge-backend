import type { Money } from '../../../domain/shared/money.js';

const INTEGER_MIN = -2147483648n;
const INTEGER_MAX = 2147483647n;

/** A value that a column cannot represent exactly. The message never contains it. */
export class UnrepresentableValueError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnrepresentableValueError';
  }
}

/**
 * An amount as `NUMERIC` text, exact and never through `number` (ADR 0002),
 * for example `1200.00` or `-0.13`. PostgreSQL rejects it if it exceeds the
 * column's precision; it is never rounded.
 */
export function toNumericText(money: Money): string {
  const sign = money.cents < 0n ? '-' : '';
  const magnitude = money.cents < 0n ? -money.cents : money.cents;
  const units = (magnitude / 100n).toString();
  const decimals = (magnitude % 100n).toString().padStart(2, '0');
  return `${sign}${units}.${decimals}`;
}

/** A quantity for an `INTEGER` column; exact, because its range fits a `number`. */
export function toIntegerColumn(value: bigint): number {
  if (value < INTEGER_MIN || value > INTEGER_MAX) {
    throw new UnrepresentableValueError('value does not fit an INTEGER column');
  }
  return Number(value);
}
