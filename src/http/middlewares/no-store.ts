import type { RequestHandler } from 'express';

/**
 * No response of the API may be stored by a cache (audit finding PF-02, with
 * SO-04): portfolios and orders are financial data, and a stale copy would
 * break read-after-write as the client sees it. Registered before the JSON
 * parser, so that its errors carry the header too; the error handler and the
 * 404 handler keep headers already set.
 */
export const noStore: RequestHandler = (_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
};
