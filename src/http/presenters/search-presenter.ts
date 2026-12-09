import type { Instrument } from '../../domain/instrument/instrument.js';

/** The response body of `GET /instruments` (search spec, section 4; Q16). */
export interface InstrumentsResponse {
  readonly instruments: readonly InstrumentResponse[];
}

export interface InstrumentResponse {
  readonly id: number;
  readonly ticker: string | null;
  readonly name: string | null;
  readonly type: string | null;
}

/**
 * Maps each instrument field by field, so the contract does not change if the
 * domain type grows. Ids are `INT`, always exact as JSON numbers (plan, T8).
 */
export function presentInstruments(instruments: readonly Instrument[]): InstrumentsResponse {
  return {
    instruments: instruments.map(({ id, ticker, name, type }) => ({ id, ticker, name, type })),
  };
}
