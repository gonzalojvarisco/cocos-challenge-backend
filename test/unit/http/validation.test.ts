import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { parseRequest, RequestValidationError } from '../../../src/http/validation.js';

const schema = z.object({
  name: z.string().min(1),
  nested: z.object({ count: z.number().int().positive() }),
});

describe('parseRequest', () => {
  it('returns the parsed, typed value for valid input', () => {
    expect(parseRequest(schema, { name: 'x', nested: { count: 2 } })).toEqual({
      name: 'x',
      nested: { count: 2 },
    });
  });

  it('throws a RequestValidationError listing every invalid field by path', () => {
    try {
      parseRequest(schema, { name: '', nested: { count: -1 } });
      expect.unreachable('parseRequest should have thrown');
    } catch (error) {
      expect(error).toBeInstanceOf(RequestValidationError);
      const paths = (error as RequestValidationError).errors.map((e) => e.path);
      expect(paths).toEqual(['name', 'nested.count']);
    }
  });

  it('rejects input that is not an object', () => {
    expect(() => parseRequest(schema, 'not an object')).toThrow(RequestValidationError);
  });

  it('VAL-02: formats each path with the given formatter, and keeps only path and message', () => {
    const seen: (readonly PropertyKey[])[] = [];
    try {
      parseRequest(schema, { name: '', nested: { count: -1 } }, (path) => {
        seen.push(path);
        return path.length === 0 ? 'root' : `field-${String(path.at(-1))}`;
      });
      expect.unreachable('parseRequest should have thrown');
    } catch (error) {
      expect(error).toBeInstanceOf(RequestValidationError);
      const { errors } = error as RequestValidationError;
      expect(errors.map((e) => e.path)).toEqual(['field-name', 'field-count']);
      expect(errors.every((e) => Object.keys(e).sort().join() === 'message,path')).toBe(true);
    }
    expect(seen).toEqual([['name'], ['nested', 'count']]);
  });
});
