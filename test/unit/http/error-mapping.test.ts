import { describe, expect, it } from 'vitest';
import { toProblem } from '../../../src/http/middlewares/error-handler.js';

/** An error as the JSON body parser builds it (http-errors): a type and a status. */
function parserError(type: string, status: number): Error {
  return Object.assign(new Error('parser message with request content'), {
    type,
    status,
    statusCode: status,
    expose: true,
  });
}

/** The error Express raises for a route parameter that is not valid percent-encoding. */
function malformedParamError(): URIError {
  return Object.assign(new URIError("Failed to decode param '%E0%A4%A'"), {
    status: 400,
    statusCode: 400,
  });
}

describe('toProblem: recognized client errors (audit ERR-01)', () => {
  it.each([
    ['entity.parse.failed', 400, 'malformed-json'],
    ['entity.too.large', 413, 'payload-too-large'],
    ['encoding.unsupported', 415, 'unsupported-encoding'],
    ['charset.unsupported', 415, 'unsupported-encoding'],
    ['request.aborted', 400, 'request-aborted'],
    ['request.size.invalid', 400, 'invalid-content-length'],
  ])('maps the body parser error %s to %i %s, without detail', (type, status, code) => {
    expect(toProblem(parserError(type, status))).toEqual({
      type: 'about:blank',
      title: expect.any(String) as unknown,
      status,
      code,
    });
  });

  it('maps a malformed route parameter to 400 malformed-url, without detail', () => {
    expect(toProblem(malformedParamError())).toEqual({
      type: 'about:blank',
      title: 'Bad Request',
      status: 400,
      code: 'malformed-url',
    });
  });
});

describe('toProblem: errors that are not trusted', () => {
  it.each([
    [
      'an Error with an arbitrary status',
      Object.assign(new Error('x'), { status: 400, expose: true }),
    ],
    ['a known parser type with an unexpected status', parserError('entity.too.large', 400)],
    ['an unknown parser type', parserError('stream.encoding.set', 500)],
    ['a parser-like object that is not an Error', { type: 'entity.parse.failed', status: 400 }],
    ['a URIError without the router status', new URIError('URI malformed')],
    ['a URIError with another status', Object.assign(new URIError('x'), { status: 404 })],
    ['a plain value', 'entity.parse.failed'],
  ])('treats %s as unexpected (generic 500)', (_case, err) => {
    expect(toProblem(err)).toBeUndefined();
  });
});
