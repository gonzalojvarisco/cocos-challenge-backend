import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from '../../../../src/infrastructure/config/env.js';

const DATABASE_URL = 'postgres://user:secret@localhost:5432/cocos';

describe('loadConfig', () => {
  it('applies defaults when only DATABASE_URL is set', () => {
    expect(loadConfig({ DATABASE_URL })).toEqual({
      nodeEnv: 'development',
      port: 3000,
      databaseUrl: DATABASE_URL,
      dbPoolMax: 10,
      dbLockTimeoutMs: 5000,
      logLevel: 'info',
    });
  });

  it('parses numeric variables from strings', () => {
    const config = loadConfig({
      DATABASE_URL,
      PORT: '8080',
      DB_POOL_MAX: '3',
      DB_LOCK_TIMEOUT_MS: '250',
      LOG_LEVEL: 'debug',
      NODE_ENV: 'test',
    });

    expect(config).toMatchObject({
      port: 8080,
      dbPoolMax: 3,
      dbLockTimeoutMs: 250,
      logLevel: 'debug',
      nodeEnv: 'test',
    });
  });

  it('accepts the postgresql:// scheme', () => {
    const url = 'postgresql://user:secret@db:5432/cocos';
    expect(loadConfig({ DATABASE_URL: url }).databaseUrl).toBe(url);
  });

  it.each([
    ['missing DATABASE_URL', {}],
    ['non-postgres DATABASE_URL', { DATABASE_URL: 'mysql://localhost/db' }],
    ['non-numeric PORT', { DATABASE_URL, PORT: 'abc' }],
    ['out-of-range PORT', { DATABASE_URL, PORT: '70000' }],
    ['zero lock timeout', { DATABASE_URL, DB_LOCK_TIMEOUT_MS: '0' }],
    ['unknown LOG_LEVEL', { DATABASE_URL, LOG_LEVEL: 'verbose' }],
  ])('rejects %s', (_case, env) => {
    expect(() => loadConfig(env)).toThrow(ConfigError);
  });

  it('names invalid variables without revealing their values', () => {
    const secretUrl = 'mysql://user:top-secret@localhost/db';
    try {
      loadConfig({ DATABASE_URL: secretUrl });
      expect.unreachable('loadConfig should have thrown');
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      const message = (error as ConfigError).message;
      expect(message).toContain('DATABASE_URL');
      expect(message).not.toContain('top-secret');
    }
  });
});
