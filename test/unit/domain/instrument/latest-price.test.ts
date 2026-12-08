import { describe, expect, it } from 'vitest';
import { latestPrice } from '../../../../src/domain/instrument/latest-price.js';
import { Money } from '../../../../src/domain/shared/money.js';

describe('latestPrice (D33, D38)', () => {
  it('has no price when the latest close is NULL (AC-PF-21)', () => {
    expect(latestPrice(null)).toBeNull();
  });

  it('has no price when the latest close is zero (AC-PF-33)', () => {
    expect(latestPrice(Money.parse('0'))).toBeNull();
    expect(latestPrice(Money.parse('0.00'))).toBeNull();
  });

  it('has no price when the latest close is negative (AC-PF-34)', () => {
    expect(latestPrice(Money.parse('-5.00'))).toBeNull();
    expect(latestPrice(Money.parse('-0.01'))).toBeNull();
  });

  it.each(['0.01', '120.00', '99999999.99'])('uses a positive close of %s as the price', (text) => {
    const close = Money.parse(text);
    expect(latestPrice(close)?.cents).toBe(close.cents);
  });
});
