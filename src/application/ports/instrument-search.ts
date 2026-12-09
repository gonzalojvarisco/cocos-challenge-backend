import type { Instrument } from '../../domain/instrument/instrument.js';

/** Text search over the instruments (search plan, T1). */
export interface InstrumentSearch {
  /**
   * The instruments whose ticker or name contains `text`, ignoring letter case
   * under Unicode simple case mapping and keeping accents (D14, D40), by id
   * ascending. Every character of `text` matches itself. The cash instrument is
   * not excluded here: the use case does it (search plan, T5).
   */
  search(text: string): Promise<readonly Instrument[]>;
}
