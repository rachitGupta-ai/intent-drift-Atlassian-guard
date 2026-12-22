import js from '@eslint/js';
import tseslint from 'typescript-eslint';

/**
 * ESLint 9 flat configuration.
 *
 * The important rule here is the `src/core/**` guard: the pure core must stay deterministic and
 * platform-free (Req 8.5, 8.7). It may not import any `@forge/*` package and may not read the
 * wall clock or a random source. Platform behaviour reaches the core only through injected
 * interfaces (clock, provider, store) implemented under `src/adapters/`.
 */

const CORE_PURITY_RULES = {
  'no-restricted-imports': [
    'error',
    {
      patterns: [
        {
          group: ['@forge/*', '@forge/*/**'],
          message:
            'src/core must stay platform-free (Req 8.7). Do not import @forge/* here; depend on an interface and implement it under src/adapters/.',
        },
        {
          group: [
            '**/adapters/**',
            '**/services/**',
            '**/surfaces/**',
            '../adapters/*',
            '../services/*',
            '../surfaces/*',
          ],
          message:
            'src/core must not depend on adapters, services, or surfaces (Req 8.7). Dependencies point inward only.',
        },
      ],
    },
  ],
  'no-restricted-properties': [
    'error',
    {
      object: 'Date',
      property: 'now',
      message:
        'src/core must be deterministic (Req 8.5, 8.7). Accept an injected start instant instead of reading Date.now().',
    },
    {
      object: 'Math',
      property: 'random',
      message:
        'src/core must be deterministic (Req 8.5, 8.7). Accept an injected seed instead of calling Math.random().',
    },
    {
      object: 'performance',
      property: 'now',
      message:
        'src/core must be deterministic (Req 8.5, 8.7). Accept an injected clock instead of reading performance.now().',
    },
  ],
  'no-restricted-syntax': [
    'error',
    {
      selector: "NewExpression[callee.name='Date']",
      message:
        'src/core must be deterministic (Req 8.5, 8.7). Pass an instant in rather than constructing a Date from the wall clock.',
    },
    {
      selector: "MemberExpression[object.name='process'][property.name='hrtime']",
      message:
        'src/core must be deterministic (Req 8.5, 8.7). Timing belongs in adapters, not the core.',
    },
  ],
};

export default tseslint.config(
  {
    ignores: [
      'node_modules/**',
      'dist/**',
      'static/*/build/**',
      'static/*/node_modules/**',
      'eval/results/**',
      'coverage/**',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['**/*.{ts,mts,cts}'],
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: 'module',
    },
    rules: {
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
      '@typescript-eslint/consistent-type-imports': 'error',
      eqeqeq: ['error', 'always', { null: 'ignore' }],
      'no-console': 'off',
    },
  },
  {
    // Req 8.7: purity and determinism guard for the pure core.
    files: ['src/core/**/*.{ts,mts,cts}'],
    rules: CORE_PURITY_RULES,
  },
);
