import express, { type Express, type Router } from 'express';
import type { Logger } from 'pino';
import { errorHandler, notFoundHandler } from './middlewares/error-handler.js';
import { requestContext } from './middlewares/request-context.js';

export interface AppDependencies {
  readonly logger: Logger;
  /** Feature routers, built in the composition root. */
  readonly routers: readonly Router[];
}

const JSON_BODY_LIMIT = '10kb';

/** Builds the Express application: input adapters only, no business logic. */
export function createApp({ logger, routers }: AppDependencies): Express {
  const app = express();
  app.disable('x-powered-by');

  app.use(requestContext(logger));
  app.use(express.json({ limit: JSON_BODY_LIMIT, strict: true }));

  for (const router of routers) {
    app.use(router);
  }

  app.use(notFoundHandler);
  app.use(errorHandler(logger));
  return app;
}
