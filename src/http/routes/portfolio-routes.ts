import { Router } from 'express';
import type { GetPortfolio } from '../../application/use-cases/get-portfolio.js';
import { getPortfolioHandler } from '../controllers/portfolio-controller.js';

/** The portfolio routes (portfolio spec, section 4). */
export function portfolioRouter(getPortfolio: GetPortfolio): Router {
  const router = Router();
  router.get('/users/:userId/portfolio', getPortfolioHandler(getPortfolio));
  return router;
}
