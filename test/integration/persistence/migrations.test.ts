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
  applyMigrationsCopy,
  applyMigrationsUpTo,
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
    // The customType of order_submissions.idempotency_key (T8).
    [/^varchar\((\d+)\) COLLATE "C"$/, (m) => `character varying(${m[1]}) COLLATE "C"`],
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
          collation_name: string | null;
        }>(
          `SELECT column_name, data_type, is_nullable, character_maximum_length,
                  numeric_precision, numeric_scale, collation_name
           FROM information_schema.columns
           WHERE table_schema = 'public' AND table_name = $1`,
          [config.name],
        );
        // collation_name is NULL for the database default; any other collation
        // is part of the type, so a column that loses or gains one differs.
        return result.rows
          .map((row) => ({
            name: row.column_name,
            type:
              (row.data_type === 'character varying'
                ? `character varying(${row.character_maximum_length})`
                : row.data_type === 'numeric'
                  ? `numeric(${row.numeric_precision},${row.numeric_scale})`
                  : row.data_type) +
              (row.collation_name === null ? '' : ` COLLATE "${row.collation_name}"`),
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
    ['a negative price', { price: '-1' }],
    // PF-01: PostgreSQL orders NaN above every number, so `price > 0` alone admits it.
    ['a NaN price', { price: "'NaN'" }],
    ['a NaN price spelled in lowercase', { price: "'nan'" }],
  ])('rejects an order with %s (check violation)', async (_case, overrides) => {
    expect(await sqlState(() => insertOrder(overrides))).toBe('23514');
  });

  it('rejects an update that sets a NaN price, and keeps the stored price (PF-01)', async () => {
    await insertOrder({});
    const update = () =>
      withClient(databaseUrl, (client) => client.query(`UPDATE orders SET price = 'NaN'`));

    expect(await sqlState(update)).toBe('23514');
    const result = await withClient(databaseUrl, (client) =>
      client.query<{ price: string }>('SELECT price::text AS price FROM orders'),
    );
    expect(result.rows).toEqual([{ price: '10.00' }]);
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

/** The SQLSTATE of a database error, also when Drizzle wraps it as the `cause`. */
function sqlStateOf(error: unknown): string | undefined {
  const { code, cause } = error as { code?: unknown; cause?: { code?: unknown } };
  if (typeof code === 'string') return code;
  return typeof cause?.code === 'string' ? cause.code : undefined;
}

/** Row count and digest of every data table, to prove a migration leaves data untouched. */
async function dataFingerprint(client: pg.Client): Promise<Record<string, string>> {
  const fingerprint: Record<string, string> = {};
  for (const table of DATA_TABLES) {
    const result = await client.query<{ total: string; digest: string }>(
      `SELECT count(*)::text AS total,
              md5(COALESCE(string_agg(t::text, E'\n' ORDER BY t.id), '')) AS digest
       FROM ${table} t`,
    );
    fingerprint[table] = `${result.rows[0]?.total}:${result.rows[0]?.digest}`;
  }
  return fingerprint;
}

async function priceCheckDefinition(client: pg.Client): Promise<string | undefined> {
  const result = await client.query<{ definition: string }>(
    `SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint
     WHERE conname = 'orders_price_check' AND conrelid = 'public.orders'::regclass`,
  );
  return result.rows[0]?.definition;
}

/** Creates a user, an instrument and an order with `price` (an SQL literal); returns the order id. */
async function insertOwnOrder(client: pg.Client, price: string): Promise<number> {
  const result = await client.query<{ id: number }>(`
    WITH u AS (
      INSERT INTO users (email, accountnumber) VALUES ('pf01@example.test', 'PF01-1') RETURNING id
    ), i AS (
      INSERT INTO instruments (ticker, name, type)
      VALUES ('PFNAN', 'PF-01 instrument', 'ACCIONES') RETURNING id
    )
    INSERT INTO orders (instrumentid, userid, size, price, side, type, status, datetime)
    SELECT i.id, u.id, 1, ${price}, 'BUY', 'LIMIT', 'NEW', now() FROM u, i
    RETURNING id`);
  const id = result.rows[0]?.id;
  if (id === undefined) throw new Error('order not inserted');
  return id;
}

describe('migration 0003: orders.price excludes NaN (PF-01, ADR 0006)', () => {
  const PREVIOUS_STAGE = '0002_marketdata_integrity';
  const PREVIOUS_CHECK = 'CHECK ((price > (0)::numeric))';
  const NAN_CHECK = `CHECK (((price > (0)::numeric) AND (price <> 'NaN'::numeric)))`;

  it('migrates a database at 0002 and leaves its data untouched', async () => {
    const url = await createScratchDatabase(databaseUrl, `scratch_pf01_clean_${Date.now()}`);
    await applyBaseline(url);
    await applyMigrationsUpTo(url, PREVIOUS_STAGE);

    const before = await withClient(url, async (client) => {
      await insertOwnOrder(client, '12.34');
      expect(await priceCheckDefinition(client)).toBe(PREVIOUS_CHECK);
      expect(await appliedMigrationCount(client)).toBe(3);
      return dataFingerprint(client);
    });

    await applyMigrations(url);

    await withClient(url, async (client) => {
      expect(await priceCheckDefinition(client)).toBe(NAN_CHECK);
      expect(await appliedMigrationCount(client)).toBe((await journalTags()).length);
      expect(await dataFingerprint(client)).toEqual(before);
    });
  });

  it('refuses to migrate a database that holds a NaN price, and changes nothing', async () => {
    const url = await createScratchDatabase(databaseUrl, `scratch_pf01_nan_${Date.now()}`);
    await applyBaseline(url);
    await applyMigrationsUpTo(url, PREVIOUS_STAGE);

    const { orderId, before } = await withClient(url, async (client) => ({
      orderId: await insertOwnOrder(client, `'NaN'`),
      before: await dataFingerprint(client),
    }));

    const error = await applyMigrations(url).then(
      () => undefined,
      (reason: unknown) => reason,
    );
    expect(error, 'the migration must fail').toBeDefined();
    expect(sqlStateOf(error)).toBe('23514');

    await withClient(url, async (client) => {
      expect(await priceCheckDefinition(client)).toBe(PREVIOUS_CHECK);
      expect(await appliedMigrationCount(client)).toBe(3);
      expect(await dataFingerprint(client)).toEqual(before);
      const price = await client.query<{ price: string }>(
        'SELECT price::text AS price FROM orders WHERE id = $1',
        [orderId],
      );
      expect(price.rows).toEqual([{ price: 'NaN' }]);
    });
  });
});

describe('order_submissions: identity constraints (ADR 0007, migrations 0004 and 0005)', () => {
  let userA: number;
  let userB: number;
  let orderA: number;
  let otherOrderA: number;
  let orderB: number;

  async function insertUser(client: pg.Client): Promise<number> {
    const result = await client.query<{ id: number }>(
      'INSERT INTO users (email) VALUES (NULL) RETURNING id',
    );
    return Number(result.rows[0]?.id);
  }

  async function insertOrderFor(client: pg.Client, userId: number): Promise<number> {
    const result = await client.query<{ id: number }>(
      `INSERT INTO orders (instrumentid, userid, size, price, side, type, status, datetime)
       SELECT min(id), $1, 1, 10.00, 'BUY', 'LIMIT', 'NEW', now() FROM instruments
       RETURNING id`,
      [userId],
    );
    return Number(result.rows[0]?.id);
  }

  beforeEach(async () => {
    await truncateDataTables(databaseUrl);
    await withClient(databaseUrl, async (client) => {
      await client.query(
        `INSERT INTO instruments (ticker, name, type) VALUES ('TST', 'T', 'ACCIONES')`,
      );
      userA = await insertUser(client);
      userB = await insertUser(client);
      orderA = await insertOrderFor(client, userA);
      otherOrderA = await insertOrderFor(client, userA);
      orderB = await insertOrderFor(client, userB);
    });
  });

  interface Identity {
    userId: number;
    key: string;
    orderId: number;
    amount?: string | null;
    status?: string;
  }

  function insertIdentity(identity: Identity): Promise<unknown> {
    return withClient(databaseUrl, (client) =>
      client.query(
        `INSERT INTO order_submissions (userid, idempotency_key, orderid, amount, status)
         VALUES ($1, $2, $3, $4, $5)`,
        [
          identity.userId,
          identity.key,
          identity.orderId,
          identity.amount ?? null,
          identity.status ?? 'NEW',
        ],
      ),
    );
  }

  /** The SQLSTATE and constraint of a failed statement, or undefined if it succeeded. */
  async function violation(
    work: () => Promise<unknown>,
  ): Promise<{ code?: string; constraint?: string } | undefined> {
    try {
      await work();
      return undefined;
    } catch (error) {
      const { code, constraint } = error as { code?: string; constraint?: string };
      return { code, ...(constraint === undefined ? {} : { constraint }) };
    }
  }

  it('declares idempotency_key with the collation "C"', async () => {
    const result = await withClient(databaseUrl, (client) =>
      client.query<{ collation_name: string | null }>(
        `SELECT collation_name FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = 'order_submissions'
           AND column_name = 'idempotency_key'`,
      ),
    );
    expect(result.rows).toEqual([{ collation_name: 'C' }]);
  });

  it('accepts an identity in quantity mode (NULL amount) and one in amount mode', async () => {
    expect(
      await violation(() => insertIdentity({ userId: userA, key: 'k-1', orderId: orderA })),
    ).toBeUndefined();
    expect(
      await violation(() =>
        insertIdentity({ userId: userA, key: 'k-2', orderId: otherOrderA, amount: '0.01' }),
      ),
    ).toBeUndefined();
  });

  it('allows the same key for different users', async () => {
    await insertIdentity({ userId: userA, key: 'shared-key', orderId: orderA });
    expect(
      await violation(() => insertIdentity({ userId: userB, key: 'shared-key', orderId: orderB })),
    ).toBeUndefined();
  });

  it('rejects a repeated key for the same user (primary key)', async () => {
    await insertIdentity({ userId: userA, key: 'repeated', orderId: orderA });
    expect(
      await violation(() =>
        insertIdentity({ userId: userA, key: 'repeated', orderId: otherOrderA }),
      ),
    ).toEqual({ code: '23505', constraint: 'order_submissions_pkey' });
  });

  it('compares keys with case: keys that differ only in case are different identities', async () => {
    await insertIdentity({ userId: userA, key: 'Key-A', orderId: orderA });
    expect(
      await violation(() => insertIdentity({ userId: userA, key: 'key-a', orderId: otherOrderA })),
    ).toBeUndefined();
    const found = await withClient(databaseUrl, (client) =>
      client.query<{ orderid: number }>(
        `SELECT orderid FROM order_submissions WHERE userid = $1 AND idempotency_key = $2`,
        [userA, 'KEY-A'],
      ),
    );
    expect(found.rows).toEqual([]);
  });

  it('binds an order to one identity only', async () => {
    await insertIdentity({ userId: userA, key: 'first', orderId: orderA });
    expect(
      await violation(() => insertIdentity({ userId: userA, key: 'second', orderId: orderA })),
    ).toEqual({ code: '23505', constraint: 'order_submissions_orderid_key' });
  });

  it("rejects an identity bound to another user's order (composite foreign key)", async () => {
    expect(
      await violation(() => insertIdentity({ userId: userA, key: 'cross-user', orderId: orderB })),
    ).toEqual({ code: '23503', constraint: 'order_submissions_userid_orderid_fkey' });
  });

  it('rejects an identity bound to a missing order', async () => {
    expect(
      await violation(() =>
        insertIdentity({ userId: userA, key: 'missing', orderId: orderB + 1000 }),
      ),
    ).toEqual({ code: '23503', constraint: 'order_submissions_userid_orderid_fkey' });
  });

  it.each([
    ['an empty key', ''],
    ['a space', 'two words'],
    ['a quote', 'quoted"key'],
    ['a comma', 'a,b'],
    ['a non-ASCII letter', 'año'],
    ['a slash', 'a/b'],
  ])('rejects a key with %s (format check)', async (_case, key) => {
    expect(await violation(() => insertIdentity({ userId: userA, key, orderId: orderA }))).toEqual({
      code: '23514',
      constraint: 'order_submissions_idempotency_key_check',
    });
  });

  it('accepts every allowed character and 255 characters; 256 do not fit the column', async () => {
    const allowed = 'AZaz09._~-';
    expect(
      await violation(() => insertIdentity({ userId: userA, key: allowed, orderId: orderA })),
    ).toBeUndefined();
    const longest = 'k'.repeat(255);
    expect(
      await violation(() => insertIdentity({ userId: userA, key: longest, orderId: otherOrderA })),
    ).toBeUndefined();
    expect(
      await violation(() =>
        insertIdentity({ userId: userB, key: 'k'.repeat(256), orderId: orderB }),
      ),
    ).toEqual({ code: '22001' });
  });

  it.each([
    ['zero', '0'],
    ['negative', '-1.00'],
    ['NaN', 'NaN'],
    ['NaN in lowercase', 'nan'],
  ])('rejects a %s amount (amount check)', async (_case, amount) => {
    expect(
      await violation(() =>
        insertIdentity({ userId: userA, key: 'amount', orderId: orderA, amount }),
      ),
    ).toEqual({ code: '23514', constraint: 'order_submissions_amount_check' });
  });

  it.each(['NEW', 'FILLED', 'REJECTED'])('accepts the original status %s', async (status) => {
    expect(
      await violation(() =>
        insertIdentity({ userId: userA, key: 'status', orderId: orderA, status }),
      ),
    ).toBeUndefined();
  });

  it.each(['CANCELLED', 'PENDING', 'new'])(
    'rejects the original status %s (status check)',
    async (status) => {
      expect(
        await violation(() =>
          insertIdentity({ userId: userA, key: 'status', orderId: orderA, status }),
        ),
      ).toEqual({ code: '23514', constraint: 'order_submissions_status_check' });
    },
  );

  it.each(['userid', 'idempotency_key', 'orderid', 'status'])(
    'rejects a NULL %s (not-null violation)',
    async (column) => {
      const values: Record<string, unknown> = {
        userid: userA,
        idempotency_key: 'null-check',
        orderid: orderA,
        status: 'NEW',
      };
      values[column] = null;
      const state = await violation(() =>
        withClient(databaseUrl, (client) =>
          client.query(
            `INSERT INTO order_submissions (userid, idempotency_key, orderid, status)
             VALUES ($1, $2, $3, $4)`,
            [values['userid'], values['idempotency_key'], values['orderid'], values['status']],
          ),
        ),
      );
      expect(state?.code).toBe('23502');
    },
  );
});

describe('migrations 0004 and 0005: order identities (ADR 0007)', () => {
  const PREVIOUS_STAGE = '0003_orders_price_not_nan';

  it('migrates a database at 0003, leaves its data untouched and creates no identity for existing orders', async () => {
    const url = await createScratchDatabase(databaseUrl, `scratch_identity_${Date.now()}`);
    await applyBaseline(url);
    await applyMigrationsUpTo(url, PREVIOUS_STAGE);

    const before = await withClient(url, async (client) => {
      await insertOwnOrder(client, '12.34');
      expect(await appliedMigrationCount(client)).toBe(4);
      const table = await client.query(`SELECT to_regclass('public.order_submissions') AS t`);
      expect(table.rows).toEqual([{ t: null }]);
      return dataFingerprint(client);
    });

    await applyMigrations(url);

    await withClient(url, async (client) => {
      expect(await appliedMigrationCount(client)).toBe((await journalTags()).length);
      expect(await dataFingerprint(client)).toEqual(before);
      const identities = await client.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM order_submissions',
      );
      expect(identities.rows).toEqual([{ n: 0 }]);
      const unique = await client.query<{ definition: string }>(
        `SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint
         WHERE conname = 'orders_userid_id_key' AND conrelid = 'public.orders'::regclass`,
      );
      expect(unique.rows).toEqual([{ definition: 'UNIQUE (userid, id)' }]);
    });
  });

  /**
   * U5-01: a failure in 0005 also undoes 0004, because Drizzle's migrator runs
   * every pending migration in one transaction. The failure is a statement
   * appended to a disposable copy of 0005. It first checks that 0004 and the
   * statements of 0005 before it did run, raising P0002 otherwise, and then
   * raises P0001: only P0001 proves the failure happened after them.
   */
  it('U5-01: undoes 0004 and 0005 together when 0005 fails after 0004 ran', async () => {
    const url = await createScratchDatabase(databaseUrl, `scratch_atomic_${Date.now()}`);
    await applyBaseline(url);
    await applyMigrationsUpTo(url, PREVIOUS_STAGE);
    const before = await withClient(url, async (client) => {
      await insertOwnOrder(client, '12.34');
      return { data: await dataFingerprint(client), history: await migrationHistory(client) };
    });
    expect(before.history).toHaveLength(4);
    const FAILURE = `--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'orders_userid_id_key')
     OR to_regclass('public.order_submissions') IS NULL THEN
    RAISE EXCEPTION 'the earlier statements did not run' USING ERRCODE = 'P0002';
  END IF;
  RAISE EXCEPTION 'controlled failure in 0005' USING ERRCODE = 'P0001';
END $$;`;

    const error = await applyMigrationsCopy(url, {
      rewrite: (tag, sql) => (tag === '0005_order_submissions' ? `${sql}\n${FAILURE}` : sql),
    }).then(
      () => undefined,
      (reason: unknown) => reason,
    );

    expect(error, 'the migration must fail').toBeDefined();
    expect(sqlStateOf(error)).toBe('P0001');
    await withClient(url, async (client) => {
      const objects = await client.query(
        `SELECT to_regclass('public.order_submissions') AS submissions_table,
                (SELECT count(*)::int FROM pg_constraint
                 WHERE conname = 'orders_userid_id_key') AS unique_constraints`,
      );
      expect(objects.rows).toEqual([{ submissions_table: null, unique_constraints: 0 }]);
      expect(await migrationHistory(client)).toEqual(before.history);
      expect(await dataFingerprint(client)).toEqual(before.data);
    });

    // Nothing was left half applied: the real migrations then apply cleanly.
    await applyMigrations(url);
    await withClient(url, async (client) => {
      expect(await migrationHistory(client)).toHaveLength((await journalTags()).length);
      expect(await dataFingerprint(client)).toEqual(before.data);
    });
  });
});

/** The applied migrations, oldest first: their creation times and hashes. */
async function migrationHistory(
  client: pg.Client,
): Promise<{ created_at: string; hash: string }[]> {
  const result = await client.query<{ created_at: string; hash: string }>(
    'SELECT created_at::text AS created_at, hash FROM drizzle.__drizzle_migrations ORDER BY id',
  );
  return result.rows;
}
