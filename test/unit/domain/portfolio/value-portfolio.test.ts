import { describe, expect, it } from 'vitest';
import {
  deriveAccountState,
  type AccountOrder,
  type AccountState,
} from '../../../../src/domain/account/account-state.js';
import type { Instrument } from '../../../../src/domain/instrument/instrument.js';
import {
  valuePortfolio,
  type Portfolio,
  type Position,
} from '../../../../src/domain/portfolio/value-portfolio.js';
import { DomainError } from '../../../../src/domain/shared/domain-error.js';
import { Fraction } from '../../../../src/domain/shared/fraction.js';
import { Money } from '../../../../src/domain/shared/money.js';
import {
  ars,
  buy,
  CASH_ID,
  CASH_INSTRUMENT,
  cashIn,
  cents,
  expectSameFraction,
  sell,
  stock,
  STOCK_ID,
} from '../../../support/account-orders.js';

const OTHER_ID = 20;
const THIRD_ID = 30;
const INSTRUMENTS: readonly Instrument[] = [
  CASH_INSTRUMENT,
  stock(STOCK_ID),
  stock(OTHER_ID),
  stock(THIRD_ID),
];

/**
 * Latest closes by instrument id. `null` is a stored NULL close, or an
 * instrument without `marketdata` rows: the use case gives each listed
 * instrument an explicit entry.
 */
function closes(entries: Record<number, string | null>): ReadonlyMap<number, Money | null> {
  return new Map(
    Object.entries(entries).map(([id, close]) => [
      Number(id),
      close === null ? null : Money.parse(close),
    ]),
  );
}

function value(
  orders: readonly AccountOrder[],
  latestCloses: Record<number, string | null> = {},
): Portfolio {
  return valuePortfolio(deriveAccountState(orders), INSTRUMENTS, closes(latestCloses));
}

function onlyPosition(portfolio: Portfolio): Position {
  expect(portfolio.positions).toHaveLength(1);
  return portfolio.positions[0]!;
}

function expectPosition(
  position: Position,
  expected: {
    instrumentId?: number;
    quantity: bigint;
    marketValue: string | null;
    totalReturnPercent: Fraction | null;
  },
): void {
  expect(position.instrumentId).toBe(expected.instrumentId ?? STOCK_ID);
  expect(position.quantity).toBe(expected.quantity);
  expect(position.marketValue?.cents ?? null).toBe(
    expected.marketValue === null ? null : cents(expected.marketValue),
  );
  expectSameFraction(position.totalReturnPercent, expected.totalReturnPercent);
}

const percent = (value: string): Fraction => ars(value);

describe('valuePortfolio: values (D1, D4)', () => {
  it('AC-PF-02: cash 1000 and BUY 5 @ 100 at 120: value 600, return 20%, available 500, total 1100', () => {
    const portfolio = value([cashIn(1000), buy(5, '100.00')], { [STOCK_ID]: '120.00' });

    expectPosition(onlyPosition(portfolio), {
      quantity: 5n,
      marketValue: '600',
      totalReturnPercent: percent('20'),
    });
    expect(portfolio.positions[0]).toMatchObject({ ticker: 'S10', name: 'S10 S.A.' });
    expect(portfolio.cashBalance.cents).toBe(cents('500'));
    expect(portfolio.reservedCash.cents).toBe(0n);
    expect(portfolio.availableCash.cents).toBe(cents('500'));
    expect(portfolio.totalValue.cents).toBe(cents('1100'));
    expect(portfolio.partialValuation).toBe(false);
    expect(portfolio.financialInconsistency).toBe(false);
  });

  it('expresses units exactly: 5 @ 120.00 is 60000 cents, and the return is 20, not 2000 or 0.2', () => {
    const position = onlyPosition(value([buy(5, '100.00')], { [STOCK_ID]: '120.00' }));
    expect(position.marketValue?.cents).toBe(60000n);
    expect([
      position.totalReturnPercent?.numerator,
      position.totalReturnPercent?.denominator,
    ]).toEqual([20n, 1n]);
  });

  it('AC-PF-03: BUYs of 10 @ 100 and 10 @ 200 at 180 return 20%', () => {
    const position = onlyPosition(
      value([buy(10, '100.00'), buy(10, '200.00')], { [STOCK_ID]: '180.00' }),
    );
    expectPosition(position, {
      quantity: 20n,
      marketValue: '3600',
      totalReturnPercent: percent('20'),
    });
  });

  it('AC-PF-04: BUY 10 @ 100, SELL 4 @ 150, at 120: quantity 6, value 720, return 20%', () => {
    const position = onlyPosition(
      value([buy(10, '100.00'), sell(4, '150.00')], { [STOCK_ID]: '120.00' }),
    );
    expectPosition(position, {
      quantity: 6n,
      marketValue: '720',
      totalReturnPercent: percent('20'),
    });
  });

  it('AC-PF-24: computes the return from the exact average: 200/1501 %, about 0.1332', () => {
    const position = onlyPosition(
      value([buy(1, '10.00'), buy(2, '10.01')], { [STOCK_ID]: '10.02' }),
    );
    expectPosition(position, {
      quantity: 3n,
      marketValue: '30.06',
      totalReturnPercent: Fraction.of(200n, 1501n),
    });
  });

  it('AC-PF-25 and AC-PF-26: keeps small and negative returns exact for the presenter to round', () => {
    const at = (close: string): Fraction | null =>
      onlyPosition(value([buy(1, '800.00')], { [STOCK_ID]: close })).totalReturnPercent;
    expectSameFraction(at('799.00'), Fraction.of(-1n, 8n));
    expectSameFraction(at('801.00'), Fraction.of(1n, 8n));
    expectSameFraction(at('799.99'), Fraction.of(-1n, 800n));
  });

  it('AC-PF-35: stays exact far above 10^13', () => {
    const portfolio = value([buy(2000000000, '99999999.99')], { [STOCK_ID]: '99999999.99' });
    expectPosition(onlyPosition(portfolio), {
      quantity: 2000000000n,
      marketValue: '199999999980000000',
      totalReturnPercent: Fraction.of(0n),
    });
    expect(portfolio.cashBalance.cents).toBe(-cents('199999999980000000'));
    expect(portfolio.totalValue.cents).toBe(0n);
    expect(portfolio.financialInconsistency).toBe(true);
  });
});

describe('valuePortfolio: reservations (D3, D4)', () => {
  it('AC-PF-06: a NEW BUY lowers available cash but not the total, and adds no position', () => {
    const portfolio = value([cashIn(2000), buy(10, '100.00', { status: 'NEW' })], {
      [STOCK_ID]: '120.00',
    });
    expect(portfolio.positions).toEqual([]);
    expect(portfolio.availableCash.cents).toBe(cents('1000'));
    expect(portfolio.totalValue.cents).toBe(cents('2000'));
  });

  it('AC-PF-18: a NEW SELL changes neither the listed quantity, nor its value, nor the total', () => {
    const history = [buy(10, '100.00')];
    const without = value(history, { [STOCK_ID]: '120.00' });
    const withSell = value([...history, sell(4, '150.00', { status: 'NEW' })], {
      [STOCK_ID]: '120.00',
    });

    expectPosition(onlyPosition(withSell), {
      quantity: 10n,
      marketValue: '1200',
      totalReturnPercent: percent('20'),
    });
    expect(withSell.totalValue.cents).toBe(without.totalValue.cents);
  });

  it('AC-PF-28: reservations above the balance give a negative available cash, and the total keeps the balance', () => {
    const portfolio = value([cashIn(100), buy(5, '100.00', { status: 'NEW' })]);
    expect(portfolio.cashBalance.cents).toBe(cents('100'));
    expect(portfolio.reservedCash.cents).toBe(cents('500'));
    expect(portfolio.availableCash.cents).toBe(-cents('400'));
    expect(portfolio.totalValue.cents).toBe(cents('100'));
    expect(portfolio.financialInconsistency).toBe(true);
    expect(portfolio.partialValuation).toBe(false);
  });
});

describe('valuePortfolio: listed positions (D5, D39, INV-P5)', () => {
  it('AC-PF-08: instruments with holding ≤ 0 are not listed and add nothing, even with a price', () => {
    const portfolio = value(
      [
        cashIn(1000),
        buy(10, '10.00'),
        sell(10, '10.00'),
        buy(5, '10.00', { instrumentId: OTHER_ID }),
      ],
      { [STOCK_ID]: '50.00', [OTHER_ID]: '10.00' },
    );
    expect(portfolio.positions.map((position) => position.instrumentId)).toEqual([OTHER_ID]);
  });

  it('AC-PF-29: a negative holding is not listed and adds nothing to the total', () => {
    const portfolio = value([cashIn(1000), buy(20, '1.00'), sell(30, '1.00')], {
      [STOCK_ID]: '5.00',
    });
    expect(portfolio.positions).toEqual([]);
    expect(portfolio.totalValue.cents).toBe(portfolio.cashBalance.cents);
    expect(portfolio.financialInconsistency).toBe(true);
  });

  it('AC-PF-16: lists positions by instrumentId ascending, whatever the order of the history', () => {
    const portfolio = value(
      [
        buy(1, '1.00', { instrumentId: THIRD_ID }),
        buy(1, '1.00', { instrumentId: STOCK_ID }),
        buy(1, '1.00', { instrumentId: OTHER_ID }),
      ],
      { [STOCK_ID]: '1.00', [OTHER_ID]: '1.00', [THIRD_ID]: '1.00' },
    );
    expect(portfolio.positions.map((position) => position.instrumentId)).toEqual([
      STOCK_ID,
      OTHER_ID,
      THIRD_ID,
    ]);
  });

  it('AC-PF-17: never lists the cash instrument, even with a holding and a price, nor counts it twice', () => {
    const portfolio = value([cashIn(1000), buy(10, '1.00', { instrumentId: CASH_ID })], {
      [CASH_ID]: '1.00',
    });
    expect(portfolio.positions).toEqual([]);
    expect(portfolio.totalValue.cents).toBe(cents('990'));
    expect(portfolio.partialValuation).toBe(false);
    expect(portfolio.financialInconsistency).toBe(false);
  });

  it('AC-PF-39: a historical SELL on the cash instrument is not listed but sets the indicator', () => {
    const portfolio = value([cashIn(1000), sell(10, '1.00', { instrumentId: CASH_ID })]);
    expect(portfolio.positions).toEqual([]);
    expect(portfolio.cashBalance.cents).toBe(cents('1010'));
    expect(portfolio.financialInconsistency).toBe(true);
  });

  it('emits a NULL ticker and name as null', () => {
    const portfolio = valuePortfolio(
      deriveAccountState([buy(1, '1.00')]),
      [stock(STOCK_ID, null)],
      closes({ [STOCK_ID]: '1.00' }),
    );
    expect(onlyPosition(portfolio)).toMatchObject({ ticker: null, name: null });
  });

  it('ignores instruments and closes of instruments that are not listed', () => {
    const portfolio = value([cashIn(10)], { [STOCK_ID]: '1.00', [OTHER_ID]: null });
    expect(portfolio.positions).toEqual([]);
    expect(portfolio.partialValuation).toBe(false);
  });
});

describe('valuePortfolio: missing prices (D6, D33, D38)', () => {
  it('AC-PF-09: a position without marketdata has null value and return, is excluded from the total, and makes the valuation partial', () => {
    // Without rows, the use case gives the instrument an explicit null entry.
    const portfolio = value([cashIn(1000), buy(5, '100.00')], { [STOCK_ID]: null });
    expectPosition(onlyPosition(portfolio), {
      quantity: 5n,
      marketValue: null,
      totalReturnPercent: null,
    });
    expect(portfolio.totalValue.cents).toBe(cents('500'));
    expect(portfolio.partialValuation).toBe(true);
    expect(portfolio.financialInconsistency).toBe(false);
  });

  it.each([
    ['NULL (AC-PF-21)', null],
    ['0 (AC-PF-33)', '0.00'],
    ['−5 (AC-PF-34)', '-5.00'],
  ])('treats a latest close of %s as no price', (_label, close) => {
    const portfolio = value([cashIn(1000), buy(5, '100.00')], { [STOCK_ID]: close });
    expectPosition(onlyPosition(portfolio), {
      quantity: 5n,
      marketValue: null,
      totalReturnPercent: null,
    });
    expect(portfolio.totalValue.cents).toBe(cents('500'));
    expect(portfolio.partialValuation).toBe(true);
  });

  it('values the positions that have a price and flags the one that does not', () => {
    const portfolio = value(
      [cashIn(1000), buy(5, '100.00'), buy(2, '10.00', { instrumentId: OTHER_ID })],
      { [STOCK_ID]: null, [OTHER_ID]: '15.00' },
    );
    expect(portfolio.positions.map((position) => position.marketValue?.cents ?? null)).toEqual([
      null,
      cents('30'),
    ]);
    expect(portfolio.totalValue.cents).toBe(cents('480') + cents('30'));
    expect(portfolio.partialValuation).toBe(true);
  });
});

describe('valuePortfolio: independent indicators (INV-P6)', () => {
  it('AC-PF-30: both indicators can be set at once', () => {
    const portfolio = value(
      [
        cashIn(1000),
        buy(5, '100.00'),
        buy(20, '1.00', { instrumentId: OTHER_ID }),
        sell(30, '1.00', { instrumentId: OTHER_ID }),
      ],
      { [STOCK_ID]: null },
    );
    expect(portfolio.partialValuation).toBe(true);
    expect(portfolio.financialInconsistency).toBe(true);
  });

  it('sets financial inconsistency alone', () => {
    const portfolio = value([cashIn(100), buy(5, '100.00', { status: 'NEW' })]);
    expect([portfolio.partialValuation, portfolio.financialInconsistency]).toEqual([false, true]);
  });

  it('sets partial valuation alone', () => {
    const portfolio = value([cashIn(1000), buy(5, '100.00')], { [STOCK_ID]: null });
    expect([portfolio.partialValuation, portfolio.financialInconsistency]).toEqual([true, false]);
  });
});

describe('valuePortfolio: histories through a negative holding (D37, AC-PF-31)', () => {
  const common = [cashIn(1000), buy(20, '10.00'), sell(30, '12.00')];

  it.each([
    ['E2', [buy(4, '20.00'), buy(4, '30.00'), buy(6, '40.00')], '50.00', 4n, '200', '25', '720'],
    ['E5', [buy(10, '20.00'), buy(5, '30.00')], '36.00', 5n, '180', '20', '810'],
    ['E6', [buy(20, '5.00')], '6.00', 10n, '60', '20', '1060'],
  ] as const)(
    '%s: quantity, value, return and cash balance',
    (_example, buys, close, quantity, marketValue, totalReturn, cashBalance) => {
      const portfolio = value([...common, ...buys], { [STOCK_ID]: close });
      expectPosition(onlyPosition(portfolio), {
        quantity,
        marketValue,
        totalReturnPercent: percent(totalReturn),
      });
      expect(portfolio.cashBalance.cents).toBe(cents(cashBalance));
      expect(portfolio.financialInconsistency).toBe(false);
    },
  );
});

describe('valuePortfolio: invariants and purity', () => {
  it('fails, instead of omitting it, when a held instrument is missing', () => {
    expect(() =>
      valuePortfolio(deriveAccountState([buy(1, '1.00')]), [], closes({ [STOCK_ID]: '1.00' })),
    ).toThrow(new DomainError('held instrument is missing'));
  });

  it('fails, instead of reporting it as unpriced, when a listed position has no entry in closes', () => {
    // An absent key means the price was never looked up; an explicit null means no price.
    expect(() =>
      value([cashIn(1000), buy(5, '100.00'), buy(2, '10.00', { instrumentId: OTHER_ID })], {
        [OTHER_ID]: '15.00',
      }),
    ).toThrow(new DomainError('listed position has no price lookup'));
  });

  it('requires no entry for the cash instrument or for holdings ≤ 0', () => {
    const portfolio = value([
      cashIn(1000),
      buy(10, '1.00', { instrumentId: CASH_ID }), // cash instrument held (D39)
      buy(5, '10.00'),
      sell(5, '11.00'), // holding 0
      sell(3, '10.00', { instrumentId: OTHER_ID }), // holding −3
    ]);
    expect(portfolio.positions).toEqual([]);
    expect(portfolio.partialValuation).toBe(false);
  });

  it('fails when a listed position has no average cost, which D37 makes unreachable', () => {
    const state: AccountState = {
      cashBalance: Money.fromCents(0n),
      reservedCash: Money.fromCents(0n),
      instruments: new Map([[STOCK_ID, { holding: 5n, reservedShares: 0n, averageCost: null }]]),
    };
    expect(() => valuePortfolio(state, INSTRUMENTS, closes({ [STOCK_ID]: '1.00' }))).toThrow(
      new DomainError('listed position has no average cost'),
    );
  });

  it('AC-PF-23: the same input gives the same portfolio', () => {
    const orders = [cashIn(1000), buy(3, '10.01'), buy(2, '7.00', { instrumentId: OTHER_ID })];
    const latest = { [STOCK_ID]: '10.02', [OTHER_ID]: null };
    expect(value(orders, latest)).toEqual(value(orders, latest));
  });

  it('does not modify its inputs', () => {
    const state = deriveAccountState([cashIn(1000), buy(5, '100.00')]);
    const instruments = Object.freeze(
      [...INSTRUMENTS].map((instrument) => Object.freeze(instrument)),
    );
    const latest = closes({ [STOCK_ID]: '120.00' });
    const before = {
      instruments: state.instruments.get(STOCK_ID),
      latest: [...latest.entries()],
      cash: state.cashBalance.cents,
    };

    valuePortfolio(state, instruments, latest);

    expect(state.instruments.get(STOCK_ID)).toBe(before.instruments);
    expect(state.instruments.size).toBe(1);
    expect(state.cashBalance.cents).toBe(before.cash);
    expect([...latest.entries()]).toEqual(before.latest);
  });
});
