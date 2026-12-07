import { pino, type Logger } from 'pino';
import type { LogLevel } from '../config/env.js';

export type { Logger };

/**
 * Structured JSON logger (ADR 0008). Callers must not pass bodies, financial
 * data or personal data; redaction is only a safety net.
 */
export function createLogger(options: { level: LogLevel }): Logger {
  return pino({
    level: options.level,
    redact: {
      paths: ['email', '*.email', 'req.body', 'res.body', 'body', '*.body'],
      remove: true,
    },
  });
}
