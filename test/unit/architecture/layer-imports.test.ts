import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';
import tseslint from 'typescript-eslint';
import { describe, expect, it } from 'vitest';

/*
 * Runs the project's real ESLint configuration on import statements placed in
 * each layer, to prove that the dependency rule of ADR 0001 is enforced (audit
 * finding ARCH-01): forbidden imports fail, allowed ones pass.
 *
 * The probe files do not exist on disk, so type-aware rules are disabled for
 * them. `no-restricted-imports` does not use type information.
 */
const eslint = new ESLint({
  cwd: fileURLToPath(new URL('../../..', import.meta.url)),
  overrideConfig: tseslint.configs.disableTypeChecked,
});

async function restrictedImports(filePath: string, specifier: string): Promise<string[]> {
  const [result] = await eslint.lintText(`import '${specifier}';\n`, { filePath });
  return (result?.messages ?? [])
    .filter((message) => message.ruleId === 'no-restricted-imports')
    .map((message) => message.message);
}

const LAYERS = {
  domain: 'src/domain/orders/probe.ts',
  application: 'src/application/use-cases/probe.ts',
  infrastructure: 'src/infrastructure/persistence/probe.ts',
  http: 'src/http/routes/probe.ts',
} as const;

const FORBIDDEN: [keyof typeof LAYERS, string][] = [
  ['domain', '../../application/ports/order-repository.js'],
  ['domain', '../../infrastructure/persistence/database.js'],
  ['domain', '../../http/problem-details.js'],
  ['domain', 'express'],
  ['domain', 'pg'],
  ['domain', 'pino'],
  ['domain', 'zod'],
  ['domain', 'drizzle-orm'],
  ['domain', 'drizzle-orm/pg-core'],
  ['application', '../../infrastructure/persistence/database.js'],
  ['application', '../../http/problem-details.js'],
  ['application', 'express'],
  ['application', 'pg'],
  ['application', 'pino'],
  ['application', 'zod'],
  ['application', 'drizzle-orm'],
  ['infrastructure', '../../http/problem-details.js'],
  ['infrastructure', 'express'],
  ['http', '../../infrastructure/persistence/database.js'],
  ['http', '../../infrastructure/logging/logger.js'],
  ['http', 'pg'],
  ['http', 'drizzle-orm'],
  ['http', 'drizzle-orm/pg-core'],
];

const ALLOWED: [keyof typeof LAYERS, string][] = [
  ['domain', './order.js'],
  ['domain', '../shared/money.js'],
  ['domain', 'node:crypto'],
  ['application', '../../domain/orders/order.js'],
  ['application', '../ports/order-repository.js'],
  ['application', '../errors/application-errors.js'],
  ['infrastructure', '../../application/ports/order-repository.js'],
  ['infrastructure', '../../domain/orders/order.js'],
  ['infrastructure', 'pg'],
  ['infrastructure', 'drizzle-orm'],
  ['infrastructure', 'pino'],
  ['infrastructure', 'zod'],
  ['http', '../../application/use-cases/submit-order.js'],
  ['http', '../../application/errors/application-errors.js'],
  ['http', '../../domain/orders/order.js'],
  ['http', 'express'],
  ['http', 'zod'],
  ['http', 'pino'],
];

describe('layer dependency rule (ADR 0001, audit ARCH-01)', () => {
  it.each(FORBIDDEN)('rejects in %s: %s', async (layer, specifier) => {
    expect(await restrictedImports(LAYERS[layer], specifier)).toHaveLength(1);
  });

  it.each(ALLOWED)('allows in %s: %s', async (layer, specifier) => {
    expect(await restrictedImports(LAYERS[layer], specifier)).toEqual([]);
  });
});
