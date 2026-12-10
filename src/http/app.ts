import express, { type Express, type Router } from 'express';
import type { Logger } from 'pino';
import { errorHandler, notFoundHandler } from './middlewares/error-handler.js';
import { noStore } from './middlewares/no-store.js';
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
  // No ETag, so a request conditional on an entity tag always gets the full
  // response (audit finding PF-02).
  app.set('etag', false);

  app.use(requestContext(logger));
  app.use(noStore);
  app.use(express.json({ limit: JSON_BODY_LIMIT, strict: true }));

  for (const router of routers) {
    app.use(router);
  }

  app.use(notFoundHandler);
  app.use(errorHandler(logger));
  return app;
}
