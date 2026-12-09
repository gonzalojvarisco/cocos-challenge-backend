import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
import type { Instrument } from '../../../src/domain/instrument/instrument.js';
import {
  createDatabase,
  type DatabaseConnection,
} from '../../../src/infrastructure/persistence/database.js';
import { DrizzleInstrumentSearch } from '../../../src/infrastructure/persistence/repositories/drizzle-instrument-search.js';
import { initializeDatabase, truncateDataTables, withClient } from '../../support/database.js';
import { createInstrument } from '../../support/portfolio-fixtures.js';
import { silentLogger } from '../../support/silent-logger.js';

/*
 * The instrument search against PostgreSQL 18 (search plan, sections 5 and 7).
 * Every test creates its own instruments; none reads the seed.
 */

const databaseUrl = inject('databaseUrl');

const ids = (found: readonly Instrument[]): number[] => found.map((instrument) => instrument.id);

describe('DrizzleInstrumentSearch on the test database', () => {
  let database: DatabaseConnection;
  let search: DrizzleInstrumentSearch;

  beforeAll(() => {
    database = createDatabase({ url: databaseUrl, poolMax: 2, logger: silentLogger() });
    search = new DrizzleInstrumentSearch(database.db);
  });

  afterAll(async () => {
    await database.close();
  });

  beforeEach(async () => {
    await truncateDataTables(databaseUrl);
  });

  const instrument = (
    ticker: string | null,
    name: string | null,
    type: string | null = 'ACCIONES',
  ) => createInstrument(database.db, { ticker, name, type });

  it('AC-SR-01: finds an instrument by part of its ticker, in any letter case', async () => {
    const id = await instrument('XYZQ', 'Alpha S.A.');
    await instrument('OTHR', 'Beta S.A.');

    for (const text of ['XYZQ', 'yzq', 'xYz', 'Q']) {
      expect(ids(await search.search(text)), text).toEqual([id]);
    }
  });

  it('AC-SR-02: finds an instrument by part of its name, in any letter case', async () => {
    const id = await instrument('AAA', 'Banco Macro S.A.');
    await instrument('BBB', 'Loma Negra S.A.');

    for (const text of ['macro', 'BANCO M', 'o mA', 'Banco Macro S.A.']) {
      expect(ids(await search.search(text)), text).toEqual([id]);
    }
  });

  it('AC-SR-05: returns an empty list when nothing matches', async () => {
    await instrument('AAA', 'Alpha S.A.');

    expect(await search.search('zzz')).toEqual([]);
  });

  it('AC-SR-06: returns an instrument once when the text matches its ticker and its name', async () => {
    const id = await instrument('MACRO', 'Macro S.A.');

    expect(ids(await search.search('macro'))).toEqual([id]);
  });

  it('AC-SR-07: matches %, _ and \\ literally, never as wildcards', async () => {
    const percent = await instrument('PCT', '50% off');
    const underscore = await instrument('A_B', 'Underscore');
    const backslash = await instrument('BSL', 'back\\slash');
    await instrument('AXB', '50 off');
    await instrument('PLN', 'backslash');

    expect(ids(await search.search('%'))).toEqual([percent]);
    expect(ids(await search.search('50%'))).toEqual([percent]);
    expect(ids(await search.search('_'))).toEqual([underscore]);
    expect(ids(await search.search('A_B'))).toEqual([underscore]);
    expect(ids(await search.search('\\'))).toEqual([backslash]);
    expect(ids(await search.search('k\\s'))).toEqual([backslash]);
    expect(await search.search('%%')).toEqual([]);
    expect(await search.search('\\%')).toEqual([]);
  });

  it('AC-SR-08: ignores letter case under Unicode simple case mapping and keeps accents', async () => {
    const compania = await instrument('CMP', 'Compañía Introductora');
    const energia = await instrument('ENR', 'ENERGÍA del Sur');
    const plain = await instrument('PLN', 'Compania sin tilde');

    expect(ids(await search.search('COMPAÑÍA'))).toEqual([compania]);
    expect(ids(await search.search('energía'))).toEqual([energia]);
    expect(ids(await search.search('Compania'))).toEqual([plain]);
    expect(await search.search('Energia')).toEqual([]);
  });

  it('AC-SR-09: matches by the other column when the ticker or the name is NULL, and keeps NULLs', async () => {
    const noTicker = await instrument(null, 'Sin Ticker S.A.');
    const noName = await instrument('NONM', null);
    await instrument(null, null);

    expect(await search.search('sin ticker')).toEqual([
      { id: noTicker, ticker: null, name: 'Sin Ticker S.A.', type: 'ACCIONES' },
    ]);
    expect(await search.search('nonm')).toEqual([
      { id: noName, ticker: 'NONM', name: null, type: 'ACCIONES' },
    ]);
    expect(await search.search('null')).toEqual([]);
  });

  it('does not exclude any type: the cash instrument is excluded by the use case (search plan, T5)', async () => {
    const cash = await instrument('ARS', 'Pesos', 'MONEDA');
    const noType = await instrument('ARX', 'Pesos sin tipo', null);

    expect(await search.search('pesos')).toEqual([
      { id: cash, ticker: 'ARS', name: 'Pesos', type: 'MONEDA' },
      { id: noType, ticker: 'ARX', name: 'Pesos sin tipo', type: null },
    ]);
  });

  it('AC-SR-11: orders by id ascending, not by ticker, name or physical order, and keeps duplicate tickers', async () => {
    // Ids ascend while tickers and names descend.
    const first = await instrument('ZZZ', 'Zeta dup');
    const second = await instrument('DUP', 'Mid dup');
    const third = await instrument('DUP', 'Alpha dup');
    // Rewrite the first row, so its new version is stored after the others.
    await withClient(databaseUrl, (client) =>
      client.query('UPDATE instruments SET name = name WHERE id = $1', [first]),
    );

    expect(ids(await search.search('dup'))).toEqual([first, second, third]);
  });

  it('treats SQL injection attempts as text', async () => {
    const id = await instrument('SAFE', 'Safe S.A.');

    for (const text of ["' OR 1=1 --", "%' OR '1'='1", "'; DROP TABLE instruments; --"]) {
      expect(await search.search(text), text).toEqual([]);
    }
    expect(ids(await search.search('safe'))).toEqual([id]);
  });
});

/*
 * AC-SR-08 independently of the database's default collation. A temporary
 * database whose default collation is C makes ILIKE case-insensitive for ASCII
 * letters only, so a search without the explicit pg_c_utf8 collation fails
 * here. The control assertions prove that this database still shows the
 * difference, so the test cannot pass silently. The database is dropped even
 * when the setup or a test fails.
 */
describe('DrizzleInstrumentSearch on a database whose default collation is C', () => {
  const NAME = 'search_c_collation';
  const cUrl = Object.assign(new URL(databaseUrl), { pathname: `/${NAME}` }).toString();
  let database: DatabaseConnection | undefined;
  let search: DrizzleInstrumentSearch;

  const dropDatabase = () =>
    withClient(databaseUrl, (client) =>
      client.query(`DROP DATABASE IF EXISTS ${NAME} WITH (FORCE)`),
    );

  beforeAll(async () => {
    try {
      await dropDatabase();
      await withClient(databaseUrl, (client) =>
        client.query(
          `CREATE DATABASE ${NAME} TEMPLATE template0 ENCODING 'UTF8' LOCALE_PROVIDER libc LOCALE 'C'`,
        ),
      );
      await initializeDatabase(cUrl);
      await truncateDataTables(cUrl);
      database = createDatabase({ url: cUrl, poolMax: 1, logger: silentLogger() });
      search = new DrizzleInstrumentSearch(database.db);
    } catch (error) {
      await database?.close();
      await dropDatabase();
      throw error;
    }
  });

  afterAll(async () => {
    try {
      await database?.close();
    } finally {
      await dropDatabase();
    }
  });

  it('control: the database defaults to C, and ILIKE without pg_c_utf8 misses non-ASCII letters', async () => {
    const id = await createInstrument(database!.db, { ticker: 'CTL', name: 'Compañía Control' });
    try {
      const control = await withClient(cUrl, async (client) => {
        const collation = await client.query<{ datcollate: string }>(
          'SELECT datcollate FROM pg_database WHERE datname = current_database()',
        );
        const plain = await client.query<{ count: string }>(
          "SELECT count(*) FROM instruments WHERE name ILIKE '%COMPAÑÍA%'",
        );
        const explicit = await client.query<{ count: string }>(
          "SELECT count(*) FROM instruments WHERE (name COLLATE pg_c_utf8) ILIKE '%COMPAÑÍA%'",
        );
        return {
          collation: collation.rows[0]?.datcollate,
          plain: plain.rows[0]?.count,
          explicit: explicit.rows[0]?.count,
        };
      });

      expect(control).toEqual({ collation: 'C', plain: '0', explicit: '1' });
    } finally {
      await withClient(cUrl, (client) =>
        client.query('DELETE FROM instruments WHERE id = $1', [id]),
      );
    }
  });

  it('AC-SR-08: matches accented letters and ñ in any letter case, and keeps accents', async () => {
    const db = database!.db;
    const compania = await createInstrument(db, { ticker: 'CMP', name: 'Compañía' });
    const energia = await createInstrument(db, { ticker: 'ENR', name: 'ENERGÍA' });
    const plainCompania = await createInstrument(db, { ticker: 'CPN', name: 'Compania' });
    const plainEnergia = await createInstrument(db, { ticker: 'EGN', name: 'energia' });

    expect(ids(await search.search('COMPAÑÍA'))).toEqual([compania]);
    expect(ids(await search.search('compañía'))).toEqual([compania]);
    expect(ids(await search.search('energía'))).toEqual([energia]);
    expect(ids(await search.search('ENERGÍA'))).toEqual([energia]);
    expect(ids(await search.search('Compania'))).toEqual([plainCompania]);
    expect(ids(await search.search('Energia'))).toEqual([plainEnergia]);
    expect(ids(await search.search('ÑÍ'))).toEqual([compania]);
  });

  it('AC-SR-08: matches a non-ASCII ticker in both letter-case directions, by the ticker alone (SR-01)', async () => {
    const db = database!.db;
    // ASCII names that do not contain the queries: only the ticker can match.
    const upperTicker = await createInstrument(db, { ticker: 'ÑANDÚ', name: 'Primero S.A.' });
    const lowerTicker = await createInstrument(db, { ticker: 'ícaro', name: 'Segundo S.A.' });

    const counts = await withClient(cUrl, async (client) => {
      const count = async (where: string, text: string) =>
        (
          await client.query<{ count: string }>(`SELECT count(*) FROM instruments WHERE ${where}`, [
            text,
          ])
        ).rows[0]?.count;
      return {
        // No name matches the queries, under the explicit collation either.
        names: [
          await count('(name COLLATE pg_c_utf8) ILIKE $1', '%ñandú%'),
          await count('(name COLLATE pg_c_utf8) ILIKE $1', '%ÍCARO%'),
        ],
        // Control: without pg_c_utf8, this database does not match the ticker's non-ASCII letters.
        plainTicker: [
          await count('ticker ILIKE $1', '%ñandú%'),
          await count('ticker ILIKE $1', '%ÍCARO%'),
        ],
      };
    });
    expect(counts).toEqual({ names: ['0', '0'], plainTicker: ['0', '0'] });

    // Lowercase query, uppercase ticker; uppercase query, lowercase ticker.
    expect(ids(await search.search('ñandú'))).toEqual([upperTicker]);
    expect(ids(await search.search('ÍCARO'))).toEqual([lowerTicker]);
  });
});
