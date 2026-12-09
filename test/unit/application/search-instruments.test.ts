import { describe, expect, it } from 'vitest';
import type { InstrumentSearch } from '../../../src/application/ports/instrument-search.js';
import { SearchInstruments } from '../../../src/application/use-cases/search-instruments.js';
import type { Instrument } from '../../../src/domain/instrument/instrument.js';

/*
 * The use case: the exclusion of the cash instrument (D15, D39; search plan,
 * T5) over whatever the port returns. Matching itself is the port's job.
 */

function searchReturning(found: readonly Instrument[]): {
  port: InstrumentSearch;
  texts: string[];
} {
  const texts: string[] = [];
  return {
    texts,
    port: {
      search: (text) => {
        texts.push(text);
        return Promise.resolve(found);
      },
    },
  };
}

const instrument = (id: number, type: string | null): Instrument => ({
  id,
  ticker: `T${id}`,
  name: `Instrument ${id}`,
  type,
});

describe('SearchInstruments', () => {
  it('passes the text to the port unchanged, once', async () => {
    const { port, texts } = searchReturning([]);

    await new SearchInstruments(port).execute('  Compañía %_\\ ');

    expect(texts).toEqual(['  Compañía %_\\ ']);
  });

  it('AC-SR-03: returns an empty list when only cash instruments match', async () => {
    const { port } = searchReturning([instrument(1, 'MONEDA')]);

    expect(await new SearchInstruments(port).execute('ars')).toEqual([]);
  });

  it('excludes every instrument of type exactly MONEDA, not only the first one', async () => {
    const { port } = searchReturning([
      instrument(1, 'MONEDA'),
      instrument(2, 'ACCIONES'),
      instrument(3, 'MONEDA'),
    ]);

    expect(await new SearchInstruments(port).execute('x')).toEqual([instrument(2, 'ACCIONES')]);
  });

  it('AC-SR-10: keeps a NULL type and any type other than exactly MONEDA', async () => {
    const kept = [
      instrument(1, null),
      instrument(2, 'moneda'),
      instrument(3, 'MONEDA '),
      instrument(4, 'CEDEAR'),
    ];
    const { port } = searchReturning(kept);

    expect(await new SearchInstruments(port).execute('x')).toEqual(kept);
  });

  it('AC-SR-11: keeps the order returned by the port', async () => {
    const { port } = searchReturning([
      instrument(9, 'ACCIONES'),
      instrument(2, 'MONEDA'),
      instrument(5, null),
      instrument(1, 'ACCIONES'),
    ]);

    const found = await new SearchInstruments(port).execute('x');

    expect(found.map((i) => i.id)).toEqual([9, 5, 1]);
  });
});
