/**
 * The tests Stryker runs against each mutant of the pricing engine on every pipeline (`npm run mutation:pricing`): the
 * engine's own, which must notice every change to it by themselves, and do in seconds. The reconciliation engine's tests
 * call it too, and they run against its mutants in the weekly run of all the money code (`npm run mutation`); here they
 * would run once for each of its few hundred mutants.
 */
import config from './vitest.mutation.config.js';

config.test!.include = ['packages/pricing-engine/test/**/*.test.ts'];
export default config;
