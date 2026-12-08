import { describe, expect, it } from 'vitest';
import { DrizzleInstrumentRepository } from '../../../../src/infrastructure/persistence/repositories/drizzle-instrument-repository.js';
import { DrizzleMarketDataRepository } from '../../../../src/infrastructure/persistence/repositories/drizzle-market-data-repository.js';
import {
  TransactionBinding,
  type DbTransaction,
} from '../../../../src/infrastructure/persistence/repositories/transaction-binding.js';

/*
 * Empty id lists on an open binding (portfolio plan, T1 and T5). The
 * transaction is a stand-in that fails on any use, so building any query,
 * and therefore running any SQL, makes the test fail. Closed bindings are
 * covered against PostgreSQL in the runner's integration tests.
 */
function openBindingThatRefusesQueries(): TransactionBinding {
  const refusesQueries = new Proxy(
    {},
    {
      get() {
        throw new Error('no query expected');
      },
    },
  ) as unknown as DbTransaction;
  return new TransactionBinding(refusesQueries);
}

describe('Repositories with an empty id list and an open binding', () => {
  it('findByIds returns no instruments without running any query', async () => {
    const repository = new DrizzleInstrumentRepository(openBindingThatRefusesQueries());
    expect(await repository.findByIds([])).toEqual([]);
  });

  it('findLatestCloses returns an empty map without running any query', async () => {
    const repository = new DrizzleMarketDataRepository(openBindingThatRefusesQueries());
    const closes = await repository.findLatestCloses([]);
    expect(closes).toBeInstanceOf(Map);
    expect(closes.size).toBe(0);
  });

  it('the stand-in does refuse a query, so the tests above are meaningful', async () => {
    const repository = new DrizzleInstrumentRepository(openBindingThatRefusesQueries());
    await expect(repository.findByIds([1])).rejects.toThrow('no query expected');
  });
});
