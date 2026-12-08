import { describe, expect, it } from 'vitest';
import {
  deriveAccountState,
  type AccountOrder,
} from '../../../../src/domain/account/account-state.js';
import { detectFinancialInconsistency } from '../../../../src/domain/account/financial-consistency.js';
import { buy, CASH_ID, cashIn, cashOut, sell } from '../../../support/account-orders.js';

const inconsistent = (orders: readonly AccountOrder[]): boolean =>
  detectFinancialInconsistency(deriveAccountState(orders));

describe('detectFinancialInconsistency (D31)', () => {
  it('is false for a user with no orders', () => {
    expect(inconsistent([])).toBe(false);
  });

  it('is false for consistent data, including availability exactly zero (INV-N3)', () => {
    expect(inconsistent([cashIn(1000), buy(10, '100.00')])).toBe(false);
    expect(inconsistent([cashIn(1000), buy(10, '100.00', { status: 'NEW' })])).toBe(false);
    expect(inconsistent([buy(10, '1.00'), cashIn(10), sell(10, '2.00', { status: 'NEW' })])).toBe(
      false,
    );
  });

  it('AC-PF-12: is true for a negative cash balance', () => {
    expect(inconsistent([cashIn(100), cashOut(101)])).toBe(true);
  });

  it('AC-PF-28: is true when reserved cash exceeds the cash balance', () => {
    expect(inconsistent([cashIn(100), buy(5, '100.00', { status: 'NEW' })])).toBe(true);
  });

  it('AC-PF-29: is true for a negative holding', () => {
    expect(inconsistent([cashIn(1000), buy(20, '1.00'), sell(30, '1.00')])).toBe(true);
  });

  it('is true when reserved shares exceed the holding', () => {
    expect(inconsistent([cashIn(1000), buy(10, '1.00'), sell(11, '1.00', { status: 'NEW' })])).toBe(
      true,
    );
  });

  it('is true for a NEW SELL on an instrument without a holding', () => {
    expect(inconsistent([cashIn(1000), sell(1, '1.00', { status: 'NEW' })])).toBe(true);
  });

  it('ignores REJECTED and CANCELLED orders', () => {
    expect(
      inconsistent([
        cashIn(10),
        buy(100, '100.00', { status: 'REJECTED' }),
        sell(100, '1.00', { status: 'CANCELLED' }),
      ]),
    ).toBe(false);
  });
});

describe('detectFinancialInconsistency on the cash instrument (D39)', () => {
  it('AC-PF-39: is true for a historical SELL on the cash instrument without a holding of it', () => {
    expect(inconsistent([cashIn(1000), sell(10, '1.00', { instrumentId: CASH_ID })])).toBe(true);
  });

  it('is false for a positive holding of the cash instrument: the documented limitation', () => {
    expect(inconsistent([cashIn(1000), buy(10, '1.00', { instrumentId: CASH_ID })])).toBe(false);
  });
});
