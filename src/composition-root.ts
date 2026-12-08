import type { Express } from 'express';
import type { Logger } from 'pino';
import { createApp } from './http/app.js';
import type { AppConfig } from './infrastructure/config/env.js';
import { createDatabase } from './infrastructure/persistence/database.js';

export interface Application {
  readonly app: Express;
  close(): Promise<void>;
}

/**
 * Manual dependency injection: the only place that knows concrete classes
 * (ADR 0001). Feature repositories, use cases and routers are wired here.
 */
export function buildApplication(config: AppConfig, logger: Logger): Application {
  const database = createDatabase({
    url: config.databaseUrl,
    poolMax: config.dbPoolMax,
    logger,
  });
  const app = createApp({ logger, routers: [] });

  return {
    app,
    close: () => database.close(),
  };
}
