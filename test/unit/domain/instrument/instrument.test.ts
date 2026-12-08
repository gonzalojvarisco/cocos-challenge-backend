import { describe, expect, it } from 'vitest';
import { isCashInstrument, type Instrument } from '../../../../src/domain/instrument/instrument.js';

const instrument = (type: string | null): Instrument => ({ id: 7, ticker: 'X', name: 'X', type });

describe('isCashInstrument (T7, D39)', () => {
  it('recognizes the instrument of type MONEDA', () => {
    expect(isCashInstrument(instrument('MONEDA'))).toBe(true);
  });

  it.each(['ACCIONES', 'moneda', 'MONEDA ', ''])('does not treat type %j as cash', (type) => {
    expect(isCashInstrument(instrument(type))).toBe(false);
  });

  it('does not treat a NULL type as cash', () => {
    expect(isCashInstrument(instrument(null))).toBe(false);
  });

  it('depends on the type only, never on the ticker or the id', () => {
    expect(isCashInstrument({ id: 1, ticker: 'ARS', name: 'PESOS', type: 'ACCIONES' })).toBe(false);
  });
});
