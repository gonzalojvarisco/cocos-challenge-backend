import { randomUUID } from 'node:crypto';
import type { Request, RequestHandler } from 'express';
import type { Logger } from 'pino';

export const REQUEST_ID_HEADER = 'X-Request-Id';
const VALID_REQUEST_ID = /^[A-Za-z0-9._-]{1,128}$/;

/**
 * Assigns a request id (a valid inbound X-Request-Id or a new UUID), returns it
 * in the response, and logs one line per request when it finishes.
 *
 * Only the route pattern is logged: never the concrete URL, query string,
 * bodies, financial data or personal data (ADR 0008).
 */
export function requestContext(logger: Logger): RequestHandler {
  return (req, res, next) => {
    const inbound = req.get(REQUEST_ID_HEADER);
    const requestId =
      inbound !== undefined && VALID_REQUEST_ID.test(inbound) ? inbound : randomUUID();
    const startedAt = process.hrtime.bigint();

    res.locals['requestId'] = requestId;
    res.setHeader(REQUEST_ID_HEADER, requestId);

    res.on('finish', () => {
      const durationMs = Number(process.hrtime.bigint() - startedAt) / 1_000_000;
      const errorCode: unknown = res.locals['errorCode'];
      logger.info(
        {
          requestId,
          method: req.method,
          route: routePattern(req),
          status: res.statusCode,
          durationMs: Math.round(durationMs * 100) / 100,
          ...(typeof errorCode === 'string' ? { errorCode } : {}),
        },
        'request completed',
      );
    });

    next();
  };
}

function routePattern(req: Request): string {
  const route: unknown = req.route;
  if (
    route !== null &&
    typeof route === 'object' &&
    'path' in route &&
    typeof route.path === 'string'
  ) {
    return `${req.baseUrl}${route.path}`;
  }
  return '(unmatched)';
}
