/**
 * The integration suite (integration/run.mjs starts the stack first; docs/testing/integration.md). Files run in
 * parallel against the running hubs, each in organizations of its own, so they need no ordering.
 */
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';
import base from '../vitest.config.ts';

export default defineConfig({
  ...base,
  root: fileURLToPath(new URL('..', import.meta.url)),
  test: {
    ...base.test,
    globalSetup: [],
    include: ['integration/tests/**/*.int.test.ts'],
    exclude: ['**/node_modules/**'],
    testTimeout: 60_000,
    hookTimeout: 120_000,
    // The tests wait on HTTP and child processes, not CPU: four threads finish as fast as eight forked processes,
    // with about a third of the memory (each fork loads its own copy of vitest and the workspace sources).
    pool: 'threads',
    maxWorkers: 4,
  },
});
