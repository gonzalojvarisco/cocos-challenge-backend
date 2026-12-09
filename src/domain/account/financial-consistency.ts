import { availableCash, availableShares, type AccountState } from './account-state.js';

/**
 * Whether the user is in financial inconsistency (D31): the available cash is
 * negative, or the available shares (holding − reserved shares) of any
 * instrument are. The cash instrument is checked like any other, although it
 * is never listed as a position (D39). Only historical data can cause it.
 */
export function detectFinancialInconsistency(state: AccountState): boolean {
  if (availableCash(state).isNegative()) {
    return true;
  }
  for (const instrumentId of state.instruments.keys()) {
    if (availableShares(state, instrumentId) < 0n) {
      return true;
    }
  }
  return false;
}
