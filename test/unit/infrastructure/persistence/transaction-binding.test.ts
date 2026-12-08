import { describe, expect, it } from 'vitest';
import {
  TransactionBinding,
  type DbTransaction,
} from '../../../../src/infrastructure/persistence/repositories/transaction-binding.js';

// A stand-in for a Drizzle transaction: the binding only hands it out.
const tx = {} as unknown as DbTransaction;

describe('TransactionBinding (portfolio plan, T1)', () => {
  it('hands out its transaction while open', () => {
    const binding = new TransactionBinding(tx);
    expect(binding.transaction()).toBe(tx);
    expect(binding.transaction()).toBe(tx);
  });

  it('throws once closed, with a static message', () => {
    const binding = new TransactionBinding(tx);
    binding.close();
    expect(() => binding.transaction()).toThrow(new Error('transaction binding is closed'));
  });

  it('stays closed: closing twice is harmless and never reopens it', () => {
    const binding = new TransactionBinding(tx);
    binding.close();
    binding.close();
    expect(() => binding.transaction()).toThrow('transaction binding is closed');
  });
});
