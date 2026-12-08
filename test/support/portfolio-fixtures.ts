import type { Database } from '../../src/infrastructure/persistence/database.js';
import {
  instruments,
  marketData,
  orders,
  users,
} from '../../src/infrastructure/persistence/schema.js';

/*
 * Builders of portfolio data for database tests. They insert through Drizzle
 * and never set ids, so the SERIAL sequences stay ahead (ADR 0006). Tests
 * create every row they need; none reads the seed.
 */

export async function createUser(db: Database): Promise<number> {
  const [row] = await db.insert(users).values({}).returning({ id: users.id });
  return requireId(row);
}

export async function createInstrument(
  db: Database,
  values: { ticker?: string | null; name?: string | null; type?: string | null } = {},
): Promise<number> {
  const [row] = await db
    .insert(instruments)
    .values({ ticker: 'TST', name: 'Test S.A.', type: 'ACCIONES', ...values })
    .returning({ id: instruments.id });
  return requireId(row);
}

/** Each order without an explicit `datetime` is one second after the previous one (D35). */
let nextDatetime = Date.UTC(2026, 0, 1);

export async function createOrder(
  db: Database,
  values: {
    userId: number;
    instrumentId: number;
    side: 'BUY' | 'SELL' | 'CASH_IN' | 'CASH_OUT';
    status?: 'NEW' | 'FILLED' | 'REJECTED' | 'CANCELLED';
    size: number;
    price: string;
    type?: 'MARKET' | 'LIMIT';
    datetime?: Date;
  },
): Promise<number> {
  const { datetime, status = 'FILLED', type = 'MARKET', ...rest } = values;
  nextDatetime += 1000;
  const [row] = await db
    .insert(orders)
    .values({ ...rest, status, type, datetime: datetime ?? new Date(nextDatetime) })
    .returning({ id: orders.id });
  return requireId(row);
}

export async function createMarketData(
  db: Database,
  values: { instrumentId: number; date: string; close: string | null },
): Promise<void> {
  await db.insert(marketData).values(values);
}

function requireId(row: { id: number } | undefined): number {
  if (row === undefined) throw new Error('Insert returned no row');
  return row.id;
}
