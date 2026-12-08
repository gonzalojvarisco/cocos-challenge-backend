import type { Portfolio, Position } from '../../domain/portfolio/value-portfolio.js';
import type { Fraction } from '../../domain/shared/fraction.js';
import type { Money } from '../../domain/shared/money.js';
import { roundHalfUp } from '../../domain/shared/rounding.js';
import { decimalToJsonNumber, integerToJsonNumber } from './json-number.js';

/** The response body of `GET /users/{userId}/portfolio` (portfolio spec, section 4). */
export interface PortfolioResponse {
  readonly userId: number;
  readonly totalValue: number;
  readonly cashBalance: number;
  readonly reservedCash: number;
  readonly availableCash: number;
  readonly positions: readonly PositionResponse[];
  readonly partialValuation: boolean;
  readonly financialInconsistency: boolean;
}

export interface PositionResponse {
  readonly instrumentId: number;
  readonly ticker: string | null;
  readonly name: string | null;
  readonly quantity: number;
  readonly marketValue: number | null;
  readonly totalReturnPercent: number | null;
}

/** The return is the only rounded value: once, HALF_UP, to 2 decimals (D27, D34). */
const RETURN_DECIMALS = 2;

/**
 * Builds the whole response body before anything is sent. Every number passes
 * the JSON number check (ADR 0002, Q14), so a value that cannot be emitted
 * exactly throws `UnrepresentableNumberError` and no partial or rounded body
 * is produced. Amounts are exact in cents and are not rounded.
 */
export function presentPortfolio(userId: number, portfolio: Portfolio): PortfolioResponse {
  return {
    userId: integerToJsonNumber(BigInt(userId)),
    totalValue: money(portfolio.totalValue),
    cashBalance: money(portfolio.cashBalance),
    reservedCash: money(portfolio.reservedCash),
    availableCash: money(portfolio.availableCash),
    positions: portfolio.positions.map(presentPosition),
    partialValuation: portfolio.partialValuation,
    financialInconsistency: portfolio.financialInconsistency,
  };
}

function presentPosition(position: Position): PositionResponse {
  return {
    instrumentId: integerToJsonNumber(BigInt(position.instrumentId)),
    ticker: position.ticker,
    name: position.name,
    quantity: integerToJsonNumber(position.quantity),
    marketValue: position.marketValue === null ? null : money(position.marketValue),
    totalReturnPercent:
      position.totalReturnPercent === null ? null : percent(position.totalReturnPercent),
  };
}

/** Cents are hundredths of ARS: exact, never rounded. */
function money(amount: Money): number {
  return decimalToJsonNumber(amount.cents);
}

function percent(value: Fraction): number {
  return decimalToJsonNumber(roundHalfUp(value, RETURN_DECIMALS));
}
