/**
 * Browser tests (`npm run test:e2e`): the hub served locally and driven through Chromium (playwright-core). Install
 * the browser once with `npm exec -w @kirbege/hub -- playwright-core install chromium`, or point CHROME at a Chromium binary.
 */
import { defineConfig } from 'vitest/config';
import base from './vitest.config';

export default defineConfig({
  ...base,
  test: { ...base.test, include: ['apps/*/e2e/**/*.e2e.test.ts'], exclude: ['**/node_modules/**'], testTimeout: 30_000, hookTimeout: 120_000, fileParallelism: false },
});
