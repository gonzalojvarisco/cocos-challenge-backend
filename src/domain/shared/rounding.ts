import { DomainError } from './domain-error.js';
import type { Fraction } from './fraction.js';

/**
 * Rounds `value` to `decimals` places, HALF_UP with ties away from zero
 * (D27, D34): 0.125 → 0.13 and −0.125 → −0.13.
 *
 * Returns the rounded value scaled by 10^decimals as an integer: with 2
 * decimals, hundredths. A value that rounds to zero returns 0, which has no
 * negative form in `bigint`. Applied once, only by presenters (ADR 0002).
 */
export function roundHalfUp(value: Fraction, decimals: number): bigint {
  if (!Number.isSafeInteger(decimals) || decimals < 0) {
    throw new DomainError('decimal places must be a non-negative integer');
  }
  const scaled = value.numerator * 10n ** BigInt(decimals);
  const magnitude = scaled < 0n ? -scaled : scaled;
  // floor(|scaled| / denominator + 1/2), exact in integers.
  const rounded = (2n * magnitude + value.denominator) / (2n * value.denominator);
  return scaled < 0n ? -rounded : rounded;
}
