import { isCashInstrument, type Instrument } from '../../domain/instrument/instrument.js';
import type { InstrumentSearch } from '../ports/instrument-search.js';

/**
 * Searches the tradable instruments by ticker or name (search spec; plan,
 * section 3). Matching is the port's job (D14, D40). The use case removes every
 * cash instrument with the domain's definition (D15, D39; plan, T5), keeping the
 * order the port returns.
 */
export class SearchInstruments {
  constructor(private readonly instrumentSearch: InstrumentSearch) {}

  /** `text` is already validated and trimmed (spec, section 4). */
  async execute(text: string): Promise<readonly Instrument[]> {
    const found = await this.instrumentSearch.search(text);
    return found.filter((instrument) => !isCashInstrument(instrument));
  }
}
