// Mutation testing of the money code: `npm run mutation`.
// Stryker changes the code one small edit at a time (a `<` to `<=`, a `+` to `-`, a dropped branch) and runs the
// tests against each change. A change no test notices is a "survived" mutant: code whose behaviour is not pinned
// down. Coverage only says a line ran; this says the tests would fail if it were wrong.
//
// The weekly CI job runs it in parts (MUTATION_PART, below), each a job that fits the CI runner's time limit (980 to
// 1,900 mutants: 8 to 35 minutes each on a 12-thread machine) and keeps its results for the next run (`--incremental`), which then tests only
// the mutants whose code or tests changed. A file added to the engine falls into `rest`. invoices.ts is split where
// checkInvoices starts and ends, between top-level functions, so that no mutant spans two parts and none is left out.
// Moving a file to another part: raise the version in the mutation cache key (.gitlab-ci.yml, the GitHub workflow), or
// that part's report keeps the old results of files it no longer holds, and they count towards its score.
import { readFileSync } from 'node:fs';

// Beside the engine: the one place that decides what is confirmed (proof.ts), minor units (minor.ts) and what a
// settled finding still leaves open (settled.ts). They fall into `rest`, as any file added here does.
const MONEY = ['packages/pricing-engine/src/calculate.ts', 'packages/core/src/engine/*.ts', ...['proof', 'minor', 'settled'].map((name) => `packages/core/src/${name}.ts`)];
const engine = (...names) => names.map((name) => `packages/core/src/engine/${name}.ts`);
const INVOICES = 'packages/core/src/engine/invoices.ts';
/** The first and last line of a top-level function: from its `export function` line to the `}` that ends it. */
function linesOf(file, fn) {
  const lines = readFileSync(file, 'utf8').split('\n');
  const first = lines.findIndex((l) => l.startsWith(`export function ${fn}(`));
  const last = lines.findIndex((l, i) => i > first && l === '}');
  if (first < 0 || last < 0) throw new Error(`stryker.config.mjs splits ${file} at function ${fn}, which it no longer has: split it again`);
  return [first + 1, last + 1];
}
const [checkFirst, checkLast] = linesOf(INVOICES, 'checkInvoices');
const APART = {
  'invoices-read': [`${INVOICES}:1-${checkFirst - 1}`],
  'invoices-check': [`${INVOICES}:${checkFirst}-${checkLast}`],
  'invoices-terms': [`${INVOICES}:${checkLast + 1}-999999`],
  events: engine('events', 'ids'),
  totals: engine('totals', 'deducted'),
  layers: engine('ledger', 'trace', 'whole', 'facts', 'settle'),
};
const PARTS = { ...APART, rest: [...MONEY, ...[INVOICES, ...Object.values(APART).flat().filter((f) => !f.startsWith(INVOICES))].map((file) => `!${file}`)] };
const part = process.env.MUTATION_PART || undefined;
if (part !== undefined && !Object.hasOwn(PARTS, part)) throw new Error(`MUTATION_PART is one of ${Object.keys(PARTS).join(', ')}, not "${part}"`);
const name = part ?? 'mutation';

/** @type {import('@stryker-mutator/api/core').PartialStrykerOptions} */
export default {
  testRunner: 'vitest',
  vitest: { configFile: 'vitest.mutation.config.ts' },
  mutate: part ? PARTS[part] : MONEY,
  coverageAnalysis: 'perTest',
  reporters: ['clear-text', 'progress', 'json', 'html'],
  jsonReporter: { fileName: `reports/mutation/${name}.json` },
  htmlReporter: { fileName: `reports/mutation/${name}.html` },
  incrementalFile: `reports/mutation/incremental-${name}.json`,
  tempDirName: '.stryker-tmp',
  ignoreStatic: true,
  // The gate: the run fails below `break`. Raise it as survivors are killed; never lower it to pass.
  // Baseline 2026-12-04: 63.9% overall. 2026-12-05: about 94% after direct tests of each engine layer
  // (core/test/engine-*.test.ts) that state whole findings, wording included: context and ids 100%, totals 99.5%,
  // events 93.5%, invoices 93.2%, ledger 92.9%, pricing 90.1%; pricing engine 98.2%. 2026-12-15: 82.4% after ten
  // days of new rules, 97.7% once their findings had tests that state them whole (the lowest is ledger, 93.6%).
  // 2026-12-18, the gate now for each part: 84.9-88.8% in four parts after three days of rules, then every part 91.5% or
  // more, the engine 94.0% (pricing 100%). Most survivors left are equivalent mutants (no observable difference) or
  // unreachable branches.
  thresholds: { high: 95, low: 90, break: 90 },
  // The CI runner gives a job 3 CPUs (and 3 GB: each test process takes about 0.5 GB). On a larger machine, more:
  // `npm run mutation -- --concurrency 8`.
  concurrency: 3,
  timeoutMS: 30000,
  // The first run of all the tests, before any mutant: about 1.5 minutes on a 12-thread machine, and the CI runner is slower.
  dryRunTimeoutMinutes: 15,
};
