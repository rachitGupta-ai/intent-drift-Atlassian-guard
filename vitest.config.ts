import { defineConfig } from 'vitest/config';

/**
 * Vitest replaces Jest here (Req 22.7 names Jest; the implementation plan directs vitest,
 * whose API is Jest-compatible). Property-based tests use fast-check with `{ numRuns: 100 }`.
 */
export default defineConfig({
  test: {
    environment: 'node',
    include: [
      'src/**/*.test.ts',
      'test/**/*.test.ts',
      'eval/**/*.test.ts',
      'seed/**/*.test.ts',
      'scripts/**/*.test.ts',
    ],
    // Property tests over the pure core run 100+ cases; keep headroom above the default 5 s.
    testTimeout: 30_000,
    hookTimeout: 30_000,
    // Sub-trees are added task by task; an empty sub-suite must not fail the run.
    passWithNoTests: true,
    reporters: ['default'],
  },
});
