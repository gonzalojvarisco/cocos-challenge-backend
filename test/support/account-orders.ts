import { expect } from 'vitest';
import type { AccountOrder } from '../../src/domain/account/account-state.js';
import type { Instrument } from '../../src/domain/instrument/instrument.js';
import type { OrderSide, OrderStatus } from '../../src/domain/order/order-attributes.js';
import { Fraction } from '../../src/domain/shared/fraction.js';
import { Money } from '../../src/domain/shared/money.js';

/*
 * Builders of domain values for unit tests. Ids are arbitrary test values,
 * never taken from the seed.
 */

export const CASH_ID = 1;
export const STOCK_ID = 10;

export const CASH_INSTRUMENT: Instrument = {
  id: CASH_ID,
  ticker: 'ARS',
  name: 'Pesos',
  type: 'MONEDA',
};

export function stock(id: number, ticker: string | null = `S${id}`): Instrument {
  return { id, ticker, name: ticker === null ? null : `${ticker} S.A.`, type: 'ACCIONES' };
}

interface OrderOptions {
  readonly instrumentId?: number;
  readonly status?: OrderStatus;
}

function order(
  side: OrderSide,
  size: number,
  price: string,
  { instrumentId = STOCK_ID, status = 'FILLED' }: OrderOptions,
): AccountOrder {
  return { instrumentId, side, status, size: BigInt(size), price: Money.parse(price) };
}

export const buy = (size: number, price: string, options: OrderOptions = {}): AccountOrder =>
  order('BUY', size, price, options);

export const sell = (size: number, price: string, options: OrderOptions = {}): AccountOrder =>
  order('SELL', size, price, options);

/** A cash movement of whole pesos on the cash instrument, at price 1 (DB8). */
export const cashIn = (amount: number, options: OrderOptions = {}): AccountOrder =>
  order('CASH_IN', amount, '1.00', { instrumentId: CASH_ID, ...options });

export const cashOut = (amount: number, options: OrderOptions = {}): AccountOrder =>
  order('CASH_OUT', amount, '1.00', { instrumentId: CASH_ID, ...options });

/** An amount in ARS, such as '12.50', as cents. */
export const cents = (amount: string): bigint => Money.parse(amount).cents;

/** An amount in ARS as an exact fraction: '40' is 40, '3.33' is 333/100. */
export const ars = (amount: string): Fraction => Money.parse(amount).toFraction();

/** Fractions are canonical, so equal values have equal parts. */
export function expectSameFraction(actual: Fraction | null, expected: Fraction | null): void {
  expect(parts(actual)).toEqual(parts(expected));
}

const parts = (value: Fraction | null): readonly bigint[] | null =>
  value === null ? null : [value.numerator, value.denominator];
