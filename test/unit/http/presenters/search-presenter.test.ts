import { describe, expect, it } from 'vitest';
import type { Instrument } from '../../../../src/domain/instrument/instrument.js';
import { presentInstruments } from '../../../../src/http/presenters/search-presenter.js';

/* The response body of GET /instruments (search spec, section 4; Q16). */

describe('presentInstruments', () => {
  it('AC-SR-12: maps each instrument to exactly id, ticker, name and type, in order', () => {
    const instruments: Instrument[] = [
      { id: 7, ticker: 'ABC', name: 'ABC S.A.', type: 'ACCIONES' },
      { id: 3, ticker: 'XYZ', name: 'XYZ S.A.', type: 'CEDEAR' },
    ];

    expect(presentInstruments(instruments)).toStrictEqual({
      instruments: [
        { id: 7, ticker: 'ABC', name: 'ABC S.A.', type: 'ACCIONES' },
        { id: 3, ticker: 'XYZ', name: 'XYZ S.A.', type: 'CEDEAR' },
      ],
    });
  });

  it('AC-SR-09: keeps NULL fields as null', () => {
    expect(presentInstruments([{ id: 1, ticker: null, name: null, type: null }])).toStrictEqual({
      instruments: [{ id: 1, ticker: null, name: null, type: null }],
    });
  });

  it('does not copy fields outside the contract', () => {
    const wider = { id: 1, ticker: 'A', name: 'A', type: 'ACCIONES', internal: 'x' };

    expect(presentInstruments([wider])).toStrictEqual({
      instruments: [{ id: 1, ticker: 'A', name: 'A', type: 'ACCIONES' }],
    });
  });

  it('presents an empty list', () => {
    expect(presentInstruments([])).toStrictEqual({ instruments: [] });
  });
});
