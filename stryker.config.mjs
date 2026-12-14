// Mutation testing of the money code: `npm run mutation`.
// Stryker changes the code one small edit at a time (a `<` to `<=`, a `+` to `-`, a dropped branch) and runs the
// tests against each change. A change no test notices is a "survived" mutant: code whose behaviour is not pinned
// down. Coverage only says a line ran; this says the tests would fail if it were wrong.
/** @type {import('@stryker-mutator/api/core').PartialStrykerOptions} */
export default {
  testRunner: 'vitest',
  vitest: { configFile: 'vitest.mutation.config.ts' },
  mutate: ['packages/pricing-engine/src/calculate.ts', 'packages/core/src/engine/*.ts'],
  coverageAnalysis: 'perTest',
  reporters: ['clear-text', 'progress', 'json', 'html'],
  jsonReporter: { fileName: 'reports/mutation/mutation.json' },
  htmlReporter: { fileName: 'reports/mutation/mutation.html' },
  tempDirName: '.stryker-tmp',
  ignoreStatic: true,
  // The gate: the run fails below `break`. Raise it as survivors are killed; never lower it to pass.
  // Baseline 2026-12-04: 63.9% overall. 2026-12-05: about 94% after direct tests of each engine layer
  // (core/test/engine-*.test.ts) that state whole findings, wording included: context and ids 100%, totals 99.5%,
  // events 93.5%, invoices 93.2%, ledger 92.9%, pricing 90.1%; pricing engine 98.2%. Most survivors left are
  // equivalent mutants (no observable difference) or unreachable branches.
  thresholds: { high: 95, low: 90, break: 90 },
  concurrency: 4,
  timeoutMS: 30000,
};
