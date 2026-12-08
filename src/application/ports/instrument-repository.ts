import type { Instrument } from '../../domain/instrument/instrument.js';

/** Read access to instruments. */
export interface InstrumentRepository {
  /** The instruments with these ids, all in one query; none for an empty list. */
  findByIds(ids: readonly number[]): Promise<readonly Instrument[]>;
}
