import type { ErrorRequestHandler, RequestHandler } from 'express';
import type { Logger } from 'pino';
import {
  ApplicationError,
  ConflictError,
  InvalidRequestError,
  NotFoundError,
  TemporarilyUnavailableError,
} from '../../application/errors/application-errors.js';
import { problem, sendProblem, type ProblemDetails } from '../problem-details.js';
import { RequestValidationError } from '../validation.js';

/** 404 for requests that match no route. */
export const notFoundHandler: RequestHandler = (_req, res) => {
  sendProblem(res, problem(404, 'route-not-found'));
};

/**
 * Maps every error to an RFC 9457 response (docs/architecture.md, section 8).
 * Unexpected errors are logged with their stack and answered with a generic
 * 500 that exposes no internal detail.
 */
export function errorHandler(logger: Logger): ErrorRequestHandler {
  return (err: unknown, _req, res, next) => {
    if (res.headersSent) {
      next(err);
      return;
    }

    const known = toProblem(err);
    if (known !== undefined) {
      if (known.status >= 500) {
        logger.warn(
          { requestId: res.locals['requestId'], errorCode: known.code, err },
          'request failed with a retryable error',
        );
      }
      sendProblem(res, known);
      return;
    }

    logger.error({ requestId: res.locals['requestId'], err }, 'unexpected error');
    sendProblem(res, problem(500, 'internal-error'));
  };
}

function toProblem(err: unknown): ProblemDetails | undefined {
  if (err instanceof RequestValidationError) {
    return problem(400, 'validation-failed', { errors: err.errors });
  }
  if (err instanceof ApplicationError) {
    const status = applicationErrorStatus(err);
    return problem(status, err.code, status >= 500 ? {} : { detail: err.message });
  }
  if (isBodyParserError(err)) {
    if (err.type === 'entity.parse.failed') return problem(400, 'malformed-json');
    if (err.type === 'entity.too.large') return problem(413, 'payload-too-large');
    if (err.type === 'encoding.unsupported' || err.type === 'charset.unsupported') {
      return problem(415, 'unsupported-encoding');
    }
  }
  return undefined;
}

function applicationErrorStatus(err: ApplicationError): number {
  if (err instanceof InvalidRequestError) return 422;
  if (err instanceof NotFoundError) return 404;
  if (err instanceof ConflictError) return 409;
  if (err instanceof TemporarilyUnavailableError) return 503;
  return 500;
}

function isBodyParserError(err: unknown): err is { type: string } {
  return (
    err instanceof Error && 'type' in err && typeof (err as { type: unknown }).type === 'string'
  );
}
