import { pino, type DestinationStream, type LogFn, type Logger, type LoggerOptions } from 'pino';
import type { LogLevel } from '../config/env.js';
import { serializeError } from './error-serializer.js';

export type { Logger };

const DEFAULT_ERROR_MESSAGE = 'error';

/**
 * Structured JSON logger (ADR 0008). Callers must not pass bodies, financial
 * data or personal data; redaction is only a safety net.
 *
 * Errors are always serialized with an allowlist (`serializeError`), under the
 * `err` key or the `error` key. `destination` defaults to stdout; tests pass an
 * in-memory stream.
 */
export function createLogger(options: {
  level: LogLevel;
  destination?: DestinationStream;
}): Logger {
  const loggerOptions: LoggerOptions = {
    level: options.level,
    serializers: { err: serializeError, error: serializeError },
    redact: {
      paths: ['email', '*.email', 'req.body', 'res.body', 'body', '*.body'],
      remove: true,
    },
    hooks: { logMethod: neverUseErrorMessages },
  };
  return options.destination === undefined
    ? pino(loggerOptions)
    : pino(loggerOptions, options.destination);
}

/**
 * pino uses `err.message` as the log message when a call passes an error
 * without a message (`logger.error(err)` or `logger.error({ err })`). That
 * would bypass the serializer, so such calls get a fixed message instead.
 */
function neverUseErrorMessages(this: Logger, args: Parameters<LogFn>, method: LogFn): void {
  const [first, second, ...rest] = args as unknown[];
  const hasMessage = typeof second === 'string';

  if (first instanceof Error) {
    const message = hasMessage ? second : DEFAULT_ERROR_MESSAGE;
    method.apply(this, [{ err: first }, message, ...rest] as Parameters<LogFn>);
    return;
  }
  const isMergeObject = typeof first === 'object' && first !== null;
  if (isMergeObject && 'err' in first && !('msg' in first) && second === undefined) {
    method.apply(this, [first, DEFAULT_ERROR_MESSAGE] as Parameters<LogFn>);
    return;
  }
  method.apply(this, args);
}
