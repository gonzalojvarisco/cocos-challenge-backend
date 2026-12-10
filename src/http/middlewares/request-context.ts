import { randomUUID } from 'node:crypto';
import type { Request, RequestHandler } from 'express';
import type { Logger } from 'pino';

export const REQUEST_ID_HEADER = 'X-Request-Id';
const VALID_REQUEST_ID = /^[A-Za-z0-9._-]{1,128}$/;

/**
 * Assigns a request id (a valid inbound X-Request-Id or a new UUID), returns it
 * in the response, and logs exactly one line per request:
 * - `request completed`, with the status, once the response is finished;
 * - `request aborted`, with no status, when the connection closes before that
 *   (audit finding ERR-02): the status set by the application may never have
 *   reached the client. Nothing else reacts to the disconnection.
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
    let logged = false;

    res.locals['requestId'] = requestId;
    res.setHeader(REQUEST_ID_HEADER, requestId);

    // 'finish' comes first when the response is finished, and 'close' follows
    // it; 'close' alone means the connection closed first.
    const logOnce = (finished: boolean): void => {
      if (logged) return;
      logged = true;
      const durationMs = Number(process.hrtime.bigint() - startedAt) / 1_000_000;
      const line = {
        requestId,
        method: req.method,
        route: routePattern(req),
        durationMs: Math.round(durationMs * 100) / 100,
      };
      if (!finished) {
        logger.info(line, 'request aborted');
        return;
      }
      const errorCode: unknown = res.locals['errorCode'];
      logger.info(
        {
          ...line,
          status: res.statusCode,
          ...(typeof errorCode === 'string' ? { errorCode } : {}),
        },
        'request completed',
      );
    };
    res.once('finish', () => {
      logOnce(true);
    });
    res.once('close', () => {
      logOnce(res.writableFinished);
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
