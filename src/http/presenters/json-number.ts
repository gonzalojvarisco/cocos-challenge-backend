/**
 * A value that cannot be emitted as an exact JSON number (ADR 0002,
 * implementation note; portfolio plan, T9). It is not an `ApplicationError`:
 * the error handler answers a generic 500 and logs only its type and stack.
 * The message is static and no property holds the value.
 */
export class UnrepresentableNumberError extends Error {
  constructor() {
    super('value cannot be represented exactly as a JSON number');
    this.name = 'UnrepresentableNumberError';
  }
}

const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);

/**
 * A decimal with 2 decimals, given in hundredths (cents, or hundredths of a
 * percentage point), as a JSON number. Emitted only if both conditions of the
 * ADR 0002 implementation note hold for its exact decimal string `s`:
 *
 * 1. the JSON text of `Number(s)` is the canonical form of `s`;
 * 2. `Number(s)` formatted to 2 decimals is `s` with 2 decimals.
 *
 * Otherwise it throws `UnrepresentableNumberError`; nothing is rounded.
 */
export function decimalToJsonNumber(hundredths: bigint): number {
  const { canonical, twoDecimals } = formatHundredths(hundredths);
  const value = Number(canonical);
  if (JSON.stringify(value) !== canonical || value.toFixed(2) !== twoDecimals) {
    throw new UnrepresentableNumberError();
  }
  return value;
}

/** An integer as a JSON number, only within ±`Number.MAX_SAFE_INTEGER` (ADR 0002). */
export function integerToJsonNumber(value: bigint): number {
  if (value > MAX_SAFE || value < -MAX_SAFE) {
    throw new UnrepresentableNumberError();
  }
  return Number(value);
}

/**
 * The exact decimal string of `hundredths / 100`, in two forms:
 * - `canonical`: no trailing fractional zeros, no exponent, `0` for zero (so
 *   never `-0`), for example `1200`, `0.1`, `-0.13`;
 * - `twoDecimals`: always 2 decimals, for example `1200.00`, `0.10`, `-0.13`.
 */
export function formatHundredths(hundredths: bigint): { canonical: string; twoDecimals: string } {
  const sign = hundredths < 0n ? '-' : '';
  const magnitude = hundredths < 0n ? -hundredths : hundredths;
  const units = (magnitude / 100n).toString();
  const decimals = (magnitude % 100n).toString().padStart(2, '0');
  const fraction = decimals.replace(/0+$/, '');
  return {
    canonical: `${sign}${units}${fraction === '' ? '' : `.${fraction}`}`,
    twoDecimals: `${sign}${units}.${decimals}`,
  };
}
