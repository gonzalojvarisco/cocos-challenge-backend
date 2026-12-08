/** An instrument as stored: identification and type, any of them possibly NULL. */
export interface Instrument {
  readonly id: number;
  readonly ticker: string | null;
  readonly name: string | null;
  readonly type: string | null;
}

/** The type of the cash instrument (ARS), as the challenge models cash. */
const CASH_INSTRUMENT_TYPE = 'MONEDA';

/** Whether the instrument is the cash instrument: its type is exactly `MONEDA` (T7, D39). */
export function isCashInstrument(instrument: Instrument): boolean {
  return instrument.type === CASH_INSTRUMENT_TYPE;
}
