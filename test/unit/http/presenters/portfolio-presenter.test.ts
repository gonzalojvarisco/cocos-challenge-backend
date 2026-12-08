import { describe, expect, it } from 'vitest';
import type { Portfolio, Position } from '../../../../src/domain/portfolio/value-portfolio.js';
import { Fraction } from '../../../../src/domain/shared/fraction.js';
import { Money } from '../../../../src/domain/shared/money.js';
import { UnrepresentableNumberError } from '../../../../src/http/presenters/json-number.js';
import { presentPortfolio } from '../../../../src/http/presenters/portfolio-presenter.js';

const money = (amount: string): Money => Money.parse(amount);

function position(overrides: Partial<Position> = {}): Position {
  return {
    instrumentId: 12,
    ticker: 'ABC',
    name: 'ABC S.A.',
    quantity: 5n,
    marketValue: money('600'),
    totalReturnPercent: Fraction.of(20n),
    ...overrides,
  };
}

function portfolio(overrides: Partial<Portfolio> = {}): Portfolio {
  return {
    cashBalance: money('500'),
    reservedCash: money('0'),
    availableCash: money('500'),
    totalValue: money('1100'),
    positions: [position()],
    partialValuation: false,
    financialInconsistency: false,
    ...overrides,
  };
}

const returnOf = (value: Fraction): number | null =>
  presentPortfolio(7, portfolio({ positions: [position({ totalReturnPercent: value })] }))
    .positions[0]?.totalReturnPercent ?? null;

describe('presentPortfolio: contract (spec, section 4)', () => {
  it('AC-PF-13: emits exactly the top-level fields and the six position fields', () => {
    const body = presentPortfolio(7, portfolio());

    expect(body).toStrictEqual({
      userId: 7,
      totalValue: 1100,
      cashBalance: 500,
      reservedCash: 0,
      availableCash: 500,
      positions: [
        {
          instrumentId: 12,
          ticker: 'ABC',
          name: 'ABC S.A.',
          quantity: 5,
          marketValue: 600,
          totalReturnPercent: 20,
        },
      ],
      partialValuation: false,
      financialInconsistency: false,
    });
    expect(JSON.stringify(body)).toBe(
      '{"userId":7,"totalValue":1100,"cashBalance":500,"reservedCash":0,"availableCash":500,' +
        '"positions":[{"instrumentId":12,"ticker":"ABC","name":"ABC S.A.","quantity":5,' +
        '"marketValue":600,"totalReturnPercent":20}],' +
        '"partialValuation":false,"financialInconsistency":false}',
    );
  });

  it('emits null for a missing price and for a NULL ticker or name', () => {
    const body = presentPortfolio(
      7,
      portfolio({
        positions: [
          position({ ticker: null, name: null, marketValue: null, totalReturnPercent: null }),
        ],
        partialValuation: true,
      }),
    );

    expect(body.positions).toStrictEqual([
      {
        instrumentId: 12,
        ticker: null,
        name: null,
        quantity: 5,
        marketValue: null,
        totalReturnPercent: null,
      },
    ]);
    expect(body.partialValuation).toBe(true);
  });

  it('keeps the order of the positions and the indicators as given', () => {
    const body = presentPortfolio(
      7,
      portfolio({
        positions: [position({ instrumentId: 3 }), position({ instrumentId: 9 })],
        partialValuation: true,
        financialInconsistency: true,
      }),
    );

    expect(body.positions.map((p) => p.instrumentId)).toEqual([3, 9]);
    expect(body).toMatchObject({ partialValuation: true, financialInconsistency: true });
  });

  it('emits an empty positions array when there are none', () => {
    expect(presentPortfolio(7, portfolio({ positions: [] })).positions).toEqual([]);
  });
});

describe('presentPortfolio: amounts are exact, never rounded', () => {
  it('emits cents as they are, negatives included (AC-PF-10, D31)', () => {
    const body = presentPortfolio(
      7,
      portfolio({
        cashBalance: money('100'),
        reservedCash: money('0.30'),
        availableCash: money('-0.01'),
        totalValue: money('1234.56'),
      }),
    );

    expect(body).toMatchObject({
      cashBalance: 100,
      reservedCash: 0.3,
      availableCash: -0.01,
      totalValue: 1234.56,
    });
  });
});

describe('presentPortfolio: the return is rounded once, HALF_UP, to 2 decimals', () => {
  it.each([
    [Fraction.of(20n), 20],
    [Fraction.of(1n, 8n), 0.13], // 0.125: a tie, away from zero (D34)
    [Fraction.of(-1n, 8n), -0.13],
    [Fraction.of(1n, 3n), 0.33],
    [Fraction.of(2n, 3n), 0.67],
    [Fraction.of(25n, 2n), 12.5],
  ])('%s → %s', (value, expected) => {
    expect(returnOf(value)).toBe(expected);
  });

  it('emits a tiny negative return as 0, never -0 (AC-PF-26)', () => {
    const value = returnOf(Fraction.of(-1n, 800n)); // −0.00125
    expect(Object.is(value, 0)).toBe(true);
    expect(JSON.stringify({ value })).toBe('{"value":0}');
  });
});

describe('presentPortfolio: all or nothing (ADR 0002, Q14)', () => {
  it('throws instead of emitting a market value that a JSON number cannot represent (AC-PF-27)', () => {
    const unrepresentable = portfolio({
      positions: [
        position({ instrumentId: 3 }),
        position({ instrumentId: 9, marketValue: money('214748364678525163.53') }),
      ],
    });

    expect(() => presentPortfolio(7, unrepresentable)).toThrow(UnrepresentableNumberError);
  });

  it('throws for an unrepresentable total or balance', () => {
    expect(() =>
      presentPortfolio(7, portfolio({ totalValue: money('1234567890123456.75') })),
    ).toThrow(UnrepresentableNumberError);
    expect(() =>
      presentPortfolio(7, portfolio({ cashBalance: money('1234567890123456.80') })),
    ).toThrow(UnrepresentableNumberError);
  });

  it('throws for a quantity above Number.MAX_SAFE_INTEGER', () => {
    const tooLarge = BigInt(Number.MAX_SAFE_INTEGER) + 1n;
    expect(() =>
      presentPortfolio(7, portfolio({ positions: [position({ quantity: tooLarge })] })),
    ).toThrow(UnrepresentableNumberError);
  });

  it('throws for a return whose rounded value is unrepresentable', () => {
    expect(() => returnOf(Fraction.of(123456789012345675n, 100n))).toThrow(
      UnrepresentableNumberError,
    );
  });

  it('emits 199999999980000000 exactly (AC-PF-35)', () => {
    const body = presentPortfolio(
      7,
      portfolio({
        cashBalance: money('-199999999980000000'),
        positions: [position({ marketValue: money('199999999980000000') })],
      }),
    );

    expect(JSON.stringify(body)).toContain('"cashBalance":-199999999980000000');
    expect(JSON.stringify(body)).toContain('"marketValue":199999999980000000');
  });
});
