/**
 * The tests Stryker runs against each mutant of the money code (`npm run mutation`): the pricing engine's and core's.
 * Hub, CLI and provider tests don't exercise pricing or the reconciliation engine more than core's own tests do.
 */
import { defineConfig, mergeConfig } from 'vitest/config';
import base from './vitest.config.js';

const config = mergeConfig(base, defineConfig({ test: { coverage: { enabled: false } } }));
// mergeConfig concatenates arrays, so replace the test list rather than merge it. The accuracy benchmark is left out:
// it runs the whole engine many times over and would dominate every mutant's run; the unit tests pin the same code.
// So are the rules checked over thousands of generated months (a minute or more between them, run for each mutant
// they reach); `npm test` runs them on every pipeline.
config.test!.include = ['packages/pricing-engine/test/**/*.test.ts', 'packages/core/test/**/*.test.ts'];
config.test!.exclude = [...(config.test!.exclude ?? []), ...['accuracy', 'made-up-months', 'owed-limit', 'invariants-corrections'].map((name) => `packages/core/test/${name}.test.ts`)];
export default config;
