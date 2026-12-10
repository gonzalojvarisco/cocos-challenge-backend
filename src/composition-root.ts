import type { Express } from 'express';
import type { Logger } from 'pino';
import type { TransactionRunner } from './application/ports/transaction-runner.js';
import { CancelOrder } from './application/use-cases/cancel-order.js';
import { GetPortfolio } from './application/use-cases/get-portfolio.js';
import { SearchInstruments } from './application/use-cases/search-instruments.js';
import { SubmitOrder } from './application/use-cases/submit-order.js';
import { createApp } from './http/app.js';
import { ordersRouter } from './http/routes/order-routes.js';
import { portfolioRouter } from './http/routes/portfolio-routes.js';
import { searchRouter } from './http/routes/search-routes.js';
import { SystemClock } from './infrastructure/clock/system-clock.js';
import type { AppConfig } from './infrastructure/config/env.js';
import { createApplicationDatabase } from './infrastructure/persistence/database.js';
import { DrizzleReadTransactionRunner } from './infrastructure/persistence/drizzle-read-transaction-runner.js';
import { DrizzleTransactionRunner } from './infrastructure/persistence/drizzle-transaction-runner.js';
import { DrizzleInstrumentSearch } from './infrastructure/persistence/repositories/drizzle-instrument-search.js';

export interface Application {
  readonly app: Express;
  close(): Promise<void>;
}

/**
 * **Test-only** options (order-submission plan, T16). Production (`main.ts`)
 * never passes them: the application is built exactly as without them.
 */
export interface ApplicationOptions {
  /**
   * Wraps the transaction runner of financial operations, so functional tests
   * can inject failures, pause before the commit or lose a response while the
   * rest of the wiring stays real (ADR 0005, Consequences).
   */
  readonly decorateTransactionRunner?: (runner: TransactionRunner) => TransactionRunner;
}

/**
 * Manual dependency injection: the only place that knows concrete classes
 * (ADR 0001). Feature repositories, use cases and routers are wired here.
 */
export function buildApplication(
  config: AppConfig,
  logger: Logger,
  options: ApplicationOptions = {},
): Application {
  // Pool size and both timeouts from the configuration (ADR 0005 §6, PERS-02).
  const database = createApplicationDatabase(config, logger);
  // Portfolio repositories are created only inside each read transaction (portfolio plan, T1).
  const getPortfolio = new GetPortfolio(new DrizzleReadTransactionRunner(database.transactions));
  // One statement on the general client, with no explicit transaction (search plan, T2).
  const searchInstruments = new SearchInstruments(new DrizzleInstrumentSearch(database.db));
  // Financial writes: the per-user lock and the lock timeout (ADR 0005; plan, T1 and T3).
  const runner = new DrizzleTransactionRunner(database.transactions, config.dbLockTimeoutMs);
  const transactions = options.decorateTransactionRunner?.(runner) ?? runner;
  const submitOrder = new SubmitOrder(transactions, new SystemClock());
  // The same runner, decorated or not, so cancellations and submissions share the lock.
  const cancelOrder = new CancelOrder(transactions);
  const app = createApp({
    logger,
    routers: [
      portfolioRouter(getPortfolio),
      searchRouter(searchInstruments),
      ordersRouter(submitOrder, cancelOrder),
    ],
  });

  return {
    app,
    close: () => database.close(),
  };
}
