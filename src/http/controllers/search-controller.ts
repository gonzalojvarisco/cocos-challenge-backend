import type { RequestHandler } from 'express';
import type { SearchInstruments } from '../../application/use-cases/search-instruments.js';
import { presentInstruments } from '../presenters/search-presenter.js';
import { searchQuerySchema } from '../schemas/search-schemas.js';
import { parseRequest } from '../validation.js';

/**
 * `GET /instruments?query={text}`. The query string is parsed by the Express
 * `simple` parser and validated here; unknown parameters are ignored, and none
 * is logged (search spec, sections 3, 4 and 6). Any failure reaches the error
 * handler, which answers with Problem Details (RFC 9457).
 */
export function searchInstrumentsHandler(searchInstruments: SearchInstruments): RequestHandler {
  return async (req, res) => {
    const { query } = parseRequest(searchQuerySchema, req.query);
    const instruments = await searchInstruments.execute(query);
    res.status(200).json(presentInstruments(instruments));
  };
}
