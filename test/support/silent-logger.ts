import { createLogger, type Logger } from '../../src/infrastructure/logging/logger.js';

/** The application logger, discarding everything, for tests that do not inspect logs. */
export function silentLogger(): Logger {
  return createLogger({ level: 'silent' });
}
