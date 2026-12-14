/**
 * The reference-workload suite (docs/testing/reference-workloads.md). `npm run test:reference` starts QuestDB in
 * Docker first (integration/reference/run.mjs); the same tests run without Docker against the in-memory stand-in,
 * and those also run in `npm test`.
 */
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';
import base from '../../vitest.config.ts';

export default defineConfig({
  ...base,
  root: fileURLToPath(new URL('../..', import.meta.url)),
  test: {
    ...base.test,
    globalSetup: [],
    include: ['integration/reference/test/**/*.test.ts'],
    exclude: ['**/node_modules/**'],
    testTimeout: 180_000,
    hookTimeout: 180_000,
  },
});
