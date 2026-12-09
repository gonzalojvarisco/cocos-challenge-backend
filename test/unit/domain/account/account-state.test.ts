import { describe, expect, it } from 'vitest';
import {
  availableCash,
  availableShares,
  deriveAccountState,
  type AccountOrder,
  type AccountState,
  type InstrumentBalance,
} from '../../../../src/domain/account/account-state.js';
import { Fraction } from '../../../../src/domain/shared/fraction.js';
import {
  ars,
  buy,
  CASH_ID,
  cashIn,
  cashOut,
  cents,
  expectSameFraction,
  sell,
  STOCK_ID,
} from '../../../support/account-orders.js';

const OTHER_ID = 20;

function balanceOf(state: AccountState, instrumentId = STOCK_ID): InstrumentBalance {
  const balance = state.instruments.get(instrumentId);
  if (balance === undefined) throw new Error(`No balance for instrument ${instrumentId}`);
  return balance;
}

function expectBalance(
  state: AccountState,
  expected: { holding: bigint; reservedShares?: bigint; averageCost: Fraction | null },
  instrumentId = STOCK_ID,
): void {
  const balance = balanceOf(state, instrumentId);
  expect(balance.holding).toBe(expected.holding);
  expect(balance.reservedShares).toBe(expected.reservedShares ?? 0n);
  expectSameFraction(balance.averageCost, expected.averageCost);
}

/** Average cost after applying `orders` one by one: the sequence of D37 examples. */
function averageCostsAfterEach(orders: readonly AccountOrder[]): (Fraction | null)[] {
  return orders.map(
    (_, index) =>
      deriveAccountState(orders.slice(0, index + 1)).instruments.get(STOCK_ID)?.averageCost ?? null,
  );
}

describe('deriveAccountState: cash (A6)', () => {
  it('starts empty: zero cash, no reservations, no instruments', () => {
    const state = deriveAccountState([]);
    expect(state.cashBalance.cents).toBe(0n);
    expect(state.reservedCash.cents).toBe(0n);
    expect(state.instruments.size).toBe(0);
  });

  it('AC-PF-01: a FILLED CASH_IN of 1000 is a cash balance of 1000, and touches no instrument', () => {
    const state = deriveAccountState([cashIn(1000)]);
    expect(state.cashBalance.cents).toBe(cents('1000'));
    expect(availableCash(state).cents).toBe(cents('1000'));
    expect(state.instruments.size).toBe(0);
  });

  it('AC-PF-19: only FILLED cash movements count, CASH_OUT subtracts, and size is in whole pesos', () => {
    const state = deriveAccountState([
      cashIn(1000),
      cashOut(300),
      cashIn(50, { status: 'NEW' }),
      cashIn(60, { status: 'REJECTED' }),
      cashIn(70, { status: 'CANCELLED' }),
      cashOut(80, { status: 'NEW' }),
      cashOut(90, { status: 'REJECTED' }),
      cashOut(95, { status: 'CANCELLED' }),
    ]);
    expect(state.cashBalance.cents).toBe(cents('700'));
    expect(state.reservedCash.cents).toBe(0n);
    expect(availableCash(state).cents).toBe(cents('700'));
  });

  it('INV-B4: a FILLED BUY of q @ p lowers cash by exactly q × p and raises the holding by q', () => {
    const state = deriveAccountState([cashIn(1000), buy(3, '10.01')]);
    expect(state.cashBalance.cents).toBe(cents('1000') - 3n * cents('10.01'));
    expectBalance(state, { holding: 3n, averageCost: ars('10.01') });
  });

  it('INV-B4: a FILLED SELL of q @ p raises cash by exactly q × p and lowers the holding by q', () => {
    const state = deriveAccountState([buy(10, '100.00'), sell(4, '150.00')]);
    expect(state.cashBalance.cents).toBe(-cents('1000') + cents('600'));
    expectBalance(state, { holding: 6n, averageCost: ars('100') });
  });

  it('keeps cents exact: NEW BUYs of 1 @ 0.10 and 1 @ 0.20 reserve exactly 0.30 (AC-PF-10)', () => {
    const state = deriveAccountState([
      buy(1, '0.10', { status: 'NEW' }),
      buy(1, '0.20', { status: 'NEW' }),
    ]);
    expect(state.reservedCash.cents).toBe(30n);
  });
});

describe('deriveAccountState: reservations (D3)', () => {
  it('AC-PF-06: a NEW BUY reserves size × price and changes neither the cash balance nor any holding', () => {
    const state = deriveAccountState([cashIn(2000), buy(10, '100.00', { status: 'NEW' })]);
    expect(state.cashBalance.cents).toBe(cents('2000'));
    expect(state.reservedCash.cents).toBe(cents('1000'));
    expect(availableCash(state).cents).toBe(cents('1000'));
    expect(state.instruments.has(STOCK_ID)).toBe(false);
  });

  it('AC-PF-18: a NEW SELL reserves shares and leaves the holding and the average cost unchanged', () => {
    const state = deriveAccountState([buy(10, '100.00'), sell(4, '150.00', { status: 'NEW' })]);
    expect(state.cashBalance.cents).toBe(-cents('1000'));
    expectBalance(state, { holding: 10n, reservedShares: 4n, averageCost: ars('100') });
  });

  it('a NEW SELL on an instrument without a holding records the reservation alone', () => {
    const state = deriveAccountState([sell(5, '10.00', { status: 'NEW' })]);
    expectBalance(state, { holding: 0n, reservedShares: 5n, averageCost: null });
  });

  it('AC-PF-07: REJECTED and CANCELLED orders change nothing', () => {
    const ignored = (['REJECTED', 'CANCELLED'] as const).flatMap((status) => [
      buy(10, '100.00', { status }),
      sell(5, '100.00', { status }),
    ]);
    const state = deriveAccountState([cashIn(1000), ...ignored]);
    expect(state.cashBalance.cents).toBe(cents('1000'));
    expect(state.reservedCash.cents).toBe(0n);
    expect(state.instruments.size).toBe(0);
  });

  it('keeps balance, reserved cash and available cash apart', () => {
    const state = deriveAccountState([cashIn(100), buy(5, '100.00', { status: 'NEW' })]);
    expect(state.cashBalance.cents).toBe(cents('100'));
    expect(state.reservedCash.cents).toBe(cents('500'));
    expect(availableCash(state).cents).toBe(-cents('400'));
  });
});

describe('deriveAccountState: average cost (D2)', () => {
  it('AC-PF-03: BUYs of 10 @ 100 and 10 @ 200 average 150', () => {
    const state = deriveAccountState([buy(10, '100.00'), buy(10, '200.00')]);
    expectBalance(state, { holding: 20n, averageCost: ars('150') });
  });

  it('AC-PF-04: a partial SELL keeps the average cost', () => {
    const state = deriveAccountState([buy(10, '100.00'), sell(4, '150.00')]);
    expectBalance(state, { holding: 6n, averageCost: ars('100') });
  });

  it('AC-PF-05: selling to zero closes the position, and the next BUY starts a new average', () => {
    const closed = deriveAccountState([buy(10, '100.00'), sell(10, '150.00')]);
    expectBalance(closed, { holding: 0n, averageCost: null });

    const reopened = deriveAccountState([buy(10, '100.00'), sell(10, '150.00'), buy(5, '200.00')]);
    expectBalance(reopened, { holding: 5n, averageCost: ars('200') });
  });

  it('AC-PF-24: keeps a non-terminating average exact, never rounded (30.02 / 3)', () => {
    const state = deriveAccountState([buy(1, '10.00'), buy(2, '10.01')]);
    expectBalance(state, { holding: 3n, averageCost: ars('30.02').divide(Fraction.of(3n)) });
  });

  it('expresses the average in ARS per share: a BUY of 1 @ 10.00 averages 10, not 1000', () => {
    const averageCost = balanceOf(deriveAccountState([buy(1, '10.00')])).averageCost;
    expect([averageCost?.numerator, averageCost?.denominator]).toEqual([10n, 1n]);
  });

  it('keeps averages separate per instrument', () => {
    const state = deriveAccountState([
      buy(10, '100.00'),
      buy(1, '7.00', { instrumentId: OTHER_ID }),
      buy(10, '200.00'),
    ]);
    expectBalance(state, { holding: 20n, averageCost: ars('150') });
    expectBalance(state, { holding: 1n, averageCost: ars('7') }, OTHER_ID);
  });

  it('D35: applies the orders in the order given, never re-sorting them', () => {
    const asGiven = deriveAccountState([buy(10, '100.00'), sell(10, '150.00'), buy(5, '200.00')]);
    expectBalance(asGiven, { holding: 5n, averageCost: ars('200') });

    const swapped = deriveAccountState([buy(10, '100.00'), buy(5, '200.00'), sell(10, '150.00')]);
    expectBalance(swapped, { holding: 5n, averageCost: ars('2000').divide(Fraction.of(15n)) });
  });
});

describe('deriveAccountState: holdings that went below zero (D37, spec section 3)', () => {
  // Common history: FILLED BUY 20 @ 10, then FILLED SELL 30 @ 12: holding −10, no average cost.
  const common = [cashIn(1000), buy(20, '10.00'), sell(30, '12.00')];

  it('AC-PF-29: the common history leaves a holding of −10 with no average cost', () => {
    const state = deriveAccountState(common);
    expectBalance(state, { holding: -10n, averageCost: null });
    expect(state.cashBalance.cents).toBe(cents('1160'));
  });

  it('E1: BUY 15 @ 20 opens a position of 5 at 20', () => {
    expectBalance(deriveAccountState([...common, buy(15, '20.00')]), {
      holding: 5n,
      averageCost: ars('20'),
    });
  });

  it('E2: no average while the holding stays ≤ 0, then the opening BUY sets it to 40', () => {
    const history = [...common, buy(4, '20.00'), buy(4, '30.00'), buy(6, '40.00')];
    expect(averageCostsAfterEach(history).slice(3)).toEqual([null, null, ars('40')]);
    expectBalance(deriveAccountState(history), { holding: 4n, averageCost: ars('40') });
  });

  it('E3: BUY 5 @ 20 leaves −5 with no average; BUY 10 @ 30 opens at 30', () => {
    const history = [...common, buy(5, '20.00'), buy(10, '30.00')];
    expect(averageCostsAfterEach(history).slice(3)).toEqual([null, ars('30')]);
  });

  it('E4: the opening BUY sets 20, then D2 averages the next BUY: (2 × 20 + 2 × 30) / 4 = 25', () => {
    const history = [...common, buy(12, '20.00'), buy(2, '30.00')];
    expect(averageCostsAfterEach(history).slice(3)).toEqual([ars('20'), ars('25')]);
    expectBalance(deriveAccountState(history), { holding: 4n, averageCost: ars('25') });
  });

  it('E5: a BUY to exactly zero leaves no average and divides by nothing; the next BUY opens at 30', () => {
    const history = [...common, buy(10, '20.00'), buy(5, '30.00')];
    expect(averageCostsAfterEach(history).slice(3)).toEqual([null, ars('30')]);
    expectBalance(deriveAccountState(history.slice(0, 4)), { holding: 0n, averageCost: null });
  });

  it('E6: BUY 20 @ 5 opens a position of 10 at 5, so the cost basis is positive', () => {
    expectBalance(deriveAccountState([...common, buy(20, '5.00')]), {
      holding: 10n,
      averageCost: ars('5'),
    });
  });

  it('a SELL from a non-positive holding leaves no average cost', () => {
    expectBalance(deriveAccountState([sell(3, '10.00'), sell(2, '10.00')]), {
      holding: -5n,
      averageCost: null,
    });
  });
});

describe('deriveAccountState: the cash instrument (D39)', () => {
  it('AC-PF-39: a historical SELL on the cash instrument raises the cash balance and leaves a negative holding', () => {
    const state = deriveAccountState([cashIn(1000), sell(10, '1.00', { instrumentId: CASH_ID })]);
    expect(state.cashBalance.cents).toBe(cents('1010'));
    expectBalance(state, { holding: -10n, averageCost: null }, CASH_ID);
  });

  it('a historical BUY on the cash instrument lowers the cash balance and creates a holding of it', () => {
    const state = deriveAccountState([cashIn(1000), buy(10, '1.00', { instrumentId: CASH_ID })]);
    expect(state.cashBalance.cents).toBe(cents('990'));
    expectBalance(state, { holding: 10n, averageCost: ars('1') }, CASH_ID);
  });
});

describe('availableShares: holding − reserved shares (D3)', () => {
  it('is the holding when nothing is reserved', () => {
    const state = deriveAccountState([buy(10, '1.00'), sell(3, '1.00')]);
    expect(availableShares(state, STOCK_ID)).toBe(7n);
  });

  it('subtracts the shares reserved by NEW SELLs of the instrument', () => {
    const state = deriveAccountState([
      buy(10, '1.00'),
      sell(4, '1.00', { status: 'NEW' }),
      sell(2, '1.00', { status: 'NEW', instrumentId: OTHER_ID }),
    ]);
    expect(availableShares(state, STOCK_ID)).toBe(6n);
    expect(availableShares(state, OTHER_ID)).toBe(-2n);
  });

  it('ignores REJECTED and CANCELLED orders, NEW BUYs and FILLED cash movements', () => {
    const state = deriveAccountState([
      cashIn(100),
      buy(10, '1.00'),
      buy(5, '1.00', { status: 'NEW' }),
      ...(['REJECTED', 'CANCELLED'] as const).flatMap((status) => [
        buy(7, '1.00', { status }),
        sell(9, '1.00', { status }),
      ]),
    ]);
    expect(availableShares(state, STOCK_ID)).toBe(10n);
  });

  it('is zero for an instrument no order touched', () => {
    expect(availableShares(deriveAccountState([buy(10, '1.00')]), OTHER_ID)).toBe(0n);
  });

  it('is negative with inconsistent historical data (D31)', () => {
    const state = deriveAccountState([
      buy(5, '1.00'),
      sell(3, '1.00'),
      sell(4, '1.00', { status: 'NEW' }),
    ]);
    expect(availableShares(state, STOCK_ID)).toBe(-2n);
  });
});

describe('deriveAccountState: purity', () => {
  it('does not modify its input', () => {
    const orders = Object.freeze(
      [cashIn(1000), buy(10, '100.00'), sell(4, '150.00', { status: 'NEW' })].map((order) =>
        Object.freeze(order),
      ),
    );
    const before = orders.map((order) => ({ ...order, price: order.price.cents }));

    deriveAccountState(orders);

    expect(orders.map((order) => ({ ...order, price: order.price.cents }))).toEqual(before);
  });

  it('gives the same result for the same input, and shares no state between calls', () => {
    const orders = [cashIn(1000), buy(10, '100.00'), sell(4, '150.00', { status: 'NEW' })];
    const first = deriveAccountState(orders);
    deriveAccountState([sell(7, '1.00', { status: 'NEW' })]);
    const second = deriveAccountState(orders);

    expect(second.cashBalance.cents).toBe(first.cashBalance.cents);
    expect(second.instruments).not.toBe(first.instruments);
    expectBalance(second, { holding: 10n, reservedShares: 4n, averageCost: ars('100') });
    expect(deriveAccountState([buy(1, '1.00')]).instruments.get(STOCK_ID)?.reservedShares).toBe(0n);
  });
});
