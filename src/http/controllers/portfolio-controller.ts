import type { RequestHandler } from 'express';
import type { GetPortfolio } from '../../application/use-cases/get-portfolio.js';
import { presentPortfolio } from '../presenters/portfolio-presenter.js';
import { portfolioParamsSchema } from '../schemas/portfolio-schemas.js';
import { parseRequest } from '../validation.js';

/**
 * `GET /users/{userId}/portfolio`. Only the path is read: the query string is
 * ignored and never logged (portfolio plan, T8). The body is built in full
 * before it is sent; any failure reaches the error handler, which answers with
 * Problem Details (RFC 9457).
 */
export function getPortfolioHandler(getPortfolio: GetPortfolio): RequestHandler {
  return async (req, res) => {
    const { userId } = parseRequest(portfolioParamsSchema, req.params);
    const portfolio = await getPortfolio.execute(userId);
    const body = presentPortfolio(userId, portfolio);
    res.status(200).json(body);
  };
}
