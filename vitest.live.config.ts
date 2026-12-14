/**
 * Live contract checks (`npm run test:live`): each one reads a real provider sandbox, with the key from the
 * environment, and checks that the response shapes Kirbege's readers depend on have not changed. They only read.
 * A provider without its key is skipped. Run them on a schedule (weekly) and before a release.
 */
import { defineConfig } from 'vitest/config';
import base from './vitest.config';

export default defineConfig({
  ...base,
  test: { ...base.test, include: ['packages/*/test/live/*.live.test.ts'], exclude: ['**/node_modules/**'], testTimeout: 60_000 },
});
