import js from '@eslint/js';
import prettier from 'eslint-config-prettier';
import { defineConfig } from 'eslint/config';
import tseslint from 'typescript-eslint';

const FRAMEWORKS = ['express', 'pg', 'pino', 'zod', 'drizzle-orm', 'drizzle-orm/*'];

/** Dependency rule of the hexagonal architecture (ADR 0001). */
function restrictImports(patterns, layer) {
  return {
    'no-restricted-imports': [
      'error',
      {
        patterns: [
          {
            group: patterns,
            message: `${layer} must not depend on outer layers or frameworks (ADR 0001).`,
          },
        ],
      },
    ],
  };
}

export default defineConfig(
  { ignores: ['dist/', 'coverage/', 'node_modules/', 'database/'] },
  js.configs.recommended,
  tseslint.configs.recommendedTypeChecked,
  {
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
  },
  {
    files: ['**/*.js'],
    extends: [tseslint.configs.disableTypeChecked],
  },
  {
    files: ['src/domain/**/*.ts'],
    rules: restrictImports(
      ['**/application/**', '**/infrastructure/**', '**/http/**', ...FRAMEWORKS],
      'The domain',
    ),
  },
  {
    files: ['src/application/**/*.ts'],
    rules: restrictImports(
      ['**/infrastructure/**', '**/http/**', ...FRAMEWORKS],
      'The application layer',
    ),
  },
  {
    files: ['src/infrastructure/**/*.ts'],
    rules: restrictImports(['**/http/**', 'express'], 'Infrastructure'),
  },
  {
    // Input adapters reach persistence only through the application (audit ARCH-01).
    files: ['src/http/**/*.ts'],
    rules: restrictImports(
      ['**/infrastructure/**', 'pg', 'drizzle-orm', 'drizzle-orm/*'],
      'The HTTP layer',
    ),
  },
  prettier,
);
