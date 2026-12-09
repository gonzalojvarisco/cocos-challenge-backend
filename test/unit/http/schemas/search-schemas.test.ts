import { describe, expect, it } from 'vitest';
import { searchQuerySchema } from '../../../../src/http/schemas/search-schemas.js';
import { parseRequest, RequestValidationError } from '../../../../src/http/validation.js';

/*
 * The query string of GET /instruments (search spec, section 4; Q18): the
 * validation order, one error per request, static messages. The behavior of
 * the real Express parser is covered by the functional tests.
 */

const MESSAGES = {
  required: 'is required',
  singleString: 'must be a single text value',
  control: 'must not contain control characters',
  empty: 'must not be empty',
  tooLong: 'must have at most 255 characters',
};

const parse = (input: unknown): string => parseRequest(searchQuerySchema, input).query;

function errorsOf(input: unknown): unknown {
  try {
    parseRequest(searchQuerySchema, input);
  } catch (error) {
    expect(error).toBeInstanceOf(RequestValidationError);
    return (error as RequestValidationError).errors;
  }
  throw new Error('Expected a validation error');
}

const only = (message: string) => [{ path: 'query', message }];

describe('searchQuerySchema', () => {
  it('accepts a text and returns it trimmed', () => {
    expect(parse({ query: 'pa' })).toBe('pa');
    expect(parse({ query: ' Compañía (Argentina) %_\\ ' })).toBe('Compañía (Argentina) %_\\');
  });

  it('keeps inner whitespace and the replacement character as text', () => {
    expect(parse({ query: 'a  b' })).toBe('a  b');
    expect(parse({ query: '�' })).toBe('�');
  });

  it('ignores unknown parameters', () => {
    expect(parseRequest(searchQuerySchema, { query: 'pa', page: '2', 'query[]': 'x' })).toEqual({
      query: 'pa',
    });
  });

  it('AC-SR-04: refuses a missing or empty query', () => {
    expect(errorsOf({})).toEqual(only(MESSAGES.required));
    expect(errorsOf({ query: '' })).toEqual(only(MESSAGES.empty));
  });

  it('AC-SR-14: refuses anything but a single string, such as a repeated parameter', () => {
    for (const query of [['a', 'b'], [], 1, null, { x: 'a' }]) {
      expect(errorsOf({ query })).toEqual(only(MESSAGES.singleString));
    }
  });

  it('AC-SR-13: trims with String.prototype.trim(), Unicode spaces included', () => {
    expect(parse({ query: ' pa ' })).toBe('pa');
    expect(parse({ query: '﻿　pa  ' })).toBe('pa');
    for (const query of [' ', '   ', '  　﻿']) {
      expect(errorsOf({ query })).toEqual(only(MESSAGES.empty));
    }
  });

  it('AC-SR-16: refuses every character of the category Cc, anywhere', () => {
    const controls = ['\u0000', '\t', '\n', '\r', '\u001F', '\u007F', '\u0080', '\u0085', '\u009F'];
    for (const control of controls) {
      for (const query of [`${control}pa`, `p${control}a`, `pa${control}`]) {
        expect(errorsOf({ query }), JSON.stringify(query)).toEqual(only(MESSAGES.control));
      }
    }
  });

  it('AC-SR-16: checks control characters before trimming, so they are never trimmed away', () => {
    // String.prototype.trim() would remove a trailing LF or TAB.
    expect(errorsOf({ query: 'pa\n' })).toEqual(only(MESSAGES.control));
    expect(errorsOf({ query: '\tpa' })).toEqual(only(MESSAGES.control));
  });

  it('accepts format characters that are not Cc, such as a zero-width space', () => {
    expect(parse({ query: 'p​a' })).toBe('p​a');
  });

  it('AC-SR-15: counts Unicode code points after trimming: 255 pass, 256 do not', () => {
    expect(parse({ query: 'a'.repeat(255) })).toHaveLength(255);
    expect(parse({ query: `  ${'a'.repeat(255)}  ` })).toHaveLength(255);
    expect(errorsOf({ query: 'a'.repeat(256) })).toEqual(only(MESSAGES.tooLong));

    // Outside the BMP: 255 code points are 510 UTF-16 units, and still pass.
    expect([...parse({ query: '😀'.repeat(255) })]).toHaveLength(255);
    expect(errorsOf({ query: '😀'.repeat(256) })).toEqual(only(MESSAGES.tooLong));
  });

  it('reports only the first rule broken', () => {
    // Control character and too long: only the control check runs.
    expect(errorsOf({ query: `\u0000${'a'.repeat(300)}` })).toEqual(only(MESSAGES.control));
    // Whitespace only: empty after trimming, and no length check.
    expect(errorsOf({ query: ' '.repeat(300) })).toEqual(only(MESSAGES.empty));
  });

  it('AC-SR-17: never echoes the input in its messages', () => {
    const inputs = [`secret\u0000`, 'secret'.repeat(60), ['secret', 'secret']];
    for (const query of inputs) {
      expect(JSON.stringify(errorsOf({ query }))).not.toContain('secret');
    }
  });
});
