import { Router } from 'express';
import type { SearchInstruments } from '../../application/use-cases/search-instruments.js';
import { searchInstrumentsHandler } from '../controllers/search-controller.js';

/** The search routes (search spec, section 4). */
export function searchRouter(searchInstruments: SearchInstruments): Router {
  const router = Router();
  router.get('/instruments', searchInstrumentsHandler(searchInstruments));
  return router;
}
