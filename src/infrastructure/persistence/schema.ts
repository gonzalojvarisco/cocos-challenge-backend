import {
  check,
  customType,
  date,
  foreignKey,
  index,
  integer,
  numeric,
  pgTable,
  primaryKey,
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
    // The target of the composite foreign key of order_submissions (ADR 0007).
    unique('orders_userid_id_key').on(table.userId, table.id),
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

/**
 * `varchar(n)` with the byte-wise collation "C", whatever the database default
 * (order-submission plan, T8): keys are compared exactly, with case (D41).
 */
const varcharC = customType<{ data: string; config: { length: number } }>({
  dataType: (config) => `varchar(${config?.length ?? 255}) COLLATE "C"`,
});

/**
 * The identity of each submitted order (ADR 0007): one order per key and user,
 * the requested amount (NULL when requested by quantity) and the order's
 * original status. Everything else is read from the joined order (INV-O6).
 */
export const orderSubmissions = pgTable(
  'order_submissions',
  {
    userId: integer('userid').notNull(),
    idempotencyKey: varcharC('idempotency_key', { length: 255 }).notNull(),
    orderId: integer('orderid').notNull(),
    amount: numeric('amount', { precision: 10, scale: 2 }),
    status: varchar('status', { length: 20 }).notNull(),
  },
  (table) => [
    primaryKey({ name: 'order_submissions_pkey', columns: [table.userId, table.idempotencyKey] }),
    unique('order_submissions_orderid_key').on(table.orderId),
    // An identity can only reference an order of its own user. No separate key
    // to users: orders.userid already references it.
    foreignKey({
      name: 'order_submissions_userid_orderid_fkey',
      columns: [table.userId, table.orderId],
      foreignColumns: [orders.userId, orders.id],
    }),
    check(
      'order_submissions_idempotency_key_check',
      sql`${table.idempotencyKey} ~ '^[A-Za-z0-9._~-]{1,255}$'`,
    ),
    check(
      'order_submissions_amount_check',
      sql`${table.amount} IS NULL OR (${table.amount} > 0 AND ${table.amount} <> 'NaN'::numeric)`,
    ),
    check('order_submissions_status_check', sql`${table.status} IN ('NEW', 'FILLED', 'REJECTED')`),
  ],
);
