import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const src = (pkg: string) => fileURLToPath(new URL(`./packages/${pkg}/src/index.ts`, import.meta.url));

export default defineConfig({
  // Tests run against workspace sources, so no build step is needed first.
  resolve: { alias: { '@kirbege/core/browser': fileURLToPath(new URL('./packages/core/src/browser.ts', import.meta.url)), '@kirbege/core': src('core'), '@kirbege/stripe': src('stripe'), '@kirbege/metronome': src('metronome'), '@kirbege/providers': src('providers'), '@kirbege/recorder': src('recorder'), '@kirbege/pricing-engine': src('pricing-engine') } },
  test: { globalSetup: ['./vitest.global-setup.ts'], include: ['packages/*/test/**/*.test.ts', 'apps/*/test/**/*.test.ts', 'examples/*/test/**/*.test.ts', 'integration/reference/test/**/*.test.ts',
    // Maintainers' scripts; the folder is not in the public repository.
    'gitlab-only/scripts/test/**/*.test.ts'],
    // Live provider checks read real sandboxes: only `npm run test:live` runs them.
    exclude: ['**/node_modules/**', 'packages/*/test/live/**'],
    // Hub tests run the CLI against an in-memory Postgres; under a full parallel run some pass 5 s, the default.
    // CI runs on a small self-hosted runner (4-core N100, with coverage on), several times slower than a desktop.
    testTimeout: process.env.CI ? 90_000 : 20_000,
    // The same for hooks: a beforeAll that starts a hub (Postgres and every migration) passes the default 10 s when
    // the machine is busy, and the whole file then fails without running a test.
    hookTimeout: process.env.CI ? 90_000 : 20_000,
    // And for expect.poll, whose own default is 1 s whatever the test's limit: on that runner, with a real Postgres,
    // the first claim of a job can take longer (scheduler.test.ts). A poll ends as soon as it matches.
    expect: { poll: { timeout: process.env.CI ? 20_000 : 5_000 } },
    // Each worker holds its own in-memory Postgres; four of them with coverage pass the runner's 3 GB job limit.
    ...(process.env.CI ? { maxWorkers: 2 } : {}),
    // `npm run coverage`: which lines and branches no test reaches. The thresholds stop coverage from slipping.
    coverage: {
      provider: 'v8',
      include: ['packages/*/src/**/*.ts', 'apps/hub/src/**/*.ts'],
      exclude: ['**/*.d.ts', 'packages/*/src/bin.ts', 'apps/hub/src/server.ts'],
      reporter: ['text-summary', 'json-summary', 'html'],
      reportsDirectory: 'coverage',
      reportOnFailure: true,
      // Statements have their own, lower floor: since vitest 4 the v8 provider counts each statement, not each line,
      // so the same tests score about four points lower on statements than on lines.
      thresholds: { lines: 94, statements: 91.5, branches: 80, functions: 90 },
    },
  },
});
