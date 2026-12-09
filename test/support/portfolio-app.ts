import type { Express } from 'express';
import type { Logger } from 'pino';
import request from 'supertest';
import { buildApplication, type Application } from '../../src/composition-root.js';
import { loadConfig } from '../../src/infrastructure/config/env.js';
import type { Database } from '../../src/infrastructure/persistence/database.js';
import {
  createInstrument,
  createMarketData,
  createOrder,
  createUser,
} from './portfolio-fixtures.js';
import { silentLogger } from './silent-logger.js';

/*
 * Helpers for the portfolio functional tests: the real application, built by
 * the composition root on the test database, and an account builder whose
 * data is created by each test (never the seed).
 */

/**
 * The application exactly as `main.ts` builds it, on the test database. `env`
 * overrides or adds environment variables, validated by `loadConfig`.
 */
export function startApplication(
  databaseUrl: string,
  logger: Logger = silentLogger(),
  env: Readonly<Record<string, string>> = {},
): Application {
  const config = loadConfig({
    NODE_ENV: 'test',
    DATABASE_URL: databaseUrl,
    DB_POOL_MAX: '4',
    ...env,
  });
  return buildApplication(config, logger);
}

/** `GET /users/{userId}/portfolio`, with an optional query string such as `?a=1`. */
export function getPortfolio(app: Express, userId: number | string, query = ''): request.Test {
  return request(app).get(`/users/${userId}/portfolio${query}`);
}

type Status = 'NEW' | 'FILLED' | 'REJECTED' | 'CANCELLED';

/** A user with their own cash instrument (`MONEDA`), and builders of their history. */
export interface Account {
  readonly userId: number;
  readonly cashId: number;
  stock(ticker?: string | null, name?: string | null): Promise<number>;
  cashIn(amount: number, status?: Status): Promise<void>;
  cashOut(amount: number, status?: Status): Promise<void>;
  buy(instrumentId: number, size: number, price: string, status?: Status): Promise<void>;
  sell(instrumentId: number, size: number, price: string, status?: Status): Promise<void>;
  close(instrumentId: number, date: string, close: string | null): Promise<void>;
}

export async function createAccount(db: Database): Promise<Account> {
  const userId = await createUser(db);
  const cashId = await createInstrument(db, { ticker: 'ARS', name: 'Pesos', type: 'MONEDA' });
  const order = async (
    side: 'BUY' | 'SELL' | 'CASH_IN' | 'CASH_OUT',
    instrumentId: number,
    size: number,
    price: string,
    status: Status,
  ): Promise<void> => {
    await createOrder(db, {
      userId,
      instrumentId,
      side,
      size,
      price,
      status,
      type: status === 'NEW' ? 'LIMIT' : 'MARKET',
    });
  };

  return {
    userId,
    cashId,
    stock: (ticker = 'TST', name = ticker === null ? null : `${ticker} S.A.`) =>
      createInstrument(db, { ticker, name, type: 'ACCIONES' }),
    cashIn: (amount, status = 'FILLED') => order('CASH_IN', cashId, amount, '1', status),
    cashOut: (amount, status = 'FILLED') => order('CASH_OUT', cashId, amount, '1', status),
    buy: (instrumentId, size, price, status = 'FILLED') =>
      order('BUY', instrumentId, size, price, status),
    sell: (instrumentId, size, price, status = 'FILLED') =>
      order('SELL', instrumentId, size, price, status),
    close: (instrumentId, date, close) => createMarketData(db, { instrumentId, date, close }),
  };
}

/** Rejects with `message` if `promise` has not settled within `ms` (a safety net, not a requirement). */
export async function withinTimeout<T>(
  promise: PromiseLike<T>,
  ms: number,
  message: string,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}
