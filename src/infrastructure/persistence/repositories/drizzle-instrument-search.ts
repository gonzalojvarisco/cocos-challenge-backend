import { asc, or, sql, type AnyColumn, type SQL } from 'drizzle-orm';
import type { InstrumentSearch } from '../../../application/ports/instrument-search.js';
import type { Instrument } from '../../../domain/instrument/instrument.js';
import type { Database } from '../database.js';
import { instruments } from '../schema.js';

/**
 * Escapes the characters that `LIKE` and `ILIKE` treat as special, with
 * PostgreSQL's default escape character, the backslash (search plan, T4). The
 * backslash is escaped first, so the escapes added for `%` and `_` are not
 * escaped again.
 */
export function escapeLikePattern(text: string): string {
  return text.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_');
}

/**
 * Case-insensitive containment under the predefined collation `pg_c_utf8`:
 * Unicode simple case mapping, accent-sensitive, whatever the database's
 * default collation is (D40). The pattern is a bound parameter.
 */
function contains(column: AnyColumn, pattern: string): SQL {
  return sql`(${column} COLLATE pg_c_utf8) ILIKE ${pattern}`;
}

/**
 * The search runs as one statement on the general client, in autocommit: a
 * single statement already reads one consistent snapshot, so no explicit
 * transaction is opened (search plan, T2).
 */
export class DrizzleInstrumentSearch implements InstrumentSearch {
  constructor(private readonly db: Database) {}

  /** A NULL ticker or name never matches, so the other column decides (AC-SR-09). */
  async search(text: string): Promise<readonly Instrument[]> {
    const pattern = `%${escapeLikePattern(text)}%`;
    return this.db
      .select({
        id: instruments.id,
        ticker: instruments.ticker,
        name: instruments.name,
        type: instruments.type,
      })
      .from(instruments)
      .where(or(contains(instruments.ticker, pattern), contains(instruments.name, pattern)))
      .orderBy(asc(instruments.id));
  }
}
