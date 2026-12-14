// The pricing engine alone (`npm run mutation:pricing`): every amount Kirbege reports goes through it, so it has
// the highest bar, and it is fast enough to run on every push. The few survivors left are equivalent mutants (a
// default that equals the fallback, a check repeated later, an error message that cannot be reached).
import base from './stryker.config.mjs';

/** @type {import('@stryker-mutator/api/core').PartialStrykerOptions} */
export default {
  ...base,
  mutate: ['packages/pricing-engine/src/calculate.ts'],
  jsonReporter: { fileName: 'reports/mutation/pricing.json' },
  htmlReporter: { fileName: 'reports/mutation/pricing.html' },
  thresholds: { high: 95, low: 90, break: 95 },
};
