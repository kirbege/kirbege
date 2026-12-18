// The pricing engine alone (`npm run mutation:pricing`): every amount Kirbege reports goes through it, so it has
// the highest bar, and it is fast enough to run on every push. The few survivors left are equivalent mutants (a
// default that equals the fallback, a check repeated later, an error message that cannot be reached).
// Against its own tests only (vitest.mutation-pricing.config.ts), which catch every mutant: about a minute. With the
// reconciliation engine's tests, generated months included, it took 11 minutes on a 12-thread machine and timed out
// on the CI runner (2026-12-17).
import base from './stryker.config.mjs';

/** @type {import('@stryker-mutator/api/core').PartialStrykerOptions} */
export default {
  ...base,
  vitest: { configFile: 'vitest.mutation-pricing.config.ts' },
  mutate: ['packages/pricing-engine/src/calculate.ts'],
  jsonReporter: { fileName: 'reports/mutation/pricing.json' },
  htmlReporter: { fileName: 'reports/mutation/pricing.html' },
  thresholds: { high: 95, low: 90, break: 95 },
};
