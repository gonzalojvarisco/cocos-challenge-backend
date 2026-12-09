import { readFile } from 'node:fs/promises';
import { is } from 'drizzle-orm';
import { getTableConfig, PgTable } from 'drizzle-orm/pg-core';
import type pg from 'pg';
import { beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
import { MIGRATIONS_FOLDER } from '../../../src/infrastructure/persistence/migrator.js';
import * as schema from '../../../src/infrastructure/persistence/schema.js';
import {
  applyBaseline,
  applyMigrations,
  createScratchDatabase,
  DATA_TABLES,
  truncateDataTables,
  withClient,
} from '../../support/database.js';

/*
 * Verifies the baseline and migration procedure (ADR 0003 checklist) and the
 * schema changes of ADR 0006 against a real PostgreSQL 18 instance.
 *
 * The scratch databases load database/database.sql on purpose: these tests
 * check the baseline itself, not business behavior.
 */

const databaseUrl = inject('databaseUrl');

interface Journal {
  entries: { tag: string }[];
}

async function journalTags(): Promise<string[]> {
  const journal = JSON.parse(
    await readFile(`${MIGRATIONS_FOLDER}/meta/_journal.json`, 'utf8'),
  ) as Journal;
  return journal.entries.map((entry) => entry.tag);
}

async function appliedMigrationCount(client: pg.Client): Promise<number> {
  const result = await client.query<{ count: string }>(
    'SELECT count(*)::text AS count FROM drizzle.__drizzle_migrations',
  );
  return Number(result.rows[0]?.count);
}

/** Tables, columns, constraints and indexes of the public schema. */
async function schemaFingerprint(client: pg.Client): Promise<unknown> {
  const columns = await client.query(`
    SELECT table_name, column_name, data_type, is_nullable, character_maximum_length,
           numeric_precision, numeric_scale, column_default
    FROM information_schema.columns WHERE table_schema = 'public'
    ORDER BY table_name, column_name`);
  const constraints = await client.query(`
    SELECT conrelid::regclass::text AS table_name, conname, pg_get_constraintdef(oid) AS definition
    FROM pg_constraint WHERE connamespace = 'public'::regnamespace
    ORDER BY 1, 2`);
  const indexes = await client.query(`
    SELECT tablename, indexname, indexdef FROM pg_indexes WHERE schemaname = 'public'
    ORDER BY 1, 2`);
  return { columns: columns.rows, constraints: constraints.rows, indexes: indexes.rows };
}

/** Asserts that every id sequence will hand out a value greater than max(id). */
async function expectSequencesAhead(client: pg.Client): Promise<void> {
  for (const table of DATA_TABLES) {
    const result = await client.query<{ max_id: number; next_id: string }>(`
      SELECT (SELECT COALESCE(max(id), 0) FROM ${table}) AS max_id,
             (SELECT CASE WHEN is_called THEN last_value + 1 ELSE last_value END
                FROM ${table}_id_seq)::text AS next_id`);
    const row = result.rows[0];
    expect(row, table).toBeDefined();
    expect(Number(row?.next_id), `${table}_id_seq`).toBeGreaterThan(Number(row?.max_id));
  }
}

describe('baseline and migrations (ADR 0003)', () => {
  let firstUrl: string;
  let secondUrl: string;

  beforeAll(async () => {
    firstUrl = await createScratchDatabase(databaseUrl, `scratch_first_${Date.now()}`);
    secondUrl = await createScratchDatabase(databaseUrl, `scratch_second_${Date.now()}`);
  });

  it('initializes an empty database from scratch and keeps id sequences ahead of the seed', async () => {
    await applyBaseline(firstUrl);
    await withClient(firstUrl, expectSequencesAhead);

    await applyMigrations(firstUrl);

    const tags = await journalTags();
    expect(tags[0]).toMatch(/^0000_baseline$/);
    await withClient(firstUrl, async (client) => {
      expect(await appliedMigrationCount(client)).toBe(tags.length);
      await expectSequencesAhead(client);
    });
  });

  it('treats a repeated migration run as a no-op', async () => {
    const before = await withClient(firstUrl, async (client) => ({
      count: await appliedMigrationCount(client),
      schema: await schemaFingerprint(client),
    }));

    await applyMigrations(firstUrl);

    await withClient(firstUrl, async (client) => {
      expect(await appliedMigrationCount(client)).toBe(before.count);
      expect(await schemaFingerprint(client)).toEqual(before.schema);
    });
  });

  it('produces the same schema when a second database is built from scratch', async () => {
    await applyBaseline(secondUrl);
    await applyMigrations(secondUrl);

    const first = await withClient(firstUrl, schemaFingerprint);
    const second = await withClient(secondUrl, schemaFingerprint);
    expect(second).toEqual(first);
  });
});

/**
 * Every table declared in schema.ts. Derived from the module, so a new table
 * is covered by the checks below without being listed here.
 */
const SCHEMA_EXPORTS: readonly unknown[] = Object.values(schema);
const DECLARED_TABLES: readonly PgTable[] = SCHEMA_EXPORTS.filter((value): value is PgTable =>
  is(value, PgTable),
);
const TABLE_CASES = DECLARED_TABLES.map((table) => [getTableConfig(table).name, table] as const);

/** A constraint or index, with its `pg_constraint.contype` (`''` for an index). */
interface SchemaObject {
  readonly name: string;
  readonly kind: string;
}

/** Code-point order, the same on both sides (never a database collation). */
function byNameAndKind(a: SchemaObject, b: SchemaObject): number {
  if (a.name !== b.name) return a.name < b.name ? -1 : 1;
  if (a.kind !== b.kind) return a.kind < b.kind ? -1 : 1;
  return 0;
}

/** Explicit names are a schema convention (ADR 0006): an unnamed object fails the check. */
function named(name: string | undefined, what: string): string {
  if (name === undefined) {
    throw new Error(`Unnamed ${what} in schema.ts: declare an explicit name (ADR 0006)`);
  }
  return name;
}

/**
 * The constraints schema.ts declares for a table, with the `contype` PostgreSQL
 * gives them (TEST-02, V3 of the order-submission plan):
 * - a column-level primary key has no name in Drizzle; PostgreSQL names it `<table>_pkey`;
 * - Drizzle sets `uniqueName` on every column, so only columns marked unique count.
 */
function declaredConstraints(table: PgTable): SchemaObject[] {
  const config = getTableConfig(table);
  return [
    ...config.columns
      .filter((column) => column.primary)
      .map(() => ({ name: `${config.name}_pkey`, kind: 'p' })),
    ...config.primaryKeys.map((key) => ({ name: key.getName(), kind: 'p' })),
    ...config.columns
      .filter((column) => column.isUnique)
      .map((column) => ({ name: named(column.uniqueName, 'unique column'), kind: 'u' })),
    ...config.uniqueConstraints.map((constraint) => ({
      name: named(constraint.getName(), 'unique constraint'),
      kind: 'u',
    })),
    ...config.foreignKeys.map((key) => ({ name: key.getName(), kind: 'f' })),
    ...config.checks.map((check) => ({ name: check.name, kind: 'c' })),
  ].sort(byNameAndKind);
}

/** The indexes schema.ts declares outside constraints (`index`, `uniqueIndex`). */
function declaredIndexes(table: PgTable): SchemaObject[] {
  return getTableConfig(table)
    .indexes.map((index) => ({ name: named(index.config.name, 'index'), kind: '' }))
    .sort(byNameAndKind);
}

/**
 * The table's constraints in the database. NOT NULL constraints (`contype = 'n'`,
 * cataloged since PostgreSQL 18) are excluded: nullability is compared per column.
 */
async function databaseConstraints(client: pg.Client, table: string): Promise<SchemaObject[]> {
  const result = await client.query<SchemaObject>(
    `SELECT con.conname AS name, con.contype AS kind
     FROM pg_constraint con
     JOIN pg_class rel ON rel.oid = con.conrelid
     JOIN pg_namespace ns ON ns.oid = rel.relnamespace
     WHERE ns.nspname = 'public' AND rel.relname = $1 AND con.contype <> 'n'`,
    [table],
  );
  return result.rows.sort(byNameAndKind);
}

/**
 * The table's indexes that back no constraint of that table. Indexes behind a
 * primary key, unique or exclusion constraint are covered by the constraint check.
 */
async function databaseIndexes(client: pg.Client, table: string): Promise<SchemaObject[]> {
  const result = await client.query<{ name: string }>(
    `SELECT idx.relname AS name
     FROM pg_index ix
     JOIN pg_class idx ON idx.oid = ix.indexrelid
     JOIN pg_class rel ON rel.oid = ix.indrelid
     JOIN pg_namespace ns ON ns.oid = rel.relnamespace
     WHERE ns.nspname = 'public' AND rel.relname = $1
       AND NOT EXISTS (
         SELECT 1 FROM pg_constraint con
         WHERE con.conindid = ix.indexrelid
           AND con.conrelid = ix.indrelid
           AND con.contype IN ('p', 'u', 'x'))`,
    [table],
  );
  return result.rows.map((row) => ({ name: row.name, kind: '' })).sort(byNameAndKind);
}

describe('Drizzle schema matches the database', () => {
  const NORMALIZED_TYPES: [RegExp, (match: RegExpMatchArray) => string][] = [
    [/^serial$/, () => 'integer'],
    [/^integer$/, () => 'integer'],
    [/^numeric\((\d+), ?(\d+)\)$/, (m) => `numeric(${m[1]},${m[2]})`],
    [/^varchar\((\d+)\)$/, (m) => `character varying(${m[1]})`],
    [/^timestamp$/, () => 'timestamp without time zone'],
    [/^date$/, () => 'date'],
  ];

  function normalize(sqlType: string): string {
    for (const [pattern, format] of NORMALIZED_TYPES) {
      const match = sqlType.match(pattern);
      if (match) return format(match);
    }
    throw new Error(`Unmapped Drizzle type: ${sqlType}`);
  }

  it('declares every table of the public schema, and no other', async () => {
    const declared = TABLE_CASES.map(([name]) => name).sort();
    const actual = await withClient(databaseUrl, async (client) => {
      const result = await client.query<{ table_name: string }>(
        `SELECT table_name FROM information_schema.tables
         WHERE table_schema = 'public' AND table_type = 'BASE TABLE'`,
      );
      return result.rows.map((row) => row.table_name).sort();
    });
    expect(actual).toEqual(declared);
  });

  it.each(TABLE_CASES)(
    'has the declared columns, types and nullability (%s)',
    async (_name, table) => {
      const config = getTableConfig(table);
      const expected = config.columns
        .map((column) => ({
          name: column.name,
          type: normalize(column.getSQLType()),
          nullable: !column.notNull,
        }))
        .sort((a, b) => a.name.localeCompare(b.name));

      const actual = await withClient(databaseUrl, async (client) => {
        const result = await client.query<{
          column_name: string;
          data_type: string;
          is_nullable: 'YES' | 'NO';
          character_maximum_length: number | null;
          numeric_precision: number | null;
          numeric_scale: number | null;
        }>(
          `SELECT column_name, data_type, is_nullable, character_maximum_length,
                  numeric_precision, numeric_scale
           FROM information_schema.columns
           WHERE table_schema = 'public' AND table_name = $1`,
          [config.name],
        );
        return result.rows
          .map((row) => ({
            name: row.column_name,
            type:
              row.data_type === 'character varying'
                ? `character varying(${row.character_maximum_length})`
                : row.data_type === 'numeric'
                  ? `numeric(${row.numeric_precision},${row.numeric_scale})`
                  : row.data_type,
            nullable: row.is_nullable === 'YES',
          }))
          .sort((a, b) => a.name.localeCompare(b.name));
      });

      expect(actual).toEqual(expected);
    },
  );

  // TEST-02: a constraint or index changed in schema.ts without its migration,
  // or in a migration without schema.ts, is detected by name and kind. The
  // definitions are verified by behavior (the integrity tests below).
  it.each(TABLE_CASES)(
    'has the declared constraints, by name and kind (%s)',
    async (name, table) => {
      const actual = await withClient(databaseUrl, (client) => databaseConstraints(client, name));
      expect(actual.length, 'every table has at least its primary key').toBeGreaterThan(0);
      expect(actual).toEqual(declaredConstraints(table));
    },
  );

  it.each(TABLE_CASES)(
    'has the declared indexes that back no constraint, by name (%s)',
    async (name, table) => {
      const actual = await withClient(databaseUrl, (client) => databaseIndexes(client, name));
      expect(actual).toEqual(declaredIndexes(table));
    },
  );
});

describe('integrity constraints (ADR 0006)', () => {
  beforeEach(async () => {
    await truncateDataTables(databaseUrl);
    await withClient(databaseUrl, (client) =>
      client.query(`
        INSERT INTO users (email, accountnumber) VALUES ('user@example.test', 'A-1');
        INSERT INTO instruments (ticker, name, type) VALUES ('TST', 'Test instrument', 'ACCIONES');
      `),
    );
  });

  const VALID_ORDER = {
    side: "'BUY'",
    type: "'MARKET'",
    status: "'FILLED'",
    size: '1',
    price: '10.00',
    datetime: 'now()',
  };

  async function insertOrder(overrides: Partial<typeof VALID_ORDER>): Promise<void> {
    const values = { ...VALID_ORDER, ...overrides };
    await withClient(databaseUrl, (client) =>
      client.query(`
        INSERT INTO orders (instrumentid, userid, size, price, side, type, status, datetime)
        VALUES (1, 1, ${values.size}, ${values.price}, ${values.side}, ${values.type},
                ${values.status}, ${values.datetime})`),
    );
  }

  async function sqlState(work: () => Promise<unknown>): Promise<string | undefined> {
    try {
      await work();
      return undefined;
    } catch (error) {
      return (error as { code?: string }).code;
    }
  }

  it('accepts a valid order', async () => {
    expect(await sqlState(() => insertOrder({}))).toBeUndefined();
  });

  it.each([
    ['an unknown side', { side: "'HOLD'" }],
    ['an unknown type', { type: "'STOP'" }],
    ['an unknown status', { status: "'PENDING'" }],
    ['a zero size', { size: '0' }],
    ['a negative size', { size: '-1' }],
    ['a zero price', { price: '0' }],
  ])('rejects an order with %s (check violation)', async (_case, overrides) => {
    expect(await sqlState(() => insertOrder(overrides))).toBe('23514');
  });

  it.each([
    ['side', { side: 'NULL' }],
    ['price', { price: 'NULL' }],
    ['datetime', { datetime: 'NULL' }],
  ])('rejects an order with a NULL %s (not-null violation)', async (_case, overrides) => {
    expect(await sqlState(() => insertOrder(overrides))).toBe('23502');
  });

  it('rejects two market data rows for the same instrument and date', async () => {
    const insert = () =>
      withClient(databaseUrl, (client) =>
        client.query(
          `INSERT INTO marketdata (instrumentid, date, close, previousclose)
           VALUES (1, '2024-01-02', 10.00, 9.00)`,
        ),
      );
    await insert();
    expect(await sqlState(insert)).toBe('23505');
  });

  it('rejects market data without a date', async () => {
    const state = await sqlState(() =>
      withClient(databaseUrl, (client) =>
        client.query(`INSERT INTO marketdata (instrumentid, close) VALUES (1, 10.00)`),
      ),
    );
    expect(state).toBe('23502');
  });

  it('indexes the chronological order history per user', async () => {
    const result = await withClient(databaseUrl, (client) =>
      client.query<{ indexdef: string }>(
        `SELECT indexdef FROM pg_indexes WHERE indexname = 'orders_userid_datetime_id_idx'`,
      ),
    );
    expect(result.rows[0]?.indexdef).toContain('(userid, datetime, id)');
  });
});
