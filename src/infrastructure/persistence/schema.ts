import {
  check,
  date,
  foreignKey,
  index,
  integer,
  numeric,
  pgTable,
  serial,
  timestamp,
  unique,
  varchar,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';

/*
 * Drizzle schema of the evolving database (ADR 0003).
 * - The baseline tables come from database/database.sql, whose camelCase columns
 *   PostgreSQL stores in lowercase (DB6); properties map them to camelCase.
 * - Foreign keys keep the names PostgreSQL gave them in the baseline, so future
 *   diffs never try to drop or recreate them.
 * - Integrity constraints and indexes follow ADR 0006.
 */

export const users = pgTable('users', {
  id: serial('id').primaryKey(),
  email: varchar('email', { length: 255 }),
  accountNumber: varchar('accountnumber', { length: 20 }),
});

export const instruments = pgTable('instruments', {
  id: serial('id').primaryKey(),
  ticker: varchar('ticker', { length: 10 }),
  name: varchar('name', { length: 255 }),
  type: varchar('type', { length: 10 }),
});

export const orders = pgTable(
  'orders',
  {
    id: serial('id').primaryKey(),
    instrumentId: integer('instrumentid').notNull(),
    userId: integer('userid').notNull(),
    size: integer('size').notNull(),
    price: numeric('price', { precision: 10, scale: 2 }).notNull(),
    type: varchar('type', { length: 10 }).notNull(),
    side: varchar('side', { length: 10 }).notNull(),
    status: varchar('status', { length: 20 }).notNull(),
    datetime: timestamp('datetime').notNull(),
  },
  (table) => [
    foreignKey({
      name: 'orders_instrumentid_fkey',
      columns: [table.instrumentId],
      foreignColumns: [instruments.id],
    }),
    foreignKey({
      name: 'orders_userid_fkey',
      columns: [table.userId],
      foreignColumns: [users.id],
    }),
    check('orders_side_check', sql`${table.side} IN ('BUY', 'SELL', 'CASH_IN', 'CASH_OUT')`),
    check('orders_type_check', sql`${table.type} IN ('MARKET', 'LIMIT')`),
    check(
      'orders_status_check',
      sql`${table.status} IN ('NEW', 'FILLED', 'REJECTED', 'CANCELLED')`,
    ),
    check('orders_size_check', sql`${table.size} > 0`),
    // PostgreSQL orders NaN above every number, so `price > 0` alone admits it
    // (PF-01). Every NaN is equal to 'NaN', so the second condition excludes it.
    check('orders_price_check', sql`${table.price} > 0 AND ${table.price} <> 'NaN'::numeric`),
    index('orders_userid_datetime_id_idx').on(table.userId, table.datetime, table.id),
  ],
);

export const marketData = pgTable(
  'marketdata',
  {
    id: serial('id').primaryKey(),
    instrumentId: integer('instrumentid').notNull(),
    high: numeric('high', { precision: 10, scale: 2 }),
    low: numeric('low', { precision: 10, scale: 2 }),
    open: numeric('open', { precision: 10, scale: 2 }),
    close: numeric('close', { precision: 10, scale: 2 }),
    previousClose: numeric('previousclose', { precision: 10, scale: 2 }),
    date: date('date').notNull(),
  },
  (table) => [
    foreignKey({
      name: 'marketdata_instrumentid_fkey',
      columns: [table.instrumentId],
      foreignColumns: [instruments.id],
    }),
    unique('marketdata_instrumentid_date_key').on(table.instrumentId, table.date),
  ],
);
