import { describe, expect, it } from 'vitest';
import {
  availableCash,
  availableShares,
  deriveAccountState,
  type AccountOrder,
  type AccountState,
} from '../../../../src/domain/account/account-state.js';
import { detectFinancialInconsistency } from '../../../../src/domain/account/financial-consistency.js';
import type { OrderType, TradeSide } from '../../../../src/domain/order/order-attributes.js';
import {
  assertStorableOrder,
  checkComputedQuantity,
  evaluateOrder,
  MAX_ORDER_SIZE,
  MAX_PRICE_CENTS,
  quantityFromAmount,
  type EvaluatedStatus,
  type OrderToEvaluate,
} from '../../../../src/domain/order/order-evaluation.js';
import { DomainError } from '../../../../src/domain/shared/domain-error.js';
import { Money } from '../../../../src/domain/shared/money.js';
import {
  buy,
  CASH_ID,
  cashIn,
  cashOut,
  cents,
  sell,
  STOCK_ID,
} from '../../../support/account-orders.js';

const OTHER_ID = 20;
const money = (amount: string): Money => Money.parse(amount);
const MAX_PRICE = '99999999.99';

function newOrder(
  side: TradeSide,
  type: OrderType,
  size: bigint | number,
  price: string,
  instrumentId = STOCK_ID,
): OrderToEvaluate {
  return { side, type, instrumentId, size: BigInt(size), price: money(price) };
}

/** The status of an order of each type, so every case checks MARKET and LIMIT alike. */
function statuses(
  side: TradeSide,
  size: bigint | number,
  price: string,
  history: readonly AccountOrder[],
  instrumentId = STOCK_ID,
): { MARKET: EvaluatedStatus; LIMIT: EvaluatedStatus } {
  const state = deriveAccountState(history);
  return {
    MARKET: evaluateOrder(newOrder(side, 'MARKET', size, price, instrumentId), state),
    LIMIT: evaluateOrder(newOrder(side, 'LIMIT', size, price, instrumentId), state),
  };
}

const ACCEPTED = { MARKET: 'FILLED', LIMIT: 'NEW' } as const;
const REJECTED = { MARKET: 'REJECTED', LIMIT: 'REJECTED' } as const;

/** The history after persisting the evaluated order with its status, as unit 7 will. */
function after(
  history: readonly AccountOrder[],
  order: OrderToEvaluate,
  status: EvaluatedStatus,
): AccountState {
  return deriveAccountState([
    ...history,
    {
      instrumentId: order.instrumentId,
      side: order.side,
      status,
      size: order.size,
      price: order.price,
    },
  ]);
}

describe('quantityFromAmount: the exact floor (D7, D44, INV-N2)', () => {
  it('AC-OR-18: 1000.00 @ 300.00 is 3 shares; the remaining 100.00 is unused', () => {
    expect(quantityFromAmount(money('1000.00'), money('300.00'))).toBe(3n);
  });

  it('INV-N2: 0.30 / 0.10 is exactly 3, with no binary floating point error', () => {
    expect(quantityFromAmount(money('0.30'), money('0.10'))).toBe(3n);
  });

  it('an exact multiple has no remainder: 100.00 @ 100.00 is 1', () => {
    expect(quantityFromAmount(money('100.00'), money('100.00'))).toBe(1n);
  });

  it('floors and never rounds: 1999.99 @ 1000.00 is 1, and 0.05 @ 0.10 is 0', () => {
    expect(quantityFromAmount(money('1999.99'), money('1000.00'))).toBe(1n);
    expect(quantityFromAmount(money('0.05'), money('0.10'))).toBe(0n);
  });

  it('never rounds up: 1000.01 @ 1000.00 is 1', () => {
    expect(quantityFromAmount(money('1000.01'), money('1000.00'))).toBe(1n);
  });

  it('spec section 5: 99.99 @ 100 is 0 shares', () => {
    expect(quantityFromAmount(money('99.99'), money('100'))).toBe(0n);
  });

  it('spec section 5: 21474836.47 @ 0.01 is the maximum, and 21474836.48 @ 0.01 one above it', () => {
    expect(quantityFromAmount(money('21474836.47'), money('0.01'))).toBe(MAX_ORDER_SIZE);
    expect(quantityFromAmount(money('21474836.48'), money('0.01'))).toBe(MAX_ORDER_SIZE + 1n);
  });

  it('stays exact at the input limits (D42)', () => {
    expect(quantityFromAmount(money(MAX_PRICE), money('0.01'))).toBe(MAX_PRICE_CENTS);
    expect(quantityFromAmount(money(MAX_PRICE), money(MAX_PRICE))).toBe(1n);
    expect(quantityFromAmount(money('0.01'), money(MAX_PRICE))).toBe(0n);
  });

  it('throws for an amount or a price that is not positive: an internal defense', () => {
    expect(() => quantityFromAmount(money('0'), money('1.00'))).toThrow(DomainError);
    expect(() => quantityFromAmount(money('-1.00'), money('1.00'))).toThrow(DomainError);
    expect(() => quantityFromAmount(money('1.00'), money('0'))).toThrow(DomainError);
    expect(() => quantityFromAmount(money('1.00'), money('-0.01'))).toThrow(DomainError);
  });
});

describe('checkComputedQuantity: zero and above the maximum are different outcomes (D9, D42)', () => {
  it('AC-OR-19: 0 shares is "zero"', () => {
    expect(checkComputedQuantity(0n)).toBe('zero');
  });

  it('AC-OR-19: more than 2147483647 shares is "above-maximum"', () => {
    expect(checkComputedQuantity(MAX_ORDER_SIZE + 1n)).toBe('above-maximum');
    expect(checkComputedQuantity(MAX_PRICE_CENTS)).toBe('above-maximum');
  });

  it('accepts every quantity from 1 to 2147483647', () => {
    expect(checkComputedQuantity(1n)).toBe('valid');
    expect(checkComputedQuantity(MAX_ORDER_SIZE)).toBe('valid');
    expect(MAX_ORDER_SIZE).toBe(2147483647n);
  });

  it('throws for a negative quantity, which quantityFromAmount cannot compute', () => {
    expect(() => checkComputedQuantity(-1n)).toThrow(DomainError);
  });
});

describe('evaluateOrder: BUY against the available cash (D3, D19, INV-B1, INV-N3)', () => {
  it('AC-OR-09, INV-N3: a cost exactly equal to the available cash is accepted', () => {
    expect(statuses('BUY', 10, '100.00', [cashIn(1000)])).toEqual(ACCEPTED);
  });

  it('a cost 0.01 above the available cash is REJECTED', () => {
    expect(statuses('BUY', 1, '1000.01', [cashIn(1000)])).toEqual(REJECTED);
    expect(statuses('BUY', 10, '100.00', [cashIn(1000), cashOut(1)])).toEqual(REJECTED);
  });

  it('with no cash at all, any BUY is REJECTED', () => {
    expect(statuses('BUY', 1, '0.01', [])).toEqual(REJECTED);
  });

  it('AC-OR-08: NEW BUYs reserve cash: 500 of 1000 reserved leaves room for 5 @ 100, not 6', () => {
    const history = [cashIn(1000), buy(5, '100.00', { status: 'NEW' })];
    expect(statuses('BUY', 5, '100.00', history)).toEqual(ACCEPTED);
    expect(statuses('BUY', 6, '100.00', history)).toEqual(REJECTED);
  });

  it('FILLED BUYs spend cash and FILLED SELLs return it', () => {
    const history = [cashIn(1000), buy(4, '100.00'), sell(1, '50.00')];
    expect(statuses('BUY', 65, '10.00', history)).toEqual(ACCEPTED);
    expect(statuses('BUY', 651, '1.00', history)).toEqual(REJECTED);
  });

  it('a BUY needs no holding, and holdings do not pay for it', () => {
    expect(statuses('BUY', 1, '10.00', [cashIn(10)])).toEqual(ACCEPTED);
    expect(statuses('BUY', 1, '10.00', [cashIn(10), buy(100, '0.01')])).toEqual(REJECTED);
  });

  it('AC-OR-18: an amount above the cash is accepted when the cost of its floor fits', () => {
    // 1000.00 @ 300.00 is 3 shares costing 900.00: within 950.00, though the amount is not.
    const size = quantityFromAmount(money('1000.00'), money('300.00'));
    expect(statuses('BUY', size, '300.00', [cashIn(950)])).toEqual(ACCEPTED);
    expect(statuses('BUY', size, '300.00', [cashIn(900)])).toEqual(ACCEPTED);
    expect(statuses('BUY', size, '300.00', [cashIn(900), cashOut(1)])).toEqual(REJECTED);
  });
});

describe('evaluateOrder: SELL against the available shares (D3, D19, INV-B2, INV-N3)', () => {
  it('selling exactly the available shares is accepted', () => {
    expect(statuses('SELL', 10, '100.00', [buy(10, '1.00')])).toEqual(ACCEPTED);
  });

  it('one share more than available is REJECTED', () => {
    expect(statuses('SELL', 11, '100.00', [buy(10, '1.00')])).toEqual(REJECTED);
    expect(statuses('SELL', 1, '100.00', [])).toEqual(REJECTED);
  });

  it('AC-OR-07, CS-07: NEW SELLs reserve shares: with 5 of 10 reserved, 5 more fit and 6 do not', () => {
    const history = [buy(10, '1.00'), sell(5, '1.00', { status: 'NEW' })];
    expect(statuses('SELL', 5, '100.00', history)).toEqual(ACCEPTED);
    expect(statuses('SELL', 6, '100.00', history)).toEqual(REJECTED);
  });

  it('counts FILLED SELLs against the holding', () => {
    const history = [buy(10, '1.00'), sell(4, '1.00')];
    expect(statuses('SELL', 6, '1.00', history)).toEqual(ACCEPTED);
    expect(statuses('SELL', 7, '1.00', history)).toEqual(REJECTED);
  });

  it('checks the shares of its own instrument only', () => {
    const history = [buy(10, '1.00', { instrumentId: OTHER_ID })];
    expect(statuses('SELL', 1, '1.00', history)).toEqual(REJECTED);
    expect(statuses('SELL', 10, '1.00', history, OTHER_ID)).toEqual(ACCEPTED);
  });

  it('needs no cash: a SELL is judged on shares, not on its proceeds or the cash', () => {
    expect(statuses('SELL', 10, '99999999.99', [buy(10, '0.01'), cashOut(1)])).toEqual(ACCEPTED);
  });

  it('AC-OR-18: a SELL by amount sells the floor of amount / price', () => {
    const size = quantityFromAmount(money('1000.00'), money('300.00'));
    expect(statuses('SELL', size, '300.00', [buy(3, '1.00')])).toEqual(ACCEPTED);
    expect(statuses('SELL', size, '300.00', [buy(2, '1.00')])).toEqual(REJECTED);
  });
});

describe('evaluateOrder: the resulting status (INV-O4, INV-M4)', () => {
  it('a covered MARKET order is FILLED and a covered LIMIT order is NEW, on both sides', () => {
    const history = [cashIn(1000), buy(10, '1.00')];
    const state = deriveAccountState(history);
    expect(evaluateOrder(newOrder('BUY', 'MARKET', 1, '1.00'), state)).toBe('FILLED');
    expect(evaluateOrder(newOrder('BUY', 'LIMIT', 1, '1.00'), state)).toBe('NEW');
    expect(evaluateOrder(newOrder('SELL', 'MARKET', 1, '1.00'), state)).toBe('FILLED');
    expect(evaluateOrder(newOrder('SELL', 'LIMIT', 1, '1.00'), state)).toBe('NEW');
  });

  it('AC-OR-15: a LIMIT order stays NEW whatever its price: no market price is consulted', () => {
    const history = [cashIn(1000000), buy(10, '1.00')];
    expect(statuses('BUY', 1, '0.01', history).LIMIT).toBe('NEW');
    expect(statuses('BUY', 1, MAX_PRICE, [cashIn(100000000)]).LIMIT).toBe('NEW');
    expect(statuses('SELL', 1, MAX_PRICE, history).LIMIT).toBe('NEW');
  });

  it('an uncovered order is REJECTED whatever its type, on both sides', () => {
    expect(statuses('BUY', 2, '1.00', [cashIn(1)])).toEqual(REJECTED);
    expect(statuses('SELL', 2, '1.00', [buy(1, '1.00')])).toEqual(REJECTED);
  });
});

describe('evaluateOrder: what each status leaves behind (INV-B1, INV-B2, INV-B5, AC-OR-14)', () => {
  it('an accepted order at the limit leaves the available balance at exactly zero, never below', () => {
    const cash = [cashIn(1000)];
    const marketBuy = newOrder('BUY', 'MARKET', 10, '100.00');
    const limitBuy = newOrder('BUY', 'LIMIT', 10, '100.00');
    const s1 = after(cash, marketBuy, evaluateOrder(marketBuy, deriveAccountState(cash)));
    const s2 = after(cash, limitBuy, evaluateOrder(limitBuy, deriveAccountState(cash)));
    expect(availableCash(s1).cents).toBe(0n);
    expect(availableCash(s2).cents).toBe(0n);
    expect(detectFinancialInconsistency(s1)).toBe(false);
    expect(detectFinancialInconsistency(s2)).toBe(false);

    const shares = [buy(10, '1.00'), cashIn(10)];
    const marketSell = newOrder('SELL', 'MARKET', 10, '5.00');
    const limitSell = newOrder('SELL', 'LIMIT', 10, '5.00');
    const s3 = after(shares, marketSell, evaluateOrder(marketSell, deriveAccountState(shares)));
    const s4 = after(shares, limitSell, evaluateOrder(limitSell, deriveAccountState(shares)));
    expect(availableShares(s3, STOCK_ID)).toBe(0n);
    expect(availableShares(s4, STOCK_ID)).toBe(0n);
    expect(detectFinancialInconsistency(s3)).toBe(false);
    expect(detectFinancialInconsistency(s4)).toBe(false);
  });

  it('AC-OR-05, AC-OR-14, INV-B5: a REJECTED order changes no cash, holding or reservation', () => {
    const history = [cashIn(100), buy(3, '1.00'), sell(1, '1.00', { status: 'NEW' })];
    const before = deriveAccountState(history);
    for (const order of [
      newOrder('BUY', 'MARKET', 1, '100.01'),
      newOrder('BUY', 'LIMIT', 1, '100.01'),
      newOrder('SELL', 'MARKET', 3, '1.00'),
      newOrder('SELL', 'LIMIT', 3, '1.00'),
    ]) {
      const status = evaluateOrder(order, before);
      expect(status).toBe('REJECTED');
      expect(after(history, order, status)).toEqual(before);
    }
  });

  it('does not modify the account state it evaluates', () => {
    const state = deriveAccountState([cashIn(1000), buy(10, '1.00', { status: 'NEW' })]);
    const snapshot = structuredClone(state);
    evaluateOrder(newOrder('BUY', 'MARKET', 1, '1.00'), state);
    evaluateOrder(newOrder('SELL', 'LIMIT', 1, '1.00'), state);
    expect(state).toEqual(snapshot);
  });
});

describe('evaluateOrder: inconsistent historical data (D29, D30, D31, INV-B6)', () => {
  it('a negative cash balance rejects any BUY: it would worsen it', () => {
    const history = [cashIn(100), cashOut(200)];
    expect(statuses('BUY', 1, '0.01', history)).toEqual(REJECTED);
  });

  it('a negative cash balance does not block a covered SELL, which improves it', () => {
    const history = [buy(10, '1.00'), cashOut(500)];
    expect(statuses('SELL', 10, '1.00', history)).toEqual(ACCEPTED);
  });

  it('AC-PF-28: reserved cash above the balance rejects any BUY, and still allows a covered SELL', () => {
    const history = [cashIn(100), buy(5, '100.00', { status: 'NEW' }), buy(2, '1.00')];
    expect(statuses('BUY', 1, '0.01', history)).toEqual(REJECTED);
    expect(statuses('SELL', 2, '1.00', history)).toEqual(ACCEPTED);
  });

  it('DB1: a negative holding rejects any SELL of it, and allows a BUY that raises it', () => {
    const history = [cashIn(1000), buy(20, '1.00'), sell(30, '1.00')];
    expect(availableShares(deriveAccountState(history), STOCK_ID)).toBe(-10n);
    expect(statuses('SELL', 1, '1.00', history)).toEqual(REJECTED);
    expect(statuses('BUY', 5, '1.00', history)).toEqual(ACCEPTED);
  });

  it('reserved shares above the holding reject any SELL of the instrument', () => {
    const history = [buy(5, '1.00'), sell(8, '1.00', { status: 'NEW' })];
    expect(statuses('SELL', 1, '1.00', history)).toEqual(REJECTED);
  });

  it('an inconsistency in another instrument neither blocks nor allows the order', () => {
    // Cash 100 + 10 − 5 = 105; a holding of −10 in the other instrument.
    const history = [cashIn(100), sell(10, '1.00', { instrumentId: OTHER_ID }), buy(5, '1.00')];
    expect(detectFinancialInconsistency(deriveAccountState(history))).toBe(true);
    expect(statuses('SELL', 5, '1.00', history)).toEqual(ACCEPTED);
    expect(statuses('SELL', 6, '1.00', history)).toEqual(REJECTED);
    expect(statuses('BUY', 105, '1.00', history)).toEqual(ACCEPTED);
    expect(statuses('BUY', 106, '1.00', history)).toEqual(REJECTED);
  });

  it('D39: a negative holding of the cash instrument does not block a BUY of a stock', () => {
    const history = [cashIn(100), sell(5, '1.00', { instrumentId: CASH_ID })];
    expect(availableShares(deriveAccountState(history), CASH_ID)).toBe(-5n);
    expect(statuses('BUY', 105, '1.00', history)).toEqual(ACCEPTED);
    expect(statuses('BUY', 106, '1.00', history)).toEqual(REJECTED);
  });
});

describe('evaluateOrder: limits and exactness (D42, INV-N1, INV-N3)', () => {
  // 2147483647 × 9999999999 cents, above the 64-bit integer maximum (9223372036854775807).
  const largestCost = MAX_ORDER_SIZE * MAX_PRICE_CENTS;
  const stateWithCash = (centsOfCash: bigint): AccountState => ({
    cashBalance: Money.fromCents(centsOfCash),
    reservedCash: Money.fromCents(0n),
    instruments: new Map(),
  });

  it('compares a cost beyond 64 bits exactly: equal is accepted, one cent short is REJECTED', () => {
    expect(largestCost).toBe(21474836467852516353n);
    expect(largestCost > 2n ** 63n - 1n).toBe(true);
    const largest = newOrder('BUY', 'MARKET', MAX_ORDER_SIZE, MAX_PRICE);
    expect(evaluateOrder(largest, stateWithCash(largestCost))).toBe('FILLED');
    expect(evaluateOrder(largest, stateWithCash(largestCost - 1n))).toBe('REJECTED');
  });

  it('keeps reservations beyond 64 bits exact', () => {
    const history = [buy(Number(MAX_ORDER_SIZE), MAX_PRICE, { status: 'NEW' })];
    const state = deriveAccountState(history);
    expect(state.reservedCash.cents).toBe(largestCost);
    const withCash: AccountState = { ...state, cashBalance: Money.fromCents(largestCost + 1n) };
    expect(evaluateOrder(newOrder('BUY', 'LIMIT', 1, '0.01'), withCash)).toBe('NEW');
    expect(evaluateOrder(newOrder('BUY', 'LIMIT', 1, '0.02'), withCash)).toBe('REJECTED');
  });

  it('sells the largest size exactly against a holding of the same size', () => {
    const history = [buy(Number(MAX_ORDER_SIZE), '0.01')];
    expect(statuses('SELL', MAX_ORDER_SIZE, MAX_PRICE, history)).toEqual(ACCEPTED);
  });

  it('INV-N1: cents never drift: 3 BUYs of 0.10 fit exactly in 0.30', () => {
    const state = stateWithCash(cents('0.30'));
    expect(evaluateOrder(newOrder('BUY', 'MARKET', 3, '0.10'), state)).toBe('FILLED');
    expect(evaluateOrder(newOrder('BUY', 'MARKET', 4, '0.10'), state)).toBe('REJECTED');
  });

  it('throws for a size below 1 or a price that is not positive: an internal defense', () => {
    const state = stateWithCash(cents('1000'));
    expect(() => evaluateOrder(newOrder('BUY', 'MARKET', 0, '1.00'), state)).toThrow(DomainError);
    expect(() => evaluateOrder(newOrder('BUY', 'MARKET', -1, '1.00'), state)).toThrow(DomainError);
    expect(() => evaluateOrder(newOrder('SELL', 'LIMIT', -1, '1.00'), state)).toThrow(DomainError);
    expect(() => evaluateOrder(newOrder('BUY', 'LIMIT', 1, '0'), state)).toThrow(DomainError);
    expect(() => evaluateOrder(newOrder('SELL', 'MARKET', 1, '-1.00'), state)).toThrow(DomainError);
  });
});

describe('assertStorableOrder: an internal defense before the insert (T12, D42)', () => {
  it('accepts the bounds of both columns', () => {
    expect(() => assertStorableOrder(1n, money('0.01'))).not.toThrow();
    expect(() => assertStorableOrder(MAX_ORDER_SIZE, money(MAX_PRICE))).not.toThrow();
  });

  it('rejects a size outside 1 to 2147483647, with a static message', () => {
    for (const size of [0n, -1n, MAX_ORDER_SIZE + 1n]) {
      expect(() => assertStorableOrder(size, money('1.00'))).toThrow(
        new DomainError('order size is outside the storable range'),
      );
    }
  });

  it('rejects a price outside 0.01 to 99999999.99, with a static message', () => {
    for (const price of [money('0'), money('-0.01'), Money.fromCents(MAX_PRICE_CENTS + 1n)]) {
      expect(() => assertStorableOrder(1n, price)).toThrow(
        new DomainError('order price is outside the storable range'),
      );
    }
  });
});
