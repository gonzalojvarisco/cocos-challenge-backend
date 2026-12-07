import { buildApplication } from './composition-root.js';
import { loadConfig } from './infrastructure/config/env.js';
import { createLogger } from './infrastructure/logging/logger.js';

const config = loadConfig(process.env);
const logger = createLogger({ level: config.logLevel });
const application = buildApplication(config, logger);

const server = application.app.listen(config.port, () => {
  logger.info({ port: config.port, nodeEnv: config.nodeEnv }, 'server listening');
});

let shuttingDown = false;

function shutdown(signal: NodeJS.Signals): void {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ signal }, 'shutting down');
  server.close((serverError) => {
    application
      .close()
      .catch((poolError: unknown) => logger.error({ err: poolError }, 'failed to close database'))
      .finally(() => {
        if (serverError) logger.error({ err: serverError }, 'failed to close server');
        process.exit(serverError ? 1 : 0);
      });
  });
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
process.on('unhandledRejection', (reason) => {
  logger.fatal({ err: reason }, 'unhandled promise rejection');
  process.exit(1);
});
