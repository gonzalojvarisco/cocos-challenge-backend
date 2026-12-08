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

interface ClientErrorMapping {
  readonly status: number;
  readonly code: string;
}

/**
 * Errors raised by the JSON body parser (`express.json`) that are the client's
 * fault, by their `type`, with the status the parser sets for each one. Any
 * other error, even one carrying a `status`, is treated as unexpected (audit
 * finding ERR-01).
 */
const BODY_PARSER_ERRORS: ReadonlyMap<string, ClientErrorMapping> = new Map([
  ['entity.parse.failed', { status: 400, code: 'malformed-json' }],
  ['entity.too.large', { status: 413, code: 'payload-too-large' }],
  ['encoding.unsupported', { status: 415, code: 'unsupported-encoding' }],
  ['charset.unsupported', { status: 415, code: 'unsupported-encoding' }],
  ['request.aborted', { status: 400, code: 'request-aborted' }],
  ['request.size.invalid', { status: 400, code: 'invalid-content-length' }],
]);

/** A route parameter that is not valid percent-encoding (Express sets status 400). */
const MALFORMED_URL: ClientErrorMapping = { status: 400, code: 'malformed-url' };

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

/**
 * The problem for a recognized error, or `undefined` for an unexpected one.
 * Client errors never carry a `detail`: parser and router messages may echo
 * request content.
 */
export function toProblem(err: unknown): ProblemDetails | undefined {
  if (err instanceof RequestValidationError) {
    return problem(400, 'validation-failed', { errors: err.errors });
  }
  if (err instanceof ApplicationError) {
    const status = applicationErrorStatus(err);
    return problem(status, err.code, status >= 500 ? {} : { detail: err.message });
  }
  const clientError = recognizeClientError(err);
  return clientError === undefined ? undefined : problem(clientError.status, clientError.code);
}

function applicationErrorStatus(err: ApplicationError): number {
  if (err instanceof InvalidRequestError) return 422;
  if (err instanceof NotFoundError) return 404;
  if (err instanceof ConflictError) return 409;
  if (err instanceof TemporarilyUnavailableError) return 503;
  return 500;
}

/**
 * Recognizes only the client errors listed above: a real `Error` whose kind
 * and status both match. A `status` property alone is never trusted.
 */
function recognizeClientError(err: unknown): ClientErrorMapping | undefined {
  if (!(err instanceof Error)) return undefined;
  const { status, type } = err as { status?: unknown; type?: unknown };

  if (err instanceof URIError) {
    return status === MALFORMED_URL.status ? MALFORMED_URL : undefined;
  }
  if (typeof type !== 'string') return undefined;
  const mapping = BODY_PARSER_ERRORS.get(type);
  return mapping !== undefined && mapping.status === status ? mapping : undefined;
}
