import type { Express } from 'express';
import type { Logger } from 'pino';
import { GetPortfolio } from './application/use-cases/get-portfolio.js';
import { SearchInstruments } from './application/use-cases/search-instruments.js';
import { createApp } from './http/app.js';
import { portfolioRouter } from './http/routes/portfolio-routes.js';
import { searchRouter } from './http/routes/search-routes.js';
import type { AppConfig } from './infrastructure/config/env.js';
import { createApplicationDatabase } from './infrastructure/persistence/database.js';
import { DrizzleReadTransactionRunner } from './infrastructure/persistence/drizzle-read-transaction-runner.js';
import { DrizzleInstrumentSearch } from './infrastructure/persistence/repositories/drizzle-instrument-search.js';

export interface Application {
  readonly app: Express;
  close(): Promise<void>;
}

/**
 * Manual dependency injection: the only place that knows concrete classes
 * (ADR 0001). Feature repositories, use cases and routers are wired here.
 */
export function buildApplication(config: AppConfig, logger: Logger): Application {
  // Pool size and both timeouts from the configuration (ADR 0005 §6, PERS-02).
  const database = createApplicationDatabase(config, logger);
  // Portfolio repositories are created only inside each read transaction (portfolio plan, T1).
  const getPortfolio = new GetPortfolio(new DrizzleReadTransactionRunner(database.transactions));
  // One statement on the general client, with no explicit transaction (search plan, T2).
  const searchInstruments = new SearchInstruments(new DrizzleInstrumentSearch(database.db));
  const app = createApp({
    logger,
    routers: [portfolioRouter(getPortfolio), searchRouter(searchInstruments)],
  });

  return {
    app,
    close: () => database.close(),
  };
}
