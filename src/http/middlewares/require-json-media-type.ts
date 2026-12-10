import type { RequestHandler } from 'express';
import { problem, sendProblem } from '../problem-details.js';

/**
 * `415 unsupported-media-type` unless the media type of `Content-Type` (before
 * any parameter, trimmed, in any letter case) is `application/json` (plan,
 * T15; Q23). An absent header is refused too. It does not use `req.is()`,
 * which returns `null` without a body and would turn "no body" into a `415`
 * instead of a `400` on `body`. The global JSON parser has already run, so its
 * errors (`413`, `415 unsupported-encoding`, `400 malformed-json`) come first.
 */
export const requireJsonMediaType: RequestHandler = (req, res, next) => {
  const mediaType = req.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase();
  if (mediaType !== 'application/json') {
    sendProblem(res, problem(415, 'unsupported-media-type'));
    return;
  }
  next();
};
